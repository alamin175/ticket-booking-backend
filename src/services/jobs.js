import { prisma } from '../lib/prisma.js'
import { formatDateTime } from '../lib/dates.js'
import { expireStale } from './booking.js'
import { emailUser, notify } from './notify.js'

// Sends one reminder per schedule, within 24 hours of its start.
export async function sendReminders() {
  const now = new Date()
  const schedules = await prisma.schedule.findMany({
    where: { status: 'ACTIVE', reminderSentAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + 86400000) } },
    include: { listing: true, bookings: { where: { status: 'CONFIRMED' }, include: { user: true } } },
  })
  for (const s of schedules) {
    const { count } = await prisma.schedule.updateMany({ where: { id: s.id, reminderSentAt: null }, data: { reminderSentAt: now } })
    if (!count) continue
    for (const b of s.bookings) {
      if (!b.user.eventReminders) continue
      const body = `${s.listing.title} starts ${formatDateTime(s.startsAt)}. Have your QR ticket ready.`
      await notify(prisma, b.userId, 'REMINDER', 'Coming up soon', body, `/dashboard/bookings/${b.reference}`)
      emailUser(b.userId, `Reminder: ${s.listing.title}`, body)
    }
  }
}

export function startJobs() {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      await expireStale()
      await sendReminders()
    } catch (err) {
      console.error('[jobs]', err.message)
    } finally {
      busy = false
    }
  }
  tick()
  return setInterval(tick, 20000)
}
