import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { VertexiaDatabase } from '../electron-dist/electron/database/database.mjs'
import { AuthRepository } from '../electron-dist/electron/database/auth.mjs'
import { CloudRemoteSessionManager } from '../electron-dist/electron/sync/remote-pos-adapter.mjs'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'
import { handlePosAction } from '../cloud-pg-dist/api/v1/pos/[action].js'
import { hashPassword } from '../cloud-pg-dist/cloud-pg/auth/crypto.mjs'

process.env.CLOUD_JWT_SECRET = process.env.CLOUD_JWT_SECRET || 'test-jwt-secret-electron-remote-123456'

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
    shifts: [],
    expenses: [],
    purchases: [],
    suppliers: [],
    syncEvents: [],
    syncCounters: new Map(),
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sales.return', 'products.read', 'products.manage', 'stock.adjust', 'purchases.receive', 'customers.read', 'customers.create', 'customers.collect', 'suppliers.pay', 'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close', 'reports.read', 'reports.profit', 'users.manage', 'counters.read', 'sync.read']],
      ['CASHIER', ['pos.sell', 'sales.read', 'customers.read', 'shifts.open', 'shifts.read', 'shifts.close']],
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
      let candidates = []
      if (q.includes('WHERE LOWER(m.username) = $1')) {
        candidates = state.memberships.filter(m => m.username.toLowerCase() === params[0])
      } else {
        const biz = state.businesses.find(b => b.shop_uuid === params[0] || (b.shop_code && b.shop_code.toUpperCase() === params[0]))
        if (biz) candidates = state.memberships.filter(m => m.business_id === biz.id && m.username.toLowerCase() === params[1])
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
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM sync_conflicts')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM products')) return { rows: [{ cnt: String(state.products.filter(p => p.business_id === params[0]).length) }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt, COALESCE(SUM(total_paisa),0)::text AS total FROM sales')) {
      const list = state.sales.filter(s => s.business_id === params[0])
      return { rows: [{ cnt: String(list.length), total: String(list.reduce((a, b) => a + b.total_paisa, 0)) }], rowCount: 1 }
    }
    if (q.startsWith('SELECT COALESCE(SUM(amount_paisa),0)::text AS total FROM expenses')) return { rows: [{ total: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM cash_shifts')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT id, invoice_number, counter_id, customer_name, total_paisa, status, completed_at FROM sales')) return { rows: state.sales.filter(s => s.business_id === params[0]), rowCount: 0 }
    if (q.includes('FROM sales WHERE business_id = $1')) return { rows: state.sales.filter(s => s.business_id === params[0]), rowCount: state.sales.filter(s => s.business_id === params[0]).length }
    if (q.startsWith('SELECT id, name, phone, balance_paisa FROM customers')) return { rows: state.customers.filter(c => c.business_id === params[0]), rowCount: 0 }
    if (q.startsWith('SELECT * FROM customers WHERE business_id = $1')) return { rows: state.customers.filter(c => c.business_id === params[0]), rowCount: 0 }
    if (q.startsWith('SELECT * FROM cash_shifts WHERE business_id = $1')) return { rows: state.shifts.filter(s => s.business_id === params[0]), rowCount: 0 }
    if (q.startsWith('SELECT * FROM purchases WHERE business_id = $1')) return { rows: state.purchases.filter(p => p.business_id === params[0]), rowCount: 0 }
    if (q.startsWith('SELECT * FROM suppliers WHERE business_id = $1')) return { rows: state.suppliers.filter(s => s.business_id === params[0]), rowCount: 0 }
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
    if (q.startsWith('INSERT INTO sales')) { state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], customer_name: params[8], total_paisa: params[12], completed_at: params[15], status: 'completed', items: JSON.parse(params[14]) }); return { rows: [], rowCount: 1 } }
    if (q.includes('FROM business_memberships m JOIN users u ON u.id = m.user_id')) {
      const rows = state.memberships.filter(m => m.business_id === params[0]).map(m => {
        const u = state.users.find(x => x.id === m.user_id)
        return { user_id: m.user_id, full_name: u.full_name, username: m.username, role_code: m.role_code, is_active: m.is_active, must_change_password: m.must_change_password, allowed_tabs: m.allowed_tabs }
      })
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unhandled SQL: ${q}`)
  }

  return { state, query: runQuery, async connect() { return { query: runQuery, release() {} } } }
}

function makeCloudFetch(pool) {
  return async (url, init) => {
    const pathOnly = String(url).replace('https://cloud.vertexia.test', '').split('?')[0]
    const parts = pathOnly.split('/').filter(Boolean)
    const group = parts[2]
    const action = parts[3]
    const raw = typeof init?.body === 'string' ? init.body : ''
    const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : [])
    req.method = init?.method || 'GET'
    req.url = pathOnly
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

test('AuthContext defaults fresh installation (needsSetup=true) to LoginPage instead of RegisterPage', () => {
  const authCtx = readFileSync('src/app/auth/AuthContext.tsx', 'utf8')
  const loginPage = readFileSync('src/app/auth/LoginPage.tsx', 'utf8')
  assert.equal(/if\s*\(s\.needsSetup\)\s*\{\s*setView\('register'\)/.test(authCtx), false)
  assert.equal(/shopUuid|shopCode|Shop UUID|Shop Code/i.test(loginPage), false)
})

test('Electron Windows app supports Main PC Local Mode and Fresh Home PC Cloud Remote Mode', async () => {
  const dirMain = mkdtempSync(join(tmpdir(), 'vtx-main-pc-'))
  const dirHome = mkdtempSync(join(tmpdir(), 'vtx-home-pc-'))
  try {
    // 1. Existing Main PC installation: local SQLite setup + offline login works unchanged
    const mainDb = new VertexiaDatabase(join(dirMain, 'main.sqlite'))
    const mainAuth = new AuthRepository(mainDb.connection)
    await mainAuth.setup({
      businessName: 'Shop Main Mart',
      branchName: 'Main Branch',
      city: 'Lahore',
      ownerName: 'Ali Owner',
      username: 'owner.ali',
      password: 'MainPassword#2026',
    })
    assert.equal(mainAuth.status().needsSetup, false)
    mainAuth.logout()
    const localSess = await mainAuth.login('owner.ali', 'MainPassword#2026')
    assert.equal(localSess.role, 'Owner')
    mainDb.close()

    // 2. Fresh Home PC installation: local SQLite has needsSetup === true (never creates a new shop!)
    const homeDb = new VertexiaDatabase(join(dirHome, 'home.sqlite'))
    const homeAuth = new AuthRepository(homeDb.connection)
    assert.equal(homeAuth.status().needsSetup, true)

    const pool = createCloudPool()
    const bizA = { id: randomUUID(), shop_uuid: randomUUID(), shop_code: 'ALI01', name: 'Shop Main Mart', city: 'Lahore', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true }
    const bizB = { id: randomUUID(), shop_uuid: randomUUID(), shop_code: 'OTHER', name: 'Other Shop', city: 'Karachi', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true }
    pool.state.businesses.push(bizA, bizB)
    const uOwner = { id: randomUUID(), email: null, full_name: 'Ali Owner', password_hash: await hashPassword('MainPassword#2026'), is_active: true }
    const uCashier = { id: randomUUID(), email: null, full_name: 'Cashier Sara', password_hash: await hashPassword('CashPass#2026'), is_active: true }
    pool.state.users.push(uOwner, uCashier)
    pool.state.memberships.push(
      { business_id: bizA.id, user_id: uOwner.id, role_code: 'OWNER', username: 'owner.ali', allowed_tabs: null, is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
      { business_id: bizA.id, user_id: uCashier.id, role_code: 'CASHIER', username: 'cashier.sara', allowed_tabs: ['POS'], is_active: true, credential_version: 1, security_version: 1, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null },
    )
    pool.state.products.push(
      { id: 'p-a1', business_id: bizA.id, sku: 'SKU-A1', name: 'Milk Pack', selling_price_paisa: 25000, cost_price_paisa: 20000, low_stock_milli: 2000, is_active: true, is_deleted: false },
      { id: 'p-b1', business_id: bizB.id, sku: 'SKU-B1', name: 'Secret Other Shop Item', selling_price_paisa: 99900, cost_price_paisa: 50000, low_stock_milli: 1000, is_active: true, is_deleted: false },
    )
    pool.state.stockLevels.push({ business_id: bizA.id, product_id: 'p-a1', quantity_milli: 10000 })

    // 3. Home PC logs in with ONLY Username + Password while Main PC is switched off
    const remotePos = new CloudRemoteSessionManager({
      cloudUrl: 'https://cloud.vertexia.test',
      fetchImpl: makeCloudFetch(pool),
      appVersion: '1.0.0',
    })
    const remoteOwnerSess = await remotePos.login('owner.ali', 'MainPassword#2026')
    assert.equal(remoteOwnerSess.role, 'Owner')
    assert.equal(remoteOwnerSess.businessName, 'Shop Main Mart')
    // Confirm local SQLite on Home PC was NOT initialized as a new shop!
    assert.equal(homeAuth.status().needsSetup, true)

    // 4. Verify Owner permissions, dashboard, products/inventory, sales, reports, and tenant isolation
    remotePos.authorize('dashboard:get-snapshot')
    const dash = await remotePos.handleChannel('dashboard:get-snapshot', [])
    assert.equal(dash.businessName, 'Shop Main Mart')

    remotePos.authorize('retail:get-snapshot')
    const retail = await remotePos.handleChannel('retail:get-snapshot', ['branch-main'])
    assert.deepEqual(retail.products.map(p => p.id), ['p-a1']) // Never sees Other Shop's p-b1!

    remotePos.authorize('pos:complete-sale')
    const sale = await remotePos.handleChannel('pos:complete-sale', [{
      branchId: 'branch-main',
      operationId: 'rmt-op-1',
      lines: [{ productId: 'p-a1', quantityMilli: 2000, unitPricePaisa: 25000 }],
    }])
    assert.ok(sale.invoiceNumber.startsWith('RMT-'))

    remotePos.authorize('sales:get-snapshot')
    const salesSnap = await remotePos.handleChannel('sales:get-snapshot', [{ branchId: 'branch-main' }])
    assert.equal(salesSnap.sales.length, 1)

    remotePos.authorize('reports:snapshot')
    const rep = await remotePos.handleChannel('reports:snapshot', [{ branchId: 'branch-main' }])
    assert.equal(rep.salesCount, 1)

    // Local-only and unknown operations cleanly fail closed in Cloud Remote Mode
    assert.throws(() => remotePos.authorize('backup:create'), /Shop Main PC/)
    assert.throws(() => remotePos.authorize('auth:setup'), /Shop Main PC/)
    assert.throws(() => remotePos.authorize('unknown:ipc'), /Shop Main PC/)
    await assert.rejects(() => remotePos.login('owner.ali', 'MainPassword#2026'), /Sign out before switching/)

    // 5. Logout clears session and blocks reuse; re-login as staff (CASHIER) enforces RBAC!
    await remotePos.logout()
    assert.equal(remotePos.isActive(), false)
    assert.throws(() => remotePos.authorize('dashboard:get-snapshot'), /Sign in to continue/)

    const remoteCashierSess = await remotePos.login('cashier.sara', 'CashPass#2026')
    assert.equal(remoteCashierSess.role, 'Cashier')
    assert.throws(() => remotePos.authorize('reports:snapshot'), /permission/i)
    remotePos.authorize('pos:complete-sale')

    homeDb.close()
  } finally {
    try { rmSync(dirMain, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
    try { rmSync(dirHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
})
