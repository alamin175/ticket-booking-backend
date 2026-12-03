// Vercel serverless entry: Vercel calls the exported handler per request.
// Local development still uses src/server.js (app.listen + background jobs).
let app
let startupError

try {
  const { createApp } = await import('../src/app.js')
  app = createApp()
} catch (err) {
  // Without this, a startup failure (e.g. a missing env var) only shows as FUNCTION_INVOCATION_FAILED.
  console.error('[startup]', err)
  startupError = err
}

export default function handler(req, res) {
  if (app) return app(req, res)
  res.statusCode = 500
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ error: 'Server failed to start', reason: startupError?.message }))
}
