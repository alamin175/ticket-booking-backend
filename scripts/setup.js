// Creates .env from .env.example with freshly generated secrets.
import fs from 'node:fs'
import crypto from 'node:crypto'

if (fs.existsSync('.env')) {
  console.log('.env already exists, leaving it unchanged.')
} else {
  const secret = () => crypto.randomBytes(48).toString('hex')
  const text = fs
    .readFileSync('.env.example', 'utf8')
    .replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret()}`)
    .replace(/^TICKET_SECRET=.*$/m, `TICKET_SECRET=${secret()}`)
  fs.writeFileSync('.env', text)
  console.log('Created .env with random secrets.')
}
