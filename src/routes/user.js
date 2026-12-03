import { Router } from 'express'
import { z } from 'zod'
import { blank, conflict, idSchema, nullable, pageSchema, paginated, paramId, parse, skipTake } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireUser } from '../middleware/auth.js'
import { bookingLimit, couponLimit } from '../middleware/limits.js'
import * as engine from '../services/booking.js'
import { qrDataUrl, ticketsPdf } from '../services/tickets.js'
import { email, name, phone } from './auth.js'

export const userRouter = Router()
userRouter.use(['/bookings', '/payments', '/notifications', '/dashboard'], requireUser)

const { presentBooking } = engine

userRouter.post('/bookings', bookingLimit, async (req, res) => {
  const data = parse(
    z.object({
      scheduleId: idSchema,
      seatIds: z.array(idSchema).max(20).default([]),
      tiers: z.array(z.object({ tierId: idSchema, quantity: z.number().int().min(0).max(20) })).max(20).default([]),
    }),
    req.body,
  )
  res.status(201).json(presentBooking(await engine.createBooking(req.user, data)))
})

const listInclude = {
  items: { select: { id: true, seatLabel: true, tierName: true } },
  refund: true,
  payments: { select: { method: true, status: true, amount: true }, orderBy: { id: 'desc' } },
  schedule: {
    include: {
      listing: { include: { venue: true, route: { include: { origin: true, destination: true } } } },
      screen: { include: { venue: true } },
    },
  },
}

