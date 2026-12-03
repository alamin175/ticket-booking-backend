import { z } from 'zod'
import { config } from './config.js'

export const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the YYYY-MM-DD date format')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Invalid date')

// Calendar days are interpreted in Bangladesh time (UTC+6, no daylight saving).
export const dayStart = (d) => new Date(`${d}T00:00:00+06:00`)
export const dayEnd = (d) => new Date(dayStart(d).getTime() + 86400000 - 1)
export const localDay = (date) => new Date(date.getTime() + 6 * 3600000).toISOString().slice(0, 10)

const dateTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: config.timeZone,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
})
export const formatDateTime = (d) => dateTime.format(d)
export const hoursUntil = (d) => (d.getTime() - Date.now()) / 3600000
export const addMinutes = (d, m) => new Date(d.getTime() + m * 60000)
