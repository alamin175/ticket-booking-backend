import { config } from '../lib/config.js'
import { randomCode } from '../lib/codes.js'
import { addMinutes, formatDateTime, hoursUntil } from '../lib/dates.js'
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/http.js'
import { prisma, transact } from '../lib/prisma.js'
import { emailUser, notify } from './notify.js'

// Lock order used everywhere: user (advisory) -> booking -> coupon -> seats/tiers.

export const bookingInclude = {
  items: { orderBy: { id: 'asc' }, include: { ticket: true } },
  payments: { orderBy: { id: 'desc' } },
  refund: true,
  coupon: { select: { code: true, description: true } },
  boardingStop: true,
  droppingStop: true,
  schedule: {
    include: {
      listing: {
        include: {
          venue: true,
          route: { include: { origin: true, destination: true, stops: { orderBy: { offsetMin: 'asc' } } } },
        },
      },
      vehicle: { include: { operator: true } },
      screen: { include: { venue: true } },
    },
  },
}

const feeFor = (amount) => Math.min(config.feeCap, Math.round(amount * config.feeRate))
const lockUser = (tx, userId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(1, ${userId}::int)`

async function lockBooking(tx, where) {
  const found = await tx.booking.findUnique({ where, select: { id: true } })
  if (!found) throw notFound('Booking not found')
  await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${found.id} FOR UPDATE`
  return tx.booking.findUnique({ where: { id: found.id }, include: bookingInclude })
}

async function lockOwned(tx, reference, userId) {
  const booking = await lockBooking(tx, { reference })
  if (booking.userId !== userId) throw notFound('Booking not found')
  return booking
}

function assertOpen(booking) {
  if (booking.status !== 'PENDING') throw conflict(`This booking is already ${booking.status.toLowerCase()}`)
  if (booking.expiresAt <= new Date()) throw conflict('Your reservation has expired. Please choose your seats again.')
}

async function releaseInventory(tx, bookingId) {
  const items = await tx.bookingItem.findMany({ where: { bookingId, active: true } })
  const perTier = new Map()
  for (const item of items) {
    if (!item.scheduleSeatId) perTier.set(item.tierId, (perTier.get(item.tierId) || 0) + 1)
  }
  for (const [id, count] of [...perTier].sort((a, b) => a[0] - b[0])) {
    await tx.priceTier.update({ where: { id }, data: { taken: { decrement: count } } })
  }
  await tx.bookingItem.updateMany({ where: { bookingId }, data: { active: false } })
  await tx.$queryRaw`SELECT id FROM "ScheduleSeat" WHERE "bookingId" = ${bookingId} ORDER BY id FOR UPDATE`
  await tx.scheduleSeat.updateMany({ where: { bookingId }, data: { state: 'AVAILABLE', bookingId: null } })
  await tx.ticket.updateMany({ where: { item: { bookingId }, status: 'VALID' }, data: { status: 'CANCELLED' } })
}

// Unpaid bookings give their coupon use back; paid bookings keep it consumed.
async function releaseCoupon(tx, booking) {
  const redemption = await tx.couponRedemption.findUnique({ where: { bookingId: booking.id } })
  if (!redemption) return
  await tx.couponRedemption.delete({ where: { id: redemption.id } })
  await tx.coupon.update({ where: { id: redemption.couponId }, data: { usedCount: { decrement: 1 } } })
}

async function closeUnpaid(tx, booking, status, reason) {
  await releaseCoupon(tx, booking)
  await releaseInventory(tx, booking.id)
  await tx.payment.updateMany({
    where: { bookingId: booking.id, status: 'PENDING' },
    data: { status: 'FAILED', failureReason: reason, completedAt: new Date() },
  })
  await tx.booking.update({
    where: { id: booking.id },
    data: { status, cancelReason: reason, cancelledAt: status === 'CANCELLED' ? new Date() : null },
  })
}

// Safe to call from several processes at once: every booking is locked and rechecked.
export async function expireStale(where = {}) {
  const stale = await prisma.booking.findMany({
    where: { ...where, status: 'PENDING', expiresAt: { lte: new Date() } },
    select: { id: true },
    take: 200,
  })
  for (const { id } of stale) {
    await transact(async (tx) => {
      const booking = await lockBooking(tx, { id })
      if (booking.status !== 'PENDING' || booking.expiresAt > new Date()) return
      await closeUnpaid(tx, booking, 'EXPIRED', 'Reservation time ran out')
    })
  }
  return stale.length
}

