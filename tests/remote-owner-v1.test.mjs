import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hashPassword } from '../cloud-pg-dist/cloud-pg/auth/crypto.mjs'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'
import { handlePosAction } from '../cloud-pg-dist/api/v1/pos/[action].js'

process.env.NODE_ENV = 'test'

function collectTsFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full))
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

function createFullV1MockPool() {
  const state = {
    businesses: [
      { id: 'biz-1', shop_uuid: '87cd630f-ee8a-4068-b18c-0524ce3b0e11', shop_code: 'ALI01', name: 'Ali Mart', city: 'Lahore', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true, allow_negative_stock: false },
    ],
    users: [],
    memberships: [],
    devices: [],
    sessions: [],
    rateLimits: new Map(),
    auditLogs: [],
    syncCounters: new Map(),
    syncEvents: [],
    syncConflicts: [],
    products: [],
    stockLevels: [],
    stockMovements: [],
    sales: [],
    saleReturns: [],
    purchases: [],
    customers: [],
    customerReceipts: [],
    suppliers: [],
    supplierPayments: [],
    expenses: [],
    cashShifts: [],
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sales.return', 'products.read', 'products.manage', 'stock.adjust', 'purchases.receive', 'customers.read', 'customers.create', 'customers.collect', 'suppliers.pay', 'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close', 'reports.read', 'reports.profit', 'users.manage', 'counters.read', 'sync.read']],
      ['CASHIER', ['pos.sell', 'customers.read', 'customers.create', 'customers.collect', 'shifts.open', 'shifts.read', 'shifts.close', 'sales.read']],
    ]),
  }

  let snapshot = null
  const runQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim()
    if (q === 'BEGIN') { snapshot = JSON.stringify({ syncEvents: state.syncEvents, stockLevels: state.stockLevels, sales: state.sales }); return { rows: [], rowCount: 0 } }
    if (q === 'COMMIT') { snapshot = null; return { rows: [], rowCount: 0 } }
    if (q === 'ROLLBACK') { if (snapshot) { Object.assign(state, JSON.parse(snapshot)); snapshot = null } return { rows: [], rowCount: 0 } }
    if (q.startsWith('INSERT INTO auth_rate_limits')) return { rows: [{ rate_key: params[0], attempt_count: 1, reset_at: new Date(params[1]) }], rowCount: 1 }
    if (q.startsWith('DELETE FROM auth_rate_limits')) return { rows: [], rowCount: 1 }
    if (q.includes('FROM businesses b JOIN business_memberships m ON m.business_id = b.id JOIN users u ON u.id = m.user_id')) {
      const [shopKey, uname] = params
      const biz = state.businesses.find(b => b.shop_uuid === shopKey || (b.shop_code && b.shop_code.toUpperCase() === shopKey))
      const m = biz && state.memberships.find(x => x.business_id === biz.id && x.username.toLowerCase() === uname)
      const u = m && state.users.find(x => x.id === m.user_id)
      if (!biz || !m || !u) return { rows: [], rowCount: 0 }
      return { rows: [{ user_id: u.id, email: u.email, full_name: u.full_name, password_hash: u.password_hash, user_active: u.is_active, business_id: biz.id, shop_uuid: biz.shop_uuid, shop_code: biz.shop_code, business_name: biz.name, business_city: biz.city, business_currency: biz.currency, business_timezone: biz.timezone, business_active: biz.is_active, role_code: m.role_code, custom_permissions: [], allowed_tabs: m.allowed_tabs, membership_active: m.is_active, credential_version: m.credential_version, security_version: m.security_version, must_change_password: false, temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = 0')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO devices')) { const row = { id: randomUUID(), business_id: params[0], user_id: params[1], is_revoked: false }; state.devices.push(row); return { rows: [{ id: row.id }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sessions')) { const row = { id: randomUUID(), user_id: params[0], business_id: params[1], device_id: params[2], credential_version: params[5], expires_at: new Date(params[8]), revoked_at: null }; state.sessions.push(row); return { rows: [{ id: row.id }], rowCount: 1 } }
    if (q.startsWith('SELECT permission_code FROM role_permissions')) return { rows: (state.rolePermissions.get(params[0]) ?? []).map(p => ({ permission_code: p })), rowCount: 1 }
    if (q.includes('FROM sessions s JOIN users u ON u.id = s.user_id')) {
      const s = state.sessions.find(x => x.id === params[0] && x.user_id === params[1] && x.business_id === params[2])
      if (!s) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === s.user_id)
      const b = state.businesses.find(x => x.id === s.business_id)
      const d = state.devices.find(x => x.id === s.device_id)
      const m = state.memberships.find(x => x.user_id === s.user_id && x.business_id === s.business_id)
      return { rows: [{ user_id: u.id, email: u.email, full_name: u.full_name, user_active: u.is_active, business_id: b.id, shop_uuid: b.shop_uuid, business_name: b.name, business_active: b.is_active, session_id: s.id, session_revoked: s.revoked_at, session_expires: s.expires_at, device_id: d.id, device_revoked: d.is_revoked, role_code: m.role_code, custom_permissions: [], membership_active: m.is_active, credential_version: m.credential_version, must_change_password: false }], rowCount: 1 }
    }
    if (q.startsWith('SELECT username, allowed_tabs')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [{ username: m.username, allowed_tabs: m.allowed_tabs, must_change_password: false, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT 1 FROM sync_events WHERE business_id = $1 AND event_id = $2')) { const hit = state.syncEvents.some(e => e.business_id === params[0] && e.event_id === params[1]); return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 } }
    if (q.startsWith('INSERT INTO business_sync_counters')) { const next = (state.syncCounters.get(params[0]) ?? 0) + 1; state.syncCounters.set(params[0], next); return { rows: [{ last_seq: next }], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sync_events')) { state.syncEvents.push({ business_id: params[0], event_id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT COALESCE(allow_negative_stock, FALSE)')) return { rows: [{ allow_negative_stock: false }], rowCount: 1 }
    if (q.startsWith('INSERT INTO stock_levels')) { if (!state.stockLevels.some(s => s.business_id === params[0] && s.product_id === params[1])) state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: 0 }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT quantity_milli FROM stock_levels')) { const s = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1]); return { rows: s ? [{ quantity_milli: s.quantity_milli }] : [], rowCount: s ? 1 : 0 } }
    if (q.startsWith('UPDATE stock_levels SET quantity_milli')) { const s = state.stockLevels.find(x => x.business_id === params[2] && x.product_id === params[3]); if (s) s.quantity_milli = params[0]; return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO stock_movements')) { state.stockMovements.push({ id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO products')) { state.products.push({ business_id: params[0], id: params[1], sku: params[2], name: params[4], selling_price_paisa: params[9], is_active: true }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT p.*, COALESCE(s.quantity_milli, 0)')) return { rows: state.products.filter(p => p.business_id === params[0]), rowCount: state.products.length }
    if (q.startsWith('INSERT INTO sales')) { state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], total_paisa: params[12], items: JSON.parse(params[14]) }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT * FROM sales WHERE business_id = $1 AND id = $2')) { const s = state.sales.find(x => x.business_id === params[0] && x.id === params[1]); return { rows: s ? [s] : [], rowCount: s ? 1 : 0 } }
    if (q.startsWith('UPDATE sales SET status = $1')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO sale_returns')) { state.saleReturns.push({ id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO customers')) { state.customers.push({ business_id: params[0], id: params[1], name: params[2], balance_paisa: 0 }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO customer_receipts')) { state.customerReceipts.push({ id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('UPDATE customers SET balance_paisa')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO suppliers')) { state.suppliers.push({ business_id: params[0], id: params[1], name: params[2], balance_paisa: 0 }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO supplier_payments')) { state.supplierPayments.push({ id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('UPDATE suppliers SET balance_paisa')) return { rows: [], rowCount: 1 }
    if (q.startsWith('INSERT INTO purchases')) { state.purchases.push({ id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO expenses')) { state.expenses.push({ id: params[1] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT id FROM cash_shifts')) return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO cash_shifts')) { state.cashShifts.push({ id: params[1], status: 'open' }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('UPDATE cash_shifts SET status')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS count')) return { rows: [{ count: String(state.sales.length), total_paisa: '1000', cost_paisa: '500' }], rowCount: 1 }
    if (q.startsWith('SELECT COALESCE(SUM(amount_paisa), 0)')) return { rows: [{ total_paisa: '500' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM products')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM sync_conflicts')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    throw new Error(`Unhandled SQL in remote-owner test mock: ${q}`)
  }

  return { state, query: runQuery, async connect() { return { query: runQuery, release() {} } } }
}

async function callEndpoint(handler, method, urlPath, action, token, body) {
  const raw = body ? JSON.stringify(body) : ''
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : [])
  req.method = method
  req.url = urlPath
  req.query = { action }
  req.headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const res = { statusCode: 200, body: '', setHeader() {}, end(chunk) { if (chunk) this.body += String(chunk) } }
  await handler(req, res)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} }
}

test('Remote Owner app contains zero legacy /api/cloud references', () => {
  const srcDir = fileURLToPath(new URL('../remote-owner/src', import.meta.url))
  const files = collectTsFiles(srcDir)
  assert.ok(files.length > 5)
  for (const f of files) {
    const content = readFileSync(f, 'utf8')
    assert.equal(content.includes('/api/cloud'), false, `Legacy /api/cloud reference found in ${f}`)
  }
})

test('Remote Owner V1 end-to-end: login, me, products, stock, sales, returns, purchases, customers, suppliers, expenses, shifts, reports', async () => {
  const pool = createFullV1MockPool()
  const hash = await hashPassword('OwnerPass#2026')
  pool.state.users.push(
    { id: 'u-1', email: null, full_name: 'Ali Owner', password_hash: hash, is_active: true },
    { id: 'u-2', email: null, full_name: 'Cashier', password_hash: hash, is_active: true },
  )
  pool.state.memberships.push(
    { business_id: 'biz-1', user_id: 'u-1', role_code: 'OWNER', username: 'owner.ali', allowed_tabs: null, is_active: true, security_version: 1, credential_version: 1 },
    { business_id: 'biz-1', user_id: 'u-2', role_code: 'CASHIER', username: 'cash1', allowed_tabs: ['POS', 'Sales'], is_active: true, security_version: 1, credential_version: 1 },
  )

  const loginRes = await callEndpoint((r, s) => handleAuthAction(r, s, pool), 'POST', '/api/v1/auth/login', 'login', undefined, {
    shopCode: 'ALI01', username: 'owner.ali', password: 'OwnerPass#2026', clientType: 'mobile',
  })
  assert.equal(loginRes.status, 200)
  const token = loginRes.json.accessToken

  const meRes = await callEndpoint((r, s) => handleAuthAction(r, s, pool), 'GET', '/api/v1/auth/me', 'me', token)
  assert.equal(meRes.status, 200)
  assert.equal(meRes.json.session.role, 'OWNER')

  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/products', 'products', token, { id: 'p-1', sku: 'S1', name: 'Soap', sellingPricePaisa: 5000, openingStockMilli: 5000 })).status, 200)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/customers', 'customers', token, { id: 'c-1', name: 'Ahmed' })).status, 200)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/customer-collect', 'customer-collect', token, { customerId: 'c-1', amountPaisa: 1000 })).status, 201)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/suppliers', 'suppliers', token, { id: 's-1', name: 'Metro' })).status, 200)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/purchases', 'purchases', token, { supplierId: 's-1', items: [{ productId: 'p-1', quantityMilli: 2000, unitCostPaisa: 3000 }] })).status, 201)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/supplier-pay', 'supplier-pay', token, { supplierId: 's-1', amountPaisa: 2000 })).status, 201)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/expenses', 'expenses', token, { category: 'Rent', amountPaisa: 500 })).status, 201)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/shift-open', 'shift-open', token, { id: 'sh-1', openingFloatPaisa: 1000 })).status, 201)
  const saleRes = await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/sales', 'sales', token, { id: 'sale-1', items: [{ productId: 'p-1', quantityMilli: 1000, unitPricePaisa: 5000 }] })
  assert.equal(saleRes.status, 201)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/returns', 'returns', token, { saleId: 'sale-1', items: [{ productId: 'p-1', quantityMilli: 1000, refundPaisa: 5000 }] })).status, 201)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'POST', '/api/v1/pos/shift-close', 'shift-close', token, { shiftId: 'sh-1', closingCashPaisa: 6000 })).status, 200)
  assert.equal((await callEndpoint((r, s) => handlePosAction(r, s, pool), 'GET', '/api/v1/pos/reports', 'reports', token)).status, 200)
})
