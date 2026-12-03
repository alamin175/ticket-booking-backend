import { prisma } from '../lib/prisma.js'
import { sendMail } from '../lib/mailer.js'

export const notify = (tx, userId, type, title, body, link) =>
  tx.notification.create({ data: { userId, type, title, body, link } })

// Called after commit, without awaiting, so a slow mailbox never delays a booking.
export async function emailUser(userId, subject, text) {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId } })
    if (user?.emailUpdates) await sendMail({ to: user.email, subject, text: `Hi ${user.name},\n\n${text}\n\nTicketly` })
  } catch (err) {
    console.warn('[email] skipped:', err.message)
  }
}
