import crypto from 'node:crypto'
import { config } from './config.js'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function randomCode(length) {
  return Array.from(crypto.randomBytes(length), (b) => ALPHABET[b % 32]).join('')
}

const sign = (code) => crypto.createHmac('sha256', config.ticketSecret).update(code).digest('base64url').slice(0, 32)

// The QR payload is "TICKETLY.<code>.<signature>"; a forged code fails before any lookup.
export const ticketToken = (code) => `TICKETLY.${code}.${sign(code)}`

export function readTicketToken(input) {
  const [prefix, code, signature, ...rest] = input.trim().split('.')
  if (prefix !== 'TICKETLY' || !code || !signature || rest.length) return null
  const expected = Buffer.from(sign(code))
  const given = Buffer.from(signature)
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? code : null
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
