import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AuthRepository } from '../electron/database/auth.mjs'
import type { CloudRemoteSessionManager } from '../electron/sync/remote-pos-adapter.mjs'
import type { CloudLicenseClient } from '../electron/licensing/cloudClient.mjs'
import type { AuthSession } from '../src/types/auth.js'
import { isLoopbackIp } from './auth-guard.mjs'
import {
  clearSessionCookie,
  getSessionToken,
  isSecureRequest,
  setSessionCookie,
  validateOrigin,
} from './server.mjs'

const IDLE_TTL_MS = 30 * 60 * 1000
const ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000

type RemoteCookieRecord = {
  id: string
  createdAt: number
  lastActiveAt: number
}

type RemoteRouteMapping = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  channel: string
  mapArgs: (request: FastifyRequest) => unknown[]
  mapResponse?: (result: unknown) => unknown
}

function sanitizeSessionForBrowser(session: AuthSession): AuthSession {
  const { sessionToken: _hidden, ...rest } = session
  return { ...rest, mode: 'cloud_remote' }
}

function queryObj(request: FastifyRequest): Record<string, string> {
  return (request.query || {}) as Record<string, string>
}

function bodyObj(request: FastifyRequest): Record<string, any> {
  return (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, any>
}

// Explicit HTTP allowlist for Cloud Remote Mode (never maps arbitrary paths to IPC channels)
const REMOTE_ROUTE_ALLOWLIST: RemoteRouteMapping[] = [
  { method: 'GET', path: '/api/licensing/status', channel: 'licensing:status', mapArgs: () => [] },
  {
    method: 'GET',
    path: '/api/cloud-license/status',
    channel: 'licensing:status',
    mapArgs: () => [],
    mapResponse: () => ({ status: 'active', accessAllowed: true, cloudRemoteMode: true }),
  },
  { method: 'GET', path: '/api/system/support-info', channel: 'system:get-support-info', mapArgs: () => [] },
  { method: 'GET', path: '/api/sync/status', channel: 'sync:get-status', mapArgs: () => [] },
  { method: 'GET', path: '/api/branches/list', channel: 'branches:list', mapArgs: () => [] },
  { method: 'POST', path: '/api/transfers/list', channel: 'transfers:list', mapArgs: req => [bodyObj(req)] },
  { method: 'GET', path: '/api/backup/status', channel: 'backup:get-status', mapArgs: () => [] },

  // Auth & Staff Management
  {
    method: 'POST',
    path: '/api/auth/select-branch',
    channel: 'auth:select-branch',
    mapArgs: req => [bodyObj(req).branchId],
    mapResponse: res => ({ ok: true, session: sanitizeSessionForBrowser(res as AuthSession) }),
  },
  { method: 'GET', path: '/api/auth/users', channel: 'auth:list-users', mapArgs: () => [] },
  { method: 'POST', path: '/api/auth/users', channel: 'auth:create-user', mapArgs: req => [bodyObj(req)] },
  { method: 'PUT', path: '/api/auth/users', channel: 'auth:update-user', mapArgs: req => [bodyObj(req)] },
  {
    method: 'POST',
    path: '/api/auth/users/reset-password',
    channel: 'auth:reset-password',
    mapArgs: req => [bodyObj(req).userId, bodyObj(req).password],
  },
  {
    method: 'POST',
    path: '/api/auth/verify-password',
    channel: 'auth:verify-password',
    mapArgs: req => [bodyObj(req).password],
  },
  {
    method: 'POST',
    path: '/api/auth/update-business',
    channel: 'auth:update-business',
    mapArgs: req => [bodyObj(req)],
    mapResponse: res => ({ ok: true, session: sanitizeSessionForBrowser(res as AuthSession) }),
  },

  // Dashboard
  { method: 'POST', path: '/api/dashboard/snapshot', channel: 'dashboard:get-snapshot', mapArgs: req => [bodyObj(req)] },
  {
    method: 'GET',
    path: '/api/dashboard/search',
    channel: 'dashboard:search',
    mapArgs: req => [queryObj(req).term || '', queryObj(req).branchId || ''],
  },

  // POS & Cash Shifts
  { method: 'GET', path: '/api/pos/bootstrap', channel: 'pos:get-bootstrap', mapArgs: req => [queryObj(req).branchId || ''] },
  { method: 'POST', path: '/api/pos/sale', channel: 'pos:complete-sale', mapArgs: req => [bodyObj(req)] },
  {
    method: 'POST',
    path: '/api/pos/hold',
    channel: 'pos:hold-sale',
    mapArgs: req => [bodyObj(req).branchId, bodyObj(req).customerId, bodyObj(req).lines],
  },
  { method: 'POST', path: '/api/pos/resume-held', channel: 'pos:resume-held-sale', mapArgs: req => [bodyObj(req).id] },
  {
    method: 'POST',
    path: '/api/pos/open-shift',
    channel: 'pos:open-shift',
    mapArgs: req => {
      const b = bodyObj(req)
      return [b.branchId, b.openingCashPaisa, b.operationId, b.note, b.counterId]
    },
  },
  {
    method: 'POST',
    path: '/api/pos/product',
    channel: 'pos:create-product',
    mapArgs: req => [bodyObj(req).branchId, bodyObj(req).input],
  },
  { method: 'POST', path: '/api/pos/customer', channel: 'pos:create-customer', mapArgs: req => [bodyObj(req)] },
  { method: 'GET', path: '/api/cash/snapshot', channel: 'cash:get-snapshot', mapArgs: req => [queryObj(req).branchId || ''] },
  { method: 'POST', path: '/api/cash/close-shift', channel: 'cash:close-shift', mapArgs: req => [bodyObj(req)] },

  // Products & Retail / Inventory / Purchases / Suppliers
  { method: 'POST', path: '/api/products/list', channel: 'products:list', mapArgs: req => [bodyObj(req)] },
  {
    method: 'POST',
    path: '/api/products/save',
    channel: 'products:save',
    mapArgs: req => [bodyObj(req).branchId, bodyObj(req).input],
  },
  {
    method: 'POST',
    path: '/api/products/toggle-status',
    channel: 'products:toggle-status',
    mapArgs: req => [bodyObj(req).branchId, bodyObj(req).id],
  },
  {
    method: 'POST',
    path: '/api/products/delete',
    channel: 'products:delete',
    mapArgs: req => [bodyObj(req).branchId, bodyObj(req).id],
  },
  { method: 'GET', path: '/api/retail/snapshot', channel: 'retail:get-snapshot', mapArgs: req => [queryObj(req).branchId || ''] },
  { method: 'POST', path: '/api/retail/adjust-stock', channel: 'retail:adjust-stock', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/retail/receive-purchase', channel: 'retail:receive-purchase', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/retail/pay-supplier', channel: 'retail:pay-supplier', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/retail/create-supplier', channel: 'retail:create-supplier', mapArgs: req => [bodyObj(req)] },

  // Sales & Returns
  { method: 'POST', path: '/api/sales/snapshot', channel: 'sales:get-snapshot', mapArgs: req => [bodyObj(req)] },
  {
    method: 'GET',
    path: '/api/sales/detail',
    channel: 'sales:get-detail',
    mapArgs: req => [queryObj(req).branchId || '', queryObj(req).saleId || ''],
  },
  {
    method: 'GET',
    path: '/api/sales/find-by-invoice',
    channel: 'sales:find-by-invoice',
    mapArgs: req => [queryObj(req).branchId || '', queryObj(req).invoiceNumber || ''],
  },
  { method: 'POST', path: '/api/sales/return', channel: 'sales:create-return', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/sales/returns', channel: 'sales:list-returns', mapArgs: req => [bodyObj(req)] },

  // Customers & Expenses & Reports
  { method: 'POST', path: '/api/customers/list', channel: 'customers:list', mapArgs: req => [bodyObj(req)] },
  {
    method: 'GET',
    path: '/api/customers/detail',
    channel: 'customers:detail',
    mapArgs: req => [queryObj(req).branchId || '', queryObj(req).customerId || '', Number(queryObj(req).page || 1)],
  },
  {
    method: 'GET',
    path: '/api/customers/receipt',
    channel: 'customers:receipt',
    mapArgs: req => [queryObj(req).branchId || '', queryObj(req).receiptId || ''],
  },
  { method: 'POST', path: '/api/customers/create', channel: 'customers:create', mapArgs: req => [bodyObj(req)] },
  { method: 'PUT', path: '/api/customers/update', channel: 'customers:update', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/customers/collect', channel: 'customers:collect', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/expenses/list', channel: 'expenses:list', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/expenses/post', channel: 'expenses:post', mapArgs: req => [bodyObj(req)] },
  { method: 'POST', path: '/api/reports/snapshot', channel: 'reports:snapshot', mapArgs: req => [bodyObj(req)] },
  { method: 'GET', path: '/api/reports/valuation', channel: 'reports:valuation', mapArgs: req => [queryObj(req).branchId || ''] },
]

export function registerRemoteModeInterceptor(
  app: FastifyInstance,
  auth: AuthRepository,
  remotePos: CloudRemoteSessionManager,
  cloudLicenseClient?: CloudLicenseClient,
): { resolveSession: (token: string, touch?: boolean) => AuthSession | null } {
  const cookieSessions = new Map<string, RemoteCookieRecord>()
  const routeIndex = new Map<string, RemoteRouteMapping>()
  for (const r of REMOTE_ROUTE_ALLOWLIST) {
    routeIndex.set(`${r.method} ${r.path}`, r)
  }

  const resolveCookieRecord = (raw: string | null | undefined, touch = true): RemoteCookieRecord | null => {
    if (!raw) return null
    const rec = cookieSessions.get(raw)
    if (!rec) return null
    const now = Date.now()
    if (now - rec.createdAt > ABSOLUTE_TTL_MS || now - rec.lastActiveAt > IDLE_TTL_MS || !remotePos.isActive()) {
      cookieSessions.delete(raw)
      return null
    }
    if (touch) rec.lastActiveAt = now
    return rec
  }

  const getValidCookie = (request: FastifyRequest): RemoteCookieRecord | null => {
    return resolveCookieRecord(getSessionToken(request), true)
  }

  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    const pathname = request.url.split('?')[0]
    if (
      !pathname.startsWith('/api/') ||
      pathname === '/api/health' ||
      pathname === '/api/licensing/status' ||
      pathname === '/api/cloud-license/status' ||
      pathname === '/api/cloud-license/register' ||
      pathname === '/api/cloud-license/activate' ||
      pathname === '/api/cloud-license/refresh'
    ) {
      return
    }

    // Once local SQLite setup is explicitly completed on a Main Shop PC, Remote Mode never intercepts
    if (!auth.status().needsSetup) return

    // Explicit Main Shop PC initialization: only allowed when no Remote Mode session is active
    if (request.method === 'POST' && pathname === '/api/auth/setup') {
      if (remotePos.isActive() || getValidCookie(request)) {
        return reply.status(403).send({
          error: 'RemoteModeSetupForbidden',
          message: 'Store setup is disabled while signed into Cloud Remote Mode.',
          statusCode: 403,
        })
      }
      return
    }

    if (request.method === 'GET' && pathname === '/api/auth/status') {
      const rec = getValidCookie(request)
      const current = rec ? remotePos.currentSession() : null
      if (!rec || !current) {
        return reply.send({
          ok: true,
          needsSetup: true,
          mode: 'cloud_remote',
          businessName: 'Vertexia Retail POS',
          session: null,
        })
      }
      return reply.send({
        ok: true,
        needsSetup: false,
        mode: 'cloud_remote',
        businessName: current.businessName,
        session: sanitizeSessionForBrowser(current),
      })
    }

    if (request.method === 'POST' && pathname === '/api/auth/login') {
      if (!isLoopbackIp(request.ip)) {
        return reply.status(403).send({
          error: 'ForbiddenNetwork',
          message: 'Cloud Remote login is restricted to the local device.',
          statusCode: 403,
        })
      }
      if (!validateOrigin(request)) {
        return reply.status(403).send({
          error: 'Forbidden',
          message: 'Cross-origin request blocked.',
          statusCode: 403,
        })
      }
      if (getValidCookie(request) || remotePos.isActive()) {
        return reply.status(409).send({
          error: 'AlreadySignedIn',
          message: 'Sign out before switching accounts.',
          statusCode: 409,
        })
      }
      const b = bodyObj(request)
      if (typeof b.username !== 'string' || typeof b.password !== 'string') {
        return reply.status(400).send({
          error: 'BadRequest',
          message: 'Username and password are required.',
          statusCode: 400,
        })
      }
      try {
        const session = await remotePos.login(b.username, b.password)
        const reg = remotePos.getLicenseRegistration()
        if (reg && cloudLicenseClient) {
          const existingReg = cloudLicenseClient.getRegistration()
          if (!existingReg?.businessId || existingReg.businessId !== reg.businessId) {
            cloudLicenseClient.saveRegistration(reg)
          }
        }
        // Fresh opaque cookie ID on every login (session fixation protection)
        const opaqueId = randomBytes(32).toString('base64url')
        const now = Date.now()
        cookieSessions.clear()
        cookieSessions.set(opaqueId, { id: opaqueId, createdAt: now, lastActiveAt: now })
        setSessionCookie(reply, opaqueId, isSecureRequest(request))
        return reply.send({ ok: true, session: sanitizeSessionForBrowser(session) })
      } catch (err: any) {
        return reply.status(401).send({
          error: 'AuthenticationFailed',
          message: err?.message || 'Invalid username or password.',
          statusCode: 401,
        })
      }
    }

    if (request.method === 'POST' && pathname === '/api/auth/logout') {
      if (!validateOrigin(request)) {
        return reply.status(403).send({ error: 'Forbidden', message: 'Cross-origin request blocked.', statusCode: 403 })
      }
      const raw = getSessionToken(request)
      if (raw) cookieSessions.delete(raw)
      cookieSessions.clear()
      clearSessionCookie(reply, isSecureRequest(request))
      await remotePos.logout()
      return reply.send({ ok: true })
    }

    // All other /api/* endpoints require a valid opaque Remote Mode session cookie
    const rec = getValidCookie(request)
    if (!rec) {
      return reply.status(401).send({
        error: 'Unauthorized',
        message: 'Session expired. Sign in again.',
        statusCode: 401,
      })
    }

    if (request.method === 'POST' && pathname === '/api/auth/change-password') {
      if (!validateOrigin(request)) {
        return reply.status(403).send({ error: 'Forbidden', message: 'Cross-origin request blocked.', statusCode: 403 })
      }
      const b = bodyObj(request)
      try {
        const updated = await remotePos.changePassword(String(b.currentPassword ?? ''), String(b.newPassword ?? ''))
        return reply.send({ ok: true, session: sanitizeSessionForBrowser(updated) })
      } catch (err: any) {
        return reply.status(400).send({
          error: 'PasswordChangeError',
          message: err?.message || 'Password could not be changed.',
          statusCode: 400,
        })
      }
    }

    // Also support DELETE /api/auth/users/:id explicitly
    if (request.method === 'DELETE' && pathname.startsWith('/api/auth/users/')) {
      try {
        remotePos.authorize('auth:delete-user')
        const id = decodeURIComponent(pathname.slice('/api/auth/users/'.length))
        const result = await remotePos.handleChannel('auth:delete-user', [id])
        return reply.send(result)
      } catch (err: any) {
        const msg = err?.message || 'Operation failed.'
        const code = /permission|Main PC/i.test(msg) ? 403 : 400
        return reply.status(code).send({ error: 'RemoteModeError', message: msg, statusCode: code })
      }
    }

    // Also support DELETE /api/pos/held/:id explicitly
    if (request.method === 'DELETE' && pathname.startsWith('/api/pos/held/')) {
      try {
        remotePos.authorize('pos:delete-held-sale')
        const id = decodeURIComponent(pathname.slice('/api/pos/held/'.length))
        const result = await remotePos.handleChannel('pos:delete-held-sale', [id])
        return reply.send(result)
      } catch (err: any) {
        const msg = err?.message || 'Operation failed.'
        const code = /permission|Main PC/i.test(msg) ? 403 : 400
        return reply.status(code).send({ error: 'RemoteModeError', message: msg, statusCode: code })
      }
    }

    const mapping = routeIndex.get(`${request.method} ${pathname}`)
    if (!mapping) {
      return reply.status(403).send({
        error: 'RemoteModeUnsupported',
        message: 'This operation is only available on the Shop Main PC.',
        statusCode: 403,
      })
    }

    try {
      remotePos.authorize(mapping.channel)
      const result = await remotePos.handleChannel(mapping.channel, mapping.mapArgs(request))
      return reply.send(mapping.mapResponse ? mapping.mapResponse(result) : result)
    } catch (err: any) {
      const msg = err?.message || 'Operation failed.'
      const code = /Sign in|expired/i.test(msg) ? 401 : /permission|Main PC|temporary password/i.test(msg) ? 403 : 400
      return reply.status(code).send({ error: 'RemoteModeError', message: msg, statusCode: code })
    }
  })

  return {
    resolveSession: (token: string, touch = false): AuthSession | null => {
      if (!auth.status().needsSetup) return null
      const rec = resolveCookieRecord(token, touch)
      if (!rec) return null
      return remotePos.currentSession()
    },
  }
}
