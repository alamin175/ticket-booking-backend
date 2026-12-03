import { PrismaClient } from '@prisma/client'

export const prisma = new PrismaClient()

// Runs a transaction and retries when PostgreSQL reports a deadlock or write conflict.
export async function transact(work, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await prisma.$transaction(work, { maxWait: 10000, timeout: 20000 })
    } catch (err) {
      const retryable = err.code === 'P2034' || /40P01|40001|deadlock/.test(`${err.meta?.code} ${err.message}`)
      if (!retryable || i >= attempts) throw err
    }
  }
}
