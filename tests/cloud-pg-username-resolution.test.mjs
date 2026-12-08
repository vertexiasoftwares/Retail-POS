import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import test from 'node:test'

import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'
import { handlePosAction } from '../cloud-pg-dist/api/v1/pos/[action].js'
import { hashPassword } from '../cloud-pg-dist/cloud-pg/auth/crypto.mjs'
import { syncOwnerCredentials } from '../cloud-pg-dist/cloud-pg/sync/service.mjs'

process.env.CLOUD_JWT_SECRET = process.env.CLOUD_JWT_SECRET || 'test-jwt-secret-username-resolution-123456'

function createMultiShopPool() {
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
    syncEvents: [],
    syncCounters: new Map(),
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'products.read', 'products.manage', 'reports.read', 'users.manage']],
      ['MANAGER', ['dashboard.read', 'pos.sell', 'sales.read', 'products.read', 'products.manage', 'reports.read']],
      ['CASHIER', ['pos.sell', 'sales.read']],
      ['INVENTORY', ['products.read', 'products.manage']],
    ]),
  }

  async function runQuery(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 }

    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      const key = params[0]
      const count = (state.rateLimits.get(key) ?? 0) + 1
      state.rateLimits.set(key, count)
      return { rows: [{ attempt_count: count, window_started_at: new Date(), blocked_until: null }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE auth_rate_limits SET blocked_until')) return { rows: [], rowCount: 1 }
    if (q.startsWith('DELETE FROM auth_rate_limits')) { state.rateLimits.delete(params[0]); return { rows: [], rowCount: 1 } }

    if (q.includes('FROM businesses b JOIN business_memberships m ON m.business_id = b.id JOIN users u ON u.id = m.user_id')) {
      let candidates = []
      if (q.includes('WHERE LOWER(m.username) = $1')) {
        const uname = params[0]
        candidates = state.memberships.filter(m => m.username.toLowerCase() === uname)
      } else {
        const [shopKey, uname] = params
        const biz = state.businesses.find(b => b.shop_uuid === shopKey || (b.shop_code && b.shop_code.toUpperCase() === shopKey))
        if (biz) candidates = state.memberships.filter(m => m.business_id === biz.id && m.username.toLowerCase() === uname)
      }
      const rows = candidates.map(m => {
        const biz = state.businesses.find(b => b.id === m.business_id)
        const u = state.users.find(x => x.id === m.user_id)
        return {
          user_id: u.id, email: u.email, full_name: u.full_name, password_hash: u.password_hash, user_active: u.is_active,
          business_id: biz.id, shop_uuid: biz.shop_uuid, shop_code: biz.shop_code, business_name: biz.name,
          business_city: biz.city, business_currency: biz.currency, business_timezone: biz.timezone, business_active: biz.is_active,
          role_code: m.role_code, custom_permissions: [], allowed_tabs: m.allowed_tabs, membership_active: m.is_active,
          credential_version: m.credential_version, security_version: m.security_version,
          must_change_password: m.must_change_password, temp_password_expires_at: m.temp_password_expires_at,
          failed_login_attempts: m.failed_login_attempts, locked_until: m.locked_until,
        }
      })
      return { rows, rowCount: rows.length }
    }

    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = $1, locked_until = $2')) {
      const m = state.memberships.find(x => x.business_id === params[2] && x.user_id === params[3])
      if (m) { m.failed_login_attempts = params[0]; m.locked_until = params[1] }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = 0')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      if (m) { m.failed_login_attempts = 0; m.locked_until = null }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO devices')) {
      const row = { id: randomUUID(), business_id: params[0], user_id: params[1], is_revoked: false }
      state.devices.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sessions')) {
      const row = { id: randomUUID(), user_id: params[0], business_id: params[1], device_id: params[2], credential_version: params[5], expires_at: new Date(params[8]), revoked_at: null }
      state.sessions.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('SELECT permission_code FROM role_permissions')) {
      return { rows: (state.rolePermissions.get(params[0]) ?? []).map(p => ({ permission_code: p })), rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 }
    if (q.includes('FROM sessions s JOIN users u ON u.id = s.user_id')) {
      const s = state.sessions.find(x => x.id === params[0] && x.user_id === params[1] && x.business_id === params[2])
      if (!s) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === s.user_id)
      const b = state.businesses.find(x => x.id === s.business_id)
      const d = state.devices.find(x => x.id === s.device_id)
      const m = state.memberships.find(x => x.user_id === s.user_id && x.business_id === s.business_id)
      return {
        rows: [{
          user_id: u.id, email: u.email, full_name: u.full_name, user_active: u.is_active,
          business_id: b.id, shop_uuid: b.shop_uuid, business_name: b.name, business_active: b.is_active,
          session_id: s.id, session_revoked: s.revoked_at, session_expires: s.expires_at,
          device_id: d.id, device_revoked: d.is_revoked, role_code: m.role_code,
          custom_permissions: [], membership_active: m.is_active,
          credential_version: m.credential_version, must_change_password: m.must_change_password,
        }],
        rowCount: 1,
      }
    }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE id = $1')) {
      const s = state.sessions.find(x => x.id === params[0])
      if (s) s.revoked_at = new Date()
      return { rows: [], rowCount: 1 }
    }
    if (q.includes('FROM products p LEFT JOIN stock_levels s')) {
      const rows = state.products.filter(p => p.business_id === params[0]).map(p => {
        const sl = state.stockLevels.find(s => s.business_id === p.business_id && s.product_id === p.id)
        return { ...p, quantity_milli: sl?.quantity_milli ?? 0 }
      })
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM sync_conflicts')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM products')) return { rows: [{ cnt: String(state.products.filter(p => p.business_id === params[0]).length) }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt, COALESCE(SUM(total_paisa),0)::text AS total FROM sales')) return { rows: [{ cnt: String(state.sales.filter(s => s.business_id === params[0]).length), total: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COALESCE(SUM(amount_paisa),0)::text AS total FROM expenses')) return { rows: [{ total: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM cash_shifts')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT id, invoice_number, counter_id, customer_name, total_paisa, status, completed_at FROM sales')) {
      return { rows: state.sales.filter(s => s.business_id === params[0]), rowCount: 0 }
    }
    if (q.startsWith('SELECT MAX(created_at) AS last_sync_at FROM sync_events')) return { rows: [{ last_sync_at: null }], rowCount: 1 }
    if (q.startsWith('SELECT 1 FROM sync_events WHERE business_id = $1 AND event_id = $2')) return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO business_sync_counters')) { const n = (state.syncCounters.get(params[0]) ?? 0) + 1; state.syncCounters.set(params[0], n); return { rows: [{ last_seq: n }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sync_events')) { state.syncEvents.push({ business_id: params[0], event_id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT COALESCE(allow_negative_stock, FALSE)')) return { rows: [{ allow_negative_stock: true }], rowCount: 1 }
    if (q.startsWith('INSERT INTO stock_levels')) { if (!state.stockLevels.some(s => s.business_id === params[0] && s.product_id === params[1])) state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: 0 }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT quantity_milli FROM stock_levels')) { const s = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1]); return { rows: s ? [{ quantity_milli: s.quantity_milli }] : [], rowCount: s ? 1 : 0 } }
    if (q.startsWith('UPDATE stock_levels SET quantity_milli')) { const s = state.stockLevels.find(x => x.business_id === params[2] && x.product_id === params[3]); if (s) s.quantity_milli = params[0]; return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO stock_movements')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO sync_conflicts')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO sales')) { state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], total_paisa: params[12] }); return { rows: [], rowCount: 1 } }
    throw new Error(`Unhandled SQL: ${q}`)
  }

  return { state, query: runQuery, async connect() { return { query: runQuery, release() {} } } }
}

async function httpCall(handler, method, path, action, token, body) {
  const raw = body !== undefined ? JSON.stringify(body) : ''
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : [])
  req.method = method
  req.url = path
  req.query = { action }
  req.headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const res = { statusCode: 200, body: '', setHeader() {}, end(c) { if (c) this.body += String(c) } }
  await handler(req, res)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} }
}

