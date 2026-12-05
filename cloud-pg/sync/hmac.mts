import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import { AuthError } from '../auth/service.mjs'
import { decryptNodeSecret } from './node-crypto.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HMAC_MAX_SKEW_MS = 5 * 60 * 1000

export interface VerifiedNodeContext {
  businessId: string
  shopUuid: string
  nodeId: string
  deviceId: string
}

export function signSyncPayload(secret: string, shopUuid: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', secret).update(`${shopUuid}|${timestamp}|${rawBody}`).digest('hex')
}

export async function verifyNodeHmacRequest(
  pool: Pool,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  nowMs = Date.now(),
): Promise<VerifiedNodeContext> {
  const shopHeader = String(headers['x-vertexia-shop-uuid'] || '').trim().toLowerCase()
  const nodeId = String(headers['x-vertexia-node-id'] || '').trim()
  const tsHeader = String(headers['x-vertexia-timestamp'] || '').trim()
  const sigHeader = String(headers['x-vertexia-signature'] || '').trim().toLowerCase()

  if (!shopHeader || !nodeId || !tsHeader || !/^[a-f0-9]{64}$/.test(sigHeader)) {
    throw new AuthError(401, 'UnauthorizedNode', 'Missing or malformed node HMAC headers.')
  }
  if (!UUID_RE.test(shopHeader)) {
    throw new AuthError(400, 'InvalidShopUuid', 'Invalid shop UUID format.')
  }
  if (nodeId.length > 120) {
    throw new AuthError(400, 'InvalidNodeId', 'Invalid node identifier.')
  }

  const tsMs = Number(tsHeader)
  if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > HMAC_MAX_SKEW_MS) {
    throw new AuthError(401, 'ReplayRejected', 'Node timestamp is outside the allowed 5-minute window.')
  }

  const bizRes = await pool.query<{ id: string; shop_uuid: string; is_active: boolean }>(
    'SELECT id, shop_uuid, is_active FROM businesses WHERE shop_uuid = $1 LIMIT 1',
    [shopHeader],
  )
  const biz = bizRes.rows[0]
  if (!biz || !biz.is_active) {
    throw new AuthError(403, 'UnknownBusiness', 'Business is not registered or is inactive.')
  }

  const devRes = await pool.query<{
    id: string
    is_revoked: boolean
    node_secret_enc: string | null
    credential_expires_at: Date | null
  }>(
    'SELECT id, is_revoked, node_secret_enc, credential_expires_at FROM devices WHERE business_id = $1 AND node_id = $2 LIMIT 1',
    [biz.id, nodeId],
  )
  const device = devRes.rows[0]
  if (!device) {
    throw new AuthError(401, 'NodeNotRegistered', 'POS node is not linked to this business. Owner sign-in is required.')
  }
  if (device.is_revoked) {
    throw new AuthError(403, 'NodeRevoked', 'This POS node has been revoked.')
  }
  if (device.credential_expires_at && new Date(device.credential_expires_at).getTime() <= nowMs) {
    throw new AuthError(401, 'NodeCredentialExpired', 'POS node credential has expired. Re-link with Owner sign-in.')
  }
  if (!device.node_secret_enc) {
    throw new AuthError(401, 'NodeCredentialMissing', 'POS node has no active credential.')
  }

  const nodeSecret = decryptNodeSecret(device.node_secret_enc)
  const expectedSig = signSyncPayload(nodeSecret, shopHeader, tsHeader, rawBody)
  const expectedBuf = Buffer.from(expectedSig, 'hex')
  const actualBuf = Buffer.from(sigHeader, 'hex')
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new AuthError(401, 'InvalidHmacSignature', 'Node HMAC signature verification failed.')
  }

  return {
    businessId: biz.id,
    shopUuid: biz.shop_uuid,
    nodeId,
    deviceId: device.id,
  }
}
