import { createHash, createPublicKey, verify } from 'node:crypto'
import type { Pool } from 'pg'
import { withPgTransaction } from '../db/pool.mjs'
import { decryptNodeSecret, encryptNodeSecret, generatePerNodeSecret } from '../sync/node-crypto.mjs'
import { hashPassword, sha256Hex } from './crypto.mjs'
import { AuthError } from './service.mjs'

export const DEFAULT_VERTEXIA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAko1NXv+rCcEV5i+tiDXiB/wm8HI3hS6nkgGNe5aiLdQ=
-----END PUBLIC KEY-----
`

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/
const CHALLENGE_TTL_MS = 120_000
const IDEMPOTENT_RETRY_WINDOW_MS = 15 * 60 * 1000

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

export interface BootstrapAuthTokenPayload {
  version: number
  kind: 'bootstrap_auth'
  iss: string
  aud: string
  kid: string
  jti: string
  licenseId: string
  shopUuid: string
  installationId: string
  devicePubKeyFingerprint: string
  ownerUsername: string
  issuedAt: number
  expiresAt: number
}

const EXPECTED_BOOTSTRAP_ISS = 'vertexia-licensing'
const EXPECTED_BOOTSTRAP_AUD = 'vertexia-cloud-bootstrap'

function getVertexiaReceiptPublicKeyPem(): string {
  const override = String(process.env.VERTEXIA_RECEIPT_PUBLIC_KEY || process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEY || '').trim()
  return override || DEFAULT_VERTEXIA_PUBLIC_KEY
}

function resolveBootstrapSigningKey(kid: string): string {
  const revokedKids = new Set(
    String(process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  )
  if (revokedKids.has(kid)) {
    throw new AuthError(403, 'BootstrapKeyRevoked', `Bootstrap signing key '${kid}' has been revoked.`)
  }

  const keyringRaw = String(process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEYS || '').trim()
  if (keyringRaw) {
    let keyring: Record<string, string>
    try {
      keyring = JSON.parse(keyringRaw) as Record<string, string>
    } catch {
      throw new AuthError(500, 'ServerMisconfigured', 'VERTEXIA_BOOTSTRAP_PUBLIC_KEYS must be valid JSON.')
    }
    const pem = keyring[kid]
    if (!pem || typeof pem !== 'string') {
      throw new AuthError(401, 'UnknownBootstrapKey', `Unknown bootstrap signing key ID '${kid}'.`)
    }
    return pem.trim()
  }

  const singleOverride = String(process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEY || '').trim()
  if (singleOverride) {
    return singleOverride
  }

  throw new AuthError(
    500,
    'ServerMisconfigured',
    'VERTEXIA_BOOTSTRAP_PUBLIC_KEYS must be configured for trusted bootstrap verification.',
  )
}

function normalizeUuid(raw: unknown, label: string): string {
  const val = String(raw || '').trim().toLowerCase()
  if (!UUID_RE.test(val)) {
    throw new AuthError(400, 'InvalidUuid', `Valid ${label} UUID is required.`)
  }
  return val
}

function normalizeUsername(raw: unknown): string {
  const val = String(raw || '').trim().toLowerCase()
  if (!USERNAME_RE.test(val)) {
    throw new AuthError(400, 'InvalidUsername', 'Valid POS username (3-64 chars) is required.')
  }
  return val
}

export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const pem = String(publicKeyPem || '').trim()
  if (!pem) {
    throw new AuthError(400, 'InvalidDeviceKey', 'Device Ed25519 public key is required.')
  }
  try {
    const keyObj = createPublicKey(pem)
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      throw new Error('Only Ed25519 keys are supported.')
    }
    const spki = keyObj.export({ type: 'spki', format: 'der' })
    return createHash('sha256').update(spki).digest('hex')
  } catch (err) {
    if (err instanceof AuthError) throw err
    throw new AuthError(400, 'InvalidDeviceKey', 'Invalid Ed25519 device public key.')
  }
}

export function verifySignedEnvelope<T>(token: string, publicKeyPem: string, label = 'token'): T {
  const parts = String(token || '').trim().split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 20_000) {
    throw new AuthError(401, 'InvalidSignedToken', `Invalid ${label} structure.`)
  }
  let ok = false
  try {
    const pubKey = createPublicKey(publicKeyPem)
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      throw new AuthError(500, 'ServerMisconfigured', `Pinned Ed25519 key required for ${label}.`)
    }
    ok = verify(null, Buffer.from(parts[0], 'utf8'), pubKey, Buffer.from(parts[1], 'base64url'))
  } catch (err) {
    if (err instanceof AuthError) throw err
    ok = false
  }
  if (!ok) {
    throw new AuthError(401, 'InvalidSignature', `Invalid ${label} signature.`)
  }
  try {
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as T
  } catch {
    throw new AuthError(401, 'InvalidSignedToken', `Malformed ${label} payload.`)
  }
}

export function verifyLicenseOrTrialReceipt(
  receiptToken: string,
  expectedInstallationId?: string,
  now = Date.now(),
): SignedLicenseReceiptPayload {
  const payload = verifySignedEnvelope<SignedLicenseReceiptPayload>(receiptToken, getVertexiaReceiptPublicKeyPem(), 'license receipt')
  if (payload.version !== 1 || payload.product !== 'retail-pos' || !payload.licenseId) {
    throw new AuthError(403, 'InvalidLicenseReceipt', 'Receipt is not valid for Vertexia Retail POS.')
  }
  if (typeof payload.expiresAt === 'number' && Number.isFinite(payload.expiresAt) && now >= payload.expiresAt) {
    throw new AuthError(403, 'LicenseExpired', 'License or trial receipt has expired.')
  }
  if (payload.installationId && expectedInstallationId && payload.installationId !== expectedInstallationId) {
    throw new AuthError(403, 'LicenseBindingMismatch', 'License receipt does not match this installation.')
  }
  return payload
}

export function verifyBootstrapAuthToken(
  token: string,
  expected: {
    licenseId: string
    shopUuid: string
    installationId: string
    devicePubKeyFingerprint: string
    ownerUsername: string
  },
  now = Date.now(),
): BootstrapAuthTokenPayload {
  const parts = String(token || '').trim().split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 20_000) {
    throw new AuthError(401, 'InvalidSignedToken', 'Invalid bootstrap authorization token structure.')
  }
  let unverified: Partial<BootstrapAuthTokenPayload>
  try {
    unverified = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as Partial<BootstrapAuthTokenPayload>
  } catch {
    throw new AuthError(401, 'InvalidSignedToken', 'Malformed bootstrap authorization token payload.')
  }
  const kid = String(unverified.kid || '').trim()
  if (!kid) {
    throw new AuthError(403, 'InvalidBootstrapToken', 'Bootstrap authorization token missing key ID (kid).')
  }
  const signingPubPem = resolveBootstrapSigningKey(kid)
  const payload = verifySignedEnvelope<BootstrapAuthTokenPayload>(token, signingPubPem, 'bootstrap authorization token')
  if (payload.version !== 1 || payload.kind !== 'bootstrap_auth' || !payload.jti) {
    throw new AuthError(403, 'InvalidBootstrapToken', 'Invalid Vertexia bootstrap authorization token.')
  }
  if (payload.iss !== EXPECTED_BOOTSTRAP_ISS || payload.aud !== EXPECTED_BOOTSTRAP_AUD) {
    throw new AuthError(403, 'InvalidBootstrapToken', 'Bootstrap authorization token issuer or audience mismatch.')
  }
  if (!Number.isFinite(payload.issuedAt) || payload.issuedAt > now + 60_000) {
    throw new AuthError(401, 'InvalidBootstrapToken', 'Bootstrap authorization token issuedAt is invalid.')
  }
  if (!Number.isFinite(payload.expiresAt) || now >= payload.expiresAt) {
    throw new AuthError(401, 'BootstrapTokenExpired', 'Bootstrap authorization token has expired.')
  }
  if (payload.licenseId !== expected.licenseId) {
    throw new AuthError(403, 'BootstrapBindingMismatch', 'Bootstrap token licenseId mismatch.')
  }
  if (String(payload.shopUuid || '').toLowerCase() !== expected.shopUuid.toLowerCase()) {
    throw new AuthError(403, 'BootstrapBindingMismatch', 'Bootstrap token shopUuid mismatch.')
  }
  if (payload.installationId !== expected.installationId) {
    throw new AuthError(403, 'BootstrapBindingMismatch', 'Bootstrap token installationId mismatch.')
  }
  if (payload.devicePubKeyFingerprint !== expected.devicePubKeyFingerprint) {
    throw new AuthError(403, 'BootstrapBindingMismatch', 'Bootstrap token device key fingerprint mismatch.')
  }
  if (String(payload.ownerUsername || '').toLowerCase() !== expected.ownerUsername.toLowerCase()) {
    throw new AuthError(403, 'BootstrapBindingMismatch', 'Bootstrap token ownerUsername mismatch.')
  }
  return payload
}

export function buildBootstrapChallengeMessage(params: {
  challengeId: string
  nonce: string
  shopUuid: string
  nodeId: string
  ownerUsername: string
  idempotencyKey: string
}): string {
  return `v1:bootstrap:${params.challengeId}:${params.nonce}:${params.shopUuid.toLowerCase()}:${params.nodeId}:${params.ownerUsername.toLowerCase()}:${params.idempotencyKey}`
}

async function assertNotRevokedOrConsumed(
  client: { query: Pool['query'] },
  licenseId: string,
  jti: string,
): Promise<void> {
  const revLic = await client.query('SELECT 1 FROM revoked_licenses WHERE license_id = $1 LIMIT 1', [licenseId])
  if ((revLic.rowCount ?? 0) > 0) {
    throw new AuthError(403, 'LicenseRevoked', 'This Vertexia license has been revoked.')
  }
  const revTok = await client.query('SELECT 1 FROM revoked_bootstrap_tokens WHERE jti = $1 LIMIT 1', [jti])
  if ((revTok.rowCount ?? 0) > 0) {
    throw new AuthError(403, 'BootstrapTokenRevoked', 'This bootstrap authorization token has been revoked.')
  }
  const usedTok = await client.query('SELECT 1 FROM consumed_bootstrap_tokens WHERE jti = $1 LIMIT 1', [jti])
  if ((usedTok.rowCount ?? 0) > 0) {
    throw new AuthError(409, 'BootstrapTokenAlreadyUsed', 'This bootstrap authorization token has already been used.')
  }
}

export async function issueBootstrapChallenge(
  pool: Pool,
  input: {
    shopUuid?: unknown
    nodeId?: unknown
    installationId?: unknown
    idempotencyKey?: unknown
    devicePublicKeyPem?: unknown
    licenseReceipt?: unknown
    bootstrapAuthToken?: unknown
    ownerUsername?: unknown
  },
): Promise<{
  challengeId: string
  nonce: string
  expiresAt: string
}> {
  const shopUuid = normalizeUuid(input.shopUuid, 'shopUuid')
  const nodeId = String(input.nodeId || '').trim()
  const installationId = String(input.installationId || '').trim()
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  const ownerUsername = normalizeUsername(input.ownerUsername)
  if (!nodeId || nodeId.length > 120) throw new AuthError(400, 'InvalidNodeId', 'Valid nodeId is required.')
  if (!installationId || installationId.length > 120) throw new AuthError(400, 'InvalidInstallationId', 'Valid installationId is required.')
  if (!idempotencyKey || idempotencyKey.length > 120) throw new AuthError(400, 'InvalidIdempotencyKey', 'Valid idempotencyKey is required.')

  const devicePubPem = String(input.devicePublicKeyPem || '').trim()
  const devicePubKeyFingerprint = computePublicKeyFingerprint(devicePubPem)
  const receipt = verifyLicenseOrTrialReceipt(String(input.licenseReceipt || ''), installationId)
  const authTok = verifyBootstrapAuthToken(String(input.bootstrapAuthToken || ''), {
    licenseId: receipt.licenseId,
    shopUuid,
    installationId,
    devicePubKeyFingerprint,
    ownerUsername,
  })

  const { randomBytes } = await import('node:crypto')
  const nonce = randomBytes(32).toString('base64url')
  const nonceHash = sha256Hex(nonce)
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString()

  return withPgTransaction(async client => {
    await assertNotRevokedOrConsumed(client, receipt.licenseId, authTok.jti)

    const bizRes = await client.query('SELECT id FROM businesses WHERE shop_uuid = $1 LIMIT 1', [shopUuid])
    if ((bizRes.rowCount ?? 0) > 0) {
      throw new AuthError(409, 'ShopAlreadyClaimed', 'This shop UUID has already been claimed on Vertexia Cloud.')
    }

    const insRes = await client.query<{ id: string; expires_at: string }>(
      `INSERT INTO bootstrap_challenges (
         shop_uuid, node_id, device_pub_fp, nonce_hash, license_id, expires_at, idempotency_key
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (shop_uuid, idempotency_key) DO NOTHING
       RETURNING id, expires_at`,
      [shopUuid, nodeId, devicePubKeyFingerprint, nonceHash, receipt.licenseId, expiresAt, idempotencyKey],
    )
    if ((insRes.rowCount ?? 0) === 0) {
      throw new AuthError(409, 'ChallengeAlreadyExists', 'A bootstrap challenge already exists for this shop and idempotency key.')
    }

    return {
      challengeId: insRes.rows[0].id,
      nonce,
      expiresAt: new Date(insRes.rows[0].expires_at).toISOString(),
    }
  }, pool)
}

export async function completeShopBootstrap(
  pool: Pool,
  input: {
    challengeId?: unknown
    nonce?: unknown
    signature?: unknown
    idempotencyKey?: unknown
    shopUuid?: unknown
    nodeId?: unknown
    installationId?: unknown
    devicePublicKeyPem?: unknown
    deviceName?: unknown
    appVersion?: unknown
    platform?: unknown
    licenseReceipt?: unknown
    bootstrapAuthToken?: unknown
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
  idempotent: boolean
  business: { id: string; shopUuid: string; shopCode: string | null; name: string }
  nodeId: string
  nodeSecret: string
}> {
  const challengeId = normalizeUuid(input.challengeId, 'challengeId')
  const shopUuid = normalizeUuid(input.shopUuid, 'shopUuid')
  const nonce = String(input.nonce || '').trim()
  const signature = String(input.signature || '').trim()
  const idempotencyKey = String(input.idempotencyKey || '').trim()
  const nodeId = String(input.nodeId || '').trim()
  const installationId = String(input.installationId || '').trim()
  const devicePubPem = String(input.devicePublicKeyPem || '').trim()
  const ownerUsername = normalizeUsername(input.owner?.username)
  const ownerLocalUserId = String(input.owner?.localUserId || '').trim()
  const ownerFullName = String(input.owner?.fullName || '').trim()
  const ownerPassword = String(input.owner?.password || '')
  const ownerEmail = input.owner?.email ? String(input.owner.email).trim().toLowerCase() : null
  const businessName = String(input.business?.name || '').trim()

  if (!nonce || !signature || !idempotencyKey || !nodeId || !installationId || !ownerLocalUserId || !ownerFullName || !businessName) {
    throw new AuthError(400, 'ValidationError', 'Missing required bootstrap fields.')
  }
  if (ownerPassword.length < 4 || ownerPassword.length > 128) {
    throw new AuthError(400, 'InvalidPassword', 'Owner password must be 4-128 characters.')
  }

  const devicePubKeyFingerprint = computePublicKeyFingerprint(devicePubPem)
  const receipt = verifyLicenseOrTrialReceipt(String(input.licenseReceipt || ''), installationId)
  const authTok = verifyBootstrapAuthToken(String(input.bootstrapAuthToken || ''), {
    licenseId: receipt.licenseId,
    shopUuid,
    installationId,
    devicePubKeyFingerprint,
    ownerUsername,
  })

  const canonical = buildBootstrapChallengeMessage({
    challengeId,
    nonce,
    shopUuid,
    nodeId,
    ownerUsername,
    idempotencyKey,
  })
  const sigValid = verify(null, Buffer.from(canonical, 'utf8'), createPublicKey(devicePubPem), Buffer.from(signature, 'base64url'))
  if (!sigValid) {
    throw new AuthError(401, 'InvalidDeviceSignature', 'Device Ed25519 challenge signature verification failed.')
  }

  const passwordHash = await hashPassword(ownerPassword)

  return withPgTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [shopUuid])

    const chRes = await client.query<{
      id: string
      node_id: string
      device_pub_fp: string
      nonce_hash: string
      license_id: string
      expires_at: string
      consumed_at: string | null
      idempotency_key: string
      claimed_business_id: string | null
      claimed_device_id: string | null
    }>(
      `SELECT id, node_id, device_pub_fp, nonce_hash, license_id, expires_at, consumed_at, idempotency_key, claimed_business_id, claimed_device_id
       FROM bootstrap_challenges
       WHERE id = $1 AND shop_uuid = $2
       FOR UPDATE`,
      [challengeId, shopUuid],
    )
    const ch = chRes.rows[0]
    if (!ch) {
      throw new AuthError(404, 'ChallengeNotFound', 'Bootstrap challenge not found.')
    }
    if (ch.idempotency_key !== idempotencyKey || ch.node_id !== nodeId || ch.device_pub_fp !== devicePubKeyFingerprint || ch.license_id !== receipt.licenseId) {
      throw new AuthError(403, 'ChallengeBindingMismatch', 'Bootstrap request does not match challenge binding.')
    }
    if (sha256Hex(nonce) !== ch.nonce_hash) {
      throw new AuthError(401, 'InvalidChallengeNonce', 'Invalid bootstrap challenge nonce.')
    }

    // Idempotent retry path: challenge already consumed by this exact device + idempotencyKey
    if (ch.consumed_at && ch.claimed_business_id && ch.claimed_device_id) {
      const consumedAtMs = new Date(ch.consumed_at).getTime()
      if (Date.now() - consumedAtMs > IDEMPOTENT_RETRY_WINDOW_MS) {
        throw new AuthError(409, 'BootstrapRetryExpired', 'Bootstrap idempotency retry window has expired.')
      }
      const bizRow = await client.query<{ id: string; shop_uuid: string; shop_code: string | null; name: string }>(
        'SELECT id, shop_uuid, shop_code, name FROM businesses WHERE id = $1 LIMIT 1',
        [ch.claimed_business_id],
      )
      const devRow = await client.query<{ node_id: string; node_secret_enc: string }>(
        'SELECT node_id, node_secret_enc FROM devices WHERE id = $1 AND is_revoked = FALSE LIMIT 1',
        [ch.claimed_device_id],
      )
      if (!bizRow.rows[0] || !devRow.rows[0]?.node_secret_enc) {
        throw new AuthError(409, 'ShopAlreadyClaimed', 'Claimed shop or node credential is unavailable.')
      }
      const decryptedSecret = decryptNodeSecret(devRow.rows[0].node_secret_enc)
      return {
        ok: true,
        idempotent: true,
        business: {
          id: bizRow.rows[0].id,
          shopUuid: bizRow.rows[0].shop_uuid,
          shopCode: bizRow.rows[0].shop_code,
          name: bizRow.rows[0].name,
        },
        nodeId: devRow.rows[0].node_id,
        nodeSecret: decryptedSecret,
      }
    }

    if (new Date(ch.expires_at).getTime() <= Date.now()) {
      throw new AuthError(410, 'ChallengeExpired', 'Bootstrap challenge has expired.')
    }

    await assertNotRevokedOrConsumed(client, receipt.licenseId, authTok.jti)

    const tokenConsume = await client.query(
      `INSERT INTO consumed_bootstrap_tokens (jti, shop_uuid, license_id, device_pub_fp)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (jti) DO NOTHING
       RETURNING jti`,
      [authTok.jti, shopUuid, receipt.licenseId, devicePubKeyFingerprint],
    )
    if ((tokenConsume.rowCount ?? 0) === 0) {
      throw new AuthError(409, 'BootstrapTokenAlreadyUsed', 'This bootstrap authorization token has already been used.')
    }

    const shopCode = input.business?.shopCode ? String(input.business.shopCode).trim().toUpperCase().slice(0, 32) : null
    const bizRes = await client.query<{ id: string; shop_uuid: string; shop_code: string | null; name: string }>(
      `INSERT INTO businesses (shop_uuid, shop_code, name, city, phone, currency, timezone, allow_negative_stock, license_business_id)
       VALUES ($1, $2, $3, $4, $5, 'PKR', 'Asia/Karachi', $6, $7)
       ON CONFLICT (shop_uuid) DO NOTHING
       RETURNING id, shop_uuid, shop_code, name`,
      [
        shopUuid,
        shopCode,
        businessName.slice(0, 120),
        String(input.business?.city || '').trim().slice(0, 80),
        String(input.business?.phone || '').trim().slice(0, 40),
        Boolean(input.business?.allowNegativeStock),
        receipt.businessId ? String(receipt.businessId).trim().slice(0, 120) : null,
      ],
    )
    if ((bizRes.rowCount ?? 0) === 0) {
      throw new AuthError(409, 'ShopAlreadyClaimed', 'This shop UUID has already been claimed on Vertexia Cloud.')
    }
    const biz = bizRes.rows[0]

    await client.query(
      `INSERT INTO counters (business_id, id, counter_number, name, status)
       VALUES ($1, 'counter-1', 1, 'Main Counter', 'active')
       ON CONFLICT (business_id, id) DO NOTHING`,
      [biz.id],
    )

    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (email, full_name, password_hash, is_active, email_verified)
       VALUES ($1, $2, $3, TRUE, FALSE)
       RETURNING id`,
      [ownerEmail, ownerFullName.slice(0, 100), passwordHash],
    )
    const userId = userRes.rows[0].id

    await client.query(
      `INSERT INTO business_memberships (
         business_id, user_id, role_code, local_user_id, username, security_version, profile_revision, is_active, credential_version
       ) VALUES ($1, $2, 'OWNER', $3, $4, 1, 1, TRUE, 1)`,
      [biz.id, userId, ownerLocalUserId, ownerUsername],
    )

    const nodeSecret = generatePerNodeSecret()
    const encryptedSecret = encryptNodeSecret(nodeSecret)
    const devRes = await client.query<{ id: string }>(
      `INSERT INTO devices (
         business_id, user_id, device_type, device_name, node_id, platform, app_version,
         is_revoked, node_secret_enc, credential_issued_at, last_seen_at
       ) VALUES ($1, $2, 'desktop_pos', $3, $4, $5, $6, FALSE, $7, NOW(), NOW())
       RETURNING id`,
      [
        biz.id,
        userId,
        String(input.deviceName || 'Shop Main PC').trim().slice(0, 100) || 'Shop Main PC',
        nodeId,
        String(input.platform || 'win32').trim().slice(0, 60),
        String(input.appVersion || '1.0.0').trim().slice(0, 30),
        encryptedSecret,
      ],
    )
    const deviceId = devRes.rows[0].id

    await client.query(
      `INSERT INTO sync_checkpoints (business_id, node_id, last_sync_at, status, updated_at)
       VALUES ($1, $2, NOW(), 'healthy', NOW())
       ON CONFLICT (business_id, node_id) DO UPDATE SET status = 'healthy', updated_at = NOW()`,
      [biz.id, nodeId],
    )

    await client.query(
      `UPDATE bootstrap_challenges
       SET consumed_at = NOW(), claimed_business_id = $2, claimed_device_id = $3
       WHERE id = $1`,
      [challengeId, biz.id, deviceId],
    )

    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1, $2, $3, 'Security', 'auth.bootstrap_shop', $4, $5::jsonb)`,
      [biz.id, userId, deviceId, biz.id, JSON.stringify({ nodeId, licenseId: receipt.licenseId })],
    )

    return {
      ok: true,
      idempotent: false,
      business: {
        id: biz.id,
        shopUuid: biz.shop_uuid,
        shopCode: biz.shop_code,
        name: biz.name,
      },
      nodeId,
      nodeSecret,
    }
  }, pool)
}

export async function autoConnectShop(
  pool: Pool,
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
    business?: { name?: unknown; city?: unknown; phone?: unknown; shopCode?: unknown; allowNegativeStock?: unknown }
    owner?: { localUserId?: unknown; fullName?: unknown; username?: unknown; password?: unknown; email?: unknown }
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

  const { verifyPassword } = await import('./crypto.mjs')

  return withPgTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [shopUuid])

    const revLic = await client.query('SELECT 1 FROM revoked_licenses WHERE license_id = $1 LIMIT 1', [receipt.licenseId])
    if ((revLic.rowCount ?? 0) > 0) {
      throw new AuthError(403, 'LicenseRevoked', 'This Vertexia license has been revoked.')
    }

    const existingBiz = await client.query<{ id: string; shop_uuid: string; shop_code: string | null; name: string }>(
      'SELECT id, shop_uuid, shop_code, name FROM businesses WHERE shop_uuid = $1 LIMIT 1',
      [shopUuid],
    )

    let biz = existingBiz.rows[0]
    let userId = ''
    const existingShop = Boolean(biz)

    if (biz) {
      // Existing Cloud shop: verify submitted Owner username & password against Cloud scrypt-v1 verifier
      const ownerRes = await client.query<{ user_id: string; password_hash: string; role_code: string; is_active: boolean }>(
        `SELECT m.user_id, u.password_hash, m.role_code, m.is_active
         FROM business_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.business_id = $1 AND LOWER(m.username) = $2
         LIMIT 1`,
        [biz.id, ownerUsername],
      )
      const ownerRow = ownerRes.rows[0]
      if (!ownerRow || ownerRow.role_code !== 'OWNER' || !ownerRow.is_active || !(await verifyPassword(ownerPassword, ownerRow.password_hash))) {
        throw new AuthError(401, 'InvalidCredentials', 'Owner credentials do not match the existing Cloud shop.')
      }
      userId = ownerRow.user_id
      if (receipt.businessId) {
        await client.query(
          `UPDATE businesses
           SET license_business_id = $2, updated_at = NOW()
           WHERE id = $1 AND license_business_id IS DISTINCT FROM $2`,
          [biz.id, String(receipt.businessId).trim().slice(0, 120)],
        )
      }
    } else {
      const passwordHash = await hashPassword(ownerPassword)
      const shopCode = input.business?.shopCode ? String(input.business.shopCode).trim().toUpperCase().slice(0, 32) : null
      const bizRes = await client.query<{ id: string; shop_uuid: string; shop_code: string | null; name: string }>(
        `INSERT INTO businesses (shop_uuid, shop_code, name, city, phone, currency, timezone, allow_negative_stock, license_business_id)
         VALUES ($1, $2, $3, $4, $5, 'PKR', 'Asia/Karachi', $6, $7)
         RETURNING id, shop_uuid, shop_code, name`,
        [
          shopUuid,
          shopCode,
          businessName.slice(0, 120),
          String(input.business?.city || '').trim().slice(0, 80),
          String(input.business?.phone || '').trim().slice(0, 40),
          Boolean(input.business?.allowNegativeStock),
          receipt.businessId ? String(receipt.businessId).trim().slice(0, 120) : null,
        ],
      )
      biz = bizRes.rows[0]

      await client.query(
        `INSERT INTO counters (business_id, id, counter_number, name, status)
         VALUES ($1, 'counter-1', 1, 'Main Counter', 'active')
         ON CONFLICT (business_id, id) DO NOTHING`,
        [biz.id],
      )

      const userRes = await client.query<{ id: string }>(
        `INSERT INTO users (email, full_name, password_hash, is_active, email_verified)
         VALUES ($1, $2, $3, TRUE, FALSE)
         RETURNING id`,
        [ownerEmail, ownerFullName.slice(0, 100), passwordHash],
      )
      userId = userRes.rows[0].id

      await client.query(
        `INSERT INTO business_memberships (
           business_id, user_id, role_code, local_user_id, username, security_version, profile_revision, is_active, credential_version
         ) VALUES ($1, $2, 'OWNER', $3, $4, 1, 1, TRUE, 1)`,
        [biz.id, userId, ownerLocalUserId, ownerUsername],
      )
    }

    const nodeSecret = generatePerNodeSecret()
    const encryptedSecret = encryptNodeSecret(nodeSecret)
    const existingDev = await client.query<{ id: string }>(
      'SELECT id FROM devices WHERE business_id = $1 AND node_id = $2 LIMIT 1',
      [biz.id, nodeId],
    )
    let deviceId: string
    if (existingDev.rows[0]) {
      deviceId = existingDev.rows[0].id
      await client.query(
        `UPDATE devices
         SET user_id = $1, is_revoked = FALSE, node_secret_enc = $2, credential_issued_at = NOW(), last_seen_at = NOW()
         WHERE id = $3`,
        [userId, encryptedSecret, deviceId],
      )
    } else {
      const devRes = await client.query<{ id: string }>(
        `INSERT INTO devices (
           business_id, user_id, device_type, device_name, node_id, platform, app_version,
           is_revoked, node_secret_enc, credential_issued_at, last_seen_at
         ) VALUES ($1, $2, 'desktop_pos', $3, $4, $5, $6, FALSE, $7, NOW(), NOW())
         RETURNING id`,
        [
          biz.id,
          userId,
          String(input.deviceName || 'Shop Main PC').trim().slice(0, 100) || 'Shop Main PC',
          nodeId,
          String(input.platform || 'win32').trim().slice(0, 60),
          String(input.appVersion || '1.0.0').trim().slice(0, 30),
          encryptedSecret,
        ],
      )
      deviceId = devRes.rows[0].id
    }

    await client.query(
      `INSERT INTO sync_checkpoints (business_id, node_id, last_sync_at, status, updated_at)
       VALUES ($1, $2, NOW(), 'healthy', NOW())
       ON CONFLICT (business_id, node_id) DO UPDATE SET status = 'healthy', updated_at = NOW()`,
      [biz.id, nodeId],
    )

    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1, $2, $3, 'Security', 'auth.auto_connect_shop', $4, $5::jsonb)`,
      [biz.id, userId, deviceId, biz.id, JSON.stringify({ nodeId, existingShop })],
    )

    return {
      ok: true,
      existingShop,
      business: {
        id: biz.id,
        shopUuid: biz.shop_uuid,
        shopCode: biz.shop_code,
        name: biz.name,
      },
      nodeId,
      nodeSecret,
    }
  }, pool)
}
