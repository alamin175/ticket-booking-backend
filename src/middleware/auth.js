import jwt from 'jsonwebtoken'
import { config } from '../lib/config.js'
import { forbidden, unauthorized } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

const COOKIE = 'ticketly_session'
const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: config.clientUrl.startsWith('https'), path: '/' }

export function startSession(res, user) {
  const token = jwt.sign({ sub: String(user.id), v: user.tokenVersion }, config.jwtSecret, { expiresIn: '7d', algorithm: 'HS256' })
  res.cookie(COOKIE, token, { ...cookieOptions, maxAge: 7 * 86400000 })
}

export const endSession = (res) => res.clearCookie(COOKIE, cookieOptions)

// Loads the user on every request so deactivation and role changes apply immediately.
export async function loadUser(req, res, next) {
  const token = req.cookies[COOKIE]
  if (token) {
    let payload = null
    try {
      payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] })
    } catch {
      // expired or forged token: treat as signed out
    }
    if (payload) {
      const user = await prisma.user.findUnique({ where: { id: Number(payload.sub) } })
      if (user?.isActive && user.tokenVersion === payload.v) req.user = user
    }
  }
  next()
}

export function requireUser(req, res, next) {
  if (!req.user) throw unauthorized()
  next()
}

export function requireAdmin(req, res, next) {
  if (!req.user) throw unauthorized()
  if (req.user.role !== 'ADMIN') throw forbidden('Administrator access is required')
  next()
}

// Cookies are SameSite=Lax; checking Origin as well blocks cross-site form posts.
export function checkOrigin(req, res, next) {
  const origin = req.get('origin')
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin && origin !== config.clientUrl) {
    throw forbidden('Cross-site request blocked')
  }
  next()
}
