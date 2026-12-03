import { Router } from 'express'
import { z } from 'zod'
import { dateString, dayEnd, dayStart } from '../../lib/dates.js'
import { badRequest, blank, conflict, notFound, nullable, pageSchema, paginated, paramId, parse, skipTake } from '../../lib/http.js'
import { prisma, transact } from '../../lib/prisma.js'
import { bookingInclude, cancelByAdmin, confirmByAdmin, expireStale, presentBooking, settleRefund } from '../../services/booking.js'
import { verifyTicket } from '../../services/tickets.js'
import { name, phone } from '../auth.js'

export const operationsAdmin = Router()

const contains = (s) => ({ contains: s, mode: 'insensitive' })

// ---------- Bookings ----------
operationsAdmin.get('/bookings', async (req, res) => {
  await expireStale()
  const f = parse(
    z.object({
      q: blank(z.string().trim().max(100)),
      status: blank(z.enum(['PENDING', 'CONFIRMED', 'CANCELLED', 'EXPIRED', 'REFUNDED'])),
      type: blank(z.enum(['BUS', 'TRAIN', 'MOVIE', 'CONCERT', 'EVENT'])),
      from: blank(dateString),
      to: blank(dateString),
      ...pageSchema(100, 15),
    }),
    req.query,
  )
  const where = {
    status: f.status,
    ...(f.type && { schedule: { listing: { type: f.type } } }),
    ...((f.from || f.to) && { createdAt: { gte: f.from && dayStart(f.from), lte: f.to && dayEnd(f.to) } }),
    ...(f.q && {
      OR: [
        { reference: contains(f.q) },
        { user: { name: contains(f.q) } },
        { user: { email: contains(f.q) } },
        { schedule: { listing: { title: contains(f.q) } } },
        { payments: { some: { txnRef: contains(f.q) } } },
      ],
    }),
  }
  const [items, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      orderBy: { id: 'desc' },
      include: {
        user: { select: { id: true, name: true, email: true } },
        schedule: { select: { startsAt: true, listing: { select: { title: true, type: true } } } },
        payments: { select: { status: true, method: true }, orderBy: { id: 'desc' }, take: 1 },
        _count: { select: { items: true } },
      },
      ...skipTake(f),
    }),
    prisma.booking.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

operationsAdmin.get('/bookings/:id', async (req, res) => {
  const booking = await prisma.booking.findUnique({
    where: { id: paramId(req) },
    include: { ...bookingInclude, user: { select: { id: true, name: true, email: true, phone: true } } },
  })
  if (!booking) throw notFound('Booking not found')
  res.json(presentBooking(booking))
})

operationsAdmin.patch('/bookings/:id/status', async (req, res) => {
  const id = paramId(req)
  const data = parse(z.object({ status: z.enum(['CONFIRMED', 'CANCELLED']), reason: blank(z.string().trim().max(300)) }), req.body)
  if (data.status === 'CONFIRMED') await confirmByAdmin(id)
  else await cancelByAdmin(id, data.reason)
  res.json({ ok: true })
})

// ---------- Payments and refunds ----------
operationsAdmin.get('/payments', async (req, res) => {
  const f = parse(
    z.object({
      q: blank(z.string().trim().max(100)),
      status: blank(z.enum(['PENDING', 'SUCCESS', 'FAILED', 'REFUNDED'])),
      method: blank(z.enum(['DEMO_CARD', 'DEMO_MOBILE', 'PAY_LATER'])),
      ...pageSchema(100, 15),
    }),
    req.query,
  )
  const where = {
    status: f.status,
    method: f.method,
    ...(f.q && { OR: [{ txnRef: contains(f.q) }, { booking: { reference: contains(f.q) } }, { booking: { user: { name: contains(f.q) } } }] }),
  }
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      orderBy: { id: 'desc' },
      omit: { idempotencyKey: true },
      include: { booking: { select: { id: true, reference: true, user: { select: { name: true } } } } },
      ...skipTake(f),
    }),
    prisma.payment.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

operationsAdmin.get('/refunds', async (req, res) => {
  const f = parse(z.object({ status: blank(z.enum(['PENDING', 'PROCESSED', 'REJECTED'])), ...pageSchema(100, 15) }), req.query)
  const where = { status: f.status }
  const [items, total] = await Promise.all([
    prisma.refund.findMany({
      where,
      orderBy: { id: 'desc' },
      include: { booking: { select: { id: true, reference: true, cancelReason: true, user: { select: { name: true } }, schedule: { select: { listing: { select: { title: true } } } } } } },
      ...skipTake(f),
    }),
    prisma.refund.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

operationsAdmin.post('/refunds/:id/settle', async (req, res) => {
  const { approve, note } = parse(z.object({ approve: z.boolean(), note: nullable(z.string().trim().max(300)) }), req.body)
  await settleRefund(paramId(req), approve, note)
  res.json({ ok: true })
})

// ---------- Ticket verification ----------
operationsAdmin.post('/tickets/verify', async (req, res) => {
  const { code, checkIn } = parse(z.object({ code: z.string().trim().min(3, 'Enter or scan a ticket code').max(200), checkIn: z.boolean().default(false) }), req.body)
  res.json(await verifyTicket(code, req.user, checkIn))
})

operationsAdmin.get('/tickets/recent', async (req, res) => {
  const tickets = await prisma.ticket.findMany({
    where: { status: 'USED' },
    orderBy: { usedAt: 'desc' },
    take: 10,
    include: { verifiedBy: { select: { name: true } }, item: { include: { booking: { select: { reference: true, schedule: { select: { listing: { select: { title: true } } } } } } } } },
  })
  res.json(tickets.map((t) => ({
    code: t.code, usedAt: t.usedAt, verifiedBy: t.verifiedBy?.name, passenger: t.item.passengerName,
    reference: t.item.booking.reference, title: t.item.booking.schedule.listing.title,
  })))
})

// ---------- Users ----------
const userFields = { id: true, name: true, email: true, phone: true, city: true, role: true, isActive: true, createdAt: true }

operationsAdmin.get('/users', async (req, res) => {
  const f = parse(
    z.object({ q: blank(z.string().trim().max(100)), role: blank(z.enum(['USER', 'ADMIN'])), active: blank(z.enum(['true', 'false'])), ...pageSchema(100, 15) }),
    req.query,
  )
  const where = {
    role: f.role,
    isActive: f.active && f.active === 'true',
    ...(f.q && { OR: [{ name: contains(f.q) }, { email: contains(f.q) }, { phone: contains(f.q) }] }),
  }
  const [items, total] = await Promise.all([
    prisma.user.findMany({ where, select: { ...userFields, _count: { select: { bookings: true } } }, orderBy: { id: 'desc' }, ...skipTake(f) }),
    prisma.user.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

operationsAdmin.get('/users/:id', async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: paramId(req) },
    select: {
      ...userFields,
      bookings: { orderBy: { id: 'desc' }, take: 50, include: { schedule: { select: { startsAt: true, listing: { select: { title: true, type: true } } } } } },
    },
  })
  if (!user) throw notFound('User not found')
  res.json(user)
})

operationsAdmin.put('/users/:id', async (req, res) => {
  const id = paramId(req)
  const data = parse(
    z.object({ name, phone: nullable(phone), city: nullable(z.string().trim().max(60)), role: z.enum(['USER', 'ADMIN']), isActive: z.boolean() }),
    req.body,
  )
  const user = await transact(async (tx) => {
    // One admin edit at a time, so two admins cannot demote each other simultaneously.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(4, 0)`
    const current = await tx.user.findUnique({ where: { id } })
    if (!current) throw notFound('User not found')
    const losesAccess = current.role === 'ADMIN' && current.isActive && (data.role !== 'ADMIN' || !data.isActive)
    if (losesAccess && id === req.user.id) throw conflict('You cannot remove your own administrator access')
    if (losesAccess && (await tx.user.count({ where: { role: 'ADMIN', isActive: true } })) <= 1) throw conflict('At least one active administrator is required')
    const revoke = current.role !== data.role || (current.isActive && !data.isActive)
    return tx.user.update({ where: { id }, data: { ...data, ...(revoke && { tokenVersion: { increment: 1 } }) }, select: userFields })
  })
  res.json(user)
})

// ---------- Coupons ----------
const couponSchema = z
  .object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,30}$/, 'Use 3 to 30 letters, numbers, dashes or underscores'),
    description: nullable(z.string().trim().max(160)),
    type: z.enum(['PERCENTAGE', 'FIXED']),
    value: z.coerce.number().int().min(1).max(100000),
    maxDiscount: nullable(z.coerce.number().int().min(1).max(100000)),
    minPurchase: z.coerce.number().int().min(0).max(1000000).default(0),
    usageLimit: nullable(z.coerce.number().int().min(1).max(1000000)),
    perUserLimit: z.coerce.number().int().min(1).max(100).default(1),
    expiresAt: nullable(z.coerce.date()),
    isActive: z.boolean().default(true),
  })
  .refine((c) => c.type === 'FIXED' || c.value <= 100, { message: 'A percentage cannot exceed 100', path: ['value'] })

operationsAdmin.get('/coupons', async (req, res) => {
  res.json(await prisma.coupon.findMany({ orderBy: { id: 'desc' } }))
})
operationsAdmin.post('/coupons', async (req, res) => {
  res.status(201).json(await prisma.coupon.create({ data: parse(couponSchema, req.body) }))
})
operationsAdmin.put('/coupons/:id', async (req, res) => {
  const id = paramId(req)
  const data = parse(couponSchema, req.body)
  const coupon = await transact(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Coupon" WHERE id = ${id} FOR UPDATE`
    const current = await tx.coupon.findUnique({ where: { id } })
    if (!current) throw notFound('Coupon not found')
    if (data.usageLimit !== null && data.usageLimit < current.usedCount) throw badRequest(`This coupon was already used ${current.usedCount} times`, { usageLimit: 'Too low' })
    return tx.coupon.update({ where: { id }, data })
  })
  res.json(coupon)
})
operationsAdmin.delete('/coupons/:id', async (req, res) => {
  const id = paramId(req)
  if (await prisma.booking.count({ where: { couponId: id } })) throw conflict('This coupon was used by bookings. Deactivate it instead.')
  await prisma.coupon.delete({ where: { id } })
  res.json({ ok: true })
})

// ---------- Contact messages ----------
operationsAdmin.get('/messages', async (req, res) => {
  const f = parse(z.object(pageSchema(100, 15)), req.query)
  const [items, total] = await Promise.all([prisma.contactMessage.findMany({ orderBy: { id: 'desc' }, ...skipTake(f) }), prisma.contactMessage.count()])
  res.json(paginated(items, total, f))
})
operationsAdmin.post('/messages/:id/read', async (req, res) => {
  res.json(await prisma.contactMessage.update({ where: { id: paramId(req) }, data: { readAt: new Date() } }))
})
operationsAdmin.delete('/messages/:id', async (req, res) => {
  await prisma.contactMessage.delete({ where: { id: paramId(req) } })
  res.json({ ok: true })
})
