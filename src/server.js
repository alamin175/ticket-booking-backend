import { createApp } from './app.js'
import { config } from './lib/config.js'
import { prisma } from './lib/prisma.js'
import { startJobs } from './services/jobs.js'

const server = createApp().listen(config.port, (err) => {
  if (err) {
    console.error(err.message)
    process.exit(1)
  }
  console.log(`Ticketly API running on http://localhost:${config.port}`)
})
const jobs = startJobs()

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    clearInterval(jobs)
    server.close(async () => {
      await prisma.$disconnect()
      process.exit(0)
    })
  })
}
