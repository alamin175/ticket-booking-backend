// Runs a private PostgreSQL cluster in ./.pgdata (port 5433) using locally installed
// PostgreSQL binaries. It never touches an existing PostgreSQL service.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const PORT = '5433'
const root = path.resolve(import.meta.dirname, '..')
const data = path.join(root, '.pgdata')
const exe = process.platform === 'win32' ? '.exe' : ''

function findBin() {
  if (process.env.PG_BIN) return process.env.PG_BIN
  for (const base of ['C:/Program Files/PostgreSQL', '/usr/lib/postgresql', '/Library/PostgreSQL']) {
    if (!fs.existsSync(base)) continue
    for (const version of fs.readdirSync(base).sort((a, b) => Number(b) - Number(a))) {
      const bin = path.join(base, version, 'bin')
      if (fs.existsSync(path.join(bin, 'pg_ctl' + exe))) return bin
    }
  }
  for (const bin of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
    if (fs.existsSync(path.join(bin, 'pg_ctl'))) return bin
  }
  console.error('PostgreSQL binaries not found. Install PostgreSQL, set PG_BIN, or use `npm run db:docker`.')
  process.exit(1)
}

const bin = findBin()
const tool = (name) => path.join(bin, name + exe)
const running = () => spawnSync(tool('pg_ctl'), ['-D', data, 'status']).status === 0

if (process.argv[2] === 'stop') {
  if (running()) execFileSync(tool('pg_ctl'), ['-D', data, '-m', 'fast', 'stop'], { stdio: 'inherit' })
  process.exit(0)
}

if (!fs.existsSync(path.join(data, 'PG_VERSION'))) {
  const pwfile = path.join(root, '.pgpass.tmp')
  fs.writeFileSync(pwfile, 'ticketly')
  try {
    execFileSync(
      tool('initdb'),
      ['-D', data, '-U', 'ticketly', '-A', 'scram-sha-256', `--pwfile=${pwfile}`, '-E', 'UTF8', '--locale=C'],
      { stdio: 'inherit' },
    )
  } finally {
    fs.rmSync(pwfile)
  }
}
if (!running()) {
  execFileSync(
    tool('pg_ctl'),
    ['-D', data, '-l', path.join(data, 'server.log'), '-o', `-p ${PORT} -c listen_addresses=localhost`, '-w', 'start'],
    { stdio: 'ignore' },
  )
}
const psql = (sql) =>
  execFileSync(tool('psql'), ['-h', 'localhost', '-p', PORT, '-U', 'ticketly', '-d', 'postgres', '-tAc', sql], {
    env: { ...process.env, PGPASSWORD: 'ticketly' },
  }).toString().trim()
for (const db of ['ticketly', 'ticketly_test']) {
  if (psql(`SELECT 1 FROM pg_database WHERE datname='${db}'`) !== '1') psql(`CREATE DATABASE ${db}`)
}
console.log(`PostgreSQL is ready on localhost:${PORT}`)
