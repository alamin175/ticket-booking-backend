import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Router } from 'express'
import { fileTypeFromBuffer } from 'file-type'
import multer from 'multer'
import { z } from 'zod'
import { badRequest, blank, conflict, idSchema, notFound, nullable, pageSchema, paginated, paramId, parse, skipTake } from '../../lib/http.js'
import { prisma, transact } from '../../lib/prisma.js'
import { cancelSchedule } from '../../services/booking.js'
import { createSchedule, saveSections, updateSchedule } from '../../services/catalog.js'

export const catalogAdmin = Router()

const text = (max, min = 1) => z.string().trim().min(min, 'This field is required').max(max)
const imageUrl = nullable(z.string().regex(/^\/uploads\/[\w./-]+$/, 'Upload an image first').refine((s) => !s.includes('..'), 'Invalid image'))
const mode = z.enum(['BUS', 'TRAIN'])
const count = (max) => z.coerce.number().int().min(1).max(max)

// ---------- Image uploads ----------
const uploadsDir = path.resolve(import.meta.dirname, '../../../uploads')
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } })
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

catalogAdmin.post('/uploads', upload.single('image'), async (req, res) => {
  if (!req.file) throw badRequest('Choose an image to upload')
  // Detect the type from the bytes: names and Content-Type headers can be forged.
  const type = await fileTypeFromBuffer(req.file.buffer)
  const ext = IMAGE_TYPES[type?.mime]
  if (!ext) throw badRequest('Only JPG, PNG and WebP images are allowed')
  const file = `${crypto.randomUUID()}.${ext}`
  await fs.mkdir(uploadsDir, { recursive: true })
  await fs.writeFile(path.join(uploadsDir, file), req.file.buffer)
  res.status(201).json({ url: `/uploads/${file}` })
})

// ---------- Simple resources ----------
function crud(base, model, schema, { include, orderBy = { id: 'asc' }, check } = {}) {
  catalogAdmin.get(base, async (req, res) => res.json(await prisma[model].findMany({ include, orderBy })))
  catalogAdmin.post(base, async (req, res) => {
    const data = parse(schema, req.body)
    await check?.(data)
    res.status(201).json(await prisma[model].create({ data }))
  })
  catalogAdmin.put(`${base}/:id`, async (req, res) => {
    const id = paramId(req)
    const data = parse(schema, req.body)
    await check?.(data, id)
    res.json(await prisma[model].update({ where: { id }, data }))
  })
  catalogAdmin.delete(`${base}/:id`, async (req, res) => {
    await prisma[model].delete({ where: { id: paramId(req) } })
    res.json({ ok: true })
  })
}

crud('/stations', 'station', z.object({ name: text(80), city: text(60), mode }), {
  orderBy: [{ mode: 'asc' }, { name: 'asc' }],
  check: async (data, id) => {
    if (!id) return
    const used = await prisma.route.findFirst({ where: { OR: [{ originId: id }, { destinationId: id }], mode: { not: data.mode } } })
    if (used) throw conflict('This station is used by a route of the other type')
  },
})
crud('/operators', 'operator', z.object({ name: text(80), mode, phone: nullable(text(30)) }), {
  include: { _count: { select: { vehicles: true } } },
  orderBy: [{ mode: 'asc' }, { name: 'asc' }],
  check: async (data, id) => {
    if (!id) return
    const old = await prisma.operator.findUnique({ where: { id }, include: { _count: { select: { vehicles: true } } } })
    if (old && old.mode !== data.mode && old._count.vehicles) throw conflict('An operator with vehicles cannot change type')
  },
})
crud('/venues', 'venue', z.object({ name: text(100), type: z.enum(['CINEMA', 'CONCERT_HALL', 'EVENT_SPACE']), city: text(60), address: text(200), imageUrl }), {
  include: { screens: { include: { sections: { orderBy: { position: 'asc' } } } } },
})

catalogAdmin.get('/categories', async (req, res) => {
  res.json(await prisma.category.findMany({ orderBy: { id: 'asc' }, include: { _count: { select: { listings: true } } } }))
})
catalogAdmin.put('/categories/:id', async (req, res) => {
  const data = parse(z.object({ name: text(60), description: text(300), imageUrl }), req.body)
  res.json(await prisma.category.update({ where: { id: paramId(req) }, data }))
})

// ---------- Routes ----------
const routeSchema = z.object({
  mode,
  originId: idSchema,
  destinationId: idSchema,
  distanceKm: count(5000),
  durationMin: count(5000),
  stops: z.array(z.object({ kind: z.enum(['BOARDING', 'DROPPING']), name: text(80), offsetMin: z.coerce.number().int().min(0).max(5000) })).max(30),
})

