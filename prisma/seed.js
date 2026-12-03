// Replaces all data with a complete demo data set. Dates are relative to the moment it runs.
import bcrypt from 'bcryptjs'
import { randomCode } from '../src/lib/codes.js'
import { config } from '../src/lib/config.js'
import { dayStart, localDay } from '../src/lib/dates.js'
import { prisma, transact } from '../src/lib/prisma.js'
import { createScheduleIn, saveSections } from '../src/services/catalog.js'
import * as data from './seed-data.js'

if (config.isProd) {
  console.error('Refusing to seed: NODE_ENV is production.')
  process.exit(1)
}

// Seeded generator, so every run produces the same shape of data.
let state = 20261
const rand = () => {
  state = (state * 1664525 + 1013904223) % 4294967296
  return state / 4294967296
}
const int = (min, max) => min + Math.floor(rand() * (max - min + 1))
const pick = (list) => list[int(0, list.length - 1)]

const now = Date.now()
const DAY = 86400000
const at = (offset, time) => {
  const [h, m] = time.split(':').map(Number)
  return new Date(dayStart(localDay(new Date(now + offset * DAY))).getTime() + (h * 60 + m) * 60000)
}
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const image = (name) => `/uploads/seed/${name}.jpg`
const schedule = (listingId, input) => transact((tx) => createScheduleIn(tx, listingId, input))

const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)

console.log('Users and coupons')
const hash = (p) => bcrypt.hash(p, 12)
const [adminHash, userHash] = await Promise.all([hash('Admin@123'), hash('User@123')])
await prisma.user.create({ data: { name: 'Ticketly Admin', email: 'admin@ticketly.local', passwordHash: adminHash, role: 'ADMIN', city: 'Dhaka', createdAt: new Date(now - 90 * DAY) } })
const demo = await prisma.user.create({ data: { name: 'Demo Customer', email: 'user@ticketly.local', phone: '+8801700000000', passwordHash: userHash, city: 'Dhaka', createdAt: new Date(now - 70 * DAY) } })
const users = [demo]
for (const [i, name] of data.people.entries()) {
  users.push(await prisma.user.create({
    data: {
      name, email: `${slug(name).replace('-', '.')}@example.com`, phone: `+88017000001${String(i).padStart(2, '0')}`,
      passwordHash: userHash, city: pick(['Dhaka', 'Chattogram', 'Sylhet', 'Rajshahi']), createdAt: new Date(now - int(1, 60) * DAY - int(0, 80000) * 1000),
    },
  }))
}
for (const c of data.coupons(now)) await prisma.coupon.create({ data: c })

console.log('Catalogue')
const categories = {}
for (const c of data.categories) categories[c.type] = (await prisma.category.create({ data: c })).id
const stations = {}
for (const s of data.stations) stations[s.name] = (await prisma.station.create({ data: s })).id
const routes = []
for (const { from, to, stops, ...r } of data.routes) {
  routes.push(await prisma.route.create({
    data: {
      ...r, originId: stations[from], destinationId: stations[to],
      stops: { create: stops.map(([kind, name, offsetMin]) => ({ kind, name, offsetMin })) },
    },
  }))
}
const venues = {}
const screens = []
for (const { screens: names = [], ...v } of data.venues) {
  const venue = await prisma.venue.create({ data: v })
  venues[v.name] = venue
  for (const name of names) {
    const screen = await prisma.screen.create({ data: { venueId: venue.id, name } })
    await transact((tx) => saveSections(tx, { screenId: screen.id }, data.hall))
    screens.push(screen)
  }
}

const past = []
const upcoming = []
const keep = (list, s, listing) => list.push({ id: s.id, startsAt: s.startsAt, listing })

