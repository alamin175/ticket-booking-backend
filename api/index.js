// Vercel serverless entry: Vercel calls the exported Express app per request.
// Local development still uses src/server.js (app.listen + background jobs).
import { createApp } from '../src/app.js'

export default createApp()