export async function createBooking(user, { scheduleId, seatIds = [], tiers = [] }) {
  const gaCount = tiers.reduce((n, t) => n + t.quantity, 0)
  if (new Set(seatIds).size !== seatIds.length) throw badRequest('A seat was selected twice')
  if (new Set(tiers.map((t) => t.tierId)).size !== tiers.length) throw badRequest('A ticket type was selected twice')
  if (Boolean(seatIds.length) === Boolean(gaCount)) throw badRequest('Choose at least one seat or ticket')
  if (seatIds.length + gaCount > config.maxTickets) throw badRequest(`You can book up to ${config.maxTickets} tickets at once`)

  await expireStale({ scheduleId })

  // A new selection replaces the user's own unpaid hold on the same schedule.
  const previous = await prisma.booking.findMany({
    where: { userId: user.id, scheduleId, status: 'PENDING', payments: { none: { status: 'PENDING' } } },
    select: { id: true },
  })
  for (const { id } of previous) {
    await transact(async (tx) => {
      const old = await lockBooking(tx, { id })
      if (old.status === 'PENDING' && !old.payments.some((p) => p.status === 'PENDING')) {
        await closeUnpaid(tx, old, 'CANCELLED', 'Replaced by a new selection')
      }
    })
  }

  return transact(async (tx) => {
    await lockUser(tx, user.id)
    const openHolds = await tx.booking.count({ where: { userId: user.id, status: 'PENDING' } })
    if (openHolds >= 5) throw conflict('You have several unpaid bookings. Complete or cancel one first.')

    // FOR SHARE stops an admin cancelling the departure while a seat is being held.
    await tx.$queryRaw`SELECT id FROM "Schedule" WHERE id = ${scheduleId} FOR SHARE`
    const schedule = await tx.schedule.findUnique({ where: { id: scheduleId }, include: { listing: true, tiers: true } })
    if (!schedule || schedule.listing.status !== 'PUBLISHED') throw notFound('This schedule is not available')
    if (schedule.status !== 'ACTIVE') throw conflict('This schedule was cancelled')
    if (schedule.startsAt <= new Date()) throw conflict('Booking for this schedule has closed')

    const items = []
    const tierById = new Map(schedule.tiers.map((t) => [t.id, t]))

    if (seatIds.length) {
      // Row locks make concurrent requests for the same seat wait here, then see the new state.
      const locked = await tx.$queryRaw`
        SELECT id FROM "ScheduleSeat"
        WHERE "scheduleId" = ${scheduleId} AND id = ANY(${seatIds}::int[]) ORDER BY id FOR UPDATE`
      if (locked.length !== seatIds.length) throw badRequest('One of the selected seats does not exist')
      const seats = await tx.scheduleSeat.findMany({
        where: { id: { in: seatIds } },
        include: { seat: { include: { section: true } } },
        orderBy: { id: 'asc' },
      })
      const taken = seats.filter((s) => s.state !== 'AVAILABLE')
      if (taken.length) {
        throw conflict(`Seat ${taken.map((s) => s.seat.label).join(', ')} was just taken. Please pick another.`, {
          unavailable: taken.map((s) => s.id),
        })
      }
      for (const s of seats) {
        const tier = tierById.get(s.tierId)
        items.push({
          tierId: tier.id,
          scheduleSeatId: s.id,
          seatLabel: s.seat.label,
          sectionName: s.seat.section.name,
          tierName: tier.name,
          unitPrice: tier.price,
        })
      }
    } else {
      for (const { tierId, quantity } of [...tiers].sort((a, b) => a.tierId - b.tierId)) {
        if (!quantity) continue
        const tier = tierById.get(tierId)
        if (!tier || tier.capacity === null) throw badRequest('That ticket type does not exist')
        const updated = await tx.$executeRaw`
          UPDATE "PriceTier" SET taken = taken + ${quantity}::int
          WHERE id = ${tierId} AND capacity - taken >= ${quantity}::int`
        if (updated !== 1) throw conflict(`Not enough ${tier.name} tickets left`)
        for (let i = 0; i < quantity; i++) items.push({ tierId, tierName: tier.name, unitPrice: tier.price })
      }
    }

    const subtotal = items.reduce((n, i) => n + i.unitPrice, 0)
    const fee = feeFor(subtotal)
    const booking = await tx.booking.create({
      data: {
        reference: `TKL-${randomCode(8)}`,
        userId: user.id,
        scheduleId,
        subtotal,
        fee,
        total: subtotal + fee,
        contactName: user.name,
        contactEmail: user.email,
        contactPhone: user.phone,
        expiresAt: addMinutes(new Date(), config.holdMinutes),
        items: { create: items },
      },
    })
    if (seatIds.length) {
      await tx.scheduleSeat.updateMany({ where: { id: { in: seatIds } }, data: { state: 'HELD', bookingId: booking.id } })
    }
    return tx.booking.findUnique({ where: { id: booking.id }, include: bookingInclude })
  })
}

