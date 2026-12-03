import { badRequest, conflict, notFound } from '../lib/http.js'
import { addMinutes } from '../lib/dates.js'
import { transact } from '../lib/prisma.js'

export const SEATED = new Set(['BUS', 'TRAIN', 'MOVIE'])

// 0 -> A, 25 -> Z, 26 -> AA
const rowLetter = (n) => (n < 26 ? '' : rowLetter(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26))
const seatsFor = ({ rows, cols }, firstRow) => {
  const seats = []
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) seats.push({ row, col, label: `${rowLetter(firstRow + row)}${col + 1}` })
  }
  return seats
}

// Saves the sections (coaches, decks, blocks) of a vehicle or screen without disturbing sold schedules.
export async function saveSections(tx, owner, sections) {
  const names = sections.map((s) => s.name.toLowerCase())
  if (new Set(names).size !== names.length) throw badRequest('Section names must be unique')
  const existing = await tx.section.findMany({ where: owner, include: { seats: { include: { _count: { select: { scheduleSeats: true } } } } } })
  const keep = new Set(sections.map((s) => s.id).filter(Boolean))

  for (const old of existing) {
    if (keep.has(old.id)) continue
    if (old.seats.some((s) => s._count.scheduleSeats)) throw conflict(`${old.name} is used by a schedule and cannot be removed`)
    await tx.section.delete({ where: { id: old.id } })
  }
  // Train coaches each start at row A. Cinema blocks and bus decks share one run of row letters.
  const vehicle = owner.vehicleId && (await tx.vehicle.findUnique({ where: { id: owner.vehicleId }, include: { operator: true } }))
  const restart = vehicle?.operator.mode === 'TRAIN'
  let nextRow = 0
  for (const [position, { id, ...data }] of sections.entries()) {
    const seats = seatsFor(data, restart ? 0 : nextRow)
    nextRow += data.rows
    if (!id) {
      await tx.section.create({ data: { ...owner, ...data, position, seats: { create: seats } } })
      continue
    }
    const old = existing.find((s) => s.id === id)
    if (!old) throw badRequest('Unknown section')
    const inUse = old.seats.some((s) => s._count.scheduleSeats)
    const reshaped = old.rows !== data.rows || old.cols !== data.cols || old.seatClass !== data.seatClass
    if (inUse && reshaped) throw conflict(`${old.name} already has schedules, so its size and class cannot change`)
    await tx.section.update({ where: { id }, data: { ...data, position } })
    if (!inUse) {
      await tx.seat.deleteMany({ where: { sectionId: id } })
      await tx.seat.createMany({ data: seats.map((s) => ({ ...s, sectionId: id })) })
    }
  }
}

export async function refreshFromPrice(tx, listingId) {
  const min = await tx.priceTier.aggregate({
    where: { schedule: { listingId, status: 'ACTIVE', startsAt: { gt: new Date() } } },
    _min: { price: true },
  })
  if (min._min.price !== null) await tx.listing.update({ where: { id: listingId }, data: { fromPrice: min._min.price } })
}

async function assertNoOverlap(tx, owner, startsAt, endsAt, ignoreId) {
  const clash = await tx.schedule.findFirst({
    where: { ...owner, status: 'ACTIVE', startsAt: { lt: endsAt }, endsAt: { gt: startsAt }, ...(ignoreId && { id: { not: ignoreId } }) },
    include: { listing: { select: { title: true } } },
  })
  if (clash) throw conflict(`That ${owner.vehicleId ? 'vehicle' : 'screen'} is already assigned to "${clash.listing.title}" at that time`)
}

const timing = (listing, data) => {
  const endsAt = data.endsAt || addMinutes(data.startsAt, listing.route?.durationMin || listing.durationMin || 180)
  if (endsAt <= data.startsAt) throw badRequest('The end time must be after the start time')
  return endsAt
}

