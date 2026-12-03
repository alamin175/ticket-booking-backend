import { Router } from 'express'
import { z } from 'zod'
import { dateString, dayEnd, dayStart, localDay } from '../../lib/dates.js'
import { badRequest, blank, notFound, parse } from '../../lib/http.js'
import { prisma } from '../../lib/prisma.js'
import { expireStale } from '../../services/booking.js'

export const reportsAdmin = Router()

// Timestamps are stored in UTC without a zone; days are grouped in Bangladesh time.
const PAID = `p.status IN ('SUCCESS','REFUNDED')`
const day = (column) => `to_char(${column} + interval '6 hours', 'YYYY-MM-DD')`
// Bound dates arrive as timestamptz. Converting them to UTC keeps the comparison independent of
// the database server's own time zone setting.
const query = (sql, range) =>
  prisma.$queryRawUnsafe(sql.replace(/\$[12]/g, (p) => `(${p}::timestamptz AT TIME ZONE 'UTC')`), range.start, range.end)

function readRange(q) {
  const f = parse(z.object({ from: blank(dateString), to: blank(dateString) }), q)
  const to = f.to || localDay(new Date())
  const from = f.from || localDay(new Date(dayStart(to).getTime() - 29 * 86400000))
  const range = { from, to, start: dayStart(from), end: dayEnd(to) }
  if (range.start > range.end) throw badRequest('The start date must be before the end date')
  if (range.end - range.start > 732 * 86400000) throw badRequest('Choose a range of two years or less')
  return range
}

// Adds the missing days so charts show zero instead of skipping.
function fillDays(range, rows, zero) {
  const byDay = new Map(rows.map((r) => [r.day, r]))
  const out = []
  for (let t = range.start.getTime(); t <= range.end.getTime(); t += 86400000) {
    const key = localDay(new Date(t))
    out.push(byDay.get(key) || { day: key, ...zero })
  }
  return out
}

const JOINS = `JOIN "Booking" b ON b.id = p."bookingId" JOIN "Schedule" s ON s.id = b."scheduleId" JOIN "Listing" l ON l.id = s."listingId"`

