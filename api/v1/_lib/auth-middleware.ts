import type { Pool } from 'pg'
import {
  authenticateAccessToken,
  AuthError,
  type AuthenticatedPrincipal,
} from '../../../cloud-pg/auth/service.mjs'
import { getPgPool } from '../../../cloud-pg/db/pool.mjs'
import {
  parseCookies,
  verifyCsrfCookieHeader,
  type ApiRequest,
} from './http.js'

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export async function requireCloudAuth(
  req: ApiRequest,
  options: {
    permission?: string
    requestedBusinessId?: string
    pool?: Pool
    allowMustChangePassword?: boolean
  } = {},
): Promise<AuthenticatedPrincipal> {
  const authHeader = req.headers.authorization
  let token = ''
  let usedCookie = false

  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim()
  }

  if (!token) {
    const cookies = parseCookies(req)
    if (cookies.vertexia_access) {
      token = cookies.vertexia_access
      usedCookie = true
    }
  }

  if (!token) {
    throw new AuthError(401, 'Unauthorized', 'Authentication required.')
  }

  if (usedCookie && req.method && STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    if (!verifyCsrfCookieHeader(req)) {
      throw new AuthError(403, 'CsrfInvalid', 'Missing or invalid CSRF token.')
    }
  }

  const pool = options.pool ?? getPgPool()
  return authenticateAccessToken(
    pool,
    token,
    options.permission,
    options.requestedBusinessId,
    Boolean(options.allowMustChangePassword),
  )
}
