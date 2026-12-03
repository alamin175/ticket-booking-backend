// Migrates the separate test database, then runs the integration tests against it.
import { spawnSync } from 'node:child_process'

const url = process.env.TEST_DATABASE_URL
if (!url || url === process.env.DATABASE_URL || !/test/.test(new URL(url).pathname)) {
  console.error('TEST_DATABASE_URL must point to a separate database whose name contains "test": it is wiped on every run.')
  process.exit(1)
}
const env = { ...process.env, DATABASE_URL: url, NODE_ENV: 'test', SMTP_HOST: '' }
const run = (args) => {
  const { status } = spawnSync(process.execPath, args, { stdio: 'inherit', env })
  if (status) process.exit(status ?? 1)
}
run(['node_modules/prisma/build/index.js', 'migrate', 'deploy'])
run(['--test', '--test-concurrency=1', '--test-force-exit', 'tests/api.test.js'])
