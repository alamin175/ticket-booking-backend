const required = (name) => {
  const value = process.env[name]
  if (!value || value.startsWith('replace-with')) throw new Error(`${name} is not set. Run "npm run setup" first.`)
  return value
}

export const config = {
  isProd: process.env.NODE_ENV === 'production',
  isTest: process.env.NODE_ENV === 'test',
  port: Number(process.env.PORT || 5000),
  clientUrl: process.env.CLIENT_URL || 'http://localhost:3000',
  jwtSecret: required('JWT_SECRET'),
  ticketSecret: required('TICKET_SECRET'),
  holdMinutes: Number(process.env.HOLD_MINUTES || 10),
  payLaterHours: Number(process.env.PAY_LATER_HOURS || 12),
  smtp: process.env.SMTP_HOST ? { host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 1025) } : null,
  maxTickets: 8,
  feeRate: 0.02,
  feeCap: 150,
  timeZone: 'Asia/Dhaka',
}