export function saveDetails(user, reference, data) {
  return transact(async (tx) => {
    const booking = await lockOwned(tx, reference, user.id)
    assertOpen(booking)
    const { route } = booking.schedule.listing
    const ids = new Set(booking.items.map((i) => i.id))
    if (data.passengers.length !== ids.size || !data.passengers.every((p) => ids.delete(p.itemId))) {
      throw badRequest('Enter details for every passenger')
    }
    const stop = (id, kind) => {
      const options = route ? route.stops.filter((s) => s.kind === kind) : []
      if (!options.length) return null
      const match = options.find((s) => s.id === id)
      if (!match) throw badRequest(`Choose a ${kind === 'BOARDING' ? 'boarding' : 'dropping'} point`)
      return match.id
    }
    const boardingStopId = stop(data.boardingStopId, 'BOARDING')
    const droppingStopId = stop(data.droppingStopId, 'DROPPING')
    for (const p of data.passengers) {
      await tx.bookingItem.update({
        where: { id: p.itemId },
        data: { passengerName: p.name, passengerAge: p.age ?? null, passengerGender: p.gender ?? null },
      })
    }
    return tx.booking.update({
      where: { id: booking.id },
      data: {
        contactName: data.contactName,
        contactEmail: data.contactEmail,
        contactPhone: data.contactPhone,
        boardingStopId,
        droppingStopId,
      },
      include: bookingInclude,
    })
  })
}

const assertNoPendingPayment = (booking) => {
  if (booking.payments.some((p) => p.status === 'PENDING')) throw conflict('A payment is already in progress for this booking')
}

export function applyCoupon(user, reference, code) {
  return transact(async (tx) => {
    await lockUser(tx, user.id)
    const booking = await lockOwned(tx, reference, user.id)
    assertOpen(booking)
    assertNoPendingPayment(booking)
    if (booking.couponId) throw conflict('A coupon is already applied to this booking')
    await tx.$queryRaw`SELECT id FROM "Coupon" WHERE code = ${code} FOR UPDATE`
    const coupon = await tx.coupon.findUnique({ where: { code } })
    if (!coupon || !coupon.isActive) throw badRequest('This coupon code is not valid')
    if (coupon.expiresAt && coupon.expiresAt <= new Date()) throw badRequest('This coupon has expired')
    if (booking.subtotal < coupon.minPurchase) throw badRequest(`Spend at least BDT ${coupon.minPurchase} to use this coupon`)
    if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) throw badRequest('This coupon has been fully redeemed')
    const mine = await tx.couponRedemption.count({ where: { couponId: coupon.id, userId: user.id } })
    if (mine >= coupon.perUserLimit) throw badRequest('You have already used this coupon')

    let discount = coupon.type === 'PERCENTAGE' ? Math.floor((booking.subtotal * coupon.value) / 100) : coupon.value
    if (coupon.maxDiscount !== null) discount = Math.min(discount, coupon.maxDiscount)
    discount = Math.min(discount, booking.subtotal)
    const fee = feeFor(booking.subtotal - discount)

    await tx.coupon.update({ where: { id: coupon.id }, data: { usedCount: { increment: 1 } } })
    await tx.couponRedemption.create({ data: { couponId: coupon.id, userId: user.id, bookingId: booking.id } })
    return tx.booking.update({
      where: { id: booking.id },
      data: { couponId: coupon.id, discount, fee, total: booking.subtotal - discount + fee },
      include: bookingInclude,
    })
  })
}

