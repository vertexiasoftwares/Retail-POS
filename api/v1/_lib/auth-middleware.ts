import {
  authenticateAccessToken,
  AuthError,
  type AuthenticatedPrincipal,
} from '../../../cloud-mongo/auth/service.mjs'
import { getMongoContext, type MongoCloudContext } from '../../../cloud-mongo/db/client.mjs'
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
    pool?: MongoCloudContext
    ctx?: MongoCloudContext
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

  const ctx = options.ctx ?? options.pool ?? (await getMongoContext())
  const principal = await authenticateAccessToken(ctx, token, {
    allowMustChangePassword: Boolean(options.allowMustChangePassword),
  })

  if (options.requestedBusinessId && principal.businessId !== options.requestedBusinessId) {
    throw new AuthError(403, 'TenantMismatch', 'Authenticated session does not belong to this business.')
  }
  if (
    options.permission &&
    principal.role !== 'OWNER' &&
    !principal.permissions.includes(options.permission)
  ) {
    throw new AuthError(403, 'Forbidden', `Missing required permission: ${options.permission}`)
  }

  return principal
}
