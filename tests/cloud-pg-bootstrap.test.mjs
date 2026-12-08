import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildBootstrapChallengeMessage,
  computePublicKeyFingerprint,
} from '../cloud-pg-dist/cloud-pg/auth/bootstrap.mjs'
import { loadMigrationFiles } from '../cloud-pg-dist/cloud-pg/migrations/runner.mjs'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'

process.env.NODE_ENV = 'test'

function signEnvelope(payload, privateKeyPem) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = sign(null, Buffer.from(encoded, 'utf8'), privateKeyPem).toString('base64url')
  return `${encoded}.${sig}`
}

function createBootstrapMockPool() {
  const state = {
    businesses: [],
    counters: [],
    users: [],
    memberships: [],
    devices: [],
    syncCheckpoints: [],
    auditLogs: [],
    bootstrapChallenges: [],
    consumedTokens: new Set(),
    revokedTokens: new Set(),
    revokedLicenses: new Set(),
  }

  const runQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim()

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 }
    }
    if (q.startsWith('SELECT 1 FROM revoked_licenses')) {
      const hit = state.revokedLicenses.has(params[0])
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('SELECT 1 FROM revoked_bootstrap_tokens')) {
      const hit = state.revokedTokens.has(params[0])
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('SELECT 1 FROM consumed_bootstrap_tokens')) {
      const hit = state.consumedTokens.has(params[0])
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('SELECT id FROM businesses WHERE shop_uuid =')) {
      const found = state.businesses.find(b => b.shop_uuid === params[0])
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO bootstrap_challenges')) {
      const [shop_uuid, node_id, device_pub_fp, nonce_hash, license_id, expires_at, idempotency_key] = params
      const dup = state.bootstrapChallenges.find(c => c.shop_uuid === shop_uuid && c.idempotency_key === idempotency_key)
      if (dup) return { rows: [], rowCount: 0 }
      const row = {
        id: randomUUID(),
        shop_uuid,
        node_id,
        device_pub_fp,
        nonce_hash,
        license_id,
        expires_at,
        consumed_at: null,
        idempotency_key,
        claimed_business_id: null,
        claimed_device_id: null,
      }
      state.bootstrapChallenges.push(row)
      return { rows: [{ id: row.id, expires_at: row.expires_at }], rowCount: 1 }
    }
    if (q.startsWith('SELECT id, node_id, device_pub_fp, nonce_hash, license_id, expires_at, consumed_at, idempotency_key, claimed_business_id, claimed_device_id FROM bootstrap_challenges')) {
      const found = state.bootstrapChallenges.find(c => c.id === params[0] && c.shop_uuid === params[1])
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 }
    }
    if (q.startsWith('SELECT id, shop_uuid, shop_code, name FROM businesses WHERE shop_uuid =')) {
      const found = state.businesses.find(b => b.shop_uuid === params[0])
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 }
    }
    if (q.startsWith('SELECT m.user_id, u.password_hash, m.role_code, m.is_active FROM business_memberships m JOIN users u')) {
      const m = state.memberships.find(x => x.business_id === params[0] && String(x.username || '').toLowerCase() === String(params[1] || '').toLowerCase())
      if (!m) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === m.user_id)
      return { rows: u ? [{ user_id: m.user_id, password_hash: u.password_hash, role_code: m.role_code, is_active: m.is_active ?? true }] : [], rowCount: u ? 1 : 0 }
    }
    if (q.startsWith('SELECT id FROM devices WHERE business_id = $1 AND node_id = $2')) {
      const d = state.devices.find(x => x.business_id === params[0] && x.node_id === params[1])
      return { rows: d ? [{ id: d.id }] : [], rowCount: d ? 1 : 0 }
    }
    if (q.startsWith('UPDATE devices SET user_id = $1')) {
      const d = state.devices.find(x => x.id === params[2])
      if (d) { d.user_id = params[0]; d.node_secret_enc = params[1]; d.is_revoked = false }
      return { rows: [], rowCount: d ? 1 : 0 }
    }
    if (q.startsWith('SELECT id, shop_uuid, shop_code, name FROM businesses WHERE id =')) {
      const found = state.businesses.find(b => b.id === params[0])
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 }
    }
    if (q.startsWith('SELECT node_id, node_secret_enc FROM devices WHERE id =')) {
      const found = state.devices.find(d => d.id === params[0] && !d.is_revoked)
      return { rows: found ? [{ node_id: found.node_id, node_secret_enc: found.node_secret_enc }] : [], rowCount: found ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO consumed_bootstrap_tokens')) {
      if (state.consumedTokens.has(params[0])) return { rows: [], rowCount: 0 }
      state.consumedTokens.add(params[0])
      return { rows: [{ jti: params[0] }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO businesses')) {
      const [shop_uuid, shop_code, name, city, phone, allow_negative_stock, license_business_id] = params
      if (state.businesses.some(b => b.shop_uuid === shop_uuid)) return { rows: [], rowCount: 0 }
      const row = { id: randomUUID(), shop_uuid, shop_code, name, city, phone, allow_negative_stock, license_business_id: license_business_id ?? null }
      state.businesses.push(row)
      return { rows: [{ id: row.id, shop_uuid, shop_code, name }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE businesses SET license_business_id')) {
      const b = state.businesses.find(x => x.id === params[0])
      if (b) b.license_business_id = params[1]
      return { rows: [], rowCount: b ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO counters')) {
      state.counters.push({ business_id: params[0], id: 'counter-1' })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO users')) {
      const row = { id: randomUUID(), email: params[0], full_name: params[1], password_hash: params[2] }
      state.users.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO business_memberships')) {
      state.memberships.push({
        id: randomUUID(),
        business_id: params[0],
        user_id: params[1],
        role_code: 'OWNER',
        local_user_id: params[2],
        username: params[3],
        is_active: true,
        security_version: 1,
      })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO devices')) {
      const row = {
        id: randomUUID(),
        business_id: params[0],
        user_id: params[1],
        device_name: params[2],
        node_id: params[3],
        platform: params[4],
        app_version: params[5],
        is_revoked: false,
        node_secret_enc: params[6],
      }
      state.devices.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_checkpoints')) {
      const m = q.match(/VALUES\s*\(\s*\$1\s*,\s*\$2\s*,\s*NOW\(\)\s*,\s*'([^']+)'/i)
      const statusVal = m ? m[1] : 'healthy'
      if (!['healthy', 'degraded', 'paused'].includes(statusVal)) {
        const err = new Error(`new row for relation "sync_checkpoints" violates check constraint "sync_checkpoints_status_check"`)
        err.code = '23514'
        throw err
      }
      state.syncCheckpoints.push({ business_id: params[0], node_id: params[1], status: statusVal })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE bootstrap_challenges SET consumed_at = NOW()')) {
      const ch = state.bootstrapChallenges.find(c => c.id === params[0])
      if (ch) {
        ch.consumed_at = new Date().toISOString()
        ch.claimed_business_id = params[1]
        ch.claimed_device_id = params[2]
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO audit_logs')) {
      state.auditLogs.push({ business_id: params[0], action: 'auth.bootstrap_shop' })
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`Unhandled SQL in bootstrap mock: ${q}`)
  }

  return {
    state,
    query: runQuery,
    async connect() {
      return { query: runQuery, release() {} }
    },
  }
}

async function callAuth(pool, action, body) {
  const raw = JSON.stringify(body)
  const req = Readable.from([Buffer.from(raw, 'utf8')])
  req.method = 'POST'
  req.url = `/api/v1/auth/${action}`
  req.query = { action }
  req.headers = { 'content-type': 'application/json' }
  const resHeaders = new Map()
  const res = {
    statusCode: 200,
    body: '',
    setHeader(k, v) { resHeaders.set(k.toLowerCase(), v) },
    end(chunk) { if (chunk) this.body += String(chunk) },
  }
  await handleAuthAction(req, res, pool)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} }
}

test('Migration 005 loads after 001-004 and includes trusted bootstrap, unified auth, and INVENTORY parity', () => {
  const migrationsDir = fileURLToPath(new URL('../cloud-pg/migrations', import.meta.url))
  const migrations = loadMigrationFiles(migrationsDir)
  assert.equal(migrations[4].version, '005')
  assert.match(migrations[4].sql, /CREATE TABLE IF NOT EXISTS public\.bootstrap_challenges/i)
  assert.match(migrations[4].sql, /CREATE UNIQUE INDEX IF NOT EXISTS bootstrap_challenges_shop_idem_uidx/i)
  assert.match(migrations[4].sql, /CREATE TABLE IF NOT EXISTS public\.consumed_bootstrap_tokens/i)
  assert.match(migrations[4].sql, /INSERT INTO public\.roles[\s\S]*'INVENTORY'/i)
})

test('Option A trusted bootstrap: 3-factor proof, replay/binding checks, and encrypted idempotent retry', async t => {
  const vertexiaKeys = generateKeyPairSync('ed25519')
  const deviceKeys = generateKeyPairSync('ed25519')
  const vertexiaPriv = vertexiaKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const vertexiaPub = vertexiaKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const devicePriv = deviceKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const devicePub = deviceKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()

  const prevReceiptKey = process.env.VERTEXIA_RECEIPT_PUBLIC_KEY
  const prevKeys = process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEYS
  const prevRevoked = process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS
  process.env.VERTEXIA_RECEIPT_PUBLIC_KEY = vertexiaPub
  process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEYS = JSON.stringify({ 'k-2026-01': vertexiaPub })
  delete process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS
  t.after(() => {
    if (prevReceiptKey === undefined) delete process.env.VERTEXIA_RECEIPT_PUBLIC_KEY
    else process.env.VERTEXIA_RECEIPT_PUBLIC_KEY = prevReceiptKey
    if (prevKeys === undefined) delete process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEYS
    else process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEYS = prevKeys
    if (prevRevoked === undefined) delete process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS
    else process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS = prevRevoked
  })

  const pool = createBootstrapMockPool()
  const shopUuid = '87cd630f-ee8a-4068-b18c-0524ce3b0e11'
  const nodeId = 'node-main-pc'
  const installationId = 'inst_retail_001'
  const idempotencyKey = randomUUID()
  const ownerUsername = 'owner.ali'
  const licenseId = 'LIC-2026-001'
  const devicePubFp = computePublicKeyFingerprint(devicePub)

  const receipt = signEnvelope(
    { version: 1, product: 'retail-pos', licenseId, installationId, expiresAt: Date.now() + 86_400_000 },
    vertexiaPriv,
  )
  const jti = randomUUID()
  const authTok = signEnvelope(
    {
      version: 1,
      kind: 'bootstrap_auth',
      iss: 'vertexia-licensing',
      aud: 'vertexia-cloud-bootstrap',
      kid: 'k-2026-01',
      jti,
      licenseId,
      shopUuid,
      installationId,
      devicePubKeyFingerprint: devicePubFp,
      ownerUsername,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
    vertexiaPriv,
  )

  // 1. Mismatched ownerUsername rejected
  const badOwner = await callAuth(pool, 'bootstrap-challenge', {
    shopUuid,
    nodeId,
    installationId,
    idempotencyKey,
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    ownerUsername: 'wrong.owner',
  })
  assert.equal(badOwner.status, 403, JSON.stringify(badOwner.json))

  // 2. Issue challenge succeeds
  const chRes = await callAuth(pool, 'bootstrap-challenge', {
    shopUuid,
    nodeId,
    installationId,
    idempotencyKey,
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    ownerUsername,
  })
  assert.equal(chRes.status, 200)
  assert.ok(chRes.json.challengeId)
  assert.ok(chRes.json.nonce)

  // 3. Duplicate unconsumed challenge for same (shop_uuid, idempotency_key) rejected
  const dupCh = await callAuth(pool, 'bootstrap-challenge', {
    shopUuid,
    nodeId,
    installationId,
    idempotencyKey,
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    ownerUsername,
  })
  assert.equal(dupCh.status, 409)

  // 4. Invalid device signature rejected
  const canonical = buildBootstrapChallengeMessage({
    challengeId: chRes.json.challengeId,
    nonce: chRes.json.nonce,
    shopUuid,
    nodeId,
    ownerUsername,
    idempotencyKey,
  })
  const validSig = sign(null, Buffer.from(canonical, 'utf8'), devicePriv).toString('base64url')

  const badSigRes = await callAuth(pool, 'bootstrap-shop', {
    challengeId: chRes.json.challengeId,
    nonce: chRes.json.nonce,
    signature: Buffer.from('bad-sig').toString('base64url'),
    idempotencyKey,
    shopUuid,
    nodeId,
    installationId,
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    business: { name: 'Ali Mart', city: 'Lahore' },
    owner: { localUserId: 'usr-owner-1', fullName: 'Ali', username: ownerUsername, password: 'OwnerPass#2026' },
  })
  assert.equal(badSigRes.status, 401)

  // 5. Valid 3-factor bootstrap succeeds and encrypts nodeSecret
  const bootRes = await callAuth(pool, 'bootstrap-shop', {
    challengeId: chRes.json.challengeId,
    nonce: chRes.json.nonce,
    signature: validSig,
    idempotencyKey,
    shopUuid,
    nodeId,
    installationId,
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    business: { name: 'Ali Mart', city: 'Lahore' },
    owner: { localUserId: 'usr-owner-1', fullName: 'Ali', username: ownerUsername, password: 'OwnerPass#2026' },
  })
  assert.equal(bootRes.status, 201)
  assert.equal(bootRes.json.ok, true)
  assert.equal(bootRes.json.idempotent, false)
  assert.equal(bootRes.json.business.shopUuid, shopUuid)
  assert.ok(bootRes.json.nodeSecret)
  assert.equal(pool.state.devices[0].node_secret_enc.startsWith('v1:'), true)
  assert.equal(pool.state.devices[0].node_secret_enc.includes(bootRes.json.nodeSecret), false)
  assert.equal(JSON.stringify(pool.state.bootstrapChallenges).includes(bootRes.json.nodeSecret), false)

  // 6. Idempotent retry returns the exact same decrypted nodeSecret
  const retryRes = await callAuth(pool, 'bootstrap-shop', {
    challengeId: chRes.json.challengeId,
    nonce: chRes.json.nonce,
    signature: validSig,
    idempotencyKey,
    shopUuid,
    nodeId,
    installationId,
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    business: { name: 'Ali Mart', city: 'Lahore' },
    owner: { localUserId: 'usr-owner-1', fullName: 'Ali', username: ownerUsername, password: 'OwnerPass#2026' },
  })
  assert.equal(retryRes.status, 201)
  assert.equal(retryRes.json.idempotent, true)
  assert.equal(retryRes.json.nodeSecret, bootRes.json.nodeSecret)

  // 7. Replaying consumed jti on a new idempotencyKey is rejected
  const replayRes = await callAuth(pool, 'bootstrap-challenge', {
    shopUuid,
    nodeId,
    installationId,
    idempotencyKey: randomUUID(),
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    ownerUsername,
  })
  assert.equal(replayRes.status, 409)

  // 8. Revoked kid is rejected (403)
  process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS = 'k-2026-01'
  const revKidRes = await callAuth(pool, 'bootstrap-challenge', {
    shopUuid,
    nodeId,
    installationId,
    idempotencyKey: randomUUID(),
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: authTok,
    ownerUsername,
  })
  assert.equal(revKidRes.status, 403)
  delete process.env.VERTEXIA_REVOKED_BOOTSTRAP_KEYS

  // 9. Bad iss/aud rejected (403)
  const badIssTok = signEnvelope(
    {
      version: 1,
      kind: 'bootstrap_auth',
      iss: 'wrong-issuer',
      aud: 'vertexia-cloud-bootstrap',
      kid: 'k-2026-01',
      jti: randomUUID(),
      licenseId,
      shopUuid,
      installationId,
      devicePubKeyFingerprint: devicePubFp,
      ownerUsername,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
    vertexiaPriv,
  )
  const badIssRes = await callAuth(pool, 'bootstrap-challenge', {
    shopUuid,
    nodeId,
    installationId,
    idempotencyKey: randomUUID(),
    devicePublicKeyPem: devicePub,
    licenseReceipt: receipt,
    bootstrapAuthToken: badIssTok,
    ownerUsername,
  })
  assert.equal(badIssRes.status, 403)
})

test('Automatic Cloud Connect creates shop on first claim and authenticates existing shop without Bootstrap Token', async () => {
  const pool = createBootstrapMockPool()
  const { publicKey: vertexiaPub, privateKey: vertexiaPriv } = generateKeyPairSync('ed25519')
  const { publicKey: devicePub, privateKey: devicePriv } = generateKeyPairSync('ed25519')

  process.env.VERTEXIA_RECEIPT_PUBLIC_KEY = vertexiaPub.export({ type: 'spki', format: 'pem' }).toString()
  process.env.VERTEXIA_CLOUD_MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

  const shopUuid = randomUUID()
  const installationId = `inst-auto-${randomUUID()}`
  const licenseId = `lic-auto-${randomUUID()}`
  const nodeId = `node-auto-${randomUUID()}`
  const ownerUsername = 'auto_owner'

  const receipt = signEnvelope(
    {
      version: 1,
      product: 'retail-pos',
      licenseId,
      businessId: 'biz_retail_auto_connect_123',
      installationId,
      planCode: 'PRO',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    },
    vertexiaPriv,
  )

  const ts1 = Date.now()
  const canonical1 = `v1:auto-connect:${shopUuid}:${nodeId}:${ownerUsername}:${ts1}`
  const sig1 = sign(null, Buffer.from(canonical1, 'utf8'), devicePriv).toString('base64url')

  const firstRes = await callAuth(pool, 'auto-connect', {
    shopUuid,
    nodeId,
    installationId,
    devicePublicKeyPem: devicePub.export({ type: 'spki', format: 'pem' }).toString(),
    licenseReceipt: receipt,
    timestamp: ts1,
    signature: sig1,
    business: { name: 'Auto Connect Mart', city: 'Islamabad' },
    owner: { localUserId: 'usr-auto-1', fullName: 'Auto Owner', username: ownerUsername, password: 'AutoPass#2026' },
  })
  assert.equal(firstRes.status, 200)
  assert.equal(firstRes.json.existingShop, false)
  assert.ok(firstRes.json.nodeSecret)
  assert.equal(pool.state.businesses[0].license_business_id, 'biz_retail_auto_connect_123')

  // Re-connect with wrong password must fail (401)
  const tsBad = Date.now()
  const canonicalBad = `v1:auto-connect:${shopUuid}:${nodeId}:${ownerUsername}:${tsBad}`
  const sigBad = sign(null, Buffer.from(canonicalBad, 'utf8'), devicePriv).toString('base64url')
  const badRes = await callAuth(pool, 'auto-connect', {
    shopUuid,
    nodeId,
    installationId,
    devicePublicKeyPem: devicePub.export({ type: 'spki', format: 'pem' }).toString(),
    licenseReceipt: receipt,
    timestamp: tsBad,
    signature: sigBad,
    business: { name: 'Auto Connect Mart', city: 'Islamabad' },
    owner: { localUserId: 'usr-auto-1', fullName: 'Auto Owner', username: ownerUsername, password: 'WrongPassword' },
  })
  assert.equal(badRes.status, 401)

  // Re-connect with matching Owner password and a rotated valid license receipt updates license_business_id
  const rotatedReceipt = signEnvelope(
    {
      version: 1,
      product: 'retail-pos',
      licenseId,
      businessId: 'biz_retail_rotated_456',
      installationId,
      planCode: 'PRO',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    },
    vertexiaPriv,
  )
  const ts2 = Date.now()
  const canonical2 = `v1:auto-connect:${shopUuid}:${nodeId}:${ownerUsername}:${ts2}`
  const sig2 = sign(null, Buffer.from(canonical2, 'utf8'), devicePriv).toString('base64url')
  const secondRes = await callAuth(pool, 'auto-connect', {
    shopUuid,
    nodeId,
    installationId,
    devicePublicKeyPem: devicePub.export({ type: 'spki', format: 'pem' }).toString(),
    licenseReceipt: rotatedReceipt,
    timestamp: ts2,
    signature: sig2,
    business: { name: 'Auto Connect Mart', city: 'Islamabad' },
    owner: { localUserId: 'usr-auto-1', fullName: 'Auto Owner', username: ownerUsername, password: 'AutoPass#2026' },
  })
  assert.equal(secondRes.status, 200)
  assert.equal(secondRes.json.existingShop, true)
  assert.ok(secondRes.json.nodeSecret)
  assert.equal(pool.state.businesses[0].license_business_id, 'biz_retail_rotated_456')
})
