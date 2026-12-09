import {
  autoConnectShop,
  completeShopBootstrap,
  issueBootstrapChallenge,
} from '../../../cloud-mongo/auth/bootstrap.mjs'
import {
  activateShopDevice,
  changeOwnPassword,
  loginWithShopUsername,
  resetStaffTempPassword,
  updateStaffMembership,
} from '../../../cloud-mongo/auth/unified.mjs'
import {
  AuthError,
  listDevices,
  listUserSessions,
  loginWithEmailPassword,
  logoutAllSessions,
  logoutSession,
  refreshSession,
  registerBusinessOwner,
  requestPasswordReset,
  resetPasswordWithToken,
  revokeDevice,
  revokeUserSession,
} from '../../../cloud-mongo/auth/service.mjs'
import { getMongoContext, type MongoCloudContext } from '../../../cloud-mongo/db/client.mjs'
import { verifyPassword } from '../../../cloud-mongo/auth/crypto.mjs'
import { requireCloudAuth } from '../_lib/auth-middleware.js'
import {
  applySecurityAndCors,
  clearAuthCookies,
  getClientIp,
  getUserAgent,
  handleApiError,
  parseCookies,
  readJsonBody,
  sendJson,
  setAuthCookies,
  verifyCsrfCookieHeader,
  type ApiRequest,
  type ApiResponse,
} from '../_lib/http.js'

function resolveAction(req: ApiRequest): string {
  const qAction = req.query?.action
  if (typeof qAction === 'string' && qAction.trim()) return qAction.trim()
  if (Array.isArray(qAction) && qAction[0]) return qAction[0].trim()
  const rawUrl = String(req.url || '').split('?')[0]
  const parts = rawUrl.split('/').filter(Boolean)
  return parts[parts.length - 1] || ''
}

function getQueryParam(req: ApiRequest, key: string): string {
  const val = req.query?.[key]
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val) && val[0]) return String(val[0]).trim()
  const url = new URL(String(req.url || '/'), 'http://localhost')
  return url.searchParams.get(key)?.trim() ?? ''
}