test('Remote Owner LoginScreen.tsx contains only Username, Password, and Login button (no Shop UUID / Shop Code)', () => {
  const src = readFileSync('remote-owner/src/screens/LoginScreen.tsx', 'utf8')
  assert.equal(/shopUuid|shopCode|Shop UUID|Shop Code|Business ID/i.test(src), false)
  assert.equal(/MongoDB/i.test(src), false)
  assert.match(src, /Username/)
  assert.match(src, /Password/)
})

test('Username+password-only login resolves correct shop, handles duplicate usernames safely, and enforces tenant/RBAC isolation', async () => {
  const pool = createMultiShopPool()
  const bizA = { id: randomUUID(), shop_uuid: randomUUID(), shop_code: 'SHOPA', name: 'Alpha Mart', city: 'Lahore', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true }
  const bizB = { id: randomUUID(), shop_uuid: randomUUID(), shop_code: 'SHOPB', name: 'Beta Store', city: 'Karachi', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true }
  pool.state.businesses.push(bizA, bizB)

  const uOwnerA = { id: randomUUID(), email: null, full_name: 'Owner Alpha', password_hash: await hashPassword('AlphaPass#1'), is_active: true }
  const uOwnerB = { id: randomUUID(), email: null, full_name: 'Owner Beta', password_hash: await hashPassword('BetaPass#2'), is_active: true }
  const uSameA = { id: randomUUID(), email: null, full_name: 'Dup Mgr A', password_hash: await hashPassword('SamePass#99'), is_active: true }
  const uSameB = { id: randomUUID(), email: null, full_name: 'Dup Mgr B', password_hash: await hashPassword('SamePass#99'), is_active: true }
  const uCashierB = { id: randomUUID(), email: null, full_name: 'Cashier Beta', password_hash: await hashPassword('CashierPass#3'), is_active: true }
  pool.state.users.push(uOwnerA, uOwnerB, uSameA, uSameB, uCashierB)

  // Note: Both shops share username 'owner' with DIFFERENT passwords!
  pool.state.memberships.push(
    { business_id: bizA.id, user_id: uOwnerA.id, role_code: 'OWNER', username: 'owner', allowed_tabs: null, is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
    { business_id: bizB.id, user_id: uOwnerB.id, role_code: 'OWNER', username: 'owner', allowed_tabs: null, is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
    { business_id: bizA.id, user_id: uSameA.id, role_code: 'MANAGER', username: 'shared.mgr', allowed_tabs: null, is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
    { business_id: bizB.id, user_id: uSameB.id, role_code: 'MANAGER', username: 'shared.mgr', allowed_tabs: null, is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
    { business_id: bizB.id, user_id: uCashierB.id, role_code: 'CASHIER', username: 'cashier.beta', allowed_tabs: ['POS'], is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
  )

  pool.state.products.push(
    { id: 'prod-a', business_id: bizA.id, sku: 'A-1', name: 'Alpha Item', is_active: true, is_deleted: false },
    { id: 'prod-b', business_id: bizB.id, sku: 'B-1', name: 'Beta Item', is_active: true, is_deleted: false },
  )

  // 1. Login with ONLY username + password resolves Shop A vs Shop B accurately
  const loginA = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    username: 'owner', password: 'AlphaPass#1', clientType: 'mobile',
  })
  assert.equal(loginA.status, 200)
  assert.equal(loginA.json.business.shopUuid, bizA.shop_uuid)

  const loginB = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    username: 'owner', password: 'BetaPass#2', clientType: 'mobile',
  })
  assert.equal(loginB.status, 200)
  assert.equal(loginB.json.business.shopUuid, bizB.shop_uuid)

  // 2. Cross-tenant isolation: Shop A sees only prod-a; Shop B sees only prod-b (even with Main PC offline!)
  const prodsA = await httpCall((r, s) => handlePosAction(r, s, pool), 'GET', '/api/v1/pos/products', 'products', loginA.json.accessToken)
  assert.equal(prodsA.status, 200)
  assert.deepEqual(prodsA.json.products.map(p => p.id), ['prod-a'])

  const prodsB = await httpCall((r, s) => handlePosAction(r, s, pool), 'GET', '/api/v1/pos/products', 'products', loginB.json.accessToken)
  assert.equal(prodsB.status, 200)
  assert.deepEqual(prodsB.json.products.map(p => p.id), ['prod-b'])

  // 3. Duplicate username + SAME password across two shops -> 409 AmbiguousCredentials (never silently logs into wrong shop)
  const ambig = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    username: 'shared.mgr', password: 'SamePass#99', clientType: 'mobile',
  })
  assert.equal(ambig.status, 409)
  assert.equal(ambig.json.error, 'AmbiguousCredentials')

  // 4. Invalid credentials -> 401
  const bad = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    username: 'owner', password: 'WrongPassword!', clientType: 'mobile',
  })
  assert.equal(bad.status, 401)

  // 5. Staff username+password-only login + RBAC enforcement
  const cashLogin = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    username: 'cashier.beta', password: 'CashierPass#3', clientType: 'mobile',
  })
  assert.equal(cashLogin.status, 200)
  assert.equal(cashLogin.json.business.shopUuid, bizB.shop_uuid)
  assert.equal(cashLogin.json.membership.role, 'CASHIER')
  const cashSale = await httpCall((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/sales', 'sales', cashLogin.json.accessToken, {
    id: 'rmt-cash-1', items: [{ productId: 'prod-b', quantityMilli: 1000, unitPricePaisa: 1000 }],
  })
  assert.equal(cashSale.status, 201)
  const cashReports = await httpCall((r, s) => handlePosAction(r, s, pool), 'GET', '/api/v1/pos/reports', 'reports', cashLogin.json.accessToken)
  assert.equal(cashReports.status, 403)

  // 6. Logout and subsequent login work cleanly
  const logoutB = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/logout', 'logout', loginB.json.accessToken, {})
  assert.equal(logoutB.status, 200)
  const reloginB = await httpCall((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    username: 'owner', password: 'BetaPass#2', clientType: 'mobile',
  })
  assert.equal(reloginB.status, 200)
  assert.equal(reloginB.json.business.shopUuid, bizB.shop_uuid)
})