console.log('Bus and train schedules')
let plate = 1101
for (const t of data.transport) {
  const route = routes[t.route]
  const operator = await prisma.operator.upsert({ where: { name: t.operator }, update: {}, create: { name: t.operator, mode: route.mode, phone: '+880960000000' } })
  const listing = await prisma.listing.create({
    data: {
      type: route.mode, categoryId: categories[route.mode], routeId: route.id, slug: slug(t.title), title: t.title, tagline: t.tagline,
      description: `${t.tagline}. ${t.operator} runs this ${route.distanceKm} km journey with ${t.amenities.join(', ').toLowerCase()} on board. Choose your boarding point, pick your exact seat and travel with a digital ticket.`,
      imageUrl: image(t.image), organizer: t.operator, status: 'PUBLISHED', featured: Boolean(t.featured), trending: Boolean(t.trending), durationMin: route.durationMin,
    },
  })
  const tiers = Object.entries(t.price).map(([name, price]) => ({ name, price, capacity: null, description: null }))
  for (const time of t.times) {
    // Two vehicles alternate so a long trip never overlaps the next departure.
    const pair = []
    for (let n = 0; n < 2; n++) {
      const vehicle = await prisma.vehicle.create({ data: { operatorId: operator.id, name: t.vehicle, registrationNo: `${route.mode === 'BUS' ? 'DHK' : 'BR'}-${plate++}`, amenities: t.amenities } })
      await transact((tx) => saveSections(tx, { vehicleId: vehicle.id }, t.sections))
      pair.push(vehicle)
    }
    for (let d = -55; d <= 14; d += d < 0 ? 11 : 1) {
      const startsAt = at(d, time)
      const s = await schedule(listing.id, { startsAt, vehicleId: pair[Math.abs(d) % 2].id, tiers })
      keep(startsAt.getTime() < now ? past : upcoming, s, listing)
    }
  }
}

console.log('Movies')
const films = []
for (const m of data.movies) {
  films.push(await prisma.listing.create({
    data: {
      type: 'MOVIE', categoryId: categories.MOVIE, slug: slug(m.title), title: m.title, tagline: m.tagline, description: m.text, imageUrl: image(m.image),
      genre: m.genre, language: m.language, ageRating: m.ageRating, durationMin: m.durationMin, status: 'PUBLISHED', featured: Boolean(m.featured), trending: Boolean(m.trending),
    },
  }))
}
const filmTiers = [['Regular', 350], ['Premium', 500], ['Recliner', 800]].map(([name, price]) => ({ name, price, capacity: null, description: null }))
for (const d of [-50, -40, -30, -20, -10, -5, -2, 0, 1, 2, 3, 4, 5, 6]) {
  for (const [i, screen] of screens.entries()) {
    for (const [slot, time] of ['11:00', '14:30', '18:00', '21:30'].entries()) {
      const startsAt = at(d, time)
      const film = films[(i + slot + Math.abs(d)) % films.length]
      const s = await schedule(film.id, { startsAt, screenId: screen.id, tiers: filmTiers })
      keep(startsAt.getTime() < now ? past : upcoming, s, film)
    }
  }
}

console.log('Concerts and events')
for (const [type, list] of [['CONCERT', data.concerts], ['EVENT', data.events]]) {
  for (const e of list) {
    const listing = await prisma.listing.create({
      data: {
        type, categoryId: categories[type], venueId: venues[e.venue].id, city: venues[e.venue].city, slug: slug(e.title), title: e.title, tagline: e.tagline,
        description: `${e.tagline}. Join us at ${e.venue} for an unforgettable ${e.genre.toLowerCase()} experience presented by ${e.organizer}. Doors open one hour before the start. Bring your digital ticket; each QR code admits one person.`,
        imageUrl: image(e.image), genre: e.genre, organizer: e.organizer, durationMin: e.durationMin, status: 'PUBLISHED', featured: Boolean(e.featured), trending: Boolean(e.trending),
      },
    })
    const tiers = e.tiers.map(([name, price, capacity, description]) => ({ name, price, capacity, description }))
    for (const d of [-int(20, 50), ...e.days]) {
      const s = await schedule(listing.id, { startsAt: at(d, e.at), tiers })
      keep(d < 0 ? past : upcoming, s, listing)
    }
  }
}

