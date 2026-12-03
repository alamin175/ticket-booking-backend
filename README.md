# Ticketly backend

Express 5 REST API, Prisma ORM and PostgreSQL, written entirely in JavaScript. The web app lives in the
`ticket-booking-frontend` repository. Everything runs locally and free of charge.

## Setup

You need Node.js 22 or newer and **one** of the PostgreSQL options below.

```bash
npm install
npm run setup        # creates .env with random secrets
```

| Option | Command | When to use it |
| --- | --- | --- |
| A. Private cluster | `npm run db:local` | PostgreSQL is installed. Creates a separate cluster in `.pgdata` on port 5433 and needs no password from you. Run it again after every restart of the computer. |
| B. Docker | `npm run db:docker` | Docker is installed. Also port 5433. |
| C. Your own server | Create the databases `ticketly` and `ticketly_test`, then edit `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` | You prefer your existing PostgreSQL service. |

```bash
npm run db:migrate   # applies the migrations
npm run db:seed      # REPLACES all data with the demo data set
npm run dev          # http://localhost:5000
```

Then start the frontend. Seed dates are relative to the day you run the seed, so **re-run `npm run db:seed` shortly before a presentation**.

### Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Administrator | admin@ticketly.local | Admin@123 |
| Customer | user@ticketly.local | User@123 |

Coupons: `WELCOME10`, `TICKETLY200`, `WEEKEND25`. For failure demos: `EXPIRED50`, `PAUSED15`.

### Scripts

| Command | Purpose |
| --- | --- |
| `npm test` | Integration tests, against the separate test database, which is wiped |
| `npm run db:reset` | Drops, migrates and reseeds the development database |
| `npm run db:studio` | Browse the database |
| `npm run db:local:stop` | Stop the private cluster |

Password reset links are printed in this console. To see emails in a mailbox instead, run Mailpit
(`docker compose --profile mail up -d`), set `SMTP_HOST=localhost` and open http://localhost:8025.

## How it works

```
src/
  app.js, server.js      Express app and process entry point
  routes/                HTTP layer: auth, public, user, admin/*
  services/booking.js    booking engine: holds, coupons, payments, cancellation, refunds
  services/catalog.js    seat layouts and schedules
  services/tickets.js    PDF, QR and verification
  services/jobs.js       expires unpaid holds and sends reminders every 20 seconds
  middleware/, lib/      sessions, rate limits, validation, dates, signing
prisma/                  schema, migrations, seed
tests/api.test.js        integration tests
```

### Why a seat cannot be sold twice

1. `SELECT ... FOR UPDATE` locks the seat rows, in id order, so a second request waits and then sees the new state.
2. A partial unique index, `BookingItem_active_seat_key`, allows one active booking item per seat. Even a bug in the code could not create a second one.
3. General admission uses one atomic `UPDATE ... WHERE capacity - taken >= n`, backed by a `CHECK` constraint.
4. Every transaction takes locks in the same order (user, booking, coupon, seats). Deadlocks reported by PostgreSQL are retried.

The tests fire 25 simultaneous requests at one seat and assert that exactly one succeeds.

### Other decisions worth knowing for a viva

- **Historical prices:** `BookingItem.unitPrice` and the booking totals are copied at booking time.
- **Payments:** the browser names a demo instrument and the server decides the outcome. Idempotency keys and a partial unique index allow one successful payment per booking.
- **Tickets:** the QR holds `TICKETLY.<code>.<HMAC-SHA256>`. Check-in is a conditional update, so two scanners cannot both succeed.
- **Sessions:** a JWT in an HttpOnly, SameSite=Lax cookie. `tokenVersion` revokes sessions after a password or role change, and the user is reloaded on every request.
- **Uploads:** the file type is detected from its bytes, limited to 5 MB and stored under a random name.
- **Refund policy:** 100% at 48 hours or more before the start, 75% at 24, 50% at 6, otherwise none. An administrator settles each refund.
- **Time:** stored in UTC, shown and reported in Bangladesh time (UTC+6).

### Known limits

- Rate limits are kept in memory, so they reset on restart and are per process.
- `npm audit` reports advisories in `deepmerge-ts` and `effect`. They belong to the Prisma 6 command line, which only reads this project's own configuration.

## Credits

Photos in `uploads/seed` come from [Unsplash](https://unsplash.com/license). All operators, films, artists, events, reviews and bookings in the seed are fictional.