export function removeCoupon(user, reference) {
  return transact(async (tx) => {
    const booking = await lockOwned(tx, reference, user.id)
    assertOpen(booking)
    assertNoPendingPayment(booking)
    await releaseCoupon(tx, booking)
    const fee = feeFor(booking.subtotal)
    return tx.booking.update({
      where: { id: booking.id },
      data: { couponId: null, discount: 0, fee, total: booking.subtotal + fee },
      include: bookingInclude,
    })
  })
}

// ---------- Simulated payments ----------

// Outcomes live on the server: the browser only ever names a demo instrument.
export const INSTRUMENTS = {
  'card-success': { method: 'DEMO_CARD', label: 'Demo card ending 4242' },
  'card-declined': { method: 'DEMO_CARD', label: 'Demo card ending 0002', fail: 'The demo card was declined by the issuer' },
  'card-insufficient': { method: 'DEMO_CARD', label: 'Demo card ending 9995', fail: 'The demo card has insufficient funds' },
  'wallet-success': { method: 'DEMO_MOBILE', label: 'Demo wallet 01700-000001' },
  'wallet-failed': { method: 'DEMO_MOBILE', label: 'Demo wallet 01700-000002', fail: 'The demo wallet request timed out' },
  'pay-later': { method: 'PAY_LATER', label: 'Pay later' },
}

const payLaterDeadline = (startsAt) =>
  new Date(Math.min(Date.now() + config.payLaterHours * 3600000, startsAt.getTime() - 6 * 3600000))

const payLaterAllowed = (booking) =>
  hoursUntil(booking.schedule.startsAt) >= 24 &&
  booking.schedule.listing.type !== 'MOVIE' &&
  !booking.payments.some((p) => p.method === 'PAY_LATER')

export async function startPayment(user, reference, { instrument, idempotencyKey }) {
  const spec = Object.hasOwn(INSTRUMENTS, instrument) ? INSTRUMENTS[instrument] : null
  if (!spec) throw badRequest('Choose a payment method')
  return transact(async (tx) => {
    const booking = await lockOwned(tx, reference, user.id)
    const existing = await tx.payment.findUnique({ where: { idempotencyKey } })
    if (existing) {
      if (existing.bookingId !== booking.id) throw conflict('Payment request conflict, please try again')
      return existing
    }
    assertOpen(booking)
    if (!booking.contactPhone || booking.items.some((i) => !i.passengerName)) {
      throw badRequest('Complete the passenger details before paying')
    }

    const later = spec.method === 'PAY_LATER'
    if (later && !payLaterAllowed(booking)) throw badRequest('Pay later is not available for this booking')
    await tx.payment.updateMany({
      where: { bookingId: booking.id, status: 'PENDING', method: { not: 'PAY_LATER' } },
      data: { status: 'FAILED', failureReason: 'Replaced by a newer attempt', completedAt: new Date() },
    })
    const payment = await tx.payment.create({
      data: {
        bookingId: booking.id,
        txnRef: `DEMO-${randomCode(12)}`,
        idempotencyKey,
        method: spec.method,
        instrument,
        amount: booking.total,
      },
    })
    if (later) {
      const deadline = payLaterDeadline(booking.schedule.startsAt)
      await tx.booking.update({ where: { id: booking.id }, data: { expiresAt: deadline } })
      await notify(tx, user.id, 'BOOKING', 'Seats reserved, payment due',
        `Pay for ${booking.reference} before ${formatDateTime(deadline)} to keep your tickets.`, `/checkout/${booking.reference}`)
    }
    return payment
  })
}

