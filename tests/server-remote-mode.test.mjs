import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { refreshRetailLicense } from '../src/services/cloudLicensing.ts'

import { createServer } from '../server-dist/server/server.mjs'
import { VertexiaDatabase } from '../electron-dist/electron/database/database.mjs'
import { AuthRepository } from '../electron-dist/electron/database/auth.mjs'
import { CloudRemoteSessionManager } from '../electron-dist/electron/sync/remote-pos-adapter.mjs'
import { CloudLicenseClient } from '../electron-dist/electron/licensing/cloudClient.mjs'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'
import { handlePosAction } from '../cloud-pg-dist/api/v1/pos/[action].js'
import { hashPassword } from '../cloud-pg-dist/cloud-pg/auth/crypto.mjs'

process.env.CLOUD_JWT_SECRET = process.env.CLOUD_JWT_SECRET || 'test-jwt-secret-server-remote-123456'

function createCloudPool() {
  const state = {
    businesses: [],
    users: [],
    memberships: [],
    devices: [],
    sessions: [],
    rateLimits: new Map(),
    products: [],
    stockLevels: [],
    sales: [],
    customers: [],
    customerReceipts: [],
    shifts: [],
    syncEvents: [],
    syncCounters: new Map(),
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sales.return', 'products.read', 'products.manage', 'stock.adjust', 'purchases.receive', 'customers.read', 'customers.create', 'customers.collect', 'suppliers.pay', 'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close', 'reports.read', 'reports.profit', 'users.manage', 'settings.manage', 'counters.read', 'sync.read']],
    ]),
  }

  async function runQuery(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      const k = params[0]
      const c = (state.rateLimits.get(k) ?? 0) + 1
      state.rateLimits.set(k, c)
      return { rows: [{ attempt_count: c, window_started_at: new Date(), blocked_until: null }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE auth_rate_limits SET blocked_until')) return { rows: [], rowCount: 1 }
    if (q.startsWith('DELETE FROM auth_rate_limits')) { state.rateLimits.delete(params[0]); return { rows: [], rowCount: 1 } }

    if (q.includes('FROM businesses b JOIN business_memberships m ON m.business_id = b.id JOIN users u ON u.id = m.user_id')) {
      const candidates = state.memberships.filter(m => m.username.toLowerCase() === params[0])
      const rows = candidates.map(m => {
        const biz = state.businesses.find(b => b.id === m.business_id)
        const u = state.users.find(x => x.id === m.user_id)
        return {
          user_id: u.id, email: u.email, full_name: u.full_name, password_hash: u.password_hash, user_active: u.is_active,
          business_id: biz.id, shop_uuid: biz.shop_uuid, shop_code: biz.shop_code, business_name: biz.name,
          business_city: biz.city, business_currency: biz.currency, business_timezone: biz.timezone, business_active: biz.is_active,
          license_business_id: biz.license_business_id ?? null,
          role_code: m.role_code, custom_permissions: [], allowed_tabs: m.allowed_tabs, membership_active: m.is_active,
          credential_version: m.credential_version, security_version: m.security_version,
          must_change_password: m.must_change_password, temp_password_expires_at: m.temp_password_expires_at,
          failed_login_attempts: m.failed_login_attempts, locked_until: m.locked_until,
        }
      })
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO devices')) { const row = { id: randomUUID(), business_id: params[0], user_id: params[1], is_revoked: false }; state.devices.push(row); return { rows: [{ id: row.id }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sessions')) { const row = { id: randomUUID(), user_id: params[0], business_id: params[1], device_id: params[2], credential_version: params[5], expires_at: new Date(params[8]), revoked_at: null }; state.sessions.push(row); return { rows: [{ id: row.id }], rowCount: 1 } }
    if (q.startsWith('SELECT permission_code FROM role_permissions')) return { rows: (state.rolePermissions.get(params[0]) ?? []).map(p => ({ permission_code: p })), rowCount: 1 }
    if (q.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 }
    if (q.includes('FROM sessions s JOIN users u ON u.id = s.user_id')) {
      const s = state.sessions.find(x => x.id === params[0] && x.user_id === params[1] && x.business_id === params[2])
      if (!s) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === s.user_id)
      const b = state.businesses.find(x => x.id === s.business_id)
      const d = state.devices.find(x => x.id === s.device_id)
      const m = state.memberships.find(x => x.user_id === s.user_id && x.business_id === s.business_id)
      return { rows: [{ user_id: u.id, email: u.email, full_name: u.full_name, user_active: u.is_active, business_id: b.id, shop_uuid: b.shop_uuid, business_name: b.name, business_active: b.is_active, session_id: s.id, session_revoked: s.revoked_at, session_expires: s.expires_at, device_id: d.id, device_revoked: d.is_revoked, role_code: m.role_code, custom_permissions: [], membership_active: m.is_active, credential_version: m.credential_version, must_change_password: m.must_change_password }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE id = $1')) { const s = state.sessions.find(x => x.id === params[0]); if (s) s.revoked_at = new Date(); return { rows: [], rowCount: 1 } }
    if (q.includes('FROM products p LEFT JOIN stock_levels s')) {
      const rows = state.products.filter(p => p.business_id === params[0]).map(p => ({ ...p, quantity_milli: state.stockLevels.find(s => s.business_id === p.business_id && s.product_id === p.id)?.quantity_milli ?? 0 }))
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('SELECT COUNT(*)::text AS count')) {
      const list = state.sales.filter(s => s.business_id === params[0])
      return { rows: [{ count: String(list.length), total_paisa: String(list.reduce((a, b) => a + b.total_paisa, 0)), cost_paisa: '0' }], rowCount: 1 }
    }
    if (q.startsWith('SELECT COALESCE(SUM(amount_paisa), 0)')) return { rows: [{ total_paisa: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM products')) return { rows: [{ cnt: String(state.products.filter(p => p.business_id === params[0]).length) }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM sync_conflicts')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.includes('FROM sales WHERE business_id = $1')) return { rows: state.sales.filter(s => s.business_id === params[0]), rowCount: state.sales.filter(s => s.business_id === params[0]).length }
    if (q.startsWith('SELECT id, name, phone, balance_paisa FROM customers')) return { rows: state.customers.filter(c => c.business_id === params[0]), rowCount: 0 }
    if (q.startsWith('SELECT * FROM cash_shifts WHERE business_id = $1')) return { rows: state.shifts.filter(s => s.business_id === params[0]), rowCount: 0 }
    if (q.startsWith('SELECT 1 FROM sync_events WHERE business_id = $1 AND event_id = $2')) return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO business_sync_counters')) { const n = (state.syncCounters.get(params[0]) ?? 0) + 1; state.syncCounters.set(params[0], n); return { rows: [{ last_seq: n }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sync_events')) { state.syncEvents.push({ business_id: params[0], event_id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT COALESCE(allow_negative_stock, FALSE)')) return { rows: [{ allow_negative_stock: true }], rowCount: 1 }
    if (q.startsWith('INSERT INTO stock_levels')) { if (!state.stockLevels.some(s => s.business_id === params[0] && s.product_id === params[1])) state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: 0 }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT quantity_milli FROM stock_levels')) { const s = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1]); return { rows: s ? [{ quantity_milli: s.quantity_milli }] : [], rowCount: s ? 1 : 0 } }
    if (q.startsWith('UPDATE stock_levels SET quantity_milli')) { const s = state.stockLevels.find(x => x.business_id === params[2] && x.product_id === params[3]); if (s) s.quantity_milli = params[0]; return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO stock_movements')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO sync_conflicts')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT username, allowed_tabs')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [{ username: m.username, allowed_tabs: m.allowed_tabs, must_change_password: m.must_change_password, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('SELECT role_code, COALESCE(security_version, credential_version) AS security_version FROM business_memberships')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [{ role_code: m.role_code, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE users SET password_hash = $1')) {
      const u = state.users.find(x => x.id === params[1])
      if (u) u.password_hash = params[0]
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE business_memberships SET must_change_password = TRUE')) {
      const m = state.memberships.find(x => x.user_id === params[1] && x.business_id === params[2])
      if (m) { m.must_change_password = true; m.temp_password_expires_at = params[0]; m.security_version += 1; m.credential_version = m.security_version }
      return { rows: [{ security_version: m?.security_version ?? 2 }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL')) return { rows: [], rowCount: 0 }
    if (q.startsWith('SELECT local_user_id, username, role_code, is_active, allowed_tabs')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [m] : [], rowCount: m ? 1 : 0 }
    }
    if (q.includes('FROM customer_receipts r JOIN customers c')) {
      const r = state.customerReceipts.find(x => x.business_id === params[0] && x.id === params[1])
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }
    }
    if (q.startsWith('SELECT password_hash FROM users WHERE id = $1 AND is_active = TRUE')) {
      const u = state.users.find(x => x.id === params[0] && x.is_active)
      return { rows: u ? [{ password_hash: u.password_hash }] : [], rowCount: u ? 1 : 0 }
    }
    if (q.startsWith('UPDATE businesses SET name = COALESCE($2, name)')) {
      const b = state.businesses.find(x => x.id === params[0])
      if (!b) return { rows: [], rowCount: 0 }
      if (params[1] != null) b.name = params[1]
      if (params[2] != null) b.city = params[2]
      if (params[3] != null) b.phone = params[3]
      return { rows: [{ name: b.name, city: b.city ?? '', phone: b.phone ?? '', allow_negative_stock: true }], rowCount: 1 }
    }
    if (q.startsWith('SELECT u.id AS user_id, u.full_name, u.email, m.role_code')) {
      const rows = state.memberships.filter(m => m.business_id === params[0]).map(m => {
        const u = state.users.find(x => x.id === m.user_id)
        return {
          user_id: u.id,
          full_name: u.full_name,
          email: u.email,
          role_code: m.role_code,
          username: m.username,
          local_user_id: m.local_user_id ?? u.id,
          allowed_tabs: m.allowed_tabs,
          is_active: m.is_active,
          security_version: m.security_version,
          must_change_password: m.must_change_password,
        }
      })
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('SELECT role_code, is_active, COALESCE(security_version')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [{ role_code: m.role_code, is_active: m.is_active, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE business_memberships SET role_code = COALESCE($1, role_code)')) {
      const m = state.memberships.find(x => x.user_id === params[3] && x.business_id === params[4])
      if (m) {
        if (params[0] != null) m.role_code = params[0]
        if (params[1] != null) m.is_active = params[1]
        m.security_version += 1
        m.credential_version = m.security_version
      }
      return { rows: [{ security_version: m?.security_version ?? 2 }], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO sales')) { state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], customer_name: params[8], total_paisa: params[12], completed_at: params[15], status: 'completed', items: JSON.parse(params[14]) }); return { rows: [], rowCount: 1 } }
    throw new Error(`Unhandled SQL: ${q}`)
  }

  return { state, query: runQuery, async connect() { return { query: runQuery, release() {} } } }
}

function makeCloudFetch(pool) {
  return async (url, init) => {
    const fullUrl = String(url).replace('https://cloud.vertexia.test', '')
    const pathOnly = fullUrl.split('?')[0]
    const parts = pathOnly.split('/').filter(Boolean)
    const group = parts[2]
    const action = parts[3]
    const raw = typeof init?.body === 'string' ? init.body : ''
    const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : [])
    req.method = init?.method || 'GET'
    req.url = fullUrl
    req.query = { action }
    req.headers = { ...(init?.headers || {}) }
    const res = { statusCode: 200, body: '', setHeader() {}, end(c) { if (c) this.body += String(c) } }
    if (group === 'auth') await handleAuthAction(req, res, pool)
    else if (group === 'pos') await handlePosAction(req, res, pool)
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      async json() { return res.body ? JSON.parse(res.body) : {} },
      async text() { return res.body },
    }
  }
}

function probeWebSocketUpgrade(baseUrl, cookieHeader) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl)
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port),
      path: '/api/events',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    })
    req.on('upgrade', (_res, socket) => {
      socket.destroy()
      resolve(101)
    })
    req.on('response', res => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

test('Packaged browser-mode Fastify Remote Mode: cookie security, allowlist, offline Main PC, and Local Shop isolation', async () => {
  const dirFresh = mkdtempSync(join(tmpdir(), 'vtx-srv-remote-'))
  const dirMain = mkdtempSync(join(tmpdir(), 'vtx-srv-main-'))
  let srv1 = null
  let srv2 = null
  let mainSrv = null
  try {
    const pool = createCloudPool()
    const biz = { id: randomUUID(), shop_uuid: randomUUID(), shop_code: 'CLOUD01', name: 'Cloud Bakery', city: 'Lahore', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true, license_business_id: 'biz_retail_existing_shop_123' }
    pool.state.businesses.push(biz)
    const uOwner = { id: randomUUID(), email: null, full_name: 'Cloud Owner', password_hash: await hashPassword('CloudPass#2026'), is_active: true }
    const uStaff = { id: randomUUID(), email: null, full_name: 'Staff Ali', password_hash: await hashPassword('StaffPass#1'), is_active: true }
    pool.state.users.push(uOwner, uStaff)
    pool.state.memberships.push(
      { business_id: biz.id, user_id: uOwner.id, role_code: 'OWNER', username: 'owner.cloud', allowed_tabs: null, is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
      { business_id: biz.id, user_id: uStaff.id, role_code: 'CASHIER', username: 'staff.ali', allowed_tabs: ['POS'], is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
    )
    pool.state.customerReceipts.push(
      { id: 'rcpt-1', business_id: biz.id, receipt_number: 'RC-001', customer_id: 'cust-1', amount_paisa: 15000, method: 'Cash', note: 'Ref-1', occurred_at: '2026-12-06T10:00:00.000Z', customer_name: 'Ahmad', customer_phone: '03001234567', balance_paisa: 5000, business_name: 'Cloud Bakery' },
      { id: 'rcpt-other', business_id: randomUUID(), receipt_number: 'RC-999', customer_id: 'cust-9', amount_paisa: 99900, method: 'Cash', note: 'Other', occurred_at: '2026-12-06T10:00:00.000Z', customer_name: 'Other', customer_phone: '03009999999', balance_paisa: 0, business_name: 'Other Shop' },
    )
    pool.state.products.push({ id: 'p-1', business_id: biz.id, sku: 'B-1', name: 'Sourdough', selling_price_paisa: 45000, cost_price_paisa: 25000, low_stock_milli: 1000, is_active: true, is_deleted: false })
    pool.state.stockLevels.push({ business_id: biz.id, product_id: 'p-1', quantity_milli: 10000 })

    // 1. Fresh profile Fastify server (needsSetup === true)
    const freshDb = new VertexiaDatabase(join(dirFresh, 'fresh.sqlite'))
    const freshAuth = new AuthRepository(freshDb.connection)
    assert.equal(freshAuth.status().needsSetup, true)

    const remotePos = new CloudRemoteSessionManager({
      cloudUrl: 'https://cloud.vertexia.test',
      fetchImpl: makeCloudFetch(pool),
      appVersion: '1.0.0',
    })
    const cloudLicenseClient = new CloudLicenseClient(join(dirFresh, 'licensing'))
    const testSecret = 'instance-proof-secret-32-bytes-hex-test'
    srv1 = await createServer({
      port: 0,
      host: '127.0.0.1',
      databasePath: join(dirFresh, 'fresh.sqlite'),
      database: freshDb,
      auth: freshAuth,
      remotePos,
      cloudLicenseClient,
      instanceSecret: testSecret,
      logger: false,
    })
    const baseUrl = await srv1.start()

    // /api/health must NOT expose OS user identity, and verifies instance proof safely
    const health = await (await fetch(`${baseUrl}/api/health`)).json()
    assert.equal(health.service, 'vertexia-retail-pos')
    assert.equal('osUser' in health, false)
    assert.equal('ownerUserHash' in health, false)
    assert.equal(health.instanceVerified, undefined)
    const healthWrong = await (await fetch(`${baseUrl}/api/health`, { headers: { 'x-vertexia-instance-proof': 'wrong' } })).json()
    assert.equal(healthWrong.instanceVerified, undefined)
    const healthVerified = await (await fetch(`${baseUrl}/api/health`, { headers: { 'x-vertexia-instance-proof': testSecret } })).json()
    assert.equal(healthVerified.instanceVerified, true)

    // Unauthenticated status shows cloud_remote + needsSetup: true; protected routes fail closed (401)
    const status0 = await (await fetch(`${baseUrl}/api/auth/status`)).json()
    assert.equal(status0.needsSetup, true)
    assert.equal(status0.mode, 'cloud_remote')
    const licStatus0 = await fetch(`${baseUrl}/api/cloud-license/status`)
    assert.equal(licStatus0.status, 200)
    const licJson0 = await licStatus0.json()
    assert.equal(licJson0.accessAllowed, false)
    const unauthDash = await fetch(`${baseUrl}/api/dashboard/snapshot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(unauthDash.status, 401)

    // Local SQLite login must NOT succeed on fresh profile
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'vertexia_session=attacker_fixed_id' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    })
    assert.equal(badLogin.status, 401)

    // Cloud login with username+password (with x-forwarded-proto: https to verify Secure flag + fixation protection)
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
        cookie: 'vertexia_session=attacker_fixed_id',
      },
      body: JSON.stringify({ username: 'owner.cloud', password: 'CloudPass#2026' }),
    })
    assert.equal(loginRes.status, 200)
    const setCookie = loginRes.headers.get('set-cookie') || ''
    assert.match(setCookie, /vertexia_session=/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Lax/)
    assert.match(setCookie, /Secure/)
    const cookiePair = setCookie.split(';')[0]
    assert.notEqual(cookiePair, 'vertexia_session=attacker_fixed_id')

    const loginJson = await loginRes.json()
    assert.equal(loginJson.session.mode, 'cloud_remote')
    assert.equal(loginJson.session.businessName, 'Cloud Bakery')
    // Never expose Cloud JWT / sessionToken to browser JS!
    assert.equal('sessionToken' in loginJson.session, false)

    // Local SQLite still has needsSetup === true (never created a new local shop!)
    assert.equal(freshAuth.status().needsSetup, true)

    // Fresh Second PC resolved the existing shop's licensing businessId upon Cloud login (without copying receipt/device keys)
    const licStatusAfterLogin = await (await fetch(`${baseUrl}/api/cloud-license/status`)).json()
    assert.equal(licStatusAfterLogin.accessAllowed, false)
    assert.equal(licStatusAfterLogin.businessId, 'biz_retail_existing_shop_123')
    assert.equal(licStatusAfterLogin.registration?.businessId, 'biz_retail_existing_shop_123')

    // Remote Mode WebSocket /api/events: missing or invalid cookie -> 401; valid Remote Mode cookie -> 101
    assert.equal(await probeWebSocketUpgrade(baseUrl, ''), 401)
    assert.equal(await probeWebSocketUpgrade(baseUrl, 'vertexia_session=forged-token'), 401)
    assert.equal(await probeWebSocketUpgrade(baseUrl, cookiePair), 101)

    // Concurrent/double login without logout is blocked (409)
    const dupLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ username: 'owner.cloud', password: 'CloudPass#2026' }),
    })
    assert.equal(dupLogin.status, 409)

    // POST /api/auth/setup is blocked (403) while in Remote Mode
    const setupBlocked = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ businessName: 'Rogue', branchName: 'B1', city: 'X', ownerName: 'O', username: 'o', password: 'Password#1' }),
    })
    assert.equal(setupBlocked.status, 403)

    // Remote POS operations work via Cloud API while Main PC is offline
    const dashRes = await fetch(`${baseUrl}/api/dashboard/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ branchId: 'branch-main' }),
    })
    assert.equal(dashRes.status, 200)
    assert.equal((await dashRes.json()).businessName, 'Cloud Bakery')

    const saleRes = await fetch(`${baseUrl}/api/pos/sale`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ branchId: 'branch-main', operationId: 'op-srv-1', lines: [{ productId: 'p-1', quantityMilli: 1000, unitPricePaisa: 45000 }] }),
    })
    assert.equal(saleRes.status, 200)
    assert.ok((await saleRes.json()).invoiceNumber.startsWith('RMT-'))

    // Staff password reset returns generated temporaryPassword in Remote Mode
    const resetRes = await fetch(`${baseUrl}/api/auth/users/reset-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ userId: uStaff.id, password: '' }),
    })
    assert.equal(resetRes.status, 200)
    const resetJson = await resetRes.json()
    assert.equal(resetJson.ok, true)
    assert.ok(typeof resetJson.temporaryPassword === 'string' && resetJson.temporaryPassword.startsWith('vtx_'))

    // Customer collection receipt works and enforces tenant isolation
    const rcptRes = await fetch(`${baseUrl}/api/customers/receipt?branchId=branch-main&receiptId=rcpt-1`, {
      method: 'GET',
      headers: { cookie: cookiePair },
    })
    assert.equal(rcptRes.status, 200)
    const rcptJson = await rcptRes.json()
    assert.equal(rcptJson.number, 'RC-001')
    assert.equal(rcptJson.amountPaisa, 15000)
    assert.equal(rcptJson.customerName, 'Ahmad')
    const rcptOther = await fetch(`${baseUrl}/api/customers/receipt?branchId=branch-main&receiptId=rcpt-other`, {
      method: 'GET',
      headers: { cookie: cookiePair },
    })
    assert.notEqual(rcptOther.status, 200)

    // Local-only and non-allowlisted routes fail closed (403)
    const backupCreate = await fetch(`${baseUrl}/api/backup/create`, { method: 'POST', headers: { cookie: cookiePair } })
    assert.equal(backupCreate.status, 403)
    const unknownRoute = await fetch(`${baseUrl}/api/nonexistent/route`, { method: 'GET', headers: { cookie: cookiePair } })
    assert.equal(unknownRoute.status, 403)

    // Logout invalidates the cookie immediately
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie: cookiePair } })
    assert.equal(logoutRes.status, 200)
    const afterLogout = await fetch(`${baseUrl}/api/dashboard/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ branchId: 'branch-main' }),
    })
    assert.equal(afterLogout.status, 401)

    // Server restart invalidates old cookies (in-memory store)
    const login2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner.cloud', password: 'CloudPass#2026' }),
    })
    const cookie2 = (login2.headers.get('set-cookie') || '').split(';')[0]
    await srv1.stop()
    srv1 = null

    srv2 = await createServer({
      port: 0,
      host: '127.0.0.1',
      databasePath: join(dirFresh, 'fresh.sqlite'),
      database: freshDb,
      auth: freshAuth,
      remotePos: new CloudRemoteSessionManager({ cloudUrl: 'https://cloud.vertexia.test', fetchImpl: makeCloudFetch(pool) }),
      logger: false,
    })
    const baseUrl2 = await srv2.start()
    const staleAfterRestart = await fetch(`${baseUrl2}/api/dashboard/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookie2 },
      body: JSON.stringify({ branchId: 'branch-main' }),
    })
    assert.equal(staleAfterRestart.status, 401)

    // Verify Remote Mode Settings (verify-password, update-business) & Staff Delete on srv2
    const relogin = await fetch(`${baseUrl2}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner.cloud', password: 'CloudPass#2026' }),
    })
    assert.equal(relogin.status, 200)
    const reloginCookie = (relogin.headers.get('set-cookie') || '').split(';')[0]

    const verifyOk = await fetch(`${baseUrl2}/api/auth/verify-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: reloginCookie },
      body: JSON.stringify({ password: 'CloudPass#2026' }),
    })
    assert.equal(verifyOk.status, 200)

    const updateBiz = await fetch(`${baseUrl2}/api/auth/update-business`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: reloginCookie },
      body: JSON.stringify({ businessName: 'Remote Updated Mart' }),
    })
    assert.equal(updateBiz.status, 200)
    const updateBizBody = await updateBiz.json()
    assert.equal(updateBizBody.session.businessName, 'Remote Updated Mart')

    const staffListRes = await fetch(`${baseUrl2}/api/auth/users`, {
      headers: { cookie: reloginCookie },
    })
    const staffListJson = await staffListRes.json()
    const cashier = staffListJson.find(u => u.username === 'staff.ali')
    assert.ok(cashier)

    const deleteStaff = await fetch(`${baseUrl2}/api/auth/users/${encodeURIComponent(cashier.id)}`, {
      method: 'DELETE',
      headers: { cookie: reloginCookie },
    })
    assert.equal(deleteStaff.status, 200)

    // Logout invalidates Remote Mode WebSocket /api/events immediately
    await fetch(`${baseUrl2}/api/auth/logout`, { method: 'POST', headers: { cookie: reloginCookie } })
    assert.equal(await probeWebSocketUpgrade(baseUrl2, reloginCookie), 401)
    freshDb.close()

    // 2. Existing Main Shop PC (needsSetup === false) continues using local SQLite + LAN counters!
    const mainDb = new VertexiaDatabase(join(dirMain, 'main.sqlite'))
    const mainAuth = new AuthRepository(mainDb.connection)
    await mainAuth.setup({
      businessName: 'Main Local Shop',
      branchName: 'Main Branch',
      city: 'Karachi',
      ownerName: 'Local Owner',
      username: 'owner.local',
      password: 'LocalPass#2026',
    })
    mainAuth.logout()
    mainSrv = await createServer({
      port: 0,
      host: '127.0.0.1',
      databasePath: join(dirMain, 'main.sqlite'),
      database: mainDb,
      auth: mainAuth,
      remotePos: new CloudRemoteSessionManager({ cloudUrl: 'https://cloud.vertexia.test', fetchImpl: makeCloudFetch(pool) }),
      logger: false,
    })
    const mainUrl = await mainSrv.start()
    const mainLogin = await fetch(`${mainUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner.local', password: 'LocalPass#2026' }),
    })
    assert.equal(mainLogin.status, 200)
    const mainCookie = (mainLogin.headers.get('set-cookie') || '').split(';')[0]
    assert.equal((await mainLogin.json()).session.businessName, 'Main Local Shop')
    assert.equal(await probeWebSocketUpgrade(mainUrl, mainCookie), 101)
    assert.equal(await probeWebSocketUpgrade(mainUrl, 'vertexia_session=invalid-local'), 401)
    mainDb.close()
  } finally {
    if (srv1) await srv1.stop().catch(() => {})
    if (srv2) await srv2.stop().catch(() => {})
    if (mainSrv) await mainSrv.stop().catch(() => {})
    try { rmSync(dirFresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
    try { rmSync(dirMain, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
})

test('refreshRetailLicense surfaces Electron IPC/server errors without falling back to browser localStorage identity', async () => {
  const prevWindow = globalThis.window
  const prevFetch = globalThis.fetch
  const prevLocalStorage = globalThis.localStorage
  let fetchCalled = false
  let localStorageRead = false

  globalThis.fetch = async () => {
    fetchCalled = true
    throw new Error('Should not fall through to postDirectCloudApi')
  }
  globalThis.localStorage = {
    getItem() {
      localStorageRead = true
      return null
    },
    setItem() {},
    removeItem() {},
  }
  globalThis.window = {
    dispatchEvent() { return true },
    vertexia: {
      cloudLicense: {
        refresh: async () => {
          throw new Error('Device has not been activated with a license key yet.')
        },
      },
    },
  }

  try {
    await assert.rejects(
      () => refreshRetailLicense(),
      /Device has not been activated with a license key yet\./,
    )
    assert.equal(fetchCalled, false)
    assert.equal(localStorageRead, false)
  } finally {
    globalThis.window = prevWindow
    globalThis.fetch = prevFetch
    globalThis.localStorage = prevLocalStorage
  }
})
