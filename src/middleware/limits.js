import rateLimit from 'express-rate-limit'
import { config } from '../lib/config.js'

const make = (minutes, limit, message, extra) =>
  rateLimit({
    windowMs: minutes * 60000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => config.isTest && process.env.TEST_RATE_LIMIT !== 'on',
    message: { error: message },
    ...extra,
  })

export const globalLimit = make(1, 600, 'Too many requests, please slow down')
export const loginLimit = make(15, 10, 'Too many failed attempts. Try again in 15 minutes.', { skipSuccessfulRequests: true })
export const accountLimit = make(60, 30, 'Too many requests. Please try again later.')
export const contactLimit = make(60, 10, 'You have sent several messages already. Please try again later.')
export const bookingLimit = make(1, 30, 'Too many booking attempts, please wait a moment')
export const couponLimit = make(10, 20, 'Too many coupon attempts. Please try again in a few minutes.')