console.log('Booking history')
const GENDERS = ['Male', 'Female']
async function book(user, slot, createdAt, outcome = 'CONFIRMED') {
  return transact(async (tx) => {
    const count = int(1, 4)
    const open = outcome === 'CONFIRMED'
    const tiers = await tx.priceTier.findMany({ where: { scheduleId: slot.id } })
    let items
    const seats = await tx.scheduleSeat.findMany({ where: { scheduleId: slot.id, state: 'AVAILABLE' }, include: { seat: { include: { section: true } }, tier: true }, orderBy: { id: 'asc' } })
    if (tiers[0].capacity === null) {
      if (seats.length < count) return null
      const start = int(0, seats.length - count)
      items = seats.slice(start, start + count).map((s) => ({ scheduleSeatId: s.id, tierId: s.tierId, seatLabel: s.seat.label, sectionName: s.seat.section.name, tierName: s.tier.name, unitPrice: s.tier.price }))
    } else {
      const tier = pick(tiers)
      items = Array.from({ length: count }, () => ({ tierId: tier.id, tierName: tier.name, unitPrice: tier.price }))
      if (open) await tx.priceTier.update({ where: { id: tier.id }, data: { taken: { increment: count } } })
    }
    const subtotal = items.reduce((n, i) => n + i.unitPrice, 0)
    const fee = Math.min(config.feeCap, Math.round(subtotal * config.feeRate))
    const stops = slot.listing.routeId ? await tx.routeStop.findMany({ where: { routeId: slot.listing.routeId }, orderBy: { offsetMin: 'asc' } }) : []
    const paidAt = new Date(createdAt.getTime() + int(60, 400) * 1000)
    const method = rand() < 0.6 ? 'DEMO_CARD' : 'DEMO_MOBILE'
    const paid = outcome !== 'EXPIRED'
    const cancelled = outcome === 'CANCELLED' || outcome === 'REFUNDED'
    const booking = await tx.booking.create({
      data: {
        reference: `TKL-${randomCode(8)}`, userId: user.id, scheduleId: slot.id, status: outcome, subtotal, fee, total: subtotal + fee,
        contactName: user.name, contactEmail: user.email, contactPhone: user.phone, createdAt,
        boardingStopId: stops.find((s) => s.kind === 'BOARDING')?.id, droppingStopId: stops.findLast((s) => s.kind === 'DROPPING')?.id,
        confirmedAt: paid ? paidAt : null, cancelledAt: cancelled ? new Date(Math.min(now, paidAt.getTime() + 3600000)) : null,
        cancelReason: cancelled ? 'Change of plans' : outcome === 'EXPIRED' ? 'Reservation time ran out' : null,
        items: {
          create: items.map((i, n) => ({ ...i, active: open, passengerName: n === 0 ? user.name : pick(data.people), passengerAge: int(18, 60), passengerGender: pick(GENDERS) })),
        },
        payments: {
          create: {
            txnRef: `DEMO-${randomCode(12)}`, idempotencyKey: `seed-${randomCode(20)}`, method, instrument: method === 'DEMO_CARD' ? 'card-success' : 'wallet-success',
            status: outcome === 'REFUNDED' ? 'REFUNDED' : paid ? 'SUCCESS' : 'FAILED', amount: subtotal + fee, createdAt, completedAt: paidAt,
            failureReason: paid ? null : 'The demo card was declined by the issuer',
          },
        },
      },
      include: { items: true, payments: true },
    })
    if (open && items[0].scheduleSeatId) {
      await tx.scheduleSeat.updateMany({ where: { id: { in: items.map((i) => i.scheduleSeatId) } }, data: { state: 'BOOKED', bookingId: booking.id } })
    }
    if (paid) {
      const used = open && slot.startsAt.getTime() < now && rand() < 0.85
      await tx.ticket.createMany({
        data: booking.items.map((i) => ({ bookingItemId: i.id, code: `TK${randomCode(10)}`, status: cancelled ? 'CANCELLED' : used ? 'USED' : 'VALID', usedAt: used ? slot.startsAt : null, createdAt: paidAt })),
      })
    }
    if (cancelled) {
      await tx.refund.create({
        data: {
          bookingId: booking.id, paymentId: booking.payments[0].id, amount: booking.total, percent: 100, createdAt: booking.cancelledAt,
          status: outcome === 'REFUNDED' ? 'PROCESSED' : 'PENDING', processedAt: outcome === 'REFUNDED' ? booking.cancelledAt : null,
        },
      })
    }
    return booking
  })
}

