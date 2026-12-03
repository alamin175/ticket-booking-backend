import { z } from 'zod'

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message)
    this.status = status
    this.details = details
  }
}

export const badRequest = (m, d) => new HttpError(400, m, d)
export const unauthorized = (m = 'Please sign in to continue') => new HttpError(401, m)
export const forbidden = (m = 'You do not have access to this resource') => new HttpError(403, m)
export const notFound = (m = 'Not found') => new HttpError(404, m)
export const conflict = (m, d) => new HttpError(409, m, d)

export function parse(schema, value) {
  const result = schema.safeParse(value ?? {})
  if (result.success) return result.data
  const details = {}
  for (const issue of result.error.issues) details[issue.path.join('.') || 'form'] ??= issue.message
  throw new HttpError(400, Object.values(details)[0] || 'Invalid input', details)
}

// PostgreSQL integers are 32-bit; larger ids would otherwise surface as a 500.
export const idSchema = z.coerce.number().int().positive().max(2147483647)
export const paramId = (req, name = 'id') => parse(z.object({ [name]: idSchema }), req.params)[name]

// Query strings and forms send '' for "not set".
export const blank = (schema) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional())
export const nullable = (schema) => z.preprocess((v) => (v === '' || v === undefined ? null : v), schema.nullable())

export const pageSchema = (max = 50, size = 12) => ({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(max).default(size),
})

export const skipTake = ({ page, pageSize }) => ({ skip: (page - 1) * pageSize, take: pageSize })

export const paginated = (items, total, { page, pageSize }) => ({
  items,
  total,
  page,
  pageSize,
  pages: Math.max(1, Math.ceil(total / pageSize)),
})