async function finalise(tx, booking, payment) {
  const now = new Date()
  await tx.payment.updateMany({
    where: { bookingId: booking.id, status: 'PENDING', id: { not: payment.id } },
    data: { status: 'FAILED', failureReason: 'Paid with another method', completedAt: now },
  })
  await tx.payment.update({ where: { id: payment.id }, data: { status: 'SUCCESS', completedAt: now } })
  await tx.booking.update({ where: { id: booking.id }, data: { status: 'CONFIRMED', confirmedAt: now, expiresAt: null } })
  await tx.scheduleSeat.updateMany({ where: { bookingId: booking.id }, data: { state: 'BOOKED' } })
  await tx.ticket.createMany({ data: booking.items.map((i) => ({ bookingItemId: i.id, code: `TK${randomCode(10)}` })) })
  const link = `/dashboard/bookings/${booking.reference}`
  const count = booking.items.length
  await notify(tx, booking.userId, 'PAYMENT', 'Payment successful', `Demo payment ${payment.txnRef} of BDT ${payment.amount} was received.`, link)
  await notify(tx, booking.userId, 'BOOKING', 'Booking confirmed', `${booking.schedule.listing.title} on ${formatDateTime(booking.schedule.startsAt)} is confirmed.`, link)
  await notify(tx, booking.userId, 'TICKET', count > 1 ? 'Your tickets are ready' : 'Your ticket is ready', `${count} digital ticket${count > 1 ? 's are' : ' is'} ready to view and download.`, link)
}

export async function confirmPayment(user, txnRef) {
  const ref = await prisma.payment.findUnique({ where: { txnRef }, include: { booking: { select: { id: true, userId: true } } } })
  if (!ref || ref.booking.userId !== user.id) throw notFound('Payment not found')

  const result = await transact(async (tx) => {
    const booking = await lockBooking(tx, { id: ref.booking.id })
    const payment = booking.payments.find((p) => p.txnRef === txnRef)
    if (payment.status !== 'PENDING') return { payment } // idempotent
    if (payment.method === 'PAY_LATER') throw badRequest('Choose a card or wallet to complete this payment')

    let failure = INSTRUMENTS[payment.instrument].fail
    if (booking.status !== 'PENDING' || booking.expiresAt <= new Date()) failure = 'The reservation expired before payment completed'
    else if (payment.amount !== booking.total) failure = 'The amount due changed, please try again'
    if (failure) {
      const data = { status: 'FAILED', failureReason: failure, completedAt: new Date() }
      return { payment: await tx.payment.update({ where: { id: payment.id }, data }) }
    }
    await finalise(tx, booking, payment)
    return { booking, payment: await tx.payment.findUnique({ where: { id: payment.id } }) }
  })
  if (result.booking) {
    const { listing, startsAt } = result.booking.schedule
    emailUser(user.id, `Booking confirmed: ${result.booking.reference}`,
      `${listing.title} on ${formatDateTime(startsAt)} is confirmed.\nView your tickets: ${config.clientUrl}/dashboard/bookings/${result.booking.reference}`)
  }
  return result.payment
}

// ---------- Cancellation and refunds ----------

export function refundPercent(startsAt) {
  const hours = hoursUntil(startsAt)
  return hours >= 48 ? 100 : hours >= 24 ? 75 : hours >= 6 ? 50 : 0
}

async function cancelLocked(tx, booking, { reason, percent }) {
  const link = `/dashboard/bookings/${booking.reference}`
  if (booking.status === 'PENDING') {
    await closeUnpaid(tx, booking, 'CANCELLED', reason)
  } else {
    const payment = booking.payments.find((p) => p.status === 'SUCCESS')
    const amount = payment ? Math.floor((payment.amount * percent) / 100) : 0
    await releaseInventory(tx, booking.id)
    await tx.booking.update({ where: { id: booking.id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason } })
    if (amount > 0) {
      await tx.refund.create({ data: { bookingId: booking.id, paymentId: payment.id, amount, percent } })
      await notify(tx, booking.userId, 'REFUND', 'Refund requested', `A refund of BDT ${amount} (${percent}%) is being reviewed.`, link)
    }
  }
  await notify(tx, booking.userId, 'CANCELLED', 'Booking cancelled', `${booking.reference} for ${booking.schedule.listing.title} was cancelled.`, link)
}

const assertCancellable = (booking) => {
  if (!['PENDING', 'CONFIRMED'].includes(booking.status)) throw conflict(`This booking is already ${booking.status.toLowerCase()}`)
  if (booking.items.some((i) => i.ticket?.status === 'USED')) throw conflict('A ticket on this booking has already been used')
}

