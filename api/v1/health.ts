import { checkMongoHealth } from '../../cloud-mongo/db/client.mjs'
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

  try {
    const db = await checkMongoHealth()
    sendJson(res, 200, {
      ok: true,
      service: 'vertexia-cloud-api',
      version: 'v1',
      architecture: 'database-per-business-mongodb',
      runtime: 'vercel-serverless',
      database: {
        engine: 'mongodb',
        configured: true,
        connected: db.ok,
        latencyMs: db.latencyMs,
      },
      timestamp: new Date().toISOString(),
    })
  } catch {
    sendJson(res, 503, {
      ok: false,
      service: 'vertexia-cloud-api',
      version: 'v1',
      architecture: 'database-per-business-mongodb',
      runtime: 'vercel-serverless',
      database: {
        engine: 'mongodb',
        configured: Boolean(process.env.MONGODB_URI || process.env.VERTEXIA_MONGO_URI),
        connected: false,
        error: 'Database connectivity check failed.',
      },
      timestamp: new Date().toISOString(),
    })
  }
}
