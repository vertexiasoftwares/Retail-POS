import { checkDatabaseHealth } from '../../cloud-pg/db/pool.mjs'
import { applySecurityAndCors, sendJson, type ApiRequest, type ApiResponse } from './_lib/http.js'

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!applySecurityAndCors(req, res)) return

  if (req.method !== 'GET') {
    sendJson(res, 405, {
      error: 'MethodNotAllowed',
      message: 'Only GET is supported on /api/v1/health.',
      statusCode: 405,
    })
    return
  }

  const db = await checkDatabaseHealth()
  const isDegraded = db.configured && !db.connected

  sendJson(res, isDegraded ? 503 : 200, {
    ok: !isDegraded,
    service: 'vertexia-cloud-api',
    version: 'v1',
    architecture: 'single-shop-multi-counter',
    runtime: 'vercel-serverless',
    database: {
      engine: 'postgresql',
      configured: db.configured,
      connected: db.connected,
      latencyMs: db.latencyMs,
      appliedMigrations: db.appliedMigrations,
      latestMigration: db.latestMigration,
      ...(db.error ? { error: 'Database connectivity check failed.' } : {}),
    },
    timestamp: new Date().toISOString(),
  })
}