export function cancelByUser(user, reference, reason) {
  return transact(async (tx) => {
    const booking = await lockOwned(tx, reference, user.id)
    assertCancellable(booking)
    if (booking.status === 'CONFIRMED' && booking.schedule.startsAt <= new Date()) throw conflict('This booking can no longer be cancelled')
    await cancelLocked(tx, booking, { reason: reason || 'Cancelled by customer', percent: refundPercent(booking.schedule.startsAt) })
    return tx.booking.findUnique({ where: { id: booking.id }, include: bookingInclude })
  })
}

export function cancelByAdmin(id, reason) {
  return transact(async (tx) => {
    const booking = await lockBooking(tx, { id })
    assertCancellable(booking)
    await cancelLocked(tx, booking, { reason: reason || 'Cancelled by Ticketly', percent: 100 })
  })
}

// Records an over-the-counter payment for a pending booking.
export function confirmByAdmin(id) {
  return transact(async (tx) => {
    const booking = await lockBooking(tx, { id })
    assertOpen(booking)
    if (booking.items.some((i) => !i.passengerName)) throw conflict('Passenger details are incomplete')
    const payment =
      booking.payments.find((p) => p.status === 'PENDING' && p.method === 'PAY_LATER' && p.amount === booking.total) ||
      (await tx.payment.create({
        data: {
          bookingId: id,
          txnRef: `DEMO-${randomCode(12)}`,
          idempotencyKey: `counter-${randomCode(20)}`,
          method: 'PAY_LATER',
          instrument: 'counter',
          amount: booking.total,
        },
      }))
    await finalise(tx, booking, payment)
  })
}

export function settleRefund(refundId, approve, note) {
  return transact(async (tx) => {
    const ref = await tx.refund.findUnique({ where: { id: refundId } })
    if (!ref) throw notFound('Refund not found')
    const booking = await lockBooking(tx, { id: ref.bookingId })
    if (booking.refund.status !== 'PENDING') throw conflict('This refund has already been settled')
    await tx.refund.update({ where: { id: refundId }, data: { status: approve ? 'PROCESSED' : 'REJECTED', note, processedAt: new Date() } })
    if (approve) {
      await tx.payment.update({ where: { id: ref.paymentId }, data: { status: 'REFUNDED' } })
      await tx.booking.update({ where: { id: booking.id }, data: { status: 'REFUNDED' } })
    }
    const body = approve
      ? `BDT ${ref.amount} was returned for ${booking.reference} (demo transaction).`
      : `The refund for ${booking.reference} was declined.${note ? ` ${note}` : ''}`
    await notify(tx, booking.userId, 'REFUND', approve ? 'Refund processed' : 'Refund declined', body, `/dashboard/bookings/${booking.reference}`)
  })
}

export async function cancelSchedule(id) {
  const { count } = await prisma.schedule.updateMany({ where: { id, status: 'ACTIVE' }, data: { status: 'CANCELLED' } })
  if (!count) throw conflict('This schedule does not exist or is already cancelled')
  const open = await prisma.booking.findMany({ where: { scheduleId: id, status: { in: ['PENDING', 'CONFIRMED'] } }, select: { id: true } })
  let cancelled = 0
  for (const b of open) {
    try {
      await cancelByAdmin(b.id, 'The schedule was cancelled by the organiser')
      cancelled++
    } catch (err) {
      if (!(err instanceof HttpError)) throw err // already closed or already used
    }
  }
  return cancelled
}

export async function getOwned(user, reference) {
  let booking = await prisma.booking.findUnique({ where: { reference }, include: bookingInclude })
  if (!booking) throw notFound('Booking not found')
  if (booking.userId !== user.id && user.role !== 'ADMIN') throw forbidden('This booking belongs to another account')
  if (booking.status === 'PENDING' && booking.expiresAt <= new Date()) {
    await expireStale({ id: booking.id })
    booking = await prisma.booking.findUnique({ where: { reference }, include: bookingInclude })
  }
  return booking
}

export const presentBooking = (b) => ({
  ...b,
  payLaterAvailable: b.status === 'PENDING' && payLaterAllowed(b),
  refundPercent: b.status === 'CONFIRMED' ? refundPercent(b.schedule.startsAt) : null,
  payments: b.payments.map(({ idempotencyKey: _key, ...p }) => ({ ...p, instrumentLabel: INSTRUMENTS[p.instrument]?.label || 'Counter payment' })),
})
