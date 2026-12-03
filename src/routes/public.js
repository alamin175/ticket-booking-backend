import { Router } from 'express'
import { z } from 'zod'
import { dateString, dayEnd, dayStart } from '../lib/dates.js'
import { blank, notFound, pageSchema, paginated, paramId, parse } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireUser } from '../middleware/auth.js'
import { contactLimit } from '../middleware/limits.js'
import { expireStale } from '../services/booking.js'
import { forbidden } from '../lib/http.js'
import { email, name } from './auth.js'

export const publicRouter = Router()

const upcoming = (extra = {}) => ({ status: 'ACTIVE', startsAt: { gt: new Date() }, ...extra })

const cardInclude = {
  category: { select: { slug: true, name: true } },
  venue: { select: { name: true, city: true } },
  route: { include: { origin: true, destination: true } },
  schedules: {
    where: upcoming(),
    orderBy: { startsAt: 'asc' },
    take: 1,
    select: { id: true, startsAt: true, endsAt: true, vehicle: { select: { name: true, operator: { select: { name: true } } } } },
  },
}

async function withRatings(listings) {
  const rows = await prisma.review.groupBy({
    by: ['listingId'],
    where: { listingId: { in: listings.map((l) => l.id) } },
    _avg: { rating: true },
    _count: true,
  })
  const byId = new Map(rows.map((r) => [r.listingId, r]))
  return listings.map(({ schedules, ...l }) => ({
    ...l,
    nextSchedule: schedules[0] || null,
    rating: byId.get(l.id)?._avg.rating ?? null,
    reviewCount: byId.get(l.id)?._count ?? 0,
  }))
}

const cards = async (args) => {
  // Evaluated per request so "upcoming" never goes stale.
  const include = { ...cardInclude, schedules: { ...cardInclude.schedules, where: upcoming() } }
  return withRatings(await prisma.listing.findMany({ ...args, include }))
}

const live = (extra = {}) => ({ status: 'PUBLISHED', schedules: { some: upcoming() }, ...extra })

publicRouter.get('/home', async (req, res) => {
  const [featured, movies, concerts, buses, recommended, testimonials, stats, routes, categories] = await Promise.all([
    cards({ where: live({ featured: true }), take: 6, orderBy: { id: 'asc' } }),
    cards({ where: live({ type: 'MOVIE' }), take: 5, orderBy: [{ trending: 'desc' }, { id: 'asc' }] }),
    cards({ where: live({ type: 'CONCERT' }), take: 4, orderBy: { id: 'asc' } }),
    cards({ where: live({ type: 'BUS' }), take: 6, orderBy: { id: 'asc' } }),
    prisma.bookingItem
      .groupBy({ by: ['bookingId'], where: { booking: { status: 'CONFIRMED' } }, _count: true, orderBy: { bookingId: 'desc' }, take: 300 })
      .then(async (rows) => {
        // Recommended = what people booked most recently, filled up with trending listings.
        const recent = await prisma.booking.findMany({ where: { id: { in: rows.map((r) => r.bookingId) } }, select: { schedule: { select: { listingId: true } } } })
        const score = new Map()
        for (const b of recent) score.set(b.schedule.listingId, (score.get(b.schedule.listingId) || 0) + 1)
        const ids = [...score].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id]) => id)
        const top = await cards({ where: live({ id: { in: ids } }) })
        top.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
        if (top.length >= 4) return top.slice(0, 4)
        const extra = await cards({ where: live({ trending: true, id: { notIn: ids } }), take: 4 - top.length })
        return [...top, ...extra]
      }),
    prisma.review.findMany({
      where: { featured: true },
      take: 6,
      orderBy: { id: 'desc' },
      include: { user: { select: { name: true, city: true } }, listing: { select: { title: true, type: true } } },
    }),
    Promise.all([
      prisma.listing.count({ where: live() }),
      prisma.ticket.count(),
      prisma.user.count({ where: { role: 'USER' } }),
      prisma.review.aggregate({ _avg: { rating: true } }),
    ]).then(([listings, tickets, users, r]) => ({ listings, tickets, users, rating: r._avg.rating })),
    prisma.listing.findMany({ where: live({ routeId: { not: null } }), select: { imageUrl: true, fromPrice: true, route: { select: { destination: { select: { city: true } } } } } }),
    prisma.category.findMany({ orderBy: { id: 'asc' } }),
  ])
  const destinations = new Map()
  for (const { route, imageUrl, fromPrice } of routes) {
    const city = route.destination.city
    const d = destinations.get(city) || { city, trips: 0, imageUrl, fromPrice }
    d.trips++
    d.fromPrice = Math.min(d.fromPrice, fromPrice)
    destinations.set(city, d)
  }
  res.json({
    featured, movies, concerts, buses, recommended, testimonials, stats, categories,
    destinations: [...destinations.values()].sort((a, b) => b.trips - a.trips).slice(0, 6),
  })
})