export async function handleAuthAction(
  req: ApiRequest,
  res: ApiResponse,
  ctxOverride?: MongoCloudContext,
): Promise<void> {
  if (!applySecurityAndCors(req, res)) return

  const action = resolveAction(req)
  const method = String(req.method || 'GET').toUpperCase()
  const pool = ctxOverride ?? (await getMongoContext())

  try {
    if (action === 'register' && method === 'POST') {
      const body = await readJsonBody(req)
      const result = await registerBusinessOwner(pool, {
        ...body,
        ipAddress: getClientIp(req),
        userAgent: getUserAgent(req),
      })
      const useCookies = body.clientType !== 'mobile'
      const csrfToken = useCookies ? setAuthCookies(res, result.accessToken, result.refreshToken) : undefined
      sendJson(res, 201, {
        ...result,
        ...(useCookies ? { refreshToken: undefined, csrfToken } : {}),
      })
      return
    }

    if (action === 'bootstrap-challenge' && method === 'POST') {
      await issueBootstrapChallenge()
      return
    }

    if (action === 'bootstrap-shop' && method === 'POST') {
      await completeShopBootstrap()
      return
    }

    if (action === 'auto-connect' && method === 'POST') {
      const body = await readJsonBody(req)
      const result = await autoConnectShop(pool, body)
      sendJson(res, 200, result)
      return
    }

    if (action === 'login' && method === 'POST') {
      const body = await readJsonBody(req)
      const isUsernameLogin = Boolean(body.username)
      const result = isUsernameLogin
        ? await loginWithShopUsername(pool, {
            ...body,
            ipAddress: getClientIp(req),
            userAgent: getUserAgent(req),
          })
        : await loginWithEmailPassword(pool, {
            ...body,
            ipAddress: getClientIp(req),
            userAgent: getUserAgent(req),
          })
      const useCookies = body.clientType !== 'mobile'
      const csrfToken = useCookies ? setAuthCookies(res, result.accessToken, result.refreshToken) : undefined
      sendJson(res, 200, {
        ...result,
        ...(useCookies ? { refreshToken: undefined, csrfToken } : {}),
      })
      return
    }

    if (action === 'verify-password' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'settings.manage', pool })
      const body = await readJsonBody<{ password?: string }>(req)
      const pw = String(body.password || '')
      if (!pw) {
        throw new AuthError(400, 'ValidationError', 'Password is required.')
      }
      const userRow = await pool.registryDb.collection<any>('users').findOne({ id: principal.userId, isActive: true })
      if (!userRow || !(await verifyPassword(pw, String(userRow.passwordHash || '')))) {
        throw new AuthError(401, 'InvalidPassword', 'Incorrect login password.')
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (action === 'me' && method === 'GET') {
      const principal = await requireCloudAuth(req, { pool, allowMustChangePassword: true })
      const mem = await pool.registryDb.collection<any>('business_memberships').findOne({
        businessId: principal.businessId,
        userId: principal.userId,
      })
      sendJson(res, 200, {
        session: {
          userId: principal.userId,
          shopUuid: principal.shopUuid,
          branchId: 'branch-main',
          shopName: principal.businessName,
          username: mem?.username || principal.email || principal.fullName,
          name: principal.fullName,
          role: principal.role,
          permissions: principal.permissions,
          allowedTabs: Array.isArray(mem?.allowedTabs) ? mem.allowedTabs.map(String) : undefined,
          mustChangePassword: Boolean(mem?.mustChangePassword),
          credentialVersion: Number(mem?.securityVersion ?? principal.credentialVersion),
        },
      })
      return
    }

    if (action === 'change-password' && method === 'POST') {
      const principal = await requireCloudAuth(req, { pool, allowMustChangePassword: true })
      const body = await readJsonBody(req)
      const result = await changeOwnPassword(pool, principal, body)
      sendJson(res, 200, result)
      return
    }

    if (action === 'staff-reset-password' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'users.manage', pool })
      const body = await readJsonBody(req)
      const result = await resetStaffTempPassword(pool, principal, body)
      sendJson(res, 200, result)
      return
    }

    if (action === 'staff-update' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'users.manage', pool })
      const body = await readJsonBody(req)
      const result = await updateStaffMembership(pool, principal, body)
      sendJson(res, 200, result)
      return
    }

    if (action === 'refresh' && method === 'POST') {
      const body = await readJsonBody<{ refreshToken?: string; clientType?: string }>(req)
      const cookies = parseCookies(req)
      const usedCookie = !body.refreshToken && Boolean(cookies.vertexia_refresh)
      if (usedCookie && !verifyCsrfCookieHeader(req)) {
        throw new AuthError(403, 'CsrfInvalid', 'Missing or invalid CSRF token.')
      }
      const token = body.refreshToken || cookies.vertexia_refresh || ''
      try {
        const result = await refreshSession(pool, token, {
          ipAddress: getClientIp(req),
          userAgent: getUserAgent(req),
        })
        const useCookies = body.clientType !== 'mobile' && (usedCookie || body.clientType === 'browser')
        const csrfToken = useCookies ? setAuthCookies(res, result.accessToken, result.refreshToken) : undefined
        sendJson(res, 200, {
          ...result,
          ...(useCookies ? { refreshToken: undefined, csrfToken } : {}),
        })
      } catch (err) {
        if (usedCookie) clearAuthCookies(res)
        throw err
      }
      return
    }

    if (action === 'logout' && method === 'POST') {
      const principal = await requireCloudAuth(req, { pool })
      await logoutSession(pool, principal)
      clearAuthCookies(res)
      sendJson(res, 200, { ok: true })
      return
    }

    if (action === 'logout-all' && method === 'POST') {
      const principal = await requireCloudAuth(req, { pool })
      const out = await logoutAllSessions(pool, principal)
      clearAuthCookies(res)
      sendJson(res, 200, { ok: true, ...out })
      return
    }

    if (action === 'forgot-password' && method === 'POST') {
      const body = await readJsonBody<{ email?: string }>(req)
      const out = await requestPasswordReset(pool, body.email, getClientIp(req))
      sendJson(res, 200, out)
      return
    }

    if (action === 'reset-password' && method === 'POST') {
      const body = await readJsonBody<{ token?: string; newPassword?: string }>(req)
      const out = await resetPasswordWithToken(pool, body.token, body.newPassword)
      clearAuthCookies(res)
      sendJson(res, 200, out)
      return
    }

    if (action === 'verify-password' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'settings.manage', pool })
      const body = await readJsonBody<{ password?: string }>(req)
      const pw = String(body.password || '')
      if (!pw) {
        throw new AuthError(400, 'ValidationError', 'Password is required.')
      }
      const userRow = await pool.registryDb.collection<any>('users').findOne({ id: principal.userId, isActive: true })
      if (!userRow || !(await verifyPassword(pw, String(userRow.passwordHash || '')))) {
        throw new AuthError(401, 'InvalidPassword', 'Incorrect login password.')
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (action === 'me' && method === 'GET') {
      const principal = await requireCloudAuth(req, { pool })
      sendJson(res, 200, { ok: true, principal })
      return
    }

    if (action === 'sessions' && method === 'GET') {
      const principal = await requireCloudAuth(req, { pool })
      const sessions = await listUserSessions(pool, principal)
      sendJson(res, 200, { sessions })
      return
    }

    if (action === 'sessions' && method === 'DELETE') {
      const principal = await requireCloudAuth(req, { pool })
      const id = getQueryParam(req, 'id')
      await revokeUserSession(pool, principal, id)
      sendJson(res, 200, { ok: true })
      return
    }

    if (action === 'activate-device' && method === 'POST') {
      const principal = await requireCloudAuth(req, { pool })
      const body = await readJsonBody<{ deviceProof?: unknown; deviceName?: unknown }>(req)
      const out = await activateShopDevice(pool, principal, body)
      sendJson(res, 200, out)
      return
    }

    if (action === 'devices' && method === 'GET') {
      const principal = await requireCloudAuth(req, { pool })
      const devices = await listDevices(pool, principal)
      sendJson(res, 200, { devices })
      return
    }

    if (action === 'devices' && method === 'DELETE') {
      const principal = await requireCloudAuth(req, { pool })
      const id = getQueryParam(req, 'id')
      await revokeDevice(pool, principal, id)
      sendJson(res, 200, { ok: true })
      return
    }

    sendJson(res, 404, { error: 'NotFound', message: 'Unknown auth endpoint.', statusCode: 404 })
  } catch (err) {
    handleApiError(res, err)
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  await handleAuthAction(req, res)
}