userRouter.get('/bookings', async (req, res) => {
  await engine.expireStale({ userId: req.user.id })
  const f = parse(
    z.object({ filter: z.enum(['all', 'upcoming', 'completed', 'cancelled', 'pending']).catch('all'), q: blank(z.string().trim().max(80)), ...pageSchema(50, 8) }),
    req.query,
  )
  const now = new Date()
  const byFilter = {
    all: {},
    upcoming: { status: 'CONFIRMED', schedule: { endsAt: { gt: now } } },
    completed: { status: 'CONFIRMED', schedule: { endsAt: { lte: now } } },
    cancelled: { status: { in: ['CANCELLED', 'REFUNDED', 'EXPIRED'] } },
    pending: { status: 'PENDING' },
  }[f.filter]
  const search = f.q && {
    OR: [{ reference: { contains: f.q, mode: 'insensitive' } }, { schedule: { listing: { title: { contains: f.q, mode: 'insensitive' } } } }],
  }
  const where = { AND: [{ userId: req.user.id }, byFilter, search || {}] }
  const [items, total] = await Promise.all([
    prisma.booking.findMany({ where, include: listInclude, orderBy: { id: 'desc' }, ...skipTake(f) }),
    prisma.booking.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

userRouter.get('/bookings/:reference', async (req, res) => {
  const booking = await engine.getOwned(req.user, req.params.reference)
  for (const item of booking.items) if (item.ticket) item.ticket.qr = await qrDataUrl(item.ticket.code)
  res.json(presentBooking(booking))
})

userRouter.put('/bookings/:reference/details', async (req, res) => {
  const data = parse(
    z.object({
      contactName: name,
      contactEmail: email,
      contactPhone: phone,
      boardingStopId: nullable(idSchema),
      droppingStopId: nullable(idSchema),
      passengers: z.array(
        z.object({
          itemId: idSchema,
          name,
          age: nullable(z.coerce.number().int().min(0, 'Enter a valid age').max(120, 'Enter a valid age')),
          gender: nullable(z.enum(['Male', 'Female', 'Other'])),
        }),
      ),
    }),
    req.body,
  )
  res.json(presentBooking(await engine.saveDetails(req.user, req.params.reference, data)))
})

userRouter.post('/bookings/:reference/coupon', couponLimit, async (req, res) => {
  const { code } = parse(z.object({ code: z.string().trim().toUpperCase().min(1, 'Enter a coupon code').max(40) }), req.body)
  res.json(presentBooking(await engine.applyCoupon(req.user, req.params.reference, code)))
})

userRouter.delete('/bookings/:reference/coupon', async (req, res) => {
  res.json(presentBooking(await engine.removeCoupon(req.user, req.params.reference)))
})

userRouter.post('/bookings/:reference/payments', bookingLimit, async (req, res) => {
  const data = parse(z.object({ instrument: z.string().max(40), idempotencyKey: z.string().min(8).max(80) }), req.body)
  const { idempotencyKey: _key, ...payment } = await engine.startPayment(req.user, req.params.reference, data)
  res.status(201).json(payment)
})

userRouter.post('/payments/:txnRef/confirm', bookingLimit, async (req, res) => {
  const { idempotencyKey: _key, ...payment } = await engine.confirmPayment(req.user, req.params.txnRef)
  res.json(payment)
})

userRouter.post('/bookings/:reference/cancel', async (req, res) => {
  const { reason } = parse(z.object({ reason: blank(z.string().trim().max(300)) }), req.body)
  res.json(presentBooking(await engine.cancelByUser(req.user, req.params.reference, reason)))
})

userRouter.get('/bookings/:reference/ticket.pdf', async (req, res) => {
  const booking = await engine.getOwned(req.user, req.params.reference)
  if (booking.status !== 'CONFIRMED') throw conflict('Tickets are available once a booking is confirmed')
  const pdf = await ticketsPdf(booking)
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="ticketly-${booking.reference}.pdf"` }).send(pdf)
})

userRouter.get('/dashboard', async (req, res) => {
  const userId = req.user.id
  await engine.expireStale({ userId })
  const now = new Date()
  const [total, upcoming, completed, cancelled, paid, refunded, next, spending] = await Promise.all([
    prisma.booking.count({ where: { userId } }),
    prisma.booking.count({ where: { userId, status: 'CONFIRMED', schedule: { endsAt: { gt: now } } } }),
    prisma.booking.count({ where: { userId, status: 'CONFIRMED', schedule: { endsAt: { lte: now } } } }),
    prisma.booking.count({ where: { userId, status: { in: ['CANCELLED', 'REFUNDED'] } } }),
    prisma.payment.aggregate({ where: { booking: { userId }, status: { in: ['SUCCESS', 'REFUNDED'] } }, _sum: { amount: true } }),
    prisma.refund.aggregate({ where: { booking: { userId }, status: 'PROCESSED' }, _sum: { amount: true } }),
    prisma.booking.findMany({ where: { userId, status: 'CONFIRMED', schedule: { endsAt: { gt: now } } }, include: listInclude, orderBy: { schedule: { startsAt: 'asc' } }, take: 3 }),
    prisma.$queryRaw`
      SELECT l.type::text AS type, SUM(p.amount)::int AS amount
      FROM "Payment" p JOIN "Booking" b ON b.id = p."bookingId"
      JOIN "Schedule" s ON s.id = b."scheduleId" JOIN "Listing" l ON l.id = s."listingId"
      WHERE b."userId" = ${userId} AND p.status = 'SUCCESS' GROUP BY l.type ORDER BY amount DESC`,
  ])
  res.json({ total, upcoming, completed, cancelled, spent: (paid._sum.amount || 0) - (refunded._sum.amount || 0), next, spending })
})

userRouter.get('/notifications', async (req, res) => {
  const f = parse(z.object(pageSchema(50, 20)), req.query)
  const where = { userId: req.user.id }
  const [items, total, unread] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: { id: 'desc' }, ...skipTake(f) }),
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { ...where, readAt: null } }),
  ])
  res.json({ ...paginated(items, total, f), unread })
})

userRouter.post('/notifications/read-all', async (req, res) => {
  await prisma.notification.updateMany({ where: { userId: req.user.id, readAt: null }, data: { readAt: new Date() } })
  res.json({ ok: true })
})

userRouter.post('/notifications/:id/read', async (req, res) => {
  await prisma.notification.updateMany({ where: { id: paramId(req), userId: req.user.id, readAt: null }, data: { readAt: new Date() } })
  res.json({ ok: true })
})
