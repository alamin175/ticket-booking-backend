import { Router } from 'express'
import { requireAdmin } from '../../middleware/auth.js'
import { catalogAdmin } from './catalog.js'
import { operationsAdmin } from './operations.js'
import { reportsAdmin } from './reports.js'

export const adminRouter = Router()
adminRouter.use(requireAdmin, catalogAdmin, operationsAdmin, reportsAdmin)
