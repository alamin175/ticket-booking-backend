import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import bcrypt from 'bcryptjs'
import request from 'supertest'

if (!/test/.test(new URL(process.env.DATABASE_URL).pathname)) throw new Error('Run the tests with "npm test"')

const { createApp, uploadsDir } = await import('../src/app.js')
const { prisma } = await import('../src/lib/prisma.js')
const { ticketToken, sha256 } = await import('../src/lib/codes.js')
const { expireStale } = await import('../src/services/booking.js')
const { sendReminders } = await import('../src/services/jobs.js')

const server = createApp().listen(0)
const agent = () => request.agent(server)
const anon = () => request(server)
const DAY = 86400000
const ok = (res, status = 200) => {
  assert.equal(res.status, status, `${res.req.method} ${res.req.path} -> ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`)
  return res.body
}

let admin, alice, bob
const ids = {}
let keyCounter = 0

async function login(email, password = 'Passw0rd1') {
  const a = agent()
  ok(await a.post('/api/auth/login').send({ email, password }))
  return a
}

const seatMap = async (id) => ok(await anon().get(`/api/schedules/${id}`))
const freeSeats = async (id, n) => (await seatMap(id)).sections.flatMap((s) => s.seats).filter((s) => s.state === 'AVAILABLE').slice(0, n).map((s) => s.id)
const hold = async (who, scheduleId, n = 1) => ok(await who.post('/api/bookings').send({ scheduleId, seatIds: await freeSeats(scheduleId, n) }), 201)
const details = (b) => ({
  contactName: 'Alice Tester', contactEmail: 'alice@test.local', contactPhone: '+8801700000000',
  boardingStopId: ids.boarding, droppingStopId: ids.dropping,
  passengers: b.items.map((i) => ({ itemId: i.id, name: 'Passenger One', age: 30, gender: 'Female' })),
})
const fill = async (who, b) => ok(await who.put(`/api/bookings/${b.reference}/details`).send(details(b)))
const start = (who, b, instrument = 'card-success', idempotencyKey = `test-key-${++keyCounter}`) =>
  who.post(`/api/bookings/${b.reference}/payments`).send({ instrument, idempotencyKey })
async function pay(who, b, instrument = 'card-success') {
  const payment = ok(await start(who, b, instrument), 201)
  return ok(await who.post(`/api/payments/${payment.txnRef}/confirm`))
}
async function confirmed(who, scheduleId, n = 1) {
  const b = await hold(who, scheduleId, n)
  await fill(who, b)
  assert.equal((await pay(who, b)).status, 'SUCCESS')
  return ok(await who.get(`/api/bookings/${b.reference}`))
}