const sqlRange = {
  revenueDaily: `SELECT ${day('p."completedAt"')} AS day, SUM(p.amount)::int AS revenue, COUNT(*)::int AS payments FROM "Payment" p WHERE ${PAID} AND p."completedAt" BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
  refundsDaily: `SELECT ${day('r."processedAt"')} AS day, SUM(r.amount)::int AS refunds FROM "Refund" r WHERE r.status = 'PROCESSED' AND r."processedAt" BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
  bookingsDaily: `SELECT ${day('b."createdAt"')} AS day, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE b.status = 'CONFIRMED')::int AS confirmed, COUNT(*) FILTER (WHERE b.status IN ('CANCELLED','REFUNDED'))::int AS cancelled, COUNT(*) FILTER (WHERE b.status = 'EXPIRED')::int AS expired, COUNT(*) FILTER (WHERE b.status = 'PENDING')::int AS pending FROM "Booking" b WHERE b."createdAt" BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
  categories: `SELECT l.type::text AS type, COUNT(*)::int AS bookings, SUM(p.amount)::int AS revenue FROM "Payment" p ${JOINS} WHERE ${PAID} AND p."completedAt" BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 3 DESC`,
  methods: `SELECT p.method::text AS method, COUNT(*)::int AS payments, SUM(p.amount)::int AS amount FROM "Payment" p WHERE ${PAID} AND p."completedAt" BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 3 DESC`,
  popular: `SELECT l.id, l.title, l.type::text AS type, COUNT(DISTINCT b.id)::int AS bookings, COUNT(i.id)::int AS tickets, SUM(i."unitPrice")::int AS sales FROM "Booking" b JOIN "BookingItem" i ON i."bookingId" = b.id JOIN "Schedule" s ON s.id = b."scheduleId" JOIN "Listing" l ON l.id = s."listingId" WHERE b.status = 'CONFIRMED' AND b."confirmedAt" BETWEEN $1 AND $2 GROUP BY l.id ORDER BY tickets DESC, sales DESC LIMIT 50`,
  tickets: `SELECT l.type::text AS type, i."tierName" AS tier, COUNT(*)::int AS sold, COUNT(*) FILTER (WHERE t.status = 'USED')::int AS used, SUM(i."unitPrice")::int AS sales FROM "Ticket" t JOIN "BookingItem" i ON i.id = t."bookingItemId" JOIN "Booking" b ON b.id = i."bookingId" JOIN "Schedule" s ON s.id = b."scheduleId" JOIN "Listing" l ON l.id = s."listingId" WHERE t.status <> 'CANCELLED' AND t."createdAt" BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY sold DESC`,
  payments: `SELECT ${day('p."createdAt"')} AS day, p."txnRef" AS transaction, b.reference AS booking, u.name AS customer, p.method::text AS method, p.status::text AS status, p.amount FROM "Payment" p JOIN "Booking" b ON b.id = p."bookingId" JOIN "User" u ON u.id = b."userId" WHERE p."createdAt" BETWEEN $1 AND $2 ORDER BY p.id DESC LIMIT 5000`,
  users: `SELECT ${day('u."createdAt"')} AS day, COUNT(*)::int AS registrations FROM "User" u WHERE u."createdAt" BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`,
}

async function revenueRows(range) {
  const [paid, refunds] = await Promise.all([query(sqlRange.revenueDaily, range), query(sqlRange.refundsDaily, range)])
  const refundBy = new Map(refunds.map((r) => [r.day, r.refunds]))
  return fillDays(range, paid, { revenue: 0, payments: 0 }).map((r) => {
    const refunded = refundBy.get(r.day) || 0
    return { day: r.day, payments: r.payments, revenue: r.revenue, refunds: refunded, net: r.revenue - refunded }
  })
}

reportsAdmin.get('/overview', async (req, res) => {
  await expireStale()
  const range = readRange(req.query)
  const now = new Date()
  const [paid, refunded, bookings, users, listings, active, cancelled, pendingRefunds, revenue, bookingRows, categories, methods, recent] = await Promise.all([
    prisma.payment.aggregate({ where: { status: { in: ['SUCCESS', 'REFUNDED'] } }, _sum: { amount: true } }),
    prisma.refund.aggregate({ where: { status: 'PROCESSED' }, _sum: { amount: true } }),
    prisma.booking.count(),
    prisma.user.count(),
    prisma.listing.count({ where: { status: { not: 'ARCHIVED' } } }),
    prisma.listing.count({ where: { status: 'PUBLISHED', schedules: { some: { status: 'ACTIVE', startsAt: { gt: now } } } } }),
    prisma.booking.count({ where: { status: { in: ['CANCELLED', 'REFUNDED'] } } }),
    prisma.refund.count({ where: { status: 'PENDING' } }),
    revenueRows(range),
    query(sqlRange.bookingsDaily, range),
    query(sqlRange.categories, range),
    query(sqlRange.methods, range),
    prisma.booking.findMany({
      orderBy: { id: 'desc' },
      take: 6,
      include: { user: { select: { name: true } }, schedule: { select: { listing: { select: { title: true, type: true } } } } },
    }),
  ])
  res.json({
    from: range.from, to: range.to,
    totals: { revenue: (paid._sum.amount || 0) - (refunded._sum.amount || 0), bookings, users, listings, active, cancelled, pendingRefunds },
    revenue,
    bookings: fillDays(range, bookingRows, { total: 0, confirmed: 0, cancelled: 0, expired: 0, pending: 0 }),
    categories, methods, recent,
  })
})

const REPORTS = {
  revenue: revenueRows,
  bookings: async (r) => fillDays(r, await query(sqlRange.bookingsDaily, r), { total: 0, confirmed: 0, cancelled: 0, expired: 0, pending: 0 }),
  popular: (r) => query(sqlRange.popular, r),
  tickets: (r) => query(sqlRange.tickets, r),
  payments: (r) => query(sqlRange.payments, r),
  users: async (r) => fillDays(r, await query(sqlRange.users, r), { registrations: 0 }),
}

// A leading =, +, - or @ would be executed as a formula by spreadsheet programs.
function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value)
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

reportsAdmin.get('/reports/:name', async (req, res) => {
  if (!Object.hasOwn(REPORTS, req.params.name)) throw notFound('Unknown report')
  const range = readRange(req.query)
  const rows = await REPORTS[req.params.name](range)
  if (req.query.format !== 'csv') return res.json({ from: range.from, to: range.to, rows })
  const columns = Object.keys(rows[0] || { empty: '' }).filter((c) => c !== 'id')
  const csv = [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\r\n')
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="ticketly-${req.params.name}-${range.from}-to-${range.to}.csv"`,
  }).send(`﻿${csv}`)
})
