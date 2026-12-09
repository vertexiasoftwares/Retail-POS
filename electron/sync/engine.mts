import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncController } from '../../server/routes/sync.mjs'
import type { RealtimeSyncServer } from '../../server/websocket.mjs'
import {
  ackOutboxEvents,
  appendSyncLog,
  claimPendingOutboxBatch,
  getShopUuid,
  getSyncEpoch,
  getSyncStateValue,
  markOutboxFailed,
  recoverInterruptedOutbox,
  retryFailedOutboxEvents,
  setSyncStateValue,
} from './outbox.mjs'
import { reconcileCloudEvents, type CloudPullEvent } from './reconciler.mjs'

export const DEFAULT_CLOUD_API_URL = 'https://vertexia-retail-pos-cloud.vercel.app'

export function validateCloudApiUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('Cloud API URL is required.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Enter a valid Cloud API URL (e.g. https://vertexia-retail-pos-cloud.vercel.app).')
  }
  const host = parsed.hostname.toLowerCase()
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  if (parsed.protocol !== 'https:' && !(isLocalHost && parsed.protocol === 'http:')) {
    throw new Error('Cloud API URL must use HTTPS in production.')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export interface NodeSecretStore {
  encrypt: (plaintext: string) => string
  decrypt: (stored: string) => string
}

export interface HybridSyncOptions {
  db: DatabaseSync
  cloudUrl?: string
  hmacSecret?: string
  ownerAccessToken?: string
  secretStore?: NodeSecretStore
  nodeId?: string
  appVersion?: string
  intervalMs?: number
  apiMode?: 'v1' | 'legacy'
  realtime?: RealtimeSyncServer
  onUsersReconciled?: (userIds: string[]) => void
  verifyLocalOwner?: (username: string, password: string) => Promise<{ userId: string; fullName: string; username: string }>
  getLicenseReceipt?: () => string | null
  fetchImpl?: typeof fetch
  now?: () => Date
}

export class HybridSyncEngine implements SyncController {
  private readonly db: DatabaseSync
  private cloudUrl: string
  private hmacSecret: string
  private ownerAccessToken: string
  private readonly secretStore?: NodeSecretStore
  private readonly nodeId: string
  private readonly appVersion: string
  private readonly intervalMs: number
  private readonly apiMode: 'v1' | 'legacy'
  private readonly realtime?: RealtimeSyncServer
  private readonly onUsersReconciled?: (userIds: string[]) => void
  private readonly verifyLocalOwner?: (username: string, password: string) => Promise<{ userId: string; fullName: string; username: string }>
  private readonly getLicenseReceipt?: () => string | null
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date

  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<Record<string, unknown>> | null = null
  private registered = false
  private lastSuccessAt: string | null = null
  private lastError: string | null = null
  private running = false

  constructor(options: HybridSyncOptions) {
    this.db = options.db
    this.apiMode = options.apiMode ?? (process.env.VERTEXIA_CLOUD_API_MODE === 'v1' ? 'v1' : 'legacy')
    const persistedUrl = getSyncStateValue(this.db, 'cloud_url', '')
    const envUrl = this.apiMode === 'legacy' ? process.env.VERTEXIA_CLOUD_URL : undefined
    const rawUrl = options.cloudUrl || persistedUrl || envUrl || (this.apiMode === 'v1' ? DEFAULT_CLOUD_API_URL : '')
    this.cloudUrl = rawUrl ? rawUrl.replace(/\/+$/, '') : ''
    this.hmacSecret = options.hmacSecret || ''
    this.ownerAccessToken = options.ownerAccessToken || ''
    this.secretStore = options.secretStore
    this.nodeId = options.nodeId || this.resolveNodeId()
    this.appVersion = options.appVersion || '1.0.0'
    this.intervalMs = Math.max(1_000, options.intervalMs ?? 5_000)
    if (!this.hmacSecret) {
      if (this.apiMode === 'v1') {
        const stored = getSyncStateValue(this.db, 'cloud_node_secret', '')
        if (stored) {
          if (!stored.startsWith('safeStorage:v1:')) {
            // Reject and invalidate legacy/plaintext credentials; require Owner re-link
            this.db.prepare("DELETE FROM sync_state WHERE key = 'cloud_node_secret'").run()
            this.hmacSecret = ''
          } else if (this.secretStore) {
            try {
              const decrypted = this.secretStore.decrypt(stored)
              this.hmacSecret = decrypted && decrypted.trim() ? decrypted : ''
            } catch {
              // Reinstall / different machine OS key: force clean Owner re-link
              this.hmacSecret = ''
            }
          } else {
            this.hmacSecret = ''
          }
        }
      } else {
        this.hmacSecret = process.env.CLOUD_NODE_HMAC_SECRET || ''
      }
    }
    if (this.apiMode === 'v1' && this.hmacSecret) {
      this.registered = true
    }
    this.realtime = options.realtime
    this.onUsersReconciled = options.onUsersReconciled
    this.verifyLocalOwner = options.verifyLocalOwner
    this.getLicenseReceipt = options.getLicenseReceipt
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => new Date())
  }

  private resolveNodeId(): string {
    const row = this.db.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get() as { value?: string } | undefined
    const shop = getShopUuid(this.db)
    return row?.value ? `node-${String(row.value)}` : `node-${shop}`
  }

  isConfigured(): boolean {
    if (this.apiMode === 'v1') {
      if (this.hmacSecret) return Boolean(this.cloudUrl)
      return Boolean(this.cloudUrl && this.ownerAccessToken && this.secretStore)
    }
    return Boolean(this.cloudUrl && this.hmacSecret)
  }

  setOwnerAccessToken(token: string): void {
    this.ownerAccessToken = token.trim()
  }

  setCloudUrl(rawUrl: string): string {
    const validated = validateCloudApiUrl(rawUrl)
    this.cloudUrl = validated
    setSyncStateValue(this.db, 'cloud_url', validated, this.now().toISOString())
    return validated
  }

  resetRegistrationState(): void {
    this.hmacSecret = ''
    this.registered = false
  }

  getOrCreateDeviceKeypair(): { publicKeyPem: string; privateKeyPem: string; fingerprint: string } {
    if (!this.secretStore) {
      throw new Error('OS-backed secure credential storage (safeStorage) is unavailable. Cannot manage device keypair.')
    }
    const stored = getSyncStateValue(this.db, 'cloud_device_keypair', '')
    if (stored) {
      if (!stored.startsWith('safeStorage:v1:')) {
        this.db.prepare("DELETE FROM sync_state WHERE key = 'cloud_device_keypair'").run()
      } else {
        const parsed = JSON.parse(this.secretStore.decrypt(stored)) as { publicKeyPem: string; privateKeyPem: string }
        const spki = createPublicKey(parsed.publicKeyPem).export({ type: 'spki', format: 'der' })
        return {
          publicKeyPem: parsed.publicKeyPem,
          privateKeyPem: parsed.privateKeyPem,
          fingerprint: createHash('sha256').update(spki).digest('hex'),
        }
      }
    }
    const kp = generateKeyPairSync('ed25519')
    const publicKeyPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privateKeyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const encrypted = this.secretStore.encrypt(JSON.stringify({ publicKeyPem, privateKeyPem }))
    if (!encrypted || !encrypted.startsWith('safeStorage:v1:')) {
      throw new Error('Failed to encrypt device keypair via safeStorage.')
    }
    setSyncStateValue(this.db, 'cloud_device_keypair', encrypted, this.now().toISOString())
    const spki = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })
    return {
      publicKeyPem,
      privateKeyPem,
      fingerprint: createHash('sha256').update(spki).digest('hex'),
    }
  }

  async bootstrapWithLocalOwner(input: {
    username: string
    password: string
    bootstrapAuthToken: string
    licenseReceipt: string
    installationId: string
    cloudUrl?: string
  }): Promise<{ ok: true; shopUuid: string; nodeId: string; cloudUrl: string; provisionedStaff: Record<string, unknown> }> {
    if (this.apiMode !== 'v1') {
      throw new Error('Trusted bootstrap is only supported in V1 mode.')
    }
    if (!this.secretStore) {
      throw new Error('OS-backed secure credential storage (safeStorage) is unavailable. Cannot bootstrap POS node.')
    }
    if (!this.verifyLocalOwner) {
      throw new Error('Local Owner verification handler is not configured.')
    }
    const cleanReceipt = String(input.licenseReceipt || '').trim()
    const cleanInstallationId = String(input.installationId || '').trim()
    if (!cleanReceipt) {
      throw new Error('A valid Vertexia license receipt is required before Cloud Activation. Activate your license first.')
    }
    if (!cleanInstallationId) {
      throw new Error('Installation ID is missing. Restart the application and try again.')
    }

    const targetUrl = input.cloudUrl ? this.setCloudUrl(input.cloudUrl) : validateCloudApiUrl(this.cloudUrl)
    this.cloudUrl = targetUrl

    let password = String(input.password || '')
    try {
      const owner = await this.verifyLocalOwner(input.username, password)
      const shopUuid = getShopUuid(this.db)
      const tokenHash = createHash('sha256').update(String(input.bootstrapAuthToken || '').trim()).digest('hex')
      let idempotencyKey: string = randomUUID()
      const pendingRaw = getSyncStateValue(this.db, 'pending_bootstrap_idem', '')
      if (pendingRaw) {
        try {
          const parsed = JSON.parse(pendingRaw) as { tokenHash?: string; idempotencyKey?: string }
          if (parsed.tokenHash === tokenHash && parsed.idempotencyKey) {
            idempotencyKey = parsed.idempotencyKey
          }
        } catch { }
      }
      setSyncStateValue(this.db, 'pending_bootstrap_idem', JSON.stringify({ tokenHash, idempotencyKey }), this.now().toISOString())
      const keypair = this.getOrCreateDeviceKeypair()

      const chRes = await this.fetchImpl(`${this.cloudUrl}/api/v1/auth/bootstrap-challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shopUuid,
          nodeId: this.nodeId,
          installationId: input.installationId,
          idempotencyKey,
          devicePublicKeyPem: keypair.publicKeyPem,
          licenseReceipt: input.licenseReceipt,
          bootstrapAuthToken: input.bootstrapAuthToken,
          ownerUsername: owner.username,
        }),
      })
      if (!chRes.ok) {
        let msg = `Bootstrap challenge failed (HTTP ${chRes.status}).`
        try {
          const err = (await chRes.json()) as { message?: string }
          if (err?.message) msg = err.message
        } catch { }
        throw new Error(msg)
      }
      const chJson = (await chRes.json()) as { challengeId: string; nonce: string }
      const canonical = `v1:bootstrap:${chJson.challengeId}:${chJson.nonce}:${shopUuid.toLowerCase()}:${this.nodeId}:${owner.username.toLowerCase()}:${idempotencyKey}`
      const signature = sign(null, Buffer.from(canonical, 'utf8'), keypair.privateKeyPem).toString('base64url')

      const biz = this.db.prepare('SELECT name FROM businesses ORDER BY created_at LIMIT 1').get() as { name?: string } | undefined
      const branch = this.db.prepare('SELECT city FROM branches WHERE is_active=1 ORDER BY created_at LIMIT 1').get() as { city?: string } | undefined

      const bootRes = await this.fetchImpl(`${this.cloudUrl}/api/v1/auth/bootstrap-shop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challengeId: chJson.challengeId,
          nonce: chJson.nonce,
          signature,
          idempotencyKey,
          shopUuid,
          nodeId: this.nodeId,
          installationId: input.installationId,
          devicePublicKeyPem: keypair.publicKeyPem,
          deviceName: 'Shop Main PC',
          appVersion: this.appVersion,
          platform: process.platform,
          licenseReceipt: input.licenseReceipt,
          bootstrapAuthToken: input.bootstrapAuthToken,
          business: {
            name: biz?.name || 'Vertexia Retail POS',
            city: branch?.city || '',
          },
          owner: {
            localUserId: owner.userId,
            fullName: owner.fullName,
            username: owner.username,
            password,
          },
        }),
      })
      if (!bootRes.ok) {
        let msg = `Cloud bootstrap failed (HTTP ${bootRes.status}).`
        try {
          const err = (await bootRes.json()) as { message?: string }
          if (err?.message) msg = err.message
        } catch { }
        throw new Error(msg)
      }
      const bootJson = (await bootRes.json()) as { nodeSecret?: string }
      if (!bootJson.nodeSecret) {
        throw new Error('Bootstrap response missing per-node secret.')
      }
      const encrypted = this.secretStore.encrypt(bootJson.nodeSecret)
      if (!encrypted || !encrypted.startsWith('safeStorage:v1:') || encrypted === bootJson.nodeSecret) {
        throw new Error('Secure credential encryption returned an invalid payload.')
      }
      setSyncStateValue(this.db, 'cloud_node_secret', encrypted, this.now().toISOString())
      this.db.prepare("DELETE FROM sync_state WHERE key = 'pending_bootstrap_idem'").run()
      this.hmacSecret = bootJson.nodeSecret
      this.registered = true

      const provisionedStaff = await this.provisionLocalStaff(cleanReceipt)
      this.ensureBackgroundTimer()
      void this.triggerNow().catch(() => undefined)
      return {
        ok: true,
        shopUuid,
        nodeId: this.nodeId,
        cloudUrl: this.cloudUrl,
        provisionedStaff,
      }
    } finally {
      password = ''
    }
  }

  async autoConnectWithLocalOwner(input: {
    username: string
    password: string
    licenseReceipt: string
    installationId: string
    cloudUrl?: string
  }): Promise<{ ok: true; existingShop: boolean; shopUuid: string; nodeId: string; cloudUrl: string; provisionedStaff: Record<string, unknown> }> {
    if (this.apiMode !== 'v1') {
      throw new Error('Automatic Cloud connect is only supported in V1 mode.')
    }
    if (!this.secretStore) {
      throw new Error('OS-backed secure credential storage (safeStorage) is unavailable. Cannot connect POS node.')
    }
    if (!this.verifyLocalOwner) {
      throw new Error('Local Owner verification handler is not configured.')
    }
    const cleanReceipt = String(input.licenseReceipt || '').trim()
    const cleanInstallationId = String(input.installationId || '').trim()
    if (!cleanReceipt) {
      throw new Error('A valid Vertexia license receipt is required before Cloud connection.')
    }
    if (!cleanInstallationId) {
      throw new Error('Installation ID is missing. Restart the application and try again.')
    }

    const targetUrl = input.cloudUrl ? this.setCloudUrl(input.cloudUrl) : validateCloudApiUrl(this.cloudUrl)
    this.cloudUrl = targetUrl

    let password = String(input.password || '')
    try {
      const owner = await this.verifyLocalOwner(input.username, password)
      const shopUuid = getShopUuid(this.db).toLowerCase()
      const keypair = this.getOrCreateDeviceKeypair()
      const timestamp = this.now().getTime()
      const ownerUsername = owner.username.trim().toLowerCase()
      const canonical = `v1:auto-connect:${shopUuid}:${this.nodeId}:${ownerUsername}:${timestamp}`
      const signature = sign(null, Buffer.from(canonical, 'utf8'), keypair.privateKeyPem).toString('base64url')

      const biz = this.db.prepare('SELECT name FROM businesses ORDER BY created_at LIMIT 1').get() as { name?: string } | undefined
      const branch = this.db.prepare('SELECT city FROM branches WHERE is_active=1 ORDER BY created_at LIMIT 1').get() as { city?: string } | undefined

      const res = await this.fetchImpl(`${this.cloudUrl}/api/v1/auth/auto-connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          shopUuid,
          nodeId: this.nodeId,
          installationId: cleanInstallationId,
          devicePublicKeyPem: keypair.publicKeyPem,
          deviceName: 'Shop Main PC',
          appVersion: this.appVersion,
          platform: process.platform,
          licenseReceipt: cleanReceipt,
          timestamp,
          signature,
          business: {
            name: biz?.name || 'Vertexia Retail POS',
            city: branch?.city || '',
          },
          owner: {
            localUserId: owner.userId,
            fullName: owner.fullName,
            username: owner.username,
            password,
          },
        }),
      })
      if (!res.ok) {
        let msg = `Automatic Cloud connection failed (HTTP ${res.status}).`
        try {
          const err = (await res.json()) as { message?: string }
          if (err?.message) msg = err.message
        } catch { }
        throw new Error(msg)
      }
      const json = (await res.json()) as { nodeSecret?: string; existingShop?: boolean }
      if (!json.nodeSecret) {
        throw new Error('Auto-connect response missing per-node secret.')
      }
      const encrypted = this.secretStore.encrypt(json.nodeSecret)
      if (!encrypted || !encrypted.startsWith('safeStorage:v1:') || encrypted === json.nodeSecret) {
        throw new Error('Secure credential encryption returned an invalid payload.')
      }
      setSyncStateValue(this.db, 'cloud_node_secret', encrypted, this.now().toISOString())
      this.db.prepare("DELETE FROM sync_state WHERE key = 'pending_bootstrap_idem'").run()
      this.hmacSecret = json.nodeSecret
      this.registered = true

      const provisionedStaff = await this.provisionLocalStaff(cleanReceipt)
      this.ensureBackgroundTimer()
      void this.triggerNow().catch(() => undefined)
      return {
        ok: true,
        existingShop: Boolean(json.existingShop),
        shopUuid,
        nodeId: this.nodeId,
        cloudUrl: this.cloudUrl,
        provisionedStaff,
      }
    } finally {
      password = ''
    }
  }

  async syncOwnerCredentials(force = false): Promise<{ ok: boolean; skipped?: boolean; updated?: boolean }> {
    if (!this.isConfigured() || this.apiMode !== 'v1' || !this.hmacSecret) {
      return { ok: false, skipped: true }
    }
    const row = this.db
      .prepare(
        `SELECT u.id AS user_id, u.name, c.username, c.password_hash
         FROM users u
         JOIN user_credentials c ON c.user_id = u.id
         WHERE LOWER(u.role) = 'owner' AND u.is_active = 1
         ORDER BY u.created_at LIMIT 1`,
      )
      .get() as { user_id?: string; name?: string; username?: string; password_hash?: string } | undefined

    if (!row?.user_id || !row.username || !row.name || !row.password_hash) {
      return { ok: false, skipped: true }
    }

    const digest = createHash('sha256')
      .update(`${String(row.user_id)}\n${String(row.username).trim().toLowerCase()}\n${String(row.name).trim()}\n${String(row.password_hash)}`)
      .digest('hex')
    const prevDigest = getSyncStateValue(this.db, 'owner_cred_digest', '')
    if (!force && prevDigest === digest) {
      return { ok: true, skipped: true }
    }

    const shopUuid = getShopUuid(this.db)
    const rawBody = JSON.stringify({
      localUserId: String(row.user_id),
      username: String(row.username).trim().toLowerCase(),
      fullName: String(row.name).trim(),
      passwordHash: String(row.password_hash),
    })
    const res = await this.fetchImpl(`${this.cloudUrl}/api/v1/sync/sync-owner`, {
      method: 'POST',
      headers: this.signHeaders(shopUuid, rawBody),
      body: rawBody,
    })
    if (!res.ok) {
      throw new Error(`Owner credential sync failed (HTTP ${res.status}).`)
    }
    const json = (await res.json()) as { ok?: boolean; updated?: boolean }
    if (!json?.ok) {
      throw new Error('Owner credential sync did not return confirmation.')
    }
    setSyncStateValue(this.db, 'owner_cred_digest', digest, this.now().toISOString())
    return { ok: true, updated: Boolean(json.updated) }
  }

  async syncLicenseIdentity(licenseReceipt?: string): Promise<void> {
    const clean = String(licenseReceipt ?? this.getLicenseReceipt?.() ?? '').trim()
    if (!clean || !this.isConfigured() || this.apiMode !== 'v1' || !this.hmacSecret) return
    const digest = createHash('sha256').update(clean).digest('hex')
    if (getSyncStateValue(this.db, 'license_business_id_digest', '') === digest) return
    const res = await this.provisionLocalStaff(clean)
    if (res?.ok) {
      setSyncStateValue(this.db, 'license_business_id_digest', digest, this.now().toISOString())
    }
  }

  async provisionLocalStaff(licenseReceipt?: string): Promise<Record<string, unknown>> {
    if (!this.isConfigured() || this.apiMode !== 'v1' || !this.hmacSecret) {
      return { ok: false, skipped: true }
    }
    const shopUuid = getShopUuid(this.db)
    const rows = this.db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.role, u.is_active, u.allowed_tabs,
                c.username, c.password_hash, c.must_change_password
         FROM users u
         JOIN user_credentials c ON c.user_id = u.id
         WHERE LOWER(u.role) <> 'owner'`,
      )
      .all() as Array<Record<string, unknown>>

    const cleanReceipt = String(licenseReceipt || '').trim()
    if (!rows.length && !cleanReceipt) {
      return { ok: true, provisionedCount: 0, conflicts: [] }
    }

    const usersPayload = rows.map(r => {
      let allowedTabs: string[] | undefined
      if (typeof r.allowed_tabs === 'string' && r.allowed_tabs.trim()) {
        try {
          const parsed = JSON.parse(r.allowed_tabs)
          if (Array.isArray(parsed)) allowedTabs = parsed.map(String)
        } catch { }
      }
      return {
        localUserId: String(r.user_id),
        username: String(r.username),
        fullName: String(r.name),
        role: String(r.role).toUpperCase(),
        isActive: Number(r.is_active) === 1,
        allowedTabs,
        mustChangePassword: Number(r.must_change_password) === 1,
        passwordHash: String(r.password_hash),
      }
    })

    const rawBody = JSON.stringify({
      users: usersPayload,
      ...(cleanReceipt ? { licenseReceipt: cleanReceipt } : {}),
    })
    const res = await this.fetchImpl(`${this.cloudUrl}/api/v1/sync/provision-users`, {
      method: 'POST',
      headers: this.signHeaders(shopUuid, rawBody),
      body: rawBody,
    })
    if (!res.ok) {
      throw new Error(`Staff provisioning failed with HTTP ${res.status}`)
    }
    return (await res.json()) as Record<string, unknown>
  }

  async linkWithOwnerCredentials(input: {
    email: string
    password: string
    cloudUrl?: string
  }): Promise<{ ok: true; shopUuid: string; nodeId: string; cloudUrl: string; syncResult: Record<string, unknown> }> {
    if (this.apiMode !== 'v1') {
      throw new Error('Owner cloud linking is only supported in V1 mode.')
    }
    if (!this.secretStore) {
      throw new Error('OS-backed secure credential storage (safeStorage) is unavailable. Cannot link POS node.')
    }
    const targetUrl = input.cloudUrl ? this.setCloudUrl(input.cloudUrl) : validateCloudApiUrl(this.cloudUrl)
    this.cloudUrl = targetUrl

    const email = String(input.email || '').trim().toLowerCase()
    const password = String(input.password || '')
    if (!email || !password) {
      throw new Error('Owner cloud email and password are required.')
    }

    const loginRes = await this.fetchImpl(`${this.cloudUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password,
        clientType: 'mobile',
        deviceType: 'desktop_pos',
        deviceName: 'Shop Main PC',
      }),
    })

    if (!loginRes.ok) {
      let msg = `Cloud authentication failed (HTTP ${loginRes.status}).`
      try {
        const errJson = (await loginRes.json()) as { message?: string }
        if (errJson?.message) msg = errJson.message
      } catch { }
      throw new Error(msg)
    }

    const loginJson = (await loginRes.json()) as {
      accessToken?: string
      business?: { id?: string; shopUuid?: string }
      membership?: { role?: string; permissions?: string[] }
    }
    if (!loginJson.accessToken) {
      throw new Error('Cloud login response did not include an access token.')
    }
    if (loginJson.membership?.role !== 'OWNER') {
      throw new Error('Only the business Owner account can link this shop PC.')
    }
    const localShopUuid = getShopUuid(this.db)
    const cloudShopUuid = String(loginJson.business?.shopUuid || '').trim()
    if (!cloudShopUuid) {
      throw new Error('Cloud login response did not include a business shop identifier.')
    }
    if (cloudShopUuid.toLowerCase() !== localShopUuid.toLowerCase()) {
      throw new Error('Authenticated cloud business does not match this shop PC.')
    }

    this.setOwnerAccessToken(loginJson.accessToken)
    this.registered = false
    try {
      await this.ensureRegistered()
    } finally {
      this.ownerAccessToken = ''
    }

    const syncResult = await this.triggerNow()
    return {
      ok: true,
      shopUuid: getShopUuid(this.db),
      nodeId: this.nodeId,
      cloudUrl: this.cloudUrl,
      syncResult,
    }
  }

  private ensureBackgroundTimer(): void {
    if (this.timer) return
    this.running = true
    this.timer = setInterval(() => {
      if (!this.isConfigured()) return
      try {
        retryFailedOutboxEvents(this.db, this.now().toISOString())
      } catch {}
      void this.syncOwnerCredentials().catch(() => undefined)
      void this.syncLicenseIdentity().catch(() => undefined)
      void this.triggerNow().catch(() => undefined)
    }, this.intervalMs)
    this.timer.unref?.()
  }

  start(): void {
    if (this.running) return
    this.running = true
    const nowIso = this.now().toISOString()
    recoverInterruptedOutbox(this.db, nowIso)
    try {
      retryFailedOutboxEvents(this.db, nowIso)
    } catch {}
    this.ensureBackgroundTimer()
    if (!this.isConfigured()) return
    void this.triggerNow().catch(() => undefined)
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  status(): Record<string, unknown> {
    let devicePubKeyFingerprint: string | null = null
    if (this.apiMode === 'v1' && this.secretStore) {
      try {
        devicePubKeyFingerprint = this.getOrCreateDeviceKeypair().fingerprint
      } catch {
        devicePubKeyFingerprint = null
      }
    }
    return {
      enabled: this.isConfigured(),
      running: this.running,
      nodeId: this.nodeId,
      registered: this.registered,
      linked: Boolean(this.hmacSecret),
      secureStorageAvailable: Boolean(this.secretStore),
      devicePubKeyFingerprint,
      cloudUrl: this.cloudUrl || DEFAULT_CLOUD_API_URL,
      defaultCloudUrl: DEFAULT_CLOUD_API_URL,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
    }
  }

  private signHeaders(shopUuid: string, rawBody: string): Record<string, string> {
    const timestamp = String(Date.now())
    const signature = createHmac('sha256', this.hmacSecret)
      .update(`${shopUuid}|${timestamp}|${rawBody}`)
      .digest('hex')
    return {
      'content-type': 'application/json',
      'x-vertexia-shop-uuid': shopUuid,
      'x-vertexia-node-id': this.nodeId,
      'x-vertexia-timestamp': timestamp,
      'x-vertexia-signature': signature,
    }
  }

  private async ensureRegistered(): Promise<void> {
    if (this.registered) return
    const shopUuid = getShopUuid(this.db)
    if (this.apiMode === 'v1') {
      if (this.hmacSecret && !this.ownerAccessToken) {
        this.registered = true
        return
      }
      if (!this.ownerAccessToken) {
        throw new Error('Node is not linked. Owner sign-in token is required for initial registration.')
      }
      if (!this.secretStore) {
        throw new Error('OS-backed secure credential storage (safeStorage) is unavailable. V1 node registration blocked.')
      }
      const rawBody = JSON.stringify({
        nodeId: this.nodeId,
        shopUuid,
        deviceName: 'Shop Main PC',
        appVersion: this.appVersion,
        platform: process.platform,
      })
      const res = await this.fetchImpl(`${this.cloudUrl}/api/v1/sync/register-node`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.ownerAccessToken}`,
          'x-vertexia-shop-uuid': shopUuid,
          'x-vertexia-node-id': this.nodeId,
        },
        body: rawBody,
      })
      if (!res.ok) {
        throw new Error(`Node registration failed with HTTP ${res.status}`)
      }
      const json = (await res.json()) as { nodeSecret?: string }
      if (!json.nodeSecret) {
        throw new Error('Node registration response missing per-node secret.')
      }
      const encrypted = this.secretStore.encrypt(json.nodeSecret)
      if (!encrypted || !encrypted.startsWith('safeStorage:v1:') || encrypted === json.nodeSecret) {
        throw new Error('Secure credential encryption returned an invalid payload.')
      }
      setSyncStateValue(this.db, 'cloud_node_secret', encrypted, this.now().toISOString())
      this.hmacSecret = json.nodeSecret
      this.ownerAccessToken = ''
      this.registered = true
      return
    }

    const biz = this.db.prepare('SELECT id, name FROM businesses ORDER BY created_at LIMIT 1').get() as { id: string; name: string }
    const branch = this.db.prepare('SELECT id, name, city FROM branches WHERE business_id=? AND is_active=1 ORDER BY created_at LIMIT 1').get(biz.id) as {
      id: string
      name: string
      city: string
    }
    const rawBody = JSON.stringify({
      businessId: biz.id,
      businessName: biz.name,
      branchId: branch?.id || 'branch-main',
      branchName: branch?.name || biz.name,
      city: branch?.city || 'Main City',
      appVersion: this.appVersion,
      syncEpoch: getSyncEpoch(this.db),
    })
    const res = await this.fetchImpl(`${this.cloudUrl}/api/cloud/sync/register-node`, {
      method: 'POST',
      headers: this.signHeaders(shopUuid, rawBody),
      body: rawBody,
    })
    if (!res.ok) {
      throw new Error(`Node registration failed with HTTP ${res.status}`)
    }
    this.registered = true
    await this.syncCredentials()
  }

  async syncCredentials(): Promise<void> {
    if (!this.isConfigured()) return
    const shopUuid = getShopUuid(this.db)
    const rows = this.db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.role, u.is_active, c.username, c.password_hash, c.credential_version, c.must_change_password,
                COALESCE((SELECT ub.branch_id FROM user_branches ub WHERE ub.user_id = u.id LIMIT 1), 'branch-main') AS branch_id
         FROM users u
         JOIN user_credentials c ON c.user_id = u.id`,
      )
      .all() as Array<Record<string, unknown>>
    if (!rows.length) return

    const rawBody = JSON.stringify({
      users: rows.map(r => ({
        userId: String(r.user_id),
        branchId: String(r.branch_id),
        username: String(r.username),
        name: String(r.name),
        role: String(r.role),
        passwordHash: String(r.password_hash),
        credentialVersion: Number(r.credential_version),
        isActive: Number(r.is_active) === 1,
        mustChangePassword: Number(r.must_change_password) === 1,
      })),
    })
    const res = await this.fetchImpl(`${this.cloudUrl}/api/cloud/sync/credentials`, {
      method: 'POST',
      headers: this.signHeaders(shopUuid, rawBody),
      body: rawBody,
    })
    if (!res.ok) {
      throw new Error(`Credential sync failed with HTTP ${res.status}`)
    }
  }

  async syncRemoteStaffCredentials(): Promise<{ updatedCount: number; conflictsCount: number }> {
    if (!this.isConfigured() || this.apiMode !== 'v1' || !this.hmacSecret) {
      return { updatedCount: 0, conflictsCount: 0 }
    }
    const shopUuid = getShopUuid(this.db)
    const rawBody = JSON.stringify({ nodeId: this.nodeId })
    const res = await this.fetchImpl(`${this.cloudUrl}/api/v1/sync/pull-credentials`, {
      method: 'POST',
      headers: this.signHeaders(shopUuid, rawBody),
      body: rawBody,
    })
    if (!res.ok) {
      throw new Error(`Credential pull failed with HTTP ${res.status}`)
    }
    const json = (await res.json()) as {
      credentials?: Array<{
        localUserId: string
        username: string
        fullName: string
        role: string
        isActive: boolean
        mustChangePassword: boolean
        securityVersion: number
        allowedTabs?: string[]
        passwordHash: string
      }>
    }
    const creds = Array.isArray(json.credentials) ? json.credentials : []
    const nowIso = this.now().toISOString()
    const placeholderPrefix = 'scrypt-v1$00000000000000000000000000000000$'
    let updatedCount = 0
    let conflictsCount = 0
    const changedUsers: string[] = []

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const c of creds) {
        if (!/^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(String(c.passwordHash || ''))) continue
        const localUser = this.db
          .prepare('SELECT id, role FROM users WHERE id = ?')
          .get(c.localUserId) as { id: string; role: string } | undefined
        if (!localUser || localUser.role.toLowerCase() === 'owner') continue

        const localCred = this.db
          .prepare('SELECT password_hash, credential_version FROM user_credentials WHERE user_id = ?')
          .get(c.localUserId) as { password_hash: string; credential_version: number } | undefined
        if (!localCred) continue

        const isPlaceholder = localCred.password_hash.startsWith(placeholderPrefix)
        const remoteVer = Number(c.securityVersion ?? 1)
        const localVer = Number(localCred.credential_version ?? 1)

        if (!isPlaceholder && remoteVer < localVer) {
          conflictsCount += 1
          continue
        }
        if (isPlaceholder || remoteVer > localVer) {
          this.db
            .prepare(
              `UPDATE user_credentials
               SET password_hash = ?, credential_version = ?, must_change_password = ?, failed_attempts = 0, locked_until = NULL, updated_at = ?
               WHERE user_id = ?`,
            )
            .run(c.passwordHash, remoteVer, c.mustChangePassword ? 1 : 0, nowIso, c.localUserId)
          this.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(nowIso, c.localUserId)
          changedUsers.push(c.localUserId)
          updatedCount += 1
        }
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    if (changedUsers.length) {
      this.onUsersReconciled?.(changedUsers)
    }
    return { updatedCount, conflictsCount }
  }

  async triggerNow(): Promise<Record<string, unknown>> {
    if (!this.isConfigured()) {
      return { synced: false, reason: 'Cloud sync is not configured.' }
    }
    if (this.inFlight) return this.inFlight
    this.inFlight = this.runCycle()
    try {
      return await this.inFlight
    } finally {
      this.inFlight = null
    }
  }

  private async runCycle(): Promise<Record<string, unknown>> {
    const now = this.now()
    const nowIso = now.toISOString()
    const shopUuid = getShopUuid(this.db)
    let pushedCount = 0
    let pulledCount = 0
    let conflictsCount = 0

    try {
      await this.ensureRegistered()

      // 1. Push local outbox batches FIFO
      while (true) {
        const batch = claimPendingOutboxBatch(this.db, 50, nowIso)
        if (!batch.length) break
        const eventIds = batch.map(b => b.eventId)
        try {
          const rawBody = JSON.stringify({ events: batch })
          const pushUrl =
            this.apiMode === 'v1'
              ? `${this.cloudUrl}/api/v1/sync/push`
              : `${this.cloudUrl}/api/cloud/sync/push`
          const res = await this.fetchImpl(pushUrl, {
            method: 'POST',
            headers: this.signHeaders(shopUuid, rawBody),
            body: rawBody,
          })
          if (!res.ok) {
            const errText = await res.text().catch(() => '')
            markOutboxFailed(this.db, eventIds, `HTTP ${res.status}: ${errText}`, now.getTime(), res.status === 400 || res.status === 403)
            throw new Error(`Cloud push HTTP ${res.status}`)
          }
          const json = (await res.json()) as {
            ackedEventIds?: string[]
            rejectedEvents?: Array<{ eventId: string; code: string; message: string }>
          }
          const acked = Array.isArray(json.ackedEventIds) ? json.ackedEventIds : eventIds
          ackOutboxEvents(this.db, acked, nowIso)
          pushedCount += acked.length
          if (Array.isArray(json.rejectedEvents)) {
            for (const rej of json.rejectedEvents) {
              const isPermanent = rej.code === 'MalformedEvent' || rej.code === 'PayloadHashMismatch'
              markOutboxFailed(this.db, [rej.eventId], `${rej.code}: ${rej.message}`, now.getTime(), isPermanent)
            }
          }
          const rejectedSet = new Set((json.rejectedEvents ?? []).map(r => r.eventId))
          const unacked = eventIds.filter(id => !acked.includes(id) && !rejectedSet.has(id))
          if (unacked.length) {
            markOutboxFailed(this.db, unacked, 'Unacknowledged by cloud push response', now.getTime())
          }
          if (this.apiMode === 'legacy' && batch.some(b => b.entityType === 'user')) {
            await this.syncCredentials()
          } else if (this.apiMode === 'v1' && batch.some(b => b.entityType === 'user')) {
            await this.provisionLocalStaff()
          }
        } catch (err: any) {
          markOutboxFailed(this.db, eventIds, err?.message || 'Push transport error', now.getTime())
          throw err
        }
      }

      if (pushedCount > 0) {
        appendSyncLog(this.db, 'push', 'ok', pushedCount, `Pushed ${pushedCount} local event(s)`, nowIso)
      }

      // 2. Pull incremental remote owner events from cloud
      while (true) {
        const lastPulled = Number(getSyncStateValue(this.db, 'last_pulled_seq', '0'))
        const pullBody = this.apiMode === 'v1' ? JSON.stringify({ sinceSeq: lastPulled, limit: 100, originFilter: 'cloud_owner' }) : ''
        const res =
          this.apiMode === 'v1'
            ? await this.fetchImpl(`${this.cloudUrl}/api/v1/sync/pull`, {
              method: 'POST',
              headers: this.signHeaders(shopUuid, pullBody),
              body: pullBody,
            })
            : await this.fetchImpl(
              `${this.cloudUrl}/api/cloud/sync/pull?sinceCloudSeq=${lastPulled}&limit=100`,
              {
                method: 'GET',
                headers: this.signHeaders(shopUuid, ''),
              },
            )
        if (!res.ok) {
          throw new Error(`Cloud pull HTTP ${res.status}`)
        }
        const json = (await res.json()) as { events?: CloudPullEvent[] }
        const events = Array.isArray(json.events) ? json.events : []
        if (!events.length) break

        const reconciled = reconcileCloudEvents(this.db, events, nowIso)
        pulledCount += reconciled.appliedCount
        conflictsCount += reconciled.conflictsCount

        if (reconciled.updatedUserIds.length) {
          this.onUsersReconciled?.(reconciled.updatedUserIds)
        }
        if (this.apiMode === 'v1' && events.some(e => e.entityType === 'user' || e.entityType === 'user_credential')) {
          await this.syncRemoteStaffCredentials()
        }

        if (reconciled.updatedProductIds.length && this.realtime) {
          const biz = this.db.prepare('SELECT id FROM businesses LIMIT 1').get() as { id: string }
          const branch = this.db.prepare('SELECT id FROM branches WHERE is_active=1 LIMIT 1').get() as { id: string }
          this.realtime.broadcast({
            type: 'inventory:changed',
            businessId: biz.id,
            branchId: branch.id,
            payload: { source: 'cloud_owner', productIds: reconciled.updatedProductIds },
          })
        }
        if (events.length < 100) break
      }

      this.lastSuccessAt = nowIso
      this.lastError = null
      return { synced: true, pushedCount, pulledCount, conflictsCount }
    } catch (err: any) {
      const msg = err?.message || 'Cloud sync cycle failed'
      this.lastError = msg
      appendSyncLog(this.db, 'system', 'error', 0, msg, nowIso)
      return { synced: false, error: msg, pushedCount, pulledCount }
    }
  }
}
