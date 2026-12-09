import { createHmac, timingSafeEqual } from 'node:crypto'
import type { BusinessRegistryRecord, MongoCloudContext } from '../db/client.mjs'
import { AuthError } from '../auth/errors.mjs'
import { decryptNodeSecret } from './node-crypto.mjs'

export interface VerifiedNodeContext {
  nodeId: string
  businessId: string
  shopUuid: string
  dbName: string
}

export async function verifyNodeHmacRequest(
  ctx: MongoCloudContext,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
): Promise<VerifiedNodeContext> {
  const getH = (k: string) => {
    const v = headers[k] ?? headers[k.toLowerCase()]
    return Array.isArray(v) ? String(v[0] || '') : String(v || '')
  }

  const shopHeader = getH('x-vertexia-shop-uuid').trim().toLowerCase()
  const nodeId = getH('x-vertexia-node-id').trim()
  const tsStr = getH('x-vertexia-timestamp').trim()
  const sig = getH('x-vertexia-signature').trim().toLowerCase()

  if (!shopHeader || !nodeId || !tsStr || !/^[a-f0-9]{64}$/.test(sig)) {
    throw new AuthError(401, 'MissingNodeAuth', 'Sync node HMAC authentication headers are required.')
  }

  const ts = Number(tsStr)
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) {
    throw new AuthError(401, 'ExpiredRequest', 'Sync node request timestamp expired.')
  }

  const biz = await ctx.registryDb
    .collection<BusinessRegistryRecord>('businesses')
    .findOne({ shopUuid: shopHeader })
  if (!biz) {
    throw new AuthError(403, 'UnknownBusiness', 'Business is not registered.')
  }

  const node = await ctx.registryDb.collection<any>('sync_nodes').findOne({ businessId: biz.id, nodeId })
  if (!node || node.isRevoked) {
    throw new AuthError(401, 'NodeRevoked', 'Sync node is not registered or has been revoked.')
  }

  const secret = decryptNodeSecret(String(node.nodeSecretEncrypted || ''))
  const expected = createHmac('sha256', secret).update(`${shopHeader}|${tsStr}|${rawBody}`).digest('hex')
  if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new AuthError(401, 'InvalidNodeSignature', 'Sync node HMAC signature mismatch.')
  }

  await ctx.registryDb.collection('sync_nodes').updateOne(
    { nodeId },
    { $set: { lastSyncAt: new Date().toISOString() } },
  ).catch(() => {})

  return {
    nodeId,
    businessId: biz.id,
    shopUuid: biz.shopUuid,
    dbName: biz.dbName,
  }
}