async function checkRoute(tx, data) {
  if (data.originId === data.destinationId) throw badRequest('Origin and destination must differ')
  const stations = await tx.station.findMany({ where: { id: { in: [data.originId, data.destinationId] } } })
  if (stations.length !== 2 || stations.some((s) => s.mode !== data.mode)) throw badRequest('Choose two stations of the matching type')
}

catalogAdmin.get('/routes', async (req, res) => {
  res.json(await prisma.route.findMany({ include: { origin: true, destination: true, stops: { orderBy: { offsetMin: 'asc' } } }, orderBy: { id: 'asc' } }))
})
catalogAdmin.post('/routes', async (req, res) => {
  const { stops, ...data } = parse(routeSchema, req.body)
  await checkRoute(prisma, data)
  res.status(201).json(await prisma.route.create({ data: { ...data, stops: { create: stops } } }))
})
catalogAdmin.put('/routes/:id', async (req, res) => {
  const id = paramId(req)
  const { stops, ...data } = parse(routeSchema, req.body)
  await transact(async (tx) => {
    await checkRoute(tx, data)
    const old = await tx.route.findUnique({ where: { id }, include: { _count: { select: { listings: true } } } })
    if (!old) throw notFound('Route not found')
    if (old.mode !== data.mode && old._count.listings) throw conflict('A route with listings cannot change type')
    await tx.route.update({ where: { id }, data })
    const existing = await tx.routeStop.findMany({ where: { routeId: id }, include: { _count: { select: { boardings: true, droppings: true } } } })
    const same = (a, b) => a.kind === b.kind && a.name === b.name
    for (const stop of stops) {
      const match = existing.find((e) => same(e, stop))
      if (match) await tx.routeStop.update({ where: { id: match.id }, data: { offsetMin: stop.offsetMin } })
      else await tx.routeStop.create({ data: { ...stop, routeId: id } })
    }
    for (const gone of existing.filter((e) => !stops.some((s) => same(e, s)))) {
      if (gone._count.boardings + gone._count.droppings) throw conflict(`${gone.name} is used by bookings and cannot be removed`)
      await tx.routeStop.delete({ where: { id: gone.id } })
    }
  })
  res.json({ ok: true })
})
catalogAdmin.delete('/routes/:id', async (req, res) => {
  await prisma.route.delete({ where: { id: paramId(req) } })
  res.json({ ok: true })
})

// ---------- Vehicles and screens with seat layouts ----------
const sections = z
  .array(
    z
      .object({
        id: blank(idSchema),
        name: text(40),
        seatClass: text(40),
        rows: count(30),
        cols: count(24),
        aisles: z.array(z.coerce.number().int().min(1).max(23)).max(4).default([]),
      })
      .refine((s) => s.aisles.every((a) => a < s.cols), 'An aisle must sit between two seats'),
  )
  .min(1, 'Add at least one section')
  .max(16)

const vehicleSchema = z.object({ operatorId: idSchema, name: text(80), registrationNo: text(40), amenities: z.array(text(30)).max(12).default([]), sections })

catalogAdmin.get('/vehicles', async (req, res) => {
  res.json(await prisma.vehicle.findMany({
    include: { operator: true, sections: { orderBy: { position: 'asc' } }, _count: { select: { schedules: true } } },
    orderBy: { id: 'asc' },
  }))
})
catalogAdmin.post('/vehicles', async (req, res) => {
  const { sections: layout, ...data } = parse(vehicleSchema, req.body)
  const vehicle = await transact(async (tx) => {
    const v = await tx.vehicle.create({ data })
    await saveSections(tx, { vehicleId: v.id }, layout)
    return v
  })
  res.status(201).json(vehicle)
})
catalogAdmin.put('/vehicles/:id', async (req, res) => {
  const id = paramId(req)
  const { sections: layout, ...data } = parse(vehicleSchema, req.body)
  await transact(async (tx) => {
    const old = await tx.vehicle.findUnique({ where: { id }, include: { operator: true, _count: { select: { schedules: true } } } })
    const operator = await tx.operator.findUnique({ where: { id: data.operatorId } })
    if (!old || !operator) throw notFound('Vehicle or operator not found')
    if (old._count.schedules && old.operator.mode !== operator.mode) throw conflict('A vehicle with schedules cannot change type')
    await tx.vehicle.update({ where: { id }, data })
    await saveSections(tx, { vehicleId: id }, layout)
  })
  res.json({ ok: true })
})
catalogAdmin.delete('/vehicles/:id', async (req, res) => {
  await prisma.vehicle.delete({ where: { id: paramId(req) } })
  res.json({ ok: true })
})