const before = (slot, maxDays) => {
  const latest = Math.min(now - 3600000, slot.startsAt.getTime() - 7200000)
  return new Date(latest - rand() * maxDays * DAY)
}
for (const slot of past) {
  const times = slot.listing.type === 'MOVIE' ? int(0, 2) : int(1, 4)
  for (let i = 0; i < times; i++) {
    const roll = rand()
    await book(pick(users.slice(1)), slot, before(slot, 10), roll < 0.86 ? 'CONFIRMED' : roll < 0.94 ? 'REFUNDED' : 'EXPIRED')
  }
}
for (const slot of upcoming) {
  const soon = slot.startsAt.getTime() - now < 5 * DAY
  const times = slot.listing.type === 'CONCERT' || slot.listing.type === 'EVENT' ? int(4, 8) : soon ? int(1, 4) : int(0, 2)
  for (let i = 0; i < times; i++) {
    const roll = rand()
    await book(pick(users.slice(1)), slot, before(slot, 24), roll < 0.92 ? 'CONFIRMED' : roll < 0.96 ? 'CANCELLED' : 'EXPIRED')
  }
}

console.log('Demo customer, reviews and notifications')
const upcomingOf = (type, min = 2) => upcoming.find((s) => s.listing.type === type && s.startsAt.getTime() > now + min * DAY)
const pastOf = (type) => past.findLast((s) => s.listing.type === type)
for (const type of ['BUS', 'CONCERT', 'MOVIE']) {
  const slot = upcomingOf(type)
  const b = await book(demo, slot, new Date(now - int(1, 4) * DAY))
  const link = `/dashboard/bookings/${b.reference}`
  for (const [kind, title, body] of [
    ['PAYMENT', 'Payment successful', `Demo payment ${b.payments[0].txnRef} of BDT ${b.total} was received.`],
    ['BOOKING', 'Booking confirmed', `${slot.listing.title} is confirmed.`],
    ['TICKET', 'Your tickets are ready', 'Your digital tickets are ready to view and download.'],
  ]) await prisma.notification.create({ data: { userId: demo.id, type: kind, title, body, link, createdAt: b.confirmedAt } })
}
for (const type of ['TRAIN', 'MOVIE', 'EVENT', 'BUS']) await book(demo, pastOf(type), before(pastOf(type), 4))
await book(demo, upcomingOf('EVENT', 4), new Date(now - 3 * DAY), 'REFUNDED')
await book(demo, upcomingOf('TRAIN', 3), new Date(now - 2 * DAY), 'CANCELLED')

const listings = await prisma.listing.findMany()
for (const [i, listing] of listings.entries()) {
  for (let n = 0; n < 3; n++) {
    const [rating, comment] = data.reviewTexts[(i + n * 3) % data.reviewTexts.length]
    await prisma.review.create({ data: { userId: users[1 + ((i + n * 5) % (users.length - 1))].id, listingId: listing.id, rating, comment, featured: n === 0 && i % 3 === 0, createdAt: new Date(now - int(1, 50) * DAY) } })
  }
}
// A few blocked seats so the "unavailable" state is visible on every seat map.
await prisma.$executeRaw`
  UPDATE "ScheduleSeat" s SET state = 'UNAVAILABLE' FROM "Seat" x, "Schedule" c
  WHERE x.id = s."seatId" AND c.id = s."scheduleId" AND c."startsAt" > (now() AT TIME ZONE 'UTC') AND s.state = 'AVAILABLE' AND x.row = 0 AND x.col = 0`

const counts = await Promise.all([prisma.listing.count(), prisma.schedule.count(), prisma.scheduleSeat.count(), prisma.booking.count(), prisma.ticket.count()])
console.log(`Done: ${counts[0]} listings, ${counts[1]} schedules, ${counts[2]} seats, ${counts[3]} bookings, ${counts[4]} tickets`)
console.log('Admin: admin@ticketly.local / Admin@123\nUser:  user@ticketly.local / User@123')
await prisma.$disconnect()
