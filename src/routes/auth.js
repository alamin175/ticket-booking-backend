import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import { Router } from 'express'
import { z } from 'zod'
import { sha256 } from '../lib/codes.js'
import { config } from '../lib/config.js'
import { addMinutes } from '../lib/dates.js'
import { badRequest, conflict, nullable, parse, unauthorized } from '../lib/http.js'
import { sendMail } from '../lib/mailer.js'
import { prisma } from '../lib/prisma.js'
import { endSession, requireUser, startSession } from '../middleware/auth.js'
import { accountLimit, loginLimit } from '../middleware/limits.js'

export const authRouter = Router()

const email = z.string().trim().toLowerCase().max(160).pipe(z.email('Enter a valid email address'))
// bcrypt only reads the first 72 bytes, so longer passwords are rejected instead of truncated.
export const password = z
  .string()
  .min(8, 'Use at least 8 characters')
  .refine((s) => Buffer.byteLength(s) <= 72, 'Use at most 72 characters')
  .refine((s) => /[a-zA-Z]/.test(s) && /\d/.test(s), 'Include at least one letter and one number')
export const name = z.string().trim().min(2, 'Enter your name').max(80)
export const phone = z.string().trim().regex(/^\+?[0-9][0-9\s-]{6,18}$/, 'Enter a valid phone number')
export { email }

export const publicUser = (u) => ({
  id: u.id, name: u.name, email: u.email, phone: u.phone, city: u.city, role: u.role,
  emailUpdates: u.emailUpdates, eventReminders: u.eventReminders, createdAt: u.createdAt,
})

const ROUNDS = config.isTest ? 4 : 12
export const hashPassword = (p) => bcrypt.hash(p, ROUNDS)
// Compared against when the account is unknown, so response time does not reveal registered emails.
const dummyHash = bcrypt.hashSync('not-a-real-password', ROUNDS)

authRouter.post('/register', accountLimit, async (req, res) => {
  const data = parse(z.object({ name, email, phone: nullable(phone), password }), req.body)
  if (await prisma.user.findUnique({ where: { email: data.email } })) {
    throw conflict('An account with this email already exists', { email: 'Already registered' })
  }
  const user = await prisma.user.create({
    data: { name: data.name, email: data.email, phone: data.phone, passwordHash: await hashPassword(data.password) },
  })
  startSession(res, user)
  res.status(201).json({ user: publicUser(user) })
})

authRouter.post('/login', loginLimit, async (req, res) => {
  const data = parse(z.object({ email, password: z.string().min(1, 'Enter your password').max(200) }), req.body)
  const user = await prisma.user.findUnique({ where: { email: data.email } })
  const ok = await bcrypt.compare(data.password, user?.passwordHash || dummyHash)
  if (!user || !ok) throw unauthorized('Incorrect email or password')
  if (!user.isActive) throw unauthorized('This account has been deactivated. Contact support.')
  startSession(res, user)
  res.json({ user: publicUser(user) })
})

authRouter.post('/logout', (req, res) => {
  endSession(res)
  res.json({ ok: true })
})

authRouter.get('/me', (req, res) => res.json({ user: req.user ? publicUser(req.user) : null }))

authRouter.post('/forgot-password', accountLimit, async (req, res) => {
  const data = parse(z.object({ email }), req.body)
  const user = await prisma.user.findUnique({ where: { email: data.email } })
  if (user?.isActive) {
    const token = crypto.randomBytes(32).toString('hex')
    await prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt: addMinutes(new Date(), 30) } })
    const link = `${config.clientUrl}/reset-password?token=${token}`
    if (!config.isProd && !config.isTest) console.log(`\n[password reset] ${user.email}\n${link}\n`)
    sendMail({ to: user.email, subject: 'Reset your Ticketly password', text: `Reset your password within 30 minutes:\n${link}` })
  }
  res.json({ message: 'If that email is registered, a reset link has been sent.' })
})

authRouter.post('/reset-password', accountLimit, async (req, res) => {
  const data = parse(z.object({ token: z.string().min(20).max(200), password }), req.body)
  const passwordHash = await hashPassword(data.password)
  await prisma.$transaction(async (tx) => {
    const now = new Date()
    const where = { tokenHash: sha256(data.token), usedAt: null, expiresAt: { gt: now } }
    const record = await tx.passwordResetToken.findFirst({ where })
    const { count } = await tx.passwordResetToken.updateMany({ where, data: { usedAt: now } })
    if (!record || !count) throw badRequest('This reset link is invalid or has expired')
    await tx.passwordResetToken.updateMany({ where: { userId: record.userId, usedAt: null }, data: { usedAt: now } })
    await tx.user.update({ where: { id: record.userId }, data: { passwordHash, tokenVersion: { increment: 1 } } })
  })
  res.json({ message: 'Your password was changed. You can sign in now.' })
})

authRouter.patch('/profile', requireUser, async (req, res) => {
  const data = parse(
    z.object({
      name: name.optional(),
      phone: nullable(phone).optional(),
      city: nullable(z.string().trim().max(60)).optional(),
      emailUpdates: z.boolean().optional(),
      eventReminders: z.boolean().optional(),
    }),
    req.body,
  )
  // Only touch the fields that were sent.
  const sent = Object.fromEntries(Object.entries(data).filter(([k]) => k in req.body))
  const user = await prisma.user.update({ where: { id: req.user.id }, data: sent })
  res.json({ user: publicUser(user) })
})

authRouter.post('/change-password', requireUser, accountLimit, async (req, res) => {
  const data = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: password }), req.body)
  if (!(await bcrypt.compare(data.currentPassword, req.user.passwordHash))) {
    throw badRequest('Your current password is incorrect', { currentPassword: 'Incorrect password' })
  }
  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { passwordHash: await hashPassword(data.newPassword), tokenVersion: { increment: 1 } },
  })
  startSession(res, user) // keeps this device signed in, signs out every other one
  res.json({ ok: true })
})
