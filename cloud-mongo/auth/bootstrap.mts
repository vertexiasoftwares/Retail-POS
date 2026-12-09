import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import type { BusinessRegistryRecord, MongoCloudContext } from '../db/client.mjs'
import { provisionBusinessDatabase, resolveBusinessDbName } from '../db/client.mjs'
import { encryptNodeSecret, generatePerNodeSecret } from '../sync/node-crypto.mjs'
import { hashPassword, verifyPassword } from './crypto.mjs'
import { AuthError } from './errors.mjs'

export const DEFAULT_VERTEXIA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAko1NXv+rCcEV5i+tiDXiB/wm8HI3hS6nkgGNe5aiLdQ=
-----END PUBLIC KEY-----
`

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/

export interface SignedLicenseReceiptPayload {
  version: number
  product: string
  licenseId: string
  businessId?: string
  machineId?: string
  installationId?: string
  expiresAt?: number | null
  issuedAt?: number
  status?: string
}

function getVertexiaReceiptPublicKeyPem(): string {
  const override = String(process.env.VERTEXIA_RECEIPT_PUBLIC_KEY || process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEY || '').trim()
  return override || DEFAULT_VERTEXIA_PUBLIC_KEY
}

function normalizeUuid(raw: unknown, label: string): string {
  const val = String(raw || '').trim().toLowerCase()
  if (!UUID_RE.test(val)) {
    throw new AuthError(400, 'ValidationError', `${label} must be a valid UUID.`)
  }
  return val
}

function normalizeUsername(raw: unknown): string {
  const val = String(raw || '').trim().toLowerCase()
  if (!USERNAME_RE.test(val)) {
    throw new AuthError(400, 'ValidationError', 'Owner username must be 3-64 characters (letters, numbers, dots, underscores, dashes).')
  }
  return val
}

function computePublicKeyFingerprint(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new AuthError(400, 'InvalidDeviceKey', 'Device public key must be Ed25519.')
  }
  const der = key.export({ type: 'spki', format: 'der' }) as Buffer
  return createHash('sha256').update(der).digest('hex')
}

export function verifyLicenseOrTrialReceipt(receipt: string, _expectedInstallationId?: string): SignedLicenseReceiptPayload {
  const parts = String(receipt || '').trim().split('.')
  if (parts.length !== 2 || parts[0].length > 20_000) {
    throw new AuthError(401, 'InvalidLicenseReceipt', 'Signed Vertexia license receipt is invalid.')
  }
  const pubKey = createPublicKey(getVertexiaReceiptPublicKeyPem())
  const ok = verify(null, Buffer.from(parts[0]), pubKey, Buffer.from(parts[1], 'base64url'))
  if (!ok) {
    throw new AuthError(401, 'InvalidLicenseReceipt', 'License receipt Ed25519 signature verification failed.')
  }
  const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as SignedLicenseReceiptPayload
  if (!payload || payload.version !== 1 || payload.product !== 'retail-pos' || !payload.licenseId) {
    throw new AuthError(403, 'InvalidLicenseProduct', 'Receipt is not a valid Vertexia Retail POS license.')
  }
  if (payload.status && payload.status !== 'ACTIVE' && payload.status !== 'TRIAL') {
    throw new AuthError(403, 'LicenseInactive', `License status '${payload.status}' cannot connect to cloud.`)
  }
  if (typeof payload.expiresAt === 'number' && payload.expiresAt > 0 && payload.expiresAt <= Date.now()) {
    throw new AuthError(403, 'LicenseExpired', 'This Vertexia Retail POS license has expired.')
  }
  return payload
}

export async function issueBootstrapChallenge() {
  throw new AuthError(410, 'BootstrapDeprecated', 'Use automatic Owner login or auto-connect.')
}

export async function completeShopBootstrap() {
  throw new AuthError(410, 'BootstrapDeprecated', 'Use automatic Owner login or auto-connect.')
}

export async function autoConnectShop(
  ctx: MongoCloudContext,
  input: {
    shopUuid?: unknown
    nodeId?: unknown
    installationId?: unknown
    devicePublicKeyPem?: unknown
    deviceName?: unknown
    appVersion?: unknown
    platform?: unknown
    licenseReceipt?: unknown
    timestamp?: unknown
    signature?: unknown
    business?: {
      name?: unknown
      city?: unknown
      phone?: unknown
      shopCode?: unknown
      allowNegativeStock?: unknown
    }
    owner?: {
      localUserId?: unknown
      fullName?: unknown
      username?: unknown
      password?: unknown
      email?: unknown
    }
  },
): Promise<{
  ok: true
  existingShop: boolean
  business: { id: string; shopUuid: string; shopCode: string | null; name: string }
  nodeId: string
  nodeSecret: string
}> {
  const shopUuid = normalizeUuid(input.shopUuid, 'shopUuid')
  const nodeId = String(input.nodeId || '').trim()
  const installationId = String(input.installationId || '').trim()
  const devicePubPem = String(input.devicePublicKeyPem || '').trim()
  const ownerUsername = normalizeUsername(input.owner?.username)
  const ownerLocalUserId = String(input.owner?.localUserId || '').trim()
  const ownerFullName = String(input.owner?.fullName || '').trim()
  const ownerPassword = String(input.owner?.password || '')
  const ownerEmail = input.owner?.email ? String(input.owner.email).trim().toLowerCase() : null
  const businessName = String(input.business?.name || '').trim()
  const timestamp = Number(input.timestamp ?? 0)
  const signature = String(input.signature || '').trim()

  if (!nodeId || !installationId || !ownerLocalUserId || !ownerFullName || !businessName || !signature) {
    throw new AuthError(400, 'ValidationError', 'Missing required auto-connect fields.')
  }
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60_000) {
    throw new AuthError(401, 'ExpiredRequest', 'Auto-connect request timestamp expired.')
  }
  if (ownerPassword.length < 4 || ownerPassword.length > 128) {
    throw new AuthError(400, 'InvalidPassword', 'Owner password must be 4-128 characters.')
  }

  computePublicKeyFingerprint(devicePubPem)
  const receipt = verifyLicenseOrTrialReceipt(String(input.licenseReceipt || ''), installationId)

  const canonical = `v1:auto-connect:${shopUuid}:${nodeId}:${ownerUsername}:${timestamp}`
  const sigValid = verify(null, Buffer.from(canonical, 'utf8'), createPublicKey(devicePubPem), Buffer.from(signature, 'base64url'))
  if (!sigValid) {
    throw new AuthError(401, 'InvalidDeviceSignature', 'Device Ed25519 signature verification failed.')
  }

  const revLic = await ctx.registryDb.collection('revoked_licenses').findOne({ licenseId: receipt.licenseId })
  if (revLic) {
    throw new AuthError(403, 'LicenseRevoked', 'This Vertexia license has been revoked.')
  }

  let biz: BusinessRegistryRecord | null = (await ctx.registryDb
    .collection<BusinessRegistryRecord>('businesses')
    .findOne({ shopUuid })) as BusinessRegistryRecord | null
  let userId = ''
  const existingShop = Boolean(biz)
  const nowIso = new Date().toISOString()

  if (biz) {
    const mem = await ctx.registryDb.collection<any>('business_memberships').findOne({
      businessId: biz.id,
      username: ownerUsername,
    })
    const user = mem ? await ctx.registryDb.collection<any>('users').findOne({ id: mem.userId }) : null
    if (!mem || mem.roleCode !== 'OWNER' || !mem.isActive || !user || !(await verifyPassword(ownerPassword, String(user.passwordHash || '')))) {
      throw new AuthError(401, 'InvalidCredentials', 'Owner credentials do not match the existing Cloud shop.')
    }
    userId = user.id
    await provisionBusinessDatabase(ctx.client, biz.id, biz.dbName)
    if (receipt.businessId && biz.licenseBusinessId !== String(receipt.businessId).trim().slice(0, 120)) {
      const nextLicId = String(receipt.businessId).trim().slice(0, 120)
      await ctx.registryDb.collection('businesses').updateOne(
        { id: biz.id },
        { $set: { licenseBusinessId: nextLicId, updatedAt: nowIso } },
      )
      biz = { ...biz, licenseBusinessId: nextLicId }
    }
  } else {
    const businessId = randomUUID()
    const dbName = resolveBusinessDbName(businessId)
    await provisionBusinessDatabase(ctx.client, businessId, dbName)

    const shopCode = input.business?.shopCode ? String(input.business.shopCode).trim().toUpperCase().slice(0, 32) : null
    const newBiz: BusinessRegistryRecord = {
      id: businessId,
      shopUuid,
      shopCode,
      licenseBusinessId: receipt.businessId ? String(receipt.businessId).trim().slice(0, 120) : null,
      dbName,
      name: businessName.slice(0, 120),
      city: String(input.business?.city || '').trim().slice(0, 80),
      phone: String(input.business?.phone || '').trim().slice(0, 40),
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      allowNegativeStock: Boolean(input.business?.allowNegativeStock),
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    await ctx.registryDb.collection('businesses').insertOne(newBiz)
    biz = newBiz

    userId = randomUUID()
    const passwordHash = await hashPassword(ownerPassword)
    await ctx.registryDb.collection('users').insertOne({
      id: userId,
      ...(ownerEmail ? { email: ownerEmail } : {}),
      fullName: ownerFullName.slice(0, 100),
      passwordHash,
      isActive: true,
      emailVerified: false,
      failedAttempts: 0,
      lockedUntil: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    await ctx.registryDb.collection('business_memberships').insertOne({
      businessId,
      userId,
      localUserId: ownerLocalUserId,
      username: ownerUsername,
      roleCode: 'OWNER',
      permissions: null,
      allowedTabs: null,
      isActive: true,
      mustChangePassword: false,
      securityVersion: 1,
      credentialVersion: 1,
      updatedAt: nowIso,
    })
  }

  const nodeSecret = generatePerNodeSecret()
  const encryptedSecret = encryptNodeSecret(nodeSecret)
  const deviceId = randomUUID()

  await ctx.registryDb.collection('devices').updateOne(
    { businessId: biz.id, nodeId },
    {
      $setOnInsert: { id: deviceId, createdAt: nowIso },
      $set: {
        userId,
        installationId,
        deviceType: 'sync_node',
        deviceName: String(input.deviceName || 'Shop Main PC').slice(0, 100),
        platform: String(input.platform || '').slice(0, 60),
        appVersion: String(input.appVersion || '').slice(0, 30),
        isRevoked: false,
        lastSeenAt: nowIso,
      },
    },
    { upsert: true },
  )

  await ctx.registryDb.collection('sync_nodes').updateOne(
    { nodeId },
    {
      $set: {
        nodeId,
        businessId: biz.id,
        shopUuid: biz.shopUuid,
        installationId,
        devicePublicKeyPem: devicePubPem,
        nodeSecretEncrypted: encryptedSecret,
        nodeSecretKeyVersion: 1,
        isRevoked: false,
        lastSyncAt: nowIso,
        updatedAt: nowIso,
      },
      $setOnInsert: { createdAt: nowIso },
    },
    { upsert: true },
  )

  await ctx.registryDb.collection('audit_logs').insertOne({
    id: randomUUID(),
    businessId: biz.id,
    actorUserId: userId,
    deviceId,
    category: 'Security',
    action: existingShop ? 'auth.auto_connect_reconnect' : 'auth.auto_connect_provision',
    targetId: nodeId,
    metadata: { shopUuid: biz.shopUuid, dbName: biz.dbName, existingShop },
    createdAt: nowIso,
  })

  return {
    ok: true,
    existingShop,
    business: {
      id: biz.id,
      shopUuid: biz.shopUuid,
      shopCode: biz.shopCode ?? null,
      name: biz.name,
    },
    nodeId,
    nodeSecret,
  }
}