publicRouter.get('/categories', async (req, res) => {
  const categories = await prisma.category.findMany({ orderBy: { id: 'asc' } })
  const counts = await prisma.listing.groupBy({ by: ['categoryId'], where: live(), _count: true })
  const byId = new Map(counts.map((c) => [c.categoryId, c._count]))
  res.json(categories.map((c) => ({ ...c, count: byId.get(c.id) || 0 })))
})

publicRouter.get('/locations', async (req, res) => {
  const [stations, venues, listings] = await Promise.all([
    prisma.station.findMany({ select: { city: true }, distinct: ['city'] }),
    prisma.venue.findMany({ select: { city: true }, distinct: ['city'] }),
    prisma.listing.findMany({ where: { status: 'PUBLISHED', city: { not: null } }, select: { city: true }, distinct: ['city'] }),
  ])
  res.json([...new Set([...stations, ...venues, ...listings].map((x) => x.city))].sort())
})

const searchSchema = z.object({
  q: blank(z.string().trim().max(100)),
  category: blank(z.string().max(40)),
  city: blank(z.string().max(60)),
  from: blank(z.string().max(60)),
  to: blank(z.string().max(60)),
  date: blank(dateString),
  minPrice: blank(z.coerce.number().int().min(0).max(1000000)),
  maxPrice: blank(z.coerce.number().int().min(0).max(1000000)),
  sort: z.enum(['recommended', 'date', 'price-asc', 'price-desc', 'newest']).catch('recommended'),
  ...pageSchema(48, 12),
})