export async function createScheduleIn(tx, listingId, data) {
  const listing = await tx.listing.findUnique({ where: { id: listingId }, include: { route: true } })
  if (!listing) throw notFound('Listing not found')
  const endsAt = timing(listing, data)
  const transport = listing.type === 'BUS' || listing.type === 'TRAIN'
  const owner = transport ? { vehicleId: data.vehicleId } : listing.type === 'MOVIE' ? { screenId: data.screenId } : null

  if (!owner) {
    if (data.tiers.some((t) => !t.capacity)) throw badRequest('Every ticket type needs a capacity')
    const schedule = await tx.schedule.create({
      data: { listingId, startsAt: data.startsAt, endsAt, tiers: { create: data.tiers.map((t, position) => ({ ...t, position })) } },
    })
    await refreshFromPrice(tx, listingId)
    return schedule
  }

  const ownerId = owner.vehicleId || owner.screenId
  if (!ownerId) throw badRequest(transport ? 'Choose a vehicle' : 'Choose a screen')
  // Serialises schedule creation per vehicle/screen so the overlap check cannot race.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${transport ? 2 : 3}::int, ${ownerId}::int)`
  if (transport) {
    const vehicle = await tx.vehicle.findUnique({ where: { id: ownerId }, include: { operator: true } })
    if (!vehicle || vehicle.operator.mode !== listing.type) throw badRequest('Choose a vehicle of the matching type')
  }
  await assertNoOverlap(tx, owner, data.startsAt, endsAt)
  const sections = await tx.section.findMany({ where: owner, include: { seats: true }, orderBy: { position: 'asc' } })
  if (!sections.length) throw badRequest('Configure a seat layout first')
  const classes = [...new Set(sections.map((s) => s.seatClass))]
  const prices = new Map(data.tiers.map((t) => [t.name, t]))
  const missing = classes.filter((c) => !prices.has(c))
  if (missing.length) throw badRequest(`Set a price for ${missing.join(', ')}`)

  const schedule = await tx.schedule.create({
    data: {
      listingId, startsAt: data.startsAt, endsAt, ...owner,
      tiers: { create: classes.map((name, position) => ({ name, position, price: prices.get(name).price, description: prices.get(name).description })) },
    },
    include: { tiers: true },
  })
  const tierId = new Map(schedule.tiers.map((t) => [t.name, t.id]))
  await tx.scheduleSeat.createMany({
    data: sections.flatMap((s) => s.seats.map((seat) => ({ scheduleId: schedule.id, seatId: seat.id, tierId: tierId.get(s.seatClass) }))),
  })
  await refreshFromPrice(tx, listingId)
  return schedule
}

export const createSchedule = (listingId, data) => transact((tx) => createScheduleIn(tx, listingId, data))

// Prices may change at any time because bookings keep their own copy of the price paid.
export function updateSchedule(id, data) {
  return transact(async (tx) => {
    const schedule = await tx.schedule.findUnique({ where: { id }, include: { tiers: true, listing: { include: { route: true } } } })
    if (!schedule) throw notFound('Schedule not found')
    if (schedule.status !== 'ACTIVE') throw conflict('A cancelled schedule cannot be edited')
    const endsAt = timing(schedule.listing, data)
    const owner = schedule.vehicleId ? { vehicleId: schedule.vehicleId } : schedule.screenId ? { screenId: schedule.screenId } : null
    if (owner) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${owner.vehicleId ? 2 : 3}::int, ${owner.vehicleId || owner.screenId}::int)`
      await assertNoOverlap(tx, owner, data.startsAt, endsAt, id)
    }
    await tx.$queryRaw`SELECT id FROM "PriceTier" WHERE "scheduleId" = ${id} ORDER BY id FOR UPDATE`
    const current = await tx.priceTier.findMany({ where: { scheduleId: id } })
    const seen = new Set()
    for (const [position, tier] of data.tiers.entries()) {
      const old = current.find((t) => (tier.id ? t.id === tier.id : t.name === tier.name))
      if (!old) {
        if (owner) throw badRequest('Seat classes come from the seat layout and cannot be added here')
        if (!tier.capacity) throw badRequest('Every ticket type needs a capacity')
        await tx.priceTier.create({ data: { scheduleId: id, position, name: tier.name, description: tier.description, price: tier.price, capacity: tier.capacity } })
        continue
      }
      seen.add(old.id)
      const capacity = owner ? null : tier.capacity || old.capacity
      if (capacity !== null && capacity < old.taken) throw conflict(`${old.name} already has ${old.taken} tickets sold or held`)
      await tx.priceTier.update({
        where: { id: old.id },
        data: { price: tier.price, capacity, position, description: tier.description ?? old.description, ...(!owner && { name: tier.name }) },
      })
    }
    for (const old of current) {
      if (seen.has(old.id) || owner) continue
      if (await tx.bookingItem.count({ where: { tierId: old.id } })) throw conflict(`${old.name} has bookings and cannot be removed`)
      await tx.priceTier.delete({ where: { id: old.id } })
    }
    await tx.schedule.update({ where: { id }, data: { startsAt: data.startsAt, endsAt } })
    await refreshFromPrice(tx, schedule.listingId)
  })
}
