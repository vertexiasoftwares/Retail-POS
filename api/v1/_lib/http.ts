import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { AuthError } from '../../../cloud-mongo/auth/errors.mjs'

export interface ApiRequest extends IncomingMessage {
  query?: Record<string, string | string[] | undefined>
  body?: unknown
}

export interface ApiResponse extends ServerResponse {
  status?: (code: number) => ApiResponse
  json?: (payload: unknown) => void
}

function getAllowedOrigins(): Set<string> {
  const raw = String(process.env.CLOUD_CORS_ORIGINS || '')
  return new Set(
    raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  )
}

export function applySecurityAndCors(req: ApiRequest, res: ApiResponse): boolean {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Vary', 'Origin')

  const rawOrigin = req.headers.origin
  const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : ''
  const allowed = getAllowedOrigins()

  if (req.method === 'OPTIONS') {
    if (!origin || !allowed.has(origin)) {
      sendJson(res, 403, {
        error: 'CorsForbidden',
        message: 'Origin is not allowed by the API CORS policy.',
        statusCode: 403,
      })
      return false
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-CSRF-Token')
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Access-Control-Max-Age', '86400')
    res.statusCode = 204
    res.end()
    return false
  }

  if (origin) {
    if (!allowed.has(origin)) {
      sendJson(res, 403, {
        error: 'CorsForbidden',
        message: 'Origin is not allowed by the API CORS policy.',
        statusCode: 403,
      })
      return false
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-CSRF-Token')
    res.setHeader('Access-Control-Allow-Credentials', 'true')
  }

  return true
}

export function sendJson(res: ApiResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

export function handleApiError(res: ApiResponse, err: unknown): void {
  if (err instanceof AuthError) {
    sendJson(res, err.statusCode, {
      error: err.code,
      message: err.message,
      statusCode: err.statusCode,
    })
    return
  }
  const errCode = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : ''
  const errMsg = err instanceof Error ? err.message : String(err)
  console.error('[API InternalServerError]', errCode || 'ERR', errMsg)
  sendJson(res, 500, {
    error: 'InternalServerError',
    message: 'An unexpected server error occurred.',
    statusCode: 500,
  })
}

export async function readRawBody(req: ApiRequest): Promise<string> {
  if (typeof req.body === 'string') return req.body
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 2 * 1024 * 1024) {
      throw new AuthError(413, 'PayloadTooLarge', 'Request body exceeds 2 MB limit.')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function readJsonBody<T = Record<string, unknown>>(req: ApiRequest): Promise<T> {
  if (req.body && typeof req.body === 'object') {
    return req.body as T
  }
  if (typeof req.body === 'string') {
    return (req.body.trim() ? JSON.parse(req.body) : {}) as T
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 1024 * 1024) {
      throw new AuthError(413, 'PayloadTooLarge', 'Request body exceeds 1 MB limit.')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new AuthError(400, 'InvalidJson', 'Malformed JSON request body.')
  }
}

export function parseCookies(req: ApiRequest): Record<string, string> {
  const header = req.headers.cookie
  const out: Record<string, string> = {}
  if (!header || typeof header !== 'string') return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

export function verifyCsrfCookieHeader(req: ApiRequest): boolean {
  const cookies = parseCookies(req)
  const cookieToken = cookies.vertexia_csrf || ''
  const headerToken = String(req.headers['x-csrf-token'] || '').trim()
  if (!cookieToken || !headerToken) return false
  const a = Buffer.from(cookieToken, 'utf8')
  const b = Buffer.from(headerToken, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function setAuthCookies(
  res: ApiResponse,
  accessToken: string,
  refreshToken: string,
): string {
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1'
  const secureAttr = isProd ? '; Secure' : ''
  const csrfToken = randomBytes(24).toString('base64url')

  res.setHeader('Set-Cookie', [
    `vertexia_access=${encodeURIComponent(accessToken)}; Path=/api/v1; HttpOnly; SameSite=Lax; Max-Age=900${secureAttr}`,
    `vertexia_refresh=${encodeURIComponent(refreshToken)}; Path=/api/v1/auth; HttpOnly; SameSite=Lax; Max-Age=2592000${secureAttr}`,
    `vertexia_csrf=${encodeURIComponent(csrfToken)}; Path=/; SameSite=Lax; Max-Age=2592000${secureAttr}`,
  ])

  return csrfToken
}

export function clearAuthCookies(res: ApiResponse): void {
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1'
  const secureAttr = isProd ? '; Secure' : ''
  res.setHeader('Set-Cookie', [
    `vertexia_access=; Path=/api/v1; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
    `vertexia_refresh=; Path=/api/v1/auth; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
    `vertexia_csrf=; Path=/; SameSite=Lax; Max-Age=0${secureAttr}`,
  ])
}

export function getClientIp(req: ApiRequest): string | null {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim()
  }
  return req.socket?.remoteAddress ?? null
}

export function getUserAgent(req: ApiRequest): string | null {
  const ua = req.headers['user-agent']
  return typeof ua === 'string' ? ua.slice(0, 300) : null
}