before(async () => {
  const tables = await prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`)
  const passwordHash = await bcrypt.hash('Passw0rd1', 4)
  for (const [name, role] of [['admin', 'ADMIN'], ['alice', 'USER'], ['bob', 'USER']]) {
    await prisma.user.create({ data: { name: `${name} tester`, email: `${name}@test.local`, passwordHash, role } })
  }
  for (const [type, slug] of [['BUS', 'bus'], ['TRAIN', 'train'], ['MOVIE', 'movies'], ['CONCERT', 'concerts'], ['EVENT', 'events']]) {
    await prisma.category.create({ data: { type, slug, name: slug, description: slug } })
  }
  admin = await login('admin@test.local')
  alice = await login('alice@test.local')
  bob = await login('bob@test.local')
})

after(async () => {
  await prisma.$disconnect()
  server.close()
})

describe('authentication', () => {
  test('registers, signs in and signs out', async () => {
    const a = agent()
    const body = ok(await a.post('/api/auth/register').send({ name: 'New User', email: 'New@Test.local', password: 'Secret123' }), 201)
    assert.equal(body.user.email, 'new@test.local')
    assert.equal(body.user.role, 'USER')
    assert.equal(body.user.passwordHash, undefined)
    assert.ok(ok(await a.get('/api/auth/me')).user)
    ok(await a.post('/api/auth/logout'))
    assert.equal(ok(await a.get('/api/auth/me')).user, null)
  })
  test('stores a bcrypt hash and sets an HttpOnly cookie', async () => {
    const u = await prisma.user.findUnique({ where: { email: 'new@test.local' } })
    assert.match(u.passwordHash, /^\$2[aby]\$/)
    const res = await anon().post('/api/auth/login').send({ email: 'new@test.local', password: 'Secret123' })
    assert.match(res.headers['set-cookie'][0], /HttpOnly; SameSite=Lax/)
  })
  test('rejects duplicates, weak passwords and wrong credentials', async () => {
    const base = { name: 'Dup User', email: 'new@test.local', password: 'Secret123' }
    ok(await anon().post('/api/auth/register').send(base), 409)
    ok(await anon().post('/api/auth/register').send({ ...base, email: 'x@test.local', password: 'short' }), 400)
    ok(await anon().post('/api/auth/login').send({ email: 'new@test.local', password: 'nope' }), 401)
  })
  test('ignores a role sent at registration or profile update', async () => {
    const a = agent()
    ok(await a.post('/api/auth/register').send({ name: 'Sneaky', email: 'sneaky@test.local', password: 'Secret123', role: 'ADMIN' }), 201)
    ok(await a.patch('/api/auth/profile').send({ name: 'Sneaky Two', role: 'ADMIN' }))
    assert.equal((await prisma.user.findUnique({ where: { email: 'sneaky@test.local' } })).role, 'USER')
  })
  test('a partial profile update leaves other fields alone', async () => {
    const a = await login('new@test.local', 'Secret123')
    ok(await a.patch('/api/auth/profile').send({ phone: '+8801711111111', city: 'Dhaka' }))
    const { user } = ok(await a.patch('/api/auth/profile').send({ emailUpdates: false }))
    assert.deepEqual([user.phone, user.city, user.emailUpdates, user.eventReminders], ['+8801711111111', 'Dhaka', false, true])
  })
  test('changing the password revokes other sessions', async () => {
    const a = await login('new@test.local', 'Secret123')
    const other = await login('new@test.local', 'Secret123')
    ok(await a.post('/api/auth/change-password').send({ currentPassword: 'wrong', newPassword: 'Changed123' }), 400)
    ok(await a.post('/api/auth/change-password').send({ currentPassword: 'Secret123', newPassword: 'Changed123' }))
    assert.ok(ok(await a.get('/api/auth/me')).user)
    assert.equal(ok(await other.get('/api/auth/me')).user, null)
  })
  test('password reset tokens are hashed, single use and expire', async () => {
    const known = ok(await anon().post('/api/auth/forgot-password').send({ email: 'new@test.local' }))
    const unknown = ok(await anon().post('/api/auth/forgot-password').send({ email: 'ghost@test.local' }))
    assert.deepEqual(known, unknown)
    const user = await prisma.user.findUnique({ where: { email: 'new@test.local' } })
    assert.equal(await prisma.passwordResetToken.count({ where: { userId: user.id } }), 1)
    const make = (token, ms) => prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ms) } })
    await make('expired-token-expired-token', -1000)
    ok(await anon().post('/api/auth/reset-password').send({ token: 'expired-token-expired-token', password: 'Reset1234' }), 400)
    await make('valid-token-valid-token-1', 60000)
    ok(await anon().post('/api/auth/reset-password').send({ token: 'valid-token-valid-token-1', password: 'Reset1234' }))
    ok(await anon().post('/api/auth/reset-password').send({ token: 'valid-token-valid-token-1', password: 'Again1234' }), 400)
    await login('new@test.local', 'Reset1234')
  })
  test('rejects forged sessions and cross-site writes', async () => {
    const res = await anon().get('/api/bookings').set('Cookie', 'ticketly_session=forged.token.value')
    ok(res, 401)
    ok(await alice.post('/api/auth/logout').set('Origin', 'http://evil.example'), 403)
  })
  test('rate limits repeated failed logins', async () => {
    process.env.TEST_RATE_LIMIT = 'on'
    let last
    for (let i = 0; i < 12; i++) last = await anon().post('/api/auth/login').send({ email: 'ghost@test.local', password: 'x' })
    delete process.env.TEST_RATE_LIMIT
    ok(last, 429)
  })
})

describe('authorization', () => {
  for (const url of ['/overview', '/bookings', '/users', '/coupons', '/reports/revenue', '/listings', '/payments', '/messages']) {
    test(`admin${url} is closed to visitors and customers`, async () => {
      ok(await anon().get(`/api/admin${url}`), 401)
      ok(await alice.get(`/api/admin${url}`), 403)
    })
  }
  test('customer endpoints need a session', async () => {
    ok(await anon().get('/api/dashboard'), 401)
    ok(await anon().post('/api/bookings').send({}), 401)
  })
})

describe('admin catalogue', () => {
  const create = async (url, body) => ok(await admin.post(`/api/admin${url}`).send(body), 201)
  test('builds stations, route, operator, vehicle and venue', async () => {
    const a = await create('/stations', { name: 'Alpha', city: 'Dhaka', mode: 'BUS' })
    const b = await create('/stations', { name: 'Beta', city: 'Sylhet', mode: 'BUS' })
    const route = { mode: 'BUS', originId: a.id, destinationId: b.id, distanceKm: 200, durationMin: 300, stops: [{ kind: 'BOARDING', name: 'Gate 1', offsetMin: 0 }, { kind: 'DROPPING', name: 'Gate 9', offsetMin: 300 }] }
    ids.route = (await create('/routes', route)).id
    ok(await admin.post('/api/admin/routes').send(route), 409)
    ok(await admin.post('/api/admin/routes').send({ ...route, destinationId: a.id }), 400)
    const stops = await prisma.routeStop.findMany({ where: { routeId: ids.route } })
    ids.boarding = stops.find((s) => s.kind === 'BOARDING').id
    ids.dropping = stops.find((s) => s.kind === 'DROPPING').id
    const op = await create('/operators', { name: 'Test Lines', mode: 'BUS' })
    ids.vehicle = (await create('/vehicles', { operatorId: op.id, name: 'Coach', registrationNo: 'T-1', sections: [{ name: 'Deck', seatClass: 'Economy', rows: 10, cols: 4, aisles: [2] }] })).id
    assert.equal(await prisma.seat.count({ where: { section: { vehicleId: ids.vehicle } } }), 40)
    const venue = await create('/venues', { name: 'Cinema', type: 'CINEMA', city: 'Dhaka', address: 'Road 1' })
    ids.venue = (await create('/venues', { name: 'Arena', type: 'CONCERT_HALL', city: 'Dhaka', address: 'Road 2' })).id
    ids.screen = (await create('/screens', { venueId: venue.id, name: 'Screen 1', sections: [{ name: 'Front', seatClass: 'Regular', rows: 2, cols: 6 }, { name: 'Back', seatClass: 'Recliner', rows: 1, cols: 4 }] })).id
  })
  test('row letters continue across cinema sections so every label is unique', async () => {
    const labels = (await prisma.seat.findMany({ where: { section: { screenId: ids.screen } } })).map((s) => s.label)
    assert.equal(new Set(labels).size, labels.length)
    assert.ok(labels.includes('A1') && labels.includes('C1'))
  })
  test('seat layout can be resized before it is used', async () => {
    const vehicle = ok(await admin.get('/api/admin/vehicles'))[0]
    const body = { operatorId: vehicle.operatorId, name: 'Coach', registrationNo: 'T-1', sections: [{ ...vehicle.sections[0], rows: 12 }] }
    ok(await admin.put(`/api/admin/vehicles/${ids.vehicle}`).send(body))
    assert.equal(await prisma.seat.count({ where: { section: { vehicleId: ids.vehicle } } }), 48)
  })
  test('creates, edits, schedules and publishes a listing', async () => {
    const base = { type: 'BUS', title: 'Alpha to Beta', description: 'A comfortable test journey', routeId: ids.route }
    ids.bus = (await create('/listings', base)).id
    ok(await admin.patch(`/api/admin/listings/${ids.bus}/status`).send({ status: 'PUBLISHED' }), 409)
    ok(await admin.put(`/api/admin/listings/${ids.bus}`).send({ ...base, tagline: 'Edited' }))
    const at = (days) => new Date(Date.now() + days * DAY).toISOString()
    const tiers = [{ name: 'Economy', price: 1000 }]
    ids.s1 = (await create(`/listings/${ids.bus}/schedules`, { startsAt: at(5), vehicleId: ids.vehicle, tiers })).id
    ids.s2 = (await create(`/listings/${ids.bus}/schedules`, { startsAt: at(6), vehicleId: ids.vehicle, tiers })).id
    ids.s3 = (await create(`/listings/${ids.bus}/schedules`, { startsAt: at(7), vehicleId: ids.vehicle, tiers })).id
    ok(await admin.post(`/api/admin/listings/${ids.bus}/schedules`).send({ startsAt: at(5.1), vehicleId: ids.vehicle, tiers }), 409)
    ok(await admin.post(`/api/admin/listings/${ids.bus}/schedules`).send({ startsAt: at(-1), vehicleId: ids.vehicle, tiers }), 400)
    ok(await admin.post(`/api/admin/listings/${ids.bus}/schedules`).send({ startsAt: at(8), vehicleId: ids.vehicle, tiers: [{ name: 'Economy', price: '' }] }), 400)
    ok(await admin.patch(`/api/admin/listings/${ids.bus}/status`).send({ status: 'PUBLISHED' }))
  })
  test('layouts with schedules cannot be reshaped', async () => {
    const vehicle = ok(await admin.get('/api/admin/vehicles'))[0]
    ok(await admin.put(`/api/admin/vehicles/${ids.vehicle}`).send({ operatorId: vehicle.operatorId, name: 'Coach', registrationNo: 'T-1', sections: [{ ...vehicle.sections[0], rows: 3 }] }), 409)
  })
  test('creates a movie showtime and a ticketed concert', async () => {
    const movie = await create('/listings', { type: 'MOVIE', title: 'Test Film', description: 'A film used in tests', durationMin: 120 })
    ids.movieSchedule = (await create(`/listings/${movie.id}/schedules`, { startsAt: new Date(Date.now() + 2 * DAY), screenId: ids.screen, tiers: [{ name: 'Regular', price: 300 }, { name: 'Recliner', price: 700 }] })).id
    const concert = await create('/listings', { type: 'CONCERT', title: 'Test Concert', description: 'A concert used in tests', venueId: ids.venue })
    const s = await create(`/listings/${concert.id}/schedules`, { startsAt: new Date(Date.now() + 9 * DAY), tiers: [{ name: 'VIP', price: 5000, capacity: 5 }, { name: 'General', price: 500, capacity: 100 }] })
    ids.concertSchedule = s.id
    ids.concert = concert.id
    ids.vip = (await prisma.priceTier.findFirst({ where: { scheduleId: s.id, name: 'VIP' } })).id
    ids.general = (await prisma.priceTier.findFirst({ where: { scheduleId: s.id, name: 'General' } })).id
    for (const id of [movie.id, concert.id]) ok(await admin.patch(`/api/admin/listings/${id}/status`).send({ status: 'PUBLISHED' }))
  })
  test('uploads real images and rejects disguised or oversized files', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    const { url } = ok(await admin.post('/api/admin/uploads').attach('image', png, 'a.png'), 201)
    const file = path.join(uploadsDir, path.basename(url))
    assert.ok(fs.existsSync(file))
    ok(await anon().get(url))
    fs.rmSync(file)
    ok(await admin.post('/api/admin/uploads').attach('image', Buffer.from('<script>alert(1)</script>'), { filename: 'a.png', contentType: 'image/png' }), 400)
    ok(await admin.post('/api/admin/uploads').attach('image', Buffer.alloc(6 * 1024 * 1024), 'big.png'), 400)
    ok(await alice.post('/api/admin/uploads').attach('image', png, 'a.png'), 403)
  })
  test('in-use records cannot be deleted', async () => {
    ok(await admin.delete(`/api/admin/vehicles/${ids.vehicle}`), 409)
    ok(await admin.delete(`/api/admin/routes/${ids.route}`), 409)
  })
})

describe('search and discovery', () => {
  const search = async (q) => ok(await anon().get('/api/listings').query(q))
  test('filters by text, category, city, route, price and date', async () => {
    assert.equal((await search({ q: 'alpha' })).total, 1)
    assert.equal((await search({ q: 'nothing-here' })).total, 0)
    assert.equal((await search({ category: 'movies' })).items[0].title, 'Test Film')
    assert.equal((await search({ city: 'Sylhet' })).total, 1)
    assert.equal((await search({ from: 'Dhaka', to: 'Sylhet' })).total, 1)
    assert.equal((await search({ minPrice: 4000 })).items[0].title, 'Test Concert')
    assert.equal((await search({ maxPrice: 350 })).items[0].title, 'Test Film')
    const day = new Date(Date.now() + 9 * DAY + 6 * 3600000).toISOString().slice(0, 10)
    assert.equal((await search({ date: day })).items[0].title, 'Test Concert')
  })
  test('sorts and paginates', async () => {
    const asc = (await search({ sort: 'price-asc' })).items.map((i) => i.fromPrice)
    assert.deepEqual(asc, [...asc].sort((a, b) => a - b))
    const page = await search({ sort: 'date', pageSize: 1, page: 2 })
    assert.deepEqual([page.items.length, page.total, page.pages], [1, 3, 3])
    assert.equal(page.items[0].title, 'Alpha to Beta')
  })
  test('treats SQL metacharacters as plain text', async () => {
    assert.equal((await search({ q: "' OR 1=1; DROP TABLE \"User\"; --" })).total, 0)
    assert.ok(await prisma.user.count())
  })
  test('invalid input is a 400 or 404, never a 500', async () => {
    ok(await anon().get('/api/listings?date=2026-99-99'), 400)
    ok(await anon().get('/api/schedules/99999999999'), 400)
    ok(await anon().get('/api/listings/missing'), 404)
    ok(await anon().post('/api/auth/login').set('Content-Type', 'application/json').send('{bad'), 400)
  })
  test('drafts and archived listings are hidden', async () => {
    const slug = (await prisma.listing.findUnique({ where: { id: ids.concert } })).slug
    ok(await anon().get(`/api/listings/${slug}`))
    ok(await admin.patch(`/api/admin/listings/${ids.concert}/status`).send({ status: 'ARCHIVED' }))
    ok(await anon().get(`/api/listings/${slug}`), 404)
    ok(await admin.patch(`/api/admin/listings/${ids.concert}/status`).send({ status: 'PUBLISHED' }))
  })
  test('home page data loads', async () => {
    const home = ok(await anon().get('/api/home'))
    assert.equal(home.categories.length, 5)
    assert.equal(home.stats.listings, 3)
  })
})

describe('seat reservation and double booking', () => {
  test('holding seats reserves them for everyone else', async () => {
    const b = await hold(alice, ids.s1, 2)
    assert.equal(b.status, 'PENDING')
    assert.equal(b.subtotal, 2000)
    const seatIds = b.items.map((i) => i.scheduleSeatId)
    const res = await bob.post('/api/bookings').send({ scheduleId: ids.s1, seatIds })
    assert.deepEqual(ok(res, 409).details.unavailable.sort(), seatIds.sort())
  })
  test('25 simultaneous requests for one seat produce exactly one booking', async () => {
    const racers = []
    const passwordHash = await bcrypt.hash('Passw0rd1', 4)
    for (let i = 0; i < 25; i++) {
      await prisma.user.create({ data: { name: `Racer ${i}`, email: `racer${i}@test.local`, passwordHash } })
      racers.push(await login(`racer${i}@test.local`))
    }
    ids.racers = racers
    const [seatId] = await freeSeats(ids.s1, 1)
    const results = await Promise.all(racers.map((r) => r.post('/api/bookings').send({ scheduleId: ids.s1, seatIds: [seatId] })))
    const codes = results.map((r) => r.status)
    assert.equal(codes.filter((c) => c === 201).length, 1, codes.join())
    assert.equal(codes.filter((c) => c === 409).length, 24, codes.join())
    assert.equal(await prisma.bookingItem.count({ where: { scheduleSeatId: seatId, active: true } }), 1)
  })
  test('overlapping multi-seat requests never deadlock or split a seat', async () => {
    const seats = await freeSeats(ids.s3, 6)
    const results = await Promise.all(ids.racers.slice(0, 12).map((r, i) => {
      const chosen = [seats[i % 6], seats[(i + 1) % 6], seats[(i + 2) % 6]]
      return r.post('/api/bookings').send({ scheduleId: ids.s3, seatIds: i % 2 ? chosen : chosen.reverse() })
    }))
    assert.ok(results.every((r) => [201, 409].includes(r.status)), results.map((r) => r.status).join())
    const dup = await prisma.$queryRaw`SELECT "scheduleSeatId" FROM "BookingItem" WHERE active AND "scheduleSeatId" IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1`
    assert.equal(dup.length, 0)
  })
  test('general admission cannot be oversold under load', async () => {
    const results = await Promise.all(ids.racers.map((r) => r.post('/api/bookings').send({ scheduleId: ids.concertSchedule, tiers: [{ tierId: ids.vip, quantity: 1 }] })))
    assert.equal(results.filter((r) => r.status === 201).length, 5)
    assert.equal((await prisma.priceTier.findUnique({ where: { id: ids.vip } })).taken, 5)
  })
  test('the database itself refuses a second active item for a seat', async () => {
    const item = await prisma.bookingItem.findFirst({ where: { active: true, scheduleSeatId: { not: null } } })
    const { id: _id, ...copy } = item
    await assert.rejects(prisma.bookingItem.create({ data: copy }), { code: 'P2002' })
  })
  test('choosing again replaces the earlier hold', async () => {
    const first = await hold(bob, ids.s2, 2)
    const second = await hold(bob, ids.s2, 1)
    assert.equal(ok(await bob.get(`/api/bookings/${first.reference}`)).status, 'CANCELLED')
    assert.equal(second.status, 'PENDING')
    ok(await bob.post(`/api/bookings/${second.reference}/cancel`).send({}))
  })
  test('rejects bad selections', async () => {
    const post = (b) => alice.post('/api/bookings').send(b)
    const [other] = await freeSeats(ids.s2, 1)
    ok(await post({ scheduleId: ids.s1, seatIds: [other] }), 400)
    ok(await post({ scheduleId: ids.s1, seatIds: [] }), 400)
    ok(await post({ scheduleId: ids.s1, seatIds: [other, other] }), 400)
    ok(await post({ scheduleId: ids.s2, seatIds: await freeSeats(ids.s2, 9) }), 400)
    ok(await post({ scheduleId: ids.concertSchedule, tiers: [{ tierId: ids.general, quantity: -1 }] }), 400)
    ok(await post({ scheduleId: ids.s1, tiers: [{ tierId: ids.general, quantity: 1 }] }), 400)
  })
  test('expired holds are released and cannot be paid', async () => {
    const b = await hold(bob, ids.s2, 1)
    await fill(bob, b)
    const payment = ok(await start(bob, b), 201)
    await prisma.booking.update({ where: { id: b.id }, data: { expiresAt: new Date(Date.now() - 1000) } })
    assert.equal(ok(await bob.post(`/api/payments/${payment.txnRef}/confirm`)).status, 'FAILED')
    await expireStale()
    assert.equal(ok(await bob.get(`/api/bookings/${b.reference}`)).status, 'EXPIRED')
    assert.equal((await prisma.scheduleSeat.findUnique({ where: { id: b.items[0].scheduleSeatId } })).state, 'AVAILABLE')
  })
  test('blocked seats cannot be booked', async () => {
    const [id] = await freeSeats(ids.s2, 1)
    ok(await admin.post(`/api/admin/schedules/${ids.s2}/seats/${id}/toggle`))
    ok(await bob.post('/api/bookings').send({ scheduleId: ids.s2, seatIds: [id] }), 409)
    ok(await admin.post(`/api/admin/schedules/${ids.s2}/seats/${id}/toggle`))
  })
})

describe('coupons', () => {
  const add = async (c) => ok(await admin.post('/api/admin/coupons').send({ type: 'PERCENTAGE', value: 10, ...c }), 201)
  const apply = (who, b, code) => who.post(`/api/bookings/${b.reference}/coupon`).send({ code })
  test('admin creates and validates coupons', async () => {
    await add({ code: 'ten', maxDiscount: 150 })
    await add({ code: 'FLAT', type: 'FIXED', value: 99999 })
    await add({ code: 'OLD', expiresAt: new Date(Date.now() - DAY) })
    await add({ code: 'OFF', isActive: false })
    await add({ code: 'BIG', minPurchase: 50000 })
    await add({ code: 'ONCE', usageLimit: 1 })
    ok(await admin.post('/api/admin/coupons').send({ code: 'TEN', type: 'FIXED', value: 1 }), 409)
    ok(await admin.post('/api/admin/coupons').send({ code: 'OVER', type: 'PERCENTAGE', value: 101 }), 400)
  })
  test('applies caps, and rejects expired, inactive and minimum spend', async () => {
    const b = await hold(bob, ids.s2, 2)
    for (const code of ['OLD', 'OFF', 'BIG', 'NOPE']) ok(await apply(bob, b, code), 400)
    const d = ok(await apply(bob, b, 'ten'))
    assert.deepEqual([d.discount, d.fee, d.total], [150, 37, 1887])
    ok(await apply(bob, b, 'FLAT'), 409)
    const cleared = ok(await bob.delete(`/api/bookings/${b.reference}/coupon`))
    assert.deepEqual([cleared.discount, cleared.total], [0, 2040])
    const free = ok(await apply(bob, b, 'FLAT'))
    assert.deepEqual([free.discount, free.total], [2000, 0])
    ok(await bob.post(`/api/bookings/${b.reference}/cancel`).send({}))
    assert.equal((await prisma.coupon.findUnique({ where: { code: 'FLAT' } })).usedCount, 0)
  })
  test('a single-use coupon survives a race between customers', async () => {
    const held = await Promise.all(ids.racers.slice(13, 18).map(async (r) => [r, await hold(r, ids.s2, 1).catch(() => null)]))
    const entrants = held.filter(([, b]) => b)
    const results = await Promise.all(entrants.map(([r, b]) => apply(r, b, 'ONCE')))
    assert.equal(results.filter((r) => r.status === 200).length, 1)
    for (const [r, b] of entrants) await r.post(`/api/bookings/${b.reference}/cancel`).send({})
  })
  test('per-user limit holds after a paid booking', async () => {
    const b = await hold(bob, ids.s2, 1)
    ok(await apply(bob, b, 'TEN'))
    await fill(bob, b)
    assert.equal((await pay(bob, b)).status, 'SUCCESS')
    const again = await hold(bob, ids.s2, 1)
    ok(await apply(bob, again, 'TEN'), 400)
    ok(await bob.post(`/api/bookings/${again.reference}/cancel`).send({}))
  })
})

describe('payment, tickets and verification', () => {
  let booking
  test('payment needs passenger details and a known instrument', async () => {
    booking = await hold(alice, ids.s2, 2)
    ok(await start(alice, booking), 400)
    const bad = details(booking)
    ok(await alice.put(`/api/bookings/${booking.reference}/details`).send({ ...bad, boardingStopId: ids.dropping }), 400)
    ok(await alice.put(`/api/bookings/${booking.reference}/details`).send({ ...bad, passengers: bad.passengers.slice(1) }), 400)
    await fill(alice, booking)
    ok(await start(alice, booking, 'constructor'), 400)
  })
  test('declined payments leave the hold in place for a retry', async () => {
    for (const i of ['card-declined', 'card-insufficient', 'wallet-failed']) assert.equal((await pay(alice, booking, i)).status, 'FAILED')
    assert.equal(ok(await alice.get(`/api/bookings/${booking.reference}`)).status, 'PENDING')
  })
  test('the same idempotency key never creates two payments', async () => {
    const [a, b] = await Promise.all([start(alice, booking, 'card-success', 'same-key-123'), start(alice, booking, 'card-success', 'same-key-123')])
    assert.equal(a.body.txnRef, b.body.txnRef)
  })
  test('concurrent confirmations settle once and issue one ticket per passenger', async () => {
    const payment = ok(await start(alice, booking), 201)
    const results = await Promise.all(Array.from({ length: 5 }, () => alice.post(`/api/payments/${payment.txnRef}/confirm`)))
    assert.ok(results.every((r) => r.status === 200 && r.body.status === 'SUCCESS'))
    booking = ok(await alice.get(`/api/bookings/${booking.reference}`))
    assert.equal(booking.status, 'CONFIRMED')
    assert.equal(await prisma.ticket.count({ where: { item: { bookingId: booking.id } } }), 2)
    assert.equal(await prisma.payment.count({ where: { bookingId: booking.id, status: 'SUCCESS' } }), 1)
    assert.match(booking.items[0].ticket.qr, /^data:image\/png/)
    assert.equal(booking.payments[0].idempotencyKey, undefined)
  })
  test('confirmed bookings cannot be paid or edited again', async () => {
    ok(await start(alice, booking), 409)
    ok(await alice.put(`/api/bookings/${booking.reference}/details`).send(details(booking)), 409)
  })
  test('notifications are stored', async () => {
    const n = ok(await alice.get('/api/notifications'))
    for (const type of ['PAYMENT', 'BOOKING', 'TICKET']) assert.ok(n.items.some((i) => i.type === type))
    ok(await alice.post('/api/notifications/read-all'))
    assert.equal(ok(await alice.get('/api/notifications')).unread, 0)
  })
  test('other customers cannot see, pay or cancel the booking', async () => {
    const url = `/api/bookings/${booking.reference}`
    ok(await bob.get(url), 403)
    ok(await bob.get(`${url}/ticket.pdf`), 403)
    ok(await bob.post(`${url}/cancel`).send({}), 404)
    ok(await bob.post(`/api/payments/${booking.payments[0].txnRef}/confirm`), 404)
  })
  test('generates a PDF ticket', async () => {
    const res = await alice.get(`/api/bookings/${booking.reference}/ticket.pdf`).buffer().parse((r, cb) => {
      const chunks = []
      r.on('data', (c) => chunks.push(c)).on('end', () => cb(null, Buffer.concat(chunks)))
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.subarray(0, 5).toString(), '%PDF-')
  })
  test('price changes do not rewrite history', async () => {
    const s = await prisma.schedule.findUnique({ where: { id: ids.s2 }, include: { tiers: true } })
    ok(await admin.put(`/api/admin/schedules/${ids.s2}`).send({ startsAt: s.startsAt, tiers: [{ id: s.tiers[0].id, name: 'Economy', price: 1700 }] }))
    assert.equal(ok(await alice.get(`/api/bookings/${booking.reference}`)).items[0].unitPrice, 1000)
    ok(await admin.put(`/api/admin/schedules/${ids.s2}`).send({ startsAt: s.startsAt, tiers: [{ id: s.tiers[0].id, name: 'Economy', price: 1000 }] }))
  })
  const verify = async (code, checkIn = false) => ok(await admin.post('/api/admin/tickets/verify').send({ code, checkIn })).result
  test('verification rejects forged codes', async () => {
    const { code } = booking.items[0].ticket
    assert.equal(await verify(`TICKETLY.${code}.${'A'.repeat(32)}`), 'INVALID')
    assert.equal(await verify('TKNOTREAL'), 'INVALID')
    ok(await alice.post('/api/admin/tickets/verify').send({ code }), 403)
  })
  test('a ticket can be checked in exactly once, even by simultaneous scanners', async () => {
    const token = ticketToken(booking.items[0].ticket.code)
    assert.equal(await verify(token), 'VALID')
    const results = await Promise.all(Array.from({ length: 8 }, () => verify(token, true)))
    assert.equal(results.filter((r) => r === 'CHECKED_IN').length, 1)
    assert.equal(results.filter((r) => r === 'USED').length, 7)
    assert.equal(await verify(booking.items[0].ticket.code.toLowerCase()), 'USED')
  })
  test('bookings with a used ticket cannot be cancelled', async () => {
    ok(await alice.post(`/api/bookings/${booking.reference}/cancel`).send({}), 409)
  })
  test('pay later keeps the seats and can be settled', async () => {
    const b = await hold(bob, ids.s3, 1)
    await fill(bob, b)
    const p = ok(await start(bob, b, 'pay-later'), 201)
    assert.equal(p.status, 'PENDING')
    ok(await bob.post(`/api/payments/${p.txnRef}/confirm`), 400)
    const later = ok(await bob.get(`/api/bookings/${b.reference}`))
    assert.ok(new Date(later.expiresAt) - Date.now() > 3600000)
    ok(await start(bob, b, 'pay-later'), 400)
    assert.equal((await pay(bob, b)).status, 'SUCCESS')
    assert.equal(await prisma.payment.count({ where: { bookingId: b.id, status: 'PENDING' } }), 0)
  })
  test('pay later is not offered for movies', async () => {
    const b = await hold(bob, ids.movieSchedule, 1)
    assert.equal(b.payLaterAvailable, false)
    await fill(bob, b)
    ok(await start(bob, b, 'pay-later'), 400)
    ok(await bob.post(`/api/bookings/${b.reference}/cancel`).send({}))
  })
})

describe('cancellation and refunds', () => {
  test('cancelling releases the seat, voids tickets and requests a refund', async () => {
    const b = await confirmed(alice, ids.s3)
    assert.equal(b.refundPercent, 100)
    const c = ok(await alice.post(`/api/bookings/${b.reference}/cancel`).send({ reason: 'Plans changed' }))
    assert.equal(c.status, 'CANCELLED')
    assert.equal(c.refund.amount, b.total)
    assert.equal(c.items[0].ticket.status, 'CANCELLED')
    assert.equal((await prisma.scheduleSeat.findUnique({ where: { id: b.items[0].scheduleSeatId } })).state, 'AVAILABLE')
    ok(await alice.get(`/api/bookings/${b.reference}/ticket.pdf`), 409)
    assert.equal(ok(await admin.post('/api/admin/tickets/verify').send({ code: b.items[0].ticket.code, checkIn: true })).result, 'CANCELLED')

    ok(await alice.post(`/api/admin/refunds/${c.refund.id}/settle`).send({ approve: true }), 403)
    const settled = await Promise.all([1, 2].map(() => admin.post(`/api/admin/refunds/${c.refund.id}/settle`).send({ approve: true })))
    assert.deepEqual(settled.map((r) => r.status).sort(), [200, 409])
    const done = ok(await alice.get(`/api/bookings/${b.reference}`))
    assert.deepEqual([done.status, done.payments[0].status, done.refund.status], ['REFUNDED', 'REFUNDED', 'PROCESSED'])
  })
  test('refund percentage follows the policy', async () => {
    const { refundPercent } = await import('../src/services/booking.js')
    const at = (h) => refundPercent(new Date(Date.now() + h * 3600000))
    assert.deepEqual([at(49), at(30), at(10), at(2)], [100, 75, 50, 0])
  })
  test('a released seat can be sold again', async () => {
    const b = await confirmed(alice, ids.s3)
    ok(await alice.post(`/api/bookings/${b.reference}/cancel`).send({}))
    const again = ok(await bob.post('/api/bookings').send({ scheduleId: ids.s3, seatIds: [b.items[0].scheduleSeatId] }), 201)
    ok(await bob.post(`/api/bookings/${again.reference}/cancel`).send({}))
  })
  test('cancelling a schedule cancels and refunds its bookings', async () => {
    const s = ok(await admin.post(`/api/admin/listings/${ids.concert}/schedules`).send({ startsAt: new Date(Date.now() + 12 * DAY), tiers: [{ name: 'General', price: 500, capacity: 10 }] }), 201)
    const tier = await prisma.priceTier.findFirst({ where: { scheduleId: s.id } })
    const b = ok(await alice.post('/api/bookings').send({ scheduleId: s.id, tiers: [{ tierId: tier.id, quantity: 2 }] }), 201)
    await fill(alice, b)
    await pay(alice, b)
    assert.equal(ok(await admin.post(`/api/admin/schedules/${s.id}/cancel`)).cancelledBookings, 1)
    const after = ok(await alice.get(`/api/bookings/${b.reference}`))
    assert.deepEqual([after.status, after.refund.percent], ['CANCELLED', 100])
    ok(await alice.post('/api/bookings').send({ scheduleId: s.id, tiers: [{ tierId: tier.id, quantity: 1 }] }), 409)
  })
})

describe('admin operations and reports', () => {
  test('confirms a pending booking at the counter', async () => {
    const b = await hold(alice, ids.movieSchedule, 1)
    ok(await admin.patch(`/api/admin/bookings/${b.id}/status`).send({ status: 'CONFIRMED' }), 409)
    await fill(alice, b)
    ok(await admin.patch(`/api/admin/bookings/${b.id}/status`).send({ status: 'CONFIRMED' }))
    assert.equal(ok(await admin.get(`/api/admin/bookings/${b.id}`)).status, 'CONFIRMED')
  })
  test('searches and filters bookings', async () => {
    const b = await prisma.booking.findFirst({ where: { status: 'CONFIRMED' } })
    assert.equal(ok(await admin.get('/api/admin/bookings').query({ q: b.reference })).total, 1)
    assert.ok(ok(await admin.get('/api/admin/bookings').query({ status: 'REFUNDED' })).items.every((i) => i.status === 'REFUNDED'))
  })
  test('deactivation signs the user out and blocks login', async () => {
    const u = await prisma.user.findUnique({ where: { email: 'racer0@test.local' } })
    ok(await admin.put(`/api/admin/users/${u.id}`).send({ name: u.name, role: 'USER', isActive: false }))
    ok(await ids.racers[0].get('/api/dashboard'), 401)
    ok(await anon().post('/api/auth/login').send({ email: u.email, password: 'Passw0rd1' }), 401)
  })
  test('the last administrator cannot be removed', async () => {
    const me = await prisma.user.findUnique({ where: { email: 'admin@test.local' } })
    ok(await admin.put(`/api/admin/users/${me.id}`).send({ name: me.name, role: 'USER', isActive: true }), 409)
  })
  test('overview totals match the database', async () => {
    const o = ok(await admin.get('/api/admin/overview'))
    const paid = await prisma.payment.aggregate({ where: { status: { in: ['SUCCESS', 'REFUNDED'] } }, _sum: { amount: true } })
    const refunded = await prisma.refund.aggregate({ where: { status: 'PROCESSED' }, _sum: { amount: true } })
    assert.equal(o.totals.revenue, paid._sum.amount - refunded._sum.amount)
    assert.equal(o.totals.bookings, await prisma.booking.count())
    assert.equal(o.revenue.length, 30)
    assert.equal(o.revenue.reduce((n, r) => n + r.revenue, 0), paid._sum.amount)
    assert.equal(o.revenue.reduce((n, r) => n + r.net, 0), o.totals.revenue)
  })
  for (const name of ['revenue', 'bookings', 'popular', 'tickets', 'payments', 'users']) {
    test(`${name} report returns rows and CSV`, async () => {
      assert.ok(ok(await admin.get(`/api/admin/reports/${name}`)).rows.length)
      const csv = await admin.get(`/api/admin/reports/${name}?format=csv`)
      assert.match(csv.headers['content-type'], /text\/csv/)
      assert.match(csv.headers['content-disposition'], /attachment/)
    })
  }
  test('CSV export neutralises spreadsheet formulas', async () => {
    const u = await prisma.user.findUnique({ where: { email: 'alice@test.local' } })
    await prisma.user.update({ where: { id: u.id }, data: { name: '=HYPERLINK("http://x")' } })
    const csv = await admin.get('/api/admin/reports/payments?format=csv')
    assert.ok(csv.text.includes(`"'=HYPERLINK(""http://x"")"`))
  })
  test('report days follow Bangladesh midnight whatever the server time zone is', async () => {
    const payment = await prisma.payment.findFirst({ where: { status: 'SUCCESS' } })
    const b = await prisma.booking.findUnique({ where: { id: payment.bookingId } })
    const totalOn = async (day) => ok(await admin.get(`/api/admin/reports/bookings?from=${day}&to=${day}`)).rows[0].total
    // 00:30 and 23:30 on 10 June 2026 in Dhaka
    for (const at of ['2026-06-09T18:30:00Z', '2026-06-10T17:30:00Z']) {
      await prisma.booking.update({ where: { id: b.id }, data: { createdAt: new Date(at) } })
      assert.deepEqual([await totalOn('2026-06-09'), await totalOn('2026-06-10'), await totalOn('2026-06-11')], [0, 1, 0], at)
    }
    await prisma.booking.update({ where: { id: b.id }, data: { createdAt: b.createdAt } })
  })
  test('date ranges are validated', async () => {
    ok(await admin.get('/api/admin/reports/revenue?from=2026-05-02&to=2026-05-01'), 400)
    ok(await admin.get('/api/admin/reports/unknown'), 404)
  })
  test('reminders are sent once and respect preferences', async () => {
    const schedule = await prisma.schedule.findUnique({ where: { id: ids.s2 } })
    await prisma.user.update({ where: { email: 'bob@test.local' }, data: { eventReminders: false } })
    await prisma.schedule.update({ where: { id: ids.s2 }, data: { startsAt: new Date(Date.now() + 10 * 3600000) } })
    await sendReminders()
    await sendReminders()
    const rows = await prisma.notification.findMany({ where: { type: 'REMINDER' }, include: { user: true } })
    assert.deepEqual(rows.map((r) => r.user.email), ['alice@test.local'])
    await prisma.schedule.update({ where: { id: ids.s2 }, data: { startsAt: schedule.startsAt } })
  })
  test('reviews need a confirmed booking', async () => {
    const body = { rating: 5, comment: 'Great trip' }
    ok(await alice.post(`/api/listings/${ids.bus}/reviews`).send(body), 201)
    ok(await ids.racers[20].post(`/api/listings/${ids.bus}/reviews`).send(body), 403)
  })
  test('contact messages reach the admin inbox', async () => {
    ok(await anon().post('/api/contact').send({ name: 'Visitor', email: 'v@test.local', subject: 'Question', message: 'How do I change seats?' }), 201)
    assert.equal(ok(await admin.get('/api/admin/messages')).items[0].subject, 'Question')
  })
  test('customer dashboard totals match', async () => {
    const d = ok(await alice.get('/api/dashboard'))
    const u = await prisma.user.findUnique({ where: { email: 'alice@test.local' } })
    assert.equal(d.total, await prisma.booking.count({ where: { userId: u.id } }))
    assert.ok(d.spent > 0)
  })
  test('inventory is consistent after every test above', async () => {
    const drift = await prisma.$queryRaw`
      SELECT t.id FROM "PriceTier" t LEFT JOIN "BookingItem" i ON i."tierId" = t.id AND i.active
      WHERE t.capacity IS NOT NULL GROUP BY t.id HAVING t.taken <> COUNT(i.id)`
    assert.equal(drift.length, 0)
    const orphans = await prisma.$queryRaw`
      SELECT s.id FROM "ScheduleSeat" s LEFT JOIN "BookingItem" i ON i."scheduleSeatId" = s.id AND i.active
      WHERE (s.state IN ('HELD','BOOKED')) <> (i.id IS NOT NULL)`
    assert.equal(orphans.length, 0)
    const coupons = await prisma.$queryRaw`
      SELECT c.id FROM "Coupon" c LEFT JOIN "CouponRedemption" r ON r."couponId" = c.id GROUP BY c.id HAVING c."usedCount" <> COUNT(r.id)`
    assert.equal(coupons.length, 0)
  })
})