const screenSchema = z.object({ venueId: idSchema, name: text(60), sections })
catalogAdmin.get('/screens', async (req, res) => {
  res.json(await prisma.screen.findMany({
    include: { venue: true, sections: { orderBy: { position: 'asc' } }, _count: { select: { schedules: true } } },
    orderBy: { id: 'asc' },
  }))
})
catalogAdmin.post('/screens', async (req, res) => {
  const { sections: layout, ...data } = parse(screenSchema, req.body)
  const screen = await transact(async (tx) => {
    const s = await tx.screen.create({ data })
    await saveSections(tx, { screenId: s.id }, layout)
    return s
  })
  res.status(201).json(screen)
})
catalogAdmin.put('/screens/:id', async (req, res) => {
  const id = paramId(req)
  const { sections: layout, ...data } = parse(screenSchema, req.body)
  await transact(async (tx) => {
    await tx.screen.update({ where: { id }, data })
    await saveSections(tx, { screenId: id }, layout)
  })
  res.json({ ok: true })
})
catalogAdmin.delete('/screens/:id', async (req, res) => {
  await prisma.screen.delete({ where: { id: paramId(req) } })
  res.json({ ok: true })
})

// ---------- Listings ----------
const listingSchema = z.object({
  type: z.enum(['BUS', 'TRAIN', 'MOVIE', 'CONCERT', 'EVENT']),
  title: text(120, 3),
  tagline: nullable(text(160)),
  description: text(4000, 10),
  imageUrl,
  featured: z.boolean().default(false),
  trending: z.boolean().default(false),
  genre: nullable(text(60)),
  language: nullable(text(40)),
  ageRating: nullable(text(20)),
  organizer: nullable(text(100)),
  durationMin: nullable(count(5000)),
  city: nullable(text(60)),
  venueId: nullable(idSchema),
  routeId: nullable(idSchema),
})

async function listingData(body, current) {
  const data = parse(listingSchema, body)
  if (current && current.type !== data.type && current._count.schedules) throw conflict('The category cannot change once schedules exist')
  const category = await prisma.category.findUnique({ where: { type: data.type } })
  if (!category) throw badRequest('Unknown category')
  if (data.type === 'BUS' || data.type === 'TRAIN') {
    const route = data.routeId && (await prisma.route.findUnique({ where: { id: data.routeId } }))
    if (!route || route.mode !== data.type) throw badRequest('Choose a matching route', { routeId: 'Choose a matching route' })
    data.venueId = null
  } else {
    data.routeId = null
    if (data.type === 'MOVIE') data.venueId = null // each showtime has its own cinema
    else if (!data.venueId) throw badRequest('Choose a venue', { venueId: 'Choose a venue' })
  }
  return { ...data, categoryId: category.id }
}

const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70) || 'listing'