publicRouter.get('/listings', async (req, res) => {
  const f = parse(searchSchema, req.query)
  const now = new Date()
  const contains = (s) => ({ contains: s, mode: 'insensitive' })
  const schedule = {
    status: 'ACTIVE',
    startsAt: f.date ? { gt: new Date(Math.max(now, dayStart(f.date))), lte: dayEnd(f.date) } : { gt: now },
    ...((f.minPrice !== undefined || f.maxPrice !== undefined) && { tiers: { some: { price: { gte: f.minPrice, lte: f.maxPrice } } } }),
  }
  const and = []
  if (f.category) and.push({ category: { slug: f.category } })
  if (f.from) and.push({ route: { origin: { city: f.from } } })
  if (f.to) and.push({ route: { destination: { city: f.to } } })
  if (f.city) {
    and.push({
      OR: [
        { city: f.city },
        { venue: { city: f.city } },
        { route: { OR: [{ origin: { city: f.city } }, { destination: { city: f.city } }] } },
        { schedules: { some: { ...schedule, screen: { venue: { city: f.city } } } } },
      ],
    })
  }
  // Every word must match somewhere, so "bus sylhet" finds buses to Sylhet.
  for (const word of (f.q || '').split(/\s+/).filter(Boolean).slice(0, 6)) {
    and.push({
      OR: [
        { title: contains(word) }, { tagline: contains(word) }, { genre: contains(word) }, { organizer: contains(word) }, { city: contains(word) },
        { category: { name: contains(word) } }, { venue: { name: contains(word) } }, { venue: { city: contains(word) } },
        { route: { origin: { city: contains(word) } } }, { route: { destination: { city: contains(word) } } },
        { schedules: { some: { vehicle: { operator: { name: contains(word) } } } } },
        { schedules: { some: { screen: { venue: { name: contains(word) } } } } },
      ],
    })
  }
  const where = { status: 'PUBLISHED', schedules: { some: schedule }, AND: and }

  if (f.sort === 'date') {
    const rows = await prisma.schedule.groupBy({ by: ['listingId'], where: { ...schedule, listing: where }, _min: { startsAt: true }, orderBy: [{ _min: { startsAt: 'asc' } }, { listingId: 'asc' }] })
    const ids = rows.slice((f.page - 1) * f.pageSize, f.page * f.pageSize).map((r) => r.listingId)
    const items = await cards({ where: { id: { in: ids } } })
    items.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
    return res.json(paginated(items, rows.length, f))
  }
  const orderBy = {
    recommended: [{ featured: 'desc' }, { trending: 'desc' }, { id: 'asc' }],
    'price-asc': [{ fromPrice: 'asc' }, { id: 'asc' }],
    'price-desc': [{ fromPrice: 'desc' }, { id: 'asc' }],
    newest: [{ createdAt: 'desc' }, { id: 'desc' }],
  }[f.sort]
  const [items, total] = await Promise.all([
    cards({ where, orderBy, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
    prisma.listing.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

publicRouter.get('/listings/:slug', async (req, res) => {
  const listing = await prisma.listing.findFirst({
    where: { slug: req.params.slug, status: 'PUBLISHED' },
    include: {
      category: true,
      venue: true,
      route: { include: { origin: true, destination: true, stops: { orderBy: { offsetMin: 'asc' } } } },
      schedules: {
        where: upcoming(),
        orderBy: { startsAt: 'asc' },
        take: 200,
        include: {
          tiers: { orderBy: { position: 'asc' } },
          vehicle: { include: { operator: true } },
          screen: { include: { venue: true } },
        },
      },
      reviews: { orderBy: { id: 'desc' }, take: 20, include: { user: { select: { name: true } } } },
    },
  })
  if (!listing) throw notFound('This listing does not exist or is no longer available')
  const ids = listing.schedules.map((s) => s.id)
  const [free, rating] = await Promise.all([
    prisma.scheduleSeat.groupBy({ by: ['scheduleId'], where: { scheduleId: { in: ids }, state: 'AVAILABLE' }, _count: true }),
    prisma.review.aggregate({ where: { listingId: listing.id }, _avg: { rating: true }, _count: true }),
  ])
  const freeById = new Map(free.map((r) => [r.scheduleId, r._count]))
  for (const s of listing.schedules) {
    s.available = s.vehicleId || s.screenId ? freeById.get(s.id) || 0 : s.tiers.reduce((n, t) => n + t.capacity - t.taken, 0)
  }
  const related = await cards({ where: live({ type: listing.type, id: { not: listing.id } }), take: 4, orderBy: { id: 'asc' } })
  const canReview = req.user
    ? Boolean(await prisma.booking.findFirst({ where: { userId: req.user.id, status: 'CONFIRMED', schedule: { listingId: listing.id } } }))
    : false
  res.json({ ...listing, rating: rating._avg.rating, reviewCount: rating._count, related, canReview })
})

publicRouter.post('/listings/:id/reviews', requireUser, async (req, res) => {
  const listingId = paramId(req)
  const data = parse(z.object({ rating: z.number().int().min(1).max(5), comment: z.string().trim().min(5, 'Write a few words').max(600) }), req.body)
  const booked = await prisma.booking.findFirst({ where: { userId: req.user.id, status: 'CONFIRMED', schedule: { listingId } } })
  if (!booked) throw forbidden('Only customers with a confirmed booking can leave a review')
  const review = await prisma.review.upsert({
    where: { userId_listingId: { userId: req.user.id, listingId } },
    create: { ...data, userId: req.user.id, listingId },
    update: data,
  })
  res.status(201).json(review)
})

publicRouter.get('/schedules/:id', async (req, res) => {
  const id = paramId(req)
  await expireStale({ scheduleId: id })
  const schedule = await prisma.schedule.findFirst({
    where: { id, listing: { status: 'PUBLISHED' } },
    include: {
      listing: { include: { venue: true, category: true, route: { include: { origin: true, destination: true } } } },
      tiers: { orderBy: { position: 'asc' } },
      vehicle: { include: { operator: true } },
      screen: { include: { venue: true } },
      seats: { include: { seat: { include: { section: true } }, booking: { select: { userId: true } } }, orderBy: { id: 'asc' } },
    },
  })
  if (!schedule) throw notFound('This schedule is not available')
  const sections = new Map()
  for (const s of schedule.seats) {
    const { section } = s.seat
    if (!sections.has(section.id)) {
      const { id: sectionId, name, position, seatClass, rows, cols, aisles } = section
      sections.set(section.id, { id: sectionId, name, position, seatClass, rows, cols, aisles, seats: [] })
    }
    sections.get(section.id).seats.push({
      id: s.id, label: s.seat.label, row: s.seat.row, col: s.seat.col, tierId: s.tierId, state: s.state,
      mine: s.state === 'HELD' && Boolean(req.user) && s.booking?.userId === req.user.id,
    })
  }
  const { seats: _seats, ...rest } = schedule
  res.json({
    ...rest,
    open: schedule.status === 'ACTIVE' && schedule.startsAt > new Date(),
    sections: [...sections.values()].sort((a, b) => a.position - b.position),
  })
})

publicRouter.post('/contact', contactLimit, async (req, res) => {
  const data = parse(
    z.object({ name, email, subject: z.string().trim().min(3, 'Enter a subject').max(120), message: z.string().trim().min(10, 'Tell us a little more').max(3000) }),
    req.body,
  )
  await prisma.contactMessage.create({ data })
  res.status(201).json({ message: 'Thanks! Your message was received.' })
})
