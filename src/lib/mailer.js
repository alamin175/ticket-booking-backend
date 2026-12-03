import nodemailer from 'nodemailer'
import { config } from './config.js'

const transport = config.smtp ? nodemailer.createTransport({ ...config.smtp, secure: false, connectionTimeout: 4000 }) : null

// Email is always optional: failures are logged and never break the request.
export async function sendMail({ to, subject, text }) {
  if (config.isTest) return
  if (!transport) {
    if (!config.isProd) console.log(`\n[email] to: ${to}\n[email] subject: ${subject}\n${text}\n`)
    return
  }
  try {
    await transport.sendMail({ from: 'Ticketly <no-reply@ticketly.local>', to, subject, text })
  } catch (err) {
    console.warn('[email] delivery failed:', err.message)
  }
}