catalogAdmin.get('/listings', async (req, res) => {
  const f = parse(
    z.object({
      q: blank(z.string().trim().max(100)),
      type: blank(z.enum(['BUS', 'TRAIN', 'MOVIE', 'CONCERT', 'EVENT'])),
      status: blank(z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED'])),
      ...pageSchema(100, 12),
    }),
    req.query,
  )
  const where = { ...(f.q && { title: { contains: f.q, mode: 'insensitive' } }), type: f.type, status: f.status }
  const [items, total] = await Promise.all([
    prisma.listing.findMany({ where, include: { category: true, _count: { select: { schedules: true } } }, orderBy: { id: 'desc' }, ...skipTake(f) }),
    prisma.listing.count({ where }),
  ])
  res.json(paginated(items, total, f))
})

catalogAdmin.get('/listings/:id', async (req, res) => {
  const listing = await prisma.listing.findUnique({
    where: { id: paramId(req) },
    include: {
      route: { include: { origin: true, destination: true } },
      venue: true,
      schedules: {
        orderBy: { startsAt: 'desc' },
        take: 200,
        include: {
          tiers: { orderBy: { position: 'asc' } },
          vehicle: { include: { operator: true } },
          screen: { include: { venue: true } },
          _count: { select: { bookings: { where: { status: 'CONFIRMED' } }, seats: true } },
        },
      },
    },
  })
  if (!listing) throw notFound('Listing not found')
  res.json(listing)
})

catalogAdmin.post('/listings', async (req, res) => {
  const data = await listingData(req.body)
  let slug = slugify(data.title)
  if (await prisma.listing.findUnique({ where: { slug } })) slug += `-${crypto.randomBytes(3).toString('hex')}`
  res.status(201).json(await prisma.listing.create({ data: { ...data, slug } }))
})

catalogAdmin.put('/listings/:id', async (req, res) => {
  const id = paramId(req)
  const current = await prisma.listing.findUnique({ where: { id }, include: { _count: { select: { schedules: true } } } })
  if (!current) throw notFound('Listing not found')
  const data = await listingData(req.body, current)
  if (current._count.schedules && data.routeId !== current.routeId) throw conflict('The route cannot change once schedules exist')
  res.json(await prisma.listing.update({ where: { id }, data }))
})

catalogAdmin.patch('/listings/:id/status', async (req, res) => {
  const id = paramId(req)
  const { status } = parse(z.object({ status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']) }), req.body)
  if (status === 'PUBLISHED' && !(await prisma.schedule.count({ where: { listingId: id, status: 'ACTIVE' } }))) {
    throw conflict('Add at least one schedule before publishing')
  }
  res.json(await prisma.listing.update({ where: { id }, data: { status } }))
})

catalogAdmin.delete('/listings/:id', async (req, res) => {
  const id = paramId(req)
  await transact(async (tx) => {
    if (await tx.booking.count({ where: { schedule: { listingId: id } } })) throw conflict('This listing has bookings. Archive it instead.')
    await tx.schedule.deleteMany({ where: { listingId: id } })
    await tx.listing.delete({ where: { id } })
  })
  res.json({ ok: true })
})

// ---------- Schedules ----------
const scheduleSchema = z
  .object({
    startsAt: z.coerce.date({ error: 'Choose a start time' }),
    endsAt: blank(z.coerce.date()),
    vehicleId: blank(idSchema),
    screenId: blank(idSchema),
    tiers: z
      .array(
        z.object({
          id: blank(idSchema),
          name: text(40),
          description: nullable(text(160)),
          price: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number({ error: 'Enter a price for every ticket type' }).int().min(0).max(1000000)),
          capacity: nullable(count(100000)),
        }),
      )
      .min(1, 'Add at least one price')
      .max(12),
  })
  .refine((s) => new Set(s.tiers.map((t) => t.name)).size === s.tiers.length, 'Ticket type names must be unique')

catalogAdmin.post('/listings/:id/schedules', async (req, res) => {
  const data = parse(scheduleSchema, req.body)
  if (data.startsAt <= new Date()) throw badRequest('Choose a start time in the future')
  data.tiers = data.tiers.map(({ id: _id, ...t }) => t)
  res.status(201).json(await createSchedule(paramId(req), data))
})
catalogAdmin.put('/schedules/:id', async (req, res) => {
  await updateSchedule(paramId(req), parse(scheduleSchema, req.body))
  res.json({ ok: true })
})
catalogAdmin.post('/schedules/:id/cancel', async (req, res) => {
  res.json({ cancelledBookings: await cancelSchedule(paramId(req)) })
})
catalogAdmin.delete('/schedules/:id', async (req, res) => {
  const id = paramId(req)
  if (await prisma.booking.count({ where: { scheduleId: id } })) throw conflict('This schedule has bookings. Cancel it instead.')
  await prisma.schedule.delete({ where: { id } })
  res.json({ ok: true })
})

// Block or unblock single seats (maintenance, crew, house seats).
catalogAdmin.get('/schedules/:id/seats', async (req, res) => {
  const seats = await prisma.scheduleSeat.findMany({ where: { scheduleId: paramId(req) }, include: { seat: { include: { section: true } } }, orderBy: { id: 'asc' } })
  res.json(seats.map((s) => ({ id: s.id, label: s.seat.label, section: s.seat.section.name, position: s.seat.section.position, state: s.state })))
})
catalogAdmin.post('/schedules/:id/seats/:seatId/toggle', async (req, res) => {
  const scheduleId = paramId(req)
  const id = paramId(req, 'seatId')
  const seat = await prisma.scheduleSeat.findFirst({ where: { id, scheduleId } })
  if (!seat) throw notFound('Seat not found')
  const next = seat.state === 'AVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE'
  const { count: changed } = await prisma.scheduleSeat.updateMany({
    where: { id, state: next === 'UNAVAILABLE' ? 'AVAILABLE' : 'UNAVAILABLE' },
    data: { state: next },
  })
  if (!changed) throw conflict('Held or booked seats cannot be blocked')
  res.json({ state: next })
})
