import path from 'node:path'
import { Prisma } from '@prisma/client'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import multer from 'multer'
import { config } from './lib/config.js'
import { HttpError, notFound } from './lib/http.js'
import { prisma } from './lib/prisma.js'
import { checkOrigin, loadUser } from './middleware/auth.js'
import { globalLimit } from './middleware/limits.js'
import { adminRouter } from './routes/admin/index.js'
import { authRouter } from './routes/auth.js'
import { publicRouter } from './routes/public.js'
import { userRouter } from './routes/user.js'

export const uploadsDir = path.resolve(import.meta.dirname, '../uploads')

export function createApp() {
  const app = express()
  app.set('trust proxy', process.env.VERCEL ? 1 : 'loopback') // on Vercel trust its edge proxy; locally the Next.js dev server proxies /api
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
  app.use(cors({ origin: config.clientUrl, credentials: true }))
  app.use('/uploads', express.static(uploadsDir, { maxAge: '7d', index: false, dotfiles: 'deny' }))
  app.use('/api', globalLimit, express.json({ limit: '200kb' }), cookieParser(), checkOrigin, loadUser)

  app.get('/api/health', async (req, res) => {
    await prisma.$queryRaw`SELECT 1`
    res.json({ status: 'ok' })
  })
  app.use('/api/auth', authRouter)
  app.use('/api/admin', adminRouter)
  app.use('/api', publicRouter)
  app.use('/api', userRouter)
  app.use(() => {
    throw notFound('This endpoint does not exist')
  })

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, details: err.details })
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Images can be up to 5 MB' : 'The upload could not be read' })
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2002') return res.status(409).json({ error: 'That value is already in use' })
      if (err.code === 'P2003') return res.status(409).json({ error: 'This record is linked to other data and cannot be changed or removed' })
      if (err.code === 'P2025') return res.status(404).json({ error: 'Record not found' })
    }
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' })
    if (err.status === 400 || err instanceof URIError) return res.status(400).json({ error: 'The request could not be understood' })
    console.error(err)
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' })
  })
  return app
}
