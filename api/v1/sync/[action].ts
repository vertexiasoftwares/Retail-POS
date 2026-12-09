import { verifyLicenseOrTrialReceipt } from '../../../cloud-mongo/auth/bootstrap.mjs'
import { AuthError } from '../../../cloud-mongo/auth/errors.mjs'
import { getMongoContext, type MongoCloudContext } from '../../../cloud-mongo/db/client.mjs'
import { verifyNodeHmacRequest } from '../../../cloud-mongo/sync/hmac.mjs'
import {
  getSyncStatus,
  pullSyncEvents,
  pullStaffCredentials,
  pushSyncBatch,
  provisionStaffUsers,
  registerSyncNode,
  syncOwnerCredentials,
  type IncomingSyncEvent,
  type ProvisionStaffInput,
} from '../../../cloud-mongo/sync/service.mjs'
import { requireCloudAuth } from '../_lib/auth-middleware.js'
import {
  applySecurityAndCors,
  handleApiError,
  parseCookies,
  readRawBody,
  sendJson,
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

function parseJsonSafe<T = Record<string, unknown>>(raw: string): T {
  if (!raw.trim()) return {} as T
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new AuthError(400, 'InvalidJson', 'Malformed JSON request body.')
  }
}

export async function handleSyncAction(
  req: ApiRequest,
  res: ApiResponse,
  ctxOverride?: MongoCloudContext,
): Promise<void> {
  if (!applySecurityAndCors(req, res)) return

  const action = resolveAction(req)
  const method = String(req.method || 'GET').toUpperCase()
  const pool = ctxOverride ?? (await getMongoContext())

  try {
    if (action === 'register-node' && method === 'POST') {
      const principal = await requireCloudAuth(req, {
        permission: 'devices.manage',
        pool,
      })
      const rawBody = await readRawBody(req)
      const body = parseJsonSafe<{
        nodeId?: string
        shopUuid?: string
        deviceName?: string
        appVersion?: string
        platform?: string
      }>(rawBody)
      const headerNodeId = typeof req.headers['x-vertexia-node-id'] === 'string' ? req.headers['x-vertexia-node-id'].trim() : ''
      const headerShopUuid = typeof req.headers['x-vertexia-shop-uuid'] === 'string' ? req.headers['x-vertexia-shop-uuid'].trim() : ''
      const reg = await registerSyncNode(pool, principal, {
        nodeId: body.nodeId || headerNodeId,
        shopUuid: body.shopUuid || headerShopUuid,
        deviceName: body.deviceName,
        appVersion: body.appVersion,
        platform: body.platform,
      })
      sendJson(res, 200, reg)
      return
    }

    if (action === 'push' && method === 'POST') {
      const rawBody = await readRawBody(req)
      const nodeCtx = await verifyNodeHmacRequest(pool, req.headers, rawBody)

      if (req.headers.authorization?.startsWith('Bearer ')) {
        await requireCloudAuth(req, {
          pool,
          requestedBusinessId: nodeCtx.businessId,
        })
      }

      const body = parseJsonSafe<{ events?: IncomingSyncEvent[] }>(rawBody)
      const result = await pushSyncBatch(pool, nodeCtx, body.events ?? [])
      sendJson(res, 200, result)
      return
    }

    if (action === 'pull' && method === 'POST') {
      const rawBody = await readRawBody(req)
      const nodeCtx = await verifyNodeHmacRequest(pool, req.headers, rawBody)

      if (req.headers.authorization?.startsWith('Bearer ')) {
        await requireCloudAuth(req, {
          pool,
          requestedBusinessId: nodeCtx.businessId,
        })
      }

      const body = parseJsonSafe<{ sinceSeq?: number; limit?: number; originFilter?: 'all' | 'cloud_owner' | 'exclude_self' }>(rawBody)
      const result = await pullSyncEvents(pool, nodeCtx, { afterSeq: body.sinceSeq ?? 0, limit: body.limit })
      sendJson(res, 200, result)
      return
    }

    if (action === 'provision-users' && method === 'POST') {
      const rawBody = await readRawBody(req)
      const nodeCtx = await verifyNodeHmacRequest(pool, req.headers, rawBody)
      const body = parseJsonSafe<{ users?: ProvisionStaffInput[]; licenseReceipt?: string }>(rawBody)
      const result = await provisionStaffUsers(pool, nodeCtx, body.users ?? [])
      if (typeof body.licenseReceipt === 'string' && body.licenseReceipt.trim()) {
        try {
          const verifiedReceipt = verifyLicenseOrTrialReceipt(body.licenseReceipt.trim())
          if (verifiedReceipt.businessId) {
            await pool.registryDb.collection('businesses').updateOne(
              { id: nodeCtx.businessId },
              { $set: { licenseBusinessId: String(verifiedReceipt.businessId).trim().slice(0, 120), updatedAt: new Date().toISOString() } },
            )
          }
        } catch {
          // Ignore invalid optional licenseReceipt without failing staff provisioning
        }
      }
      sendJson(res, 200, result)
      return
    }

    if (action === 'sync-owner' && method === 'POST') {
      const rawBody = await readRawBody(req)
      const nodeCtx = await verifyNodeHmacRequest(pool, req.headers, rawBody)
      const body = parseJsonSafe<{ localUserId?: string; username?: string; fullName?: string; passwordHash?: string }>(rawBody)
      const result = await syncOwnerCredentials(pool, nodeCtx, body)
      sendJson(res, 200, result)
      return
    }

    if (action === 'pull-credentials' && method === 'POST') {
      const rawBody = await readRawBody(req)
      const nodeCtx = await verifyNodeHmacRequest(pool, req.headers, rawBody)
      const result = await pullStaffCredentials(pool, nodeCtx)
      sendJson(res, 200, result)
      return
    }

    if (action === 'status' && method === 'GET') {
      const hasNodeHeaders = Boolean(req.headers['x-vertexia-signature'] && req.headers['x-vertexia-shop-uuid'])
      const hasBearerOrCookie = Boolean(req.headers.authorization?.startsWith('Bearer ') || parseCookies(req).vertexia_access)

      let businessId = ''
      if (hasBearerOrCookie) {
        const principal = await requireCloudAuth(req, { permission: 'sync.read', pool })
        businessId = principal.businessId
      } else if (hasNodeHeaders) {
        const nodeCtx = await verifyNodeHmacRequest(pool, req.headers, '')
        businessId = nodeCtx.businessId
      } else {
        throw new AuthError(401, 'Unauthorized', 'Authentication or node HMAC signature is required.')
      }

      const status = await getSyncStatus(pool, businessId)
      sendJson(res, 200, status)
      return
    }

    sendJson(res, 404, { error: 'NotFound', message: 'Unknown sync endpoint.', statusCode: 404 })
  } catch (err) {
    handleApiError(res, err)
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  await handleSyncAction(req, res)
}
