import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { VertexiaDatabase } from '../electron-dist/electron/database/database.mjs'
import { AuthRepository } from '../electron-dist/electron/database/auth.mjs'
import { HybridSyncEngine } from '../electron-dist/electron/sync/engine.mjs'
import { enqueueOutboxEvent, getShopUuid } from '../electron-dist/electron/sync/outbox.mjs'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'
import { handlePosAction } from '../cloud-pg-dist/api/v1/pos/[action].js'
import { handleSyncAction } from '../cloud-pg-dist/api/v1/sync/[action].js'

process.env.NODE_ENV = 'test'

function signEnvelope(payload, privateKeyPem) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = sign(null, Buffer.from(encoded, 'utf8'), privateKeyPem).toString('base64url')
  return `${encoded}.${sig}`
}

function createFullPool() {
  const state = {
    businesses: [],
    counters: [],
    users: [],
    memberships: [],
    devices: [],
    sessions: [],
    rateLimits: new Map(),
    auditLogs: [],
    bootstrapChallenges: [],
    consumedTokens: new Set(),
    revokedTokens: new Set(),
    revokedLicenses: new Set(),
    syncCounters: new Map(),
    syncEvents: [],
    syncCheckpoints: [],
    syncConflicts: [],
    products: [],
    stockLevels: [],
    stockMovements: [],
    sales: [],
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sales.return', 'products.read', 'products.manage', 'stock.adjust', 'purchases.receive', 'customers.read', 'customers.create', 'customers.collect', 'suppliers.pay', 'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close', 'reports.read', 'reports.profit', 'users.manage', 'counters.read', 'sync.read', 'devices.manage']],
      ['MANAGER', ['dashboard.read', 'pos.sell', 'sales.read', 'sales.return', 'products.read', 'products.manage', 'stock.adjust', 'purchases.receive', 'customers.read', 'customers.create', 'customers.collect', 'suppliers.pay', 'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close', 'reports.read', 'users.manage']],
      ['CASHIER', ['pos.sell', 'customers.read', 'customers.create', 'customers.collect', 'shifts.open', 'shifts.read', 'shifts.close', 'sales.read']],
      ['INVENTORY', ['products.read', 'products.manage', 'stock.adjust', 'purchases.receive']],
    ]),
  }

  const runQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim()
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith('SAVEPOINT ') || q.startsWith('RELEASE SAVEPOINT ') || q.startsWith('ROLLBACK TO SAVEPOINT ') || q.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO auth_rate_limits')) return { rows: [{ rate_key: params[0], attempt_count: 1, reset_at: new Date(params[1]) }], rowCount: 1 }
    if (q.startsWith('DELETE FROM auth_rate_limits')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT 1 FROM revoked_licenses')) return { rows: [], rowCount: 0 }
    if (q.startsWith('SELECT 1 FROM revoked_bootstrap_tokens')) return { rows: [], rowCount: 0 }
    if (q.startsWith('SELECT 1 FROM consumed_bootstrap_tokens')) return { rows: state.consumedTokens.has(params[0]) ? [{ '?column?': 1 }] : [], rowCount: state.consumedTokens.has(params[0]) ? 1 : 0 }
    if (q.startsWith('SELECT id FROM businesses WHERE shop_uuid =')) { const b = state.businesses.find(x => x.shop_uuid === params[0]); return { rows: b ? [{ id: b.id }] : [], rowCount: b ? 1 : 0 } }
    if (q.startsWith('INSERT INTO bootstrap_challenges')) {
      const row = { id: randomUUID(), shop_uuid: params[0], node_id: params[1], device_pub_fp: params[2], nonce_hash: params[3], license_id: params[4], expires_at: params[5], consumed_at: null, idempotency_key: params[6], claimed_business_id: null, claimed_device_id: null }
      state.bootstrapChallenges.push(row)
      return { rows: [{ id: row.id, expires_at: row.expires_at }], rowCount: 1 }
    }
    if (q.startsWith('SELECT id, node_id, device_pub_fp, nonce_hash, license_id, expires_at, consumed_at, idempotency_key, claimed_business_id, claimed_device_id FROM bootstrap_challenges')) {
      const c = state.bootstrapChallenges.find(x => x.id === params[0] && x.shop_uuid === params[1])
      return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO consumed_bootstrap_tokens')) { state.consumedTokens.add(params[0]); return { rows: [{ jti: params[0] }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO businesses')) {
      const row = { id: randomUUID(), shop_uuid: params[0], shop_code: params[1], name: params[2], city: params[3], phone: params[4], currency: 'PKR', timezone: 'Asia/Karachi', is_active: true, allow_negative_stock: params[5] }
      state.businesses.push(row)
      return { rows: [{ id: row.id, shop_uuid: row.shop_uuid, shop_code: row.shop_code, name: row.name }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE businesses SET name = COALESCE')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO counters')) { state.counters.push({ business_id: params[0], id: 'counter-1' }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO users (email, full_name, password_hash, is_active, email_verified) VALUES ($1, $2, $3, TRUE, FALSE)')) {
      const row = { id: randomUUID(), email: params[0], full_name: params[1], password_hash: params[2], is_active: true }
      state.users.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO users (email, full_name, password_hash, is_active, email_verified) VALUES (NULL, $1, $2, $3, FALSE)')) {
      const row = { id: randomUUID(), email: null, full_name: params[0], password_hash: params[1], is_active: params[2] }
      state.users.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO users (email, full_name, password_hash, is_active, email_verified) VALUES (NULL, $1, $2, TRUE, FALSE)')) {
      const row = { id: randomUUID(), email: null, full_name: params[0], password_hash: params[1], is_active: true }
      state.users.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO business_memberships ( business_id, user_id, role_code, local_user_id, username, security_version')) {
      state.memberships.push({ id: randomUUID(), business_id: params[0], user_id: params[1], role_code: 'OWNER', local_user_id: params[2], username: params[3], allowed_tabs: null, is_active: true, must_change_password: false, temp_password_expires_at: null, security_version: 1, credential_version: 1, custom_permissions: [], failed_login_attempts: 0, locked_until: null })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO business_memberships ( business_id, user_id, role_code, local_user_id, username, allowed_tabs, is_active, must_change_password, temp_password_expires_at')) {
      state.memberships.push({ id: randomUUID(), business_id: params[0], user_id: params[1], role_code: params[2], local_user_id: params[3], username: params[4], allowed_tabs: params[5] ? JSON.parse(params[5]) : null, is_active: true, must_change_password: true, temp_password_expires_at: new Date(Date.now() + 86_400_000), security_version: 1, credential_version: 1, custom_permissions: [], failed_login_attempts: 0, locked_until: null })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO business_memberships ( business_id, user_id, role_code, local_user_id, username, allowed_tabs, is_active, must_change_password, security_version')) {
      state.memberships.push({ id: randomUUID(), business_id: params[0], user_id: params[1], role_code: params[2], local_user_id: params[3], username: params[4], allowed_tabs: params[5] ? JSON.parse(params[5]) : null, is_active: params[6], must_change_password: params[7], temp_password_expires_at: null, security_version: 1, credential_version: 1, custom_permissions: [], failed_login_attempts: 0, locked_until: null })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO devices ( business_id, user_id, device_type, device_name, node_id')) {
      const row = { id: randomUUID(), business_id: params[0], user_id: params[1], node_id: params[3], is_revoked: false, node_secret_enc: params[6] }
      state.devices.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO devices (business_id, user_id, device_type, device_name')) {
      const row = { id: randomUUID(), business_id: params[0], user_id: params[1], is_revoked: false }
      state.devices.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_checkpoints')) { state.syncCheckpoints.push({ business_id: params[0], node_id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('UPDATE bootstrap_challenges SET consumed_at = NOW()')) { const c = state.bootstrapChallenges.find(x => x.id === params[0]); if (c) { c.consumed_at = new Date().toISOString(); c.claimed_business_id = params[1]; c.claimed_device_id = params[2] } return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT id, shop_uuid, is_active FROM businesses WHERE shop_uuid =')) { const b = state.businesses.find(x => x.shop_uuid === params[0]); return { rows: b ? [b] : [], rowCount: b ? 1 : 0 } }
    if (q.startsWith('SELECT id, is_revoked, node_secret_enc')) { const d = state.devices.find(x => x.business_id === params[0] && x.node_id === params[1]); return { rows: d ? [{ ...d, credential_expires_at: null }] : [], rowCount: d ? 1 : 0 } }
    if (q.startsWith('UPDATE devices SET last_seen_at = NOW()')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT user_id, role_code, is_active, COALESCE(security_version, credential_version) AS security_version FROM business_memberships')) {
      const m = state.memberships.find(x => x.business_id === params[0] && (x.local_user_id === params[1] || x.username.toLowerCase() === params[2]))
      return { rows: m ? [{ user_id: m.user_id, role_code: m.role_code, is_active: m.is_active, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE users SET full_name = $1')) {
      const u = state.users.find(x => x.id === params[3])
      if (u) { u.full_name = params[0]; u.is_active = params[1]; if (params[2]) u.password_hash = params[2] }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE business_memberships SET local_user_id = $1')) {
      const m = state.memberships.find(x => x.business_id === params[7] && x.user_id === params[8])
      if (m) { m.local_user_id = params[0]; m.username = params[1]; m.role_code = params[2]; m.is_active = params[3]; m.security_version += params[6]; m.credential_version = m.security_version }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT m.local_user_id, m.user_id, m.username, u.full_name, m.role_code')) {
      const rows = state.memberships.filter(m => m.business_id === params[0] && m.role_code !== 'OWNER' && m.username).map(m => {
        const u = state.users.find(x => x.id === m.user_id)
        return { local_user_id: m.local_user_id, user_id: m.user_id, username: m.username, full_name: u.full_name, role_code: m.role_code, is_active: m.is_active, must_change_password: m.must_change_password, security_version: m.security_version, allowed_tabs: m.allowed_tabs, password_hash: u.password_hash }
      })
      return { rows, rowCount: rows.length }
    }
    if (q.includes('FROM businesses b JOIN business_memberships m ON m.business_id = b.id JOIN users u ON u.id = m.user_id')) {
      const [shopKey, uname] = params
      const biz = state.businesses.find(b => b.shop_uuid === shopKey || (b.shop_code && b.shop_code.toUpperCase() === shopKey))
      const m = biz && state.memberships.find(x => x.business_id === biz.id && x.username.toLowerCase() === uname)
      const u = m && state.users.find(x => x.id === m.user_id)
      if (!biz || !m || !u) return { rows: [], rowCount: 0 }
      return { rows: [{ user_id: u.id, email: u.email, full_name: u.full_name, password_hash: u.password_hash, user_active: u.is_active, business_id: biz.id, shop_uuid: biz.shop_uuid, shop_code: biz.shop_code, business_name: biz.name, business_city: biz.city, business_currency: biz.currency, business_timezone: biz.timezone, business_active: biz.is_active, role_code: m.role_code, custom_permissions: [], allowed_tabs: m.allowed_tabs, membership_active: m.is_active, credential_version: m.credential_version, security_version: m.security_version, must_change_password: m.must_change_password, temp_password_expires_at: m.temp_password_expires_at, failed_login_attempts: 0, locked_until: null }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = 0')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO sessions')) { const row = { id: randomUUID(), user_id: params[0], business_id: params[1], device_id: params[2], credential_version: params[5], expires_at: new Date(params[8]), revoked_at: null }; state.sessions.push(row); return { rows: [{ id: row.id }], rowCount: 1 } }
    if (q.startsWith('SELECT permission_code FROM role_permissions')) return { rows: (state.rolePermissions.get(params[0]) ?? []).map(p => ({ permission_code: p })), rowCount: 1 }
    if (q.includes('FROM sessions s JOIN users u ON u.id = s.user_id')) {
      const s = state.sessions.find(x => x.id === params[0] && x.user_id === params[1] && x.business_id === params[2])
      if (!s) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === s.user_id)
      const b = state.businesses.find(x => x.id === s.business_id)
      const d = state.devices.find(x => x.id === s.device_id)
      const m = state.memberships.find(x => x.user_id === s.user_id && x.business_id === s.business_id)
      return { rows: [{ user_id: u.id, email: u.email, full_name: u.full_name, user_active: u.is_active, business_id: b.id, shop_uuid: b.shop_uuid, business_name: b.name, business_active: b.is_active, session_id: s.id, session_revoked: s.revoked_at, session_expires: s.expires_at, device_id: d.id, device_revoked: d.is_revoked, role_code: m.role_code, custom_permissions: [], membership_active: m.is_active, credential_version: m.credential_version, must_change_password: m.must_change_password }], rowCount: 1 }
    }
    if (q.startsWith('SELECT 1 FROM business_memberships WHERE business_id = $1 AND LOWER(username) = $2')) { const hit = state.memberships.some(m => m.business_id === params[0] && m.username.toLowerCase() === params[1]); return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 } }
    if (q.startsWith('SELECT password_hash FROM users WHERE id =')) { const u = state.users.find(x => x.id === params[0]); return { rows: u ? [{ password_hash: u.password_hash }] : [], rowCount: u ? 1 : 0 } }
    if (q.startsWith('UPDATE users SET password_hash = $1')) { const u = state.users.find(x => x.id === params[1]); if (u) u.password_hash = params[0]; return { rows: [], rowCount: 1 } }
    if (q.startsWith('UPDATE business_memberships SET must_change_password = FALSE')) { const m = state.memberships.find(x => x.user_id === params[0] && x.business_id === params[1]); if (m) { m.must_change_password = false; m.temp_password_expires_at = null; m.security_version += 1; m.credential_version = m.security_version } return { rows: [{ security_version: m?.security_version ?? 2 }], rowCount: 1 } }
    if (q.startsWith('SELECT local_user_id, username, role_code, is_active, allowed_tabs')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [m] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND id <> $3')) return { rows: [], rowCount: 0 }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL')) {
      for (const s of state.sessions) { if (s.user_id === params[0] && s.business_id === params[1] && !s.revoked_at) s.revoked_at = new Date() }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE sessions SET credential_version = $1 WHERE id = $2')) { const s = state.sessions.find(x => x.id === params[1]); if (s) s.credential_version = params[0]; return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT 1 FROM sync_events WHERE business_id = $1 AND event_id = $2')) { const hit = state.syncEvents.some(e => e.business_id === params[0] && e.event_id === params[1]); return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 } }
    if (q.startsWith('INSERT INTO business_sync_counters')) { const next = (state.syncCounters.get(params[0]) ?? 0) + 1; state.syncCounters.set(params[0], next); return { rows: [{ last_seq: next }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sync_events')) {
      let evt
      if (q.includes("'cloud-admin', 'user'")) {
        evt = { business_id: params[0], event_id: params[1], origin_source: 'cloud_owner', counter_id: 'cloud-admin', entity_type: 'user', entity_id: params[2], operation: params[3], payload: JSON.parse(params[4]), business_seq: params[5], occurred_at: new Date().toISOString() }
      } else if (q.includes("'cloud_owner'")) {
        evt = { business_id: params[0], event_id: params[1], origin_source: 'cloud_owner', counter_id: params[2], entity_type: params[3], entity_id: params[4], operation: params[5], payload: JSON.parse(params[6]), business_seq: params[8], occurred_at: params[9] || new Date().toISOString() }
      } else {
        evt = { business_id: params[0], business_seq: params[1], event_id: params[2], entity_type: params[3], entity_id: params[4], operation: params[5], counter_id: params[6], origin_source: 'local', payload: JSON.parse(params[9]), occurred_at: params[11] || new Date().toISOString() }
      }
      state.syncEvents.push(evt)
      return { rows: [{ seq: evt.business_seq }], rowCount: 1 }
    }
    if (q.startsWith('SELECT COALESCE(allow_negative_stock, FALSE)')) return { rows: [{ allow_negative_stock: false }], rowCount: 1 }
    if (q.startsWith('INSERT INTO products')) {
      const p = state.products.find(x => x.business_id === params[0] && x.id === params[1])
      if (!p) state.products.push({ business_id: params[0], id: params[1], sku: params[2], name: params[4] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO stock_levels')) {
      const existing = state.stockLevels.find(s => s.business_id === params[0] && s.product_id === params[1])
      if (q.includes('DO UPDATE SET quantity_milli = $3')) {
        if (existing) existing.quantity_milli = Number(params[2])
        else state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: Number(params[2]) })
      } else if (!existing) {
        state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: 0 })
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT quantity_milli FROM stock_levels')) { const s = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1]); return { rows: s ? [{ quantity_milli: s.quantity_milli }] : [], rowCount: s ? 1 : 0 } }
    if (q.startsWith('UPDATE stock_levels SET quantity_milli')) { const s = state.stockLevels.find(x => x.business_id === params[2] && x.product_id === params[3]); if (s) s.quantity_milli = params[0]; return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO stock_movements')) {
      if (!state.stockMovements.some(m => m.business_id === params[0] && m.id === params[1])) state.stockMovements.push({ business_id: params[0], id: params[1], product_id: params[2], delta: params[4] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_conflicts')) { state.syncConflicts.push({ id: randomUUID(), business_id: params[0], entity_type: params[1], entity_id: params[2], counter_id: params[3], event_id: params[4], conflict_type: params[5], local_summary: params[6], cloud_summary: params[7], resolution: params[8], created_at: new Date().toISOString() }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sales')) { state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], total_paisa: params[12] }); return { rows: [], rowCount: 1 } }
    if (q.includes('FROM sync_events') && q.includes('WHERE business_id = $1')) {
      const bizId = params[0]
      const rows = state.syncEvents.filter(e => e.business_id === bizId && e.business_seq > Number(params[1] ?? 0) && (!q.includes("origin_source = 'cloud_owner'") || e.origin_source === 'cloud_owner')).map(e => ({ business_seq: e.business_seq, event_id: e.event_id, origin_source: e.origin_source, counter_id: e.counter_id, entity_type: e.entity_type, entity_id: e.entity_id, operation: e.operation, payload: e.payload, occurred_at: e.occurred_at }))
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('SELECT id, entity_type, entity_id, counter_id, conflict_type')) {
      const rows = state.syncConflicts.filter(c => c.business_id === params[0])
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unhandled SQL in final verification pool: ${q}`)
  }
  return { state, query: runQuery, async connect() { return { query: runQuery, release() {} } } }
}

async function httpDispatch(pool, url, init) {
  const pathOnly = url.replace('https://cloud.vertexia.test', '').split('?')[0]
  const parts = pathOnly.split('/').filter(Boolean)
  const group = parts[2]
  const action = parts[3]
  const raw = typeof init?.body === 'string' ? init.body : ''
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : [])
  req.method = init?.method || 'GET'
  req.url = pathOnly
  req.query = { action }
  req.headers = { ...(init?.headers || {}) }
  const res = { statusCode: 200, body: '', setHeader() {}, end(chunk) { if (chunk) this.body += String(chunk) } }
  if (group === 'auth') await handleAuthAction(req, res, pool)
  else if (group === 'sync') await handleSyncAction(req, res, pool)
  else if (group === 'pos') await handlePosAction(req, res, pool)
  return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, async json() { return res.body ? JSON.parse(res.body) : {} }, async text() { return res.body } }
}

test('Final Verification: Remote-created Manager/Cashier/Inventory offline login + 5+5 stock oversell conflict', async t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  const auth = new AuthRepository(db.connection)
  const ownerSession = await auth.setup({
    businessName: 'Final Test Mart',
    branchName: 'Main Branch',
    city: 'Lahore',
    ownerName: 'Owner',
    username: 'owner.main',
    password: 'OwnerPass#2026',
  })

  const vertexiaKeys = generateKeyPairSync('ed25519')
  const vertexiaPriv = vertexiaKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const vertexiaPub = vertexiaKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  process.env.VERTEXIA_RECEIPT_PUBLIC_KEY = vertexiaPub
  process.env.VERTEXIA_BOOTSTRAP_PUBLIC_KEYS = JSON.stringify({ 'k-2026-01': vertexiaPub })

  const pool = createFullPool()
  let internetOnline = true
  const secretStore = {
    encrypt: p => `safeStorage:v1:${Buffer.from(p, 'utf8').toString('base64')}`,
    decrypt: s => Buffer.from(s.slice('safeStorage:v1:'.length), 'base64').toString('utf8'),
  }
  const engine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    apiMode: 'v1',
    secretStore,
    fetchImpl: (url, init) => {
      if (!internetOnline) return Promise.reject(new Error('ENOTFOUND offline'))
      return httpDispatch(pool, String(url), init)
    },
    verifyLocalOwner: async (uname, pwd) => {
      assert.equal((await auth.verifyCurrentPassword(pwd)).ok, true)
      return { userId: ownerSession.userId, fullName: ownerSession.name, username: uname }
    },
  })

  const kp = engine.getOrCreateDeviceKeypair()
  const shopUuid = getShopUuid(db.connection)
  const installationId = 'inst_final_001'
  const licenseId = 'LIC-FINAL-001'
  const receipt = signEnvelope({ version: 1, product: 'retail-pos', licenseId, installationId, expiresAt: Date.now() + 86_400_000 }, vertexiaPriv)
  const bootTok = signEnvelope({
    version: 1, kind: 'bootstrap_auth', iss: 'vertexia-licensing', aud: 'vertexia-cloud-bootstrap', kid: 'k-2026-01',
    jti: randomUUID(), licenseId, shopUuid, installationId, devicePubKeyFingerprint: kp.fingerprint, ownerUsername: 'owner.main',
    issuedAt: Date.now(), expiresAt: Date.now() + 600_000,
  }, vertexiaPriv)

  await engine.bootstrapWithLocalOwner({ username: 'owner.main', password: 'OwnerPass#2026', bootstrapAuthToken: bootTok, licenseReceipt: receipt, installationId })
  const ownerLogin = await (await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shopUuid, username: 'owner.main', password: 'OwnerPass#2026', clientType: 'mobile' }),
  })).json()
  const ownerToken = ownerLogin.accessToken

  // 1. Owner creates Manager, Cashier, and Inventory remotely -> each changes temp password on Cloud
  const staffSpecs = [
    { fullName: 'Remote Manager', username: 'mgr.rem', temp: 'TempMgr#1', next: 'FinalMgr#2026', role: 'MANAGER' },
    { fullName: 'Remote Cashier', username: 'cash.rem', temp: 'TempCash#1', next: 'FinalCash#2026', role: 'CASHIER' },
    { fullName: 'Remote Inventory', username: 'inv.rem', temp: 'TempInv#1', next: 'FinalInv#2026', role: 'INVENTORY' },
  ]
  for (const sp of staffSpecs) {
    const cr = await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/pos/staff', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ fullName: sp.fullName, username: sp.username, password: sp.temp, role: sp.role }),
    })
    assert.equal(cr.status, 201)
    const lg = await (await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shopUuid, username: sp.username, password: sp.temp, clientType: 'mobile' }),
    })).json()
    assert.equal(lg.membership.mustChangePassword, true)
    const ch = await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/auth/change-password', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${lg.accessToken}` },
      body: JSON.stringify({ currentPassword: sp.temp, newPassword: sp.next }),
    })
    assert.equal(ch.status, 200)
  }

  // Verify no passwordHash ever appears in sync_events!
  assert.equal(JSON.stringify(pool.state.syncEvents).includes('scrypt-v1'), false)

  // 2. Main PC reconnects and syncs -> pulls user events + pulls credentials securely via /api/v1/sync/pull-credentials
  const sync1 = await engine.triggerNow()
  assert.equal(sync1.synced, true)

  // 3. Disconnect internet completely -> all 3 remote-created users log into local POS & LAN counter offline!
  internetOnline = false
  auth.logout(ownerSession.sessionToken)
  for (const sp of staffSpecs) {
    const localSess = await auth.login(sp.username, sp.next, 'counter-2')
    assert.equal(localSess.username, sp.username)
    auth.logout(localSess.sessionToken)
  }

  // 4. Reconnect internet, create 5 units of stock, go offline, sell 5 locally AND 5 remotely -> reconnect & verify both sales preserved + conflict logged
  internetOnline = true
  await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/pos/products', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ id: 'prod-5', sku: 'SKU-5', name: 'Widget', sellingPricePaisa: 10000, openingStockMilli: 5000 }),
  })
  await engine.triggerNow()

  // Main PC goes offline: local counter sells 5 units (enqueue outbox sale); Remote user sells 5 units on Cloud
  internetOnline = false
  enqueueOutboxEvent(db.connection, {
    entityType: 'sale',
    entityId: 'local-sale-5',
    operation: 'create',
    counterId: 'counter-1',
    occurredAt: new Date().toISOString(),
    payload: {
      id: 'local-sale-5', invoiceNumber: 'C1-0001', businessDate: new Date().toISOString().slice(0, 10),
      counterId: 'counter-1', cashierId: ownerSession.userId, paymentMethod: 'cash',
      subtotalPaisa: 50000, totalPaisa: 50000, items: [{ productId: 'prod-5', quantityMilli: 5000, unitPricePaisa: 10000 }],
      stockMovements: [{ id: 'sm-local-5', productId: 'prod-5', quantityDeltaMilli: -5000 }],
      completedAt: new Date().toISOString(),
    },
  })

  const rmtSale5 = await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/pos/sales', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ id: 'rmt-sale-5', items: [{ productId: 'prod-5', quantityMilli: 5000, unitPricePaisa: 10000 }] }),
  })
  assert.equal(rmtSale5.status, 201)

  // Main PC reconnects -> pushes local sale of 5 units -> both sales preserved, stock = -5000 milli, negative_stock conflict visible to Owner!
  internetOnline = true
  const sync2 = await engine.triggerNow()
  assert.equal(sync2.synced, true)
  assert.equal(pool.state.sales.length, 2)
  assert.equal(pool.state.stockLevels.find(s => s.product_id === 'prod-5').quantity_milli, -5000)
  const conflictsRes = await (await httpDispatch(pool, 'https://cloud.vertexia.test/api/v1/pos/conflicts', {
    method: 'GET', headers: { authorization: `Bearer ${ownerToken}` },
  })).json()
  assert.ok(conflictsRes.conflicts.some(c => c.entity_id === 'prod-5' && c.conflict_type === 'negative_stock_detected'))
})