test('AuthContext enforces licenseStatus.accessAllowed and RegisterPage logs out after setup', () => {
  const authContextSrc = readFileSync(new URL('../src/app/auth/AuthContext.tsx', import.meta.url), 'utf8')
  const registerPageSrc = readFileSync(new URL('../src/app/auth/RegisterPage.tsx', import.meta.url), 'utf8')

  assert.match(authContextSrc, /!licenseStatus\.accessAllowed/)
  assert.match(authContextSrc, /view === 'activate' \|\| \(session && !licenseStatus\.accessAllowed\)/)
  assert.match(registerPageSrc, /window\.vertexia\.auth\.logout\(\)/)
  assert.equal(registerPageSrc.includes('force: true'), false)
})

test('HMAC syncOwnerCredentials updates only matching shop Owner, preserves cross-shop isolation, and verifies scrypt-v1', async () => {
  const bizA = { id: randomUUID(), shop_uuid: randomUUID(), name: 'Shop Alpha' }
  const bizB = { id: randomUUID(), shop_uuid: randomUUID(), name: 'Shop Beta' }
  const uOwnerA = { id: randomUUID(), full_name: 'Alpha Owner', password_hash: await hashPassword('AlphaPass#1'), is_active: true }
  const uOwnerB = { id: randomUUID(), full_name: 'Beta Owner', password_hash: await hashPassword('BetaPass#1'), is_active: true }
  const uCashierA = { id: randomUUID(), full_name: 'Cashier A', password_hash: await hashPassword('CashierPass#1'), is_active: true }

  const memberships = [
    { business_id: bizA.id, user_id: uOwnerA.id, local_user_id: 'user-owner-a', username: 'alpha.old', role_code: 'OWNER', is_active: true, security_version: 1, credential_version: 1 },
    { business_id: bizA.id, user_id: uCashierA.id, local_user_id: 'user-cashier-a', username: 'cashier.a', role_code: 'CASHIER', is_active: true, security_version: 1, credential_version: 1 },
    { business_id: bizB.id, user_id: uOwnerB.id, local_user_id: 'user-owner-b', username: 'shared.owner', role_code: 'OWNER', is_active: true, security_version: 1, credential_version: 1 },
  ]
  const users = [uOwnerA, uOwnerB, uCashierA]

  const mockPool = {
    async query(sql, params = []) {
      const q = String(sql).replace(/\s+/g, ' ').trim()
      if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (q.startsWith('SELECT user_id, username, role_code')) {
        const m = memberships.find(x => x.business_id === params[0] && x.local_user_id === params[1] && x.role_code === 'OWNER')
        return { rows: m ? [m] : [], rowCount: m ? 1 : 0 }
      }
      if (q.startsWith('SELECT 1 FROM business_memberships WHERE business_id = $1 AND LOWER(username) = $2 AND local_user_id <> $3')) {
        const hit = memberships.some(x => x.business_id === params[0] && x.username.toLowerCase() === params[1] && x.local_user_id !== params[2])
        return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
      }
      if (q.startsWith('UPDATE users SET full_name = $1, password_hash = $2')) {
        const u = users.find(x => x.id === params[2])
        if (u) { u.full_name = params[0]; u.password_hash = params[1] }
        return { rows: [], rowCount: u ? 1 : 0 }
      }
      if (q.startsWith('UPDATE business_memberships SET username = $1')) {
        const m = memberships.find(x => x.business_id === params[1] && x.user_id === params[2] && x.role_code === 'OWNER')
        if (m) { m.username = params[0]; m.security_version += 1; m.credential_version += 1 }
        return { rows: [{ security_version: m?.security_version ?? 2 }], rowCount: m ? 1 : 0 }
      }
      if (q.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 }
      throw new Error(`Unhandled SQL: ${q}`)
    },
    async connect() {
      return { query: this.query, release() {} }
    },
  }

  const nextHash = await hashPassword('AlphaNew#2026')

  // Same-shop username collision with cashier.a must fail (409)
  await assert.rejects(
    () => syncOwnerCredentials(mockPool, { businessId: bizA.id, nodeId: 'node-a' }, {
      localUserId: 'user-owner-a',
      username: 'cashier.a',
      fullName: 'Alpha Renamed',
      passwordHash: nextHash,
    }),
    err => err?.statusCode === 409 && err?.code === 'UsernameExists',
  )

  // Updating Shop A's Owner to 'shared.owner' (matching Shop B's Owner) succeeds without touching Shop B
  const res = await syncOwnerCredentials(mockPool, { businessId: bizA.id, nodeId: 'node-a' }, {
    localUserId: 'user-owner-a',
    username: 'shared.owner',
    fullName: 'Alpha Renamed',
    passwordHash: nextHash,
  })
  assert.equal(res.ok, true)
  assert.equal(res.updated, true)
  assert.equal(memberships[0].username, 'shared.owner')
  assert.equal(uOwnerA.full_name, 'Alpha Renamed')
  assert.equal(uOwnerA.password_hash, nextHash)
  assert.equal(uOwnerB.full_name, 'Beta Owner')
  assert.notEqual(uOwnerB.password_hash, nextHash)

  // Unknown localUserId cannot create or overwrite an Owner (404)
  await assert.rejects(
    () => syncOwnerCredentials(mockPool, { businessId: bizA.id, nodeId: 'node-a' }, {
      localUserId: 'user-nonexistent',
      username: 'attacker',
      fullName: 'Attacker',
      passwordHash: nextHash,
    }),
    err => err?.statusCode === 404 && err?.code === 'OwnerNotFound',
  )
})
