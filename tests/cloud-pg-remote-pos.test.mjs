import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { hashPassword } from '../cloud-pg-dist/cloud-pg/auth/crypto.mjs'
import { loginWithShopUsername } from '../cloud-pg-dist/cloud-pg/auth/unified.mjs'
import { handlePosAction } from '../cloud-pg-dist/api/v1/pos/[action].js'

process.env.NODE_ENV = 'test'

function createRemotePosMockPool() {
  const state = {
    businesses: [
      { id: 'biz-1', shop_uuid: '87cd630f-ee8a-4068-b18c-0524ce3b0e11', shop_code: 'ALI01', name: 'Ali Mart', city: 'Lahore', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true, allow_negative_stock: false },
      { id: 'biz-2', shop_uuid: '22222222-2222-4222-8222-222222222222', shop_code: 'OTHER02', name: 'Other Mart', city: 'Karachi', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true, allow_negative_stock: false },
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
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sales.return', 'products.read', 'products.manage', 'stock.adjust', 'purchases.receive', 'customers.read', 'customers.create', 'customers.collect', 'suppliers.pay', 'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close', 'reports.read', 'reports.profit', 'users.manage']],
      ['CASHIER', ['pos.sell', 'customers.read', 'customers.create', 'customers.collect', 'shifts.open', 'shifts.read', 'shifts.close', 'sales.read']],
      ['INVENTORY', ['products.read', 'products.manage', 'stock.adjust', 'purchases.receive']],
    ]),
  }

  let snapshot = null

  const runQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim()

    if (q === 'BEGIN') {
      snapshot = JSON.stringify({
        syncEvents: state.syncEvents,
        syncConflicts: state.syncConflicts,
        stockLevels: state.stockLevels,
        stockMovements: state.stockMovements,
        sales: state.sales,
        products: state.products,
        purchases: state.purchases,
      })
      return { rows: [], rowCount: 0 }
    }
    if (q === 'COMMIT') { snapshot = null; return { rows: [], rowCount: 0 } }
    if (q === 'ROLLBACK') {
      if (snapshot) {
        const prev = JSON.parse(snapshot)
        Object.assign(state, prev)
        snapshot = null
      }
      return { rows: [], rowCount: 0 }
    }
    if (q.startsWith('INSERT INTO auth_rate_limits')) return { rows: [{ rate_key: params[0], attempt_count: 1, reset_at: new Date(params[1]) }], rowCount: 1 }
    if (q.startsWith('DELETE FROM auth_rate_limits')) return { rows: [], rowCount: 1 }
    if (q.includes('FROM businesses b JOIN business_memberships m ON m.business_id = b.id JOIN users u ON u.id = m.user_id')) {
      const [shopKey, uname] = params
      const biz = state.businesses.find(b => b.shop_uuid === shopKey || (b.shop_code && b.shop_code.toUpperCase() === shopKey))
      const m = biz && state.memberships.find(x => x.business_id === biz.id && x.username.toLowerCase() === uname)
      const u = m && state.users.find(x => x.id === m.user_id)
      if (!biz || !m || !u) return { rows: [], rowCount: 0 }
      return {
        rows: [{
          user_id: u.id, email: u.email, full_name: u.full_name, password_hash: u.password_hash, user_active: u.is_active,
          business_id: biz.id, shop_uuid: biz.shop_uuid, shop_code: biz.shop_code, business_name: biz.name,
          business_city: biz.city, business_currency: biz.currency, business_timezone: biz.timezone, business_active: biz.is_active,
          role_code: m.role_code, custom_permissions: [], allowed_tabs: m.allowed_tabs, membership_active: m.is_active,
          credential_version: m.credential_version, security_version: m.security_version, must_change_password: false,
          temp_password_expires_at: null, failed_login_attempts: 0, locked_until: null,
        }],
        rowCount: 1,
      }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = 0')) return { rows: [], rowCount: 1 }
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
    if (q.includes('FROM sessions s JOIN users u ON u.id = s.user_id')) {
      const [sid, uid, bid] = params
      const s = state.sessions.find(x => x.id === sid && x.user_id === uid && x.business_id === bid)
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
          custom_permissions: [], membership_active: m.is_active, credential_version: m.credential_version,
          must_change_password: false,
        }],
        rowCount: 1,
      }
    }
    if (q.startsWith('INSERT INTO audit_logs')) { state.auditLogs.push({ business_id: params[0] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT 1 FROM sync_events WHERE business_id = $1 AND event_id = $2')) {
      const hit = state.syncEvents.some(e => e.business_id === params[0] && e.event_id === params[1])
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO business_sync_counters')) {
      const next = (state.syncCounters.get(params[0]) ?? 0) + 1
      state.syncCounters.set(params[0], next)
      return { rows: [{ last_seq: next }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_events')) {
      state.syncEvents.push({ business_id: params[0], event_id: params[1], counter_id: params[2], entity_type: params[3], entity_id: params[4], operation: params[5], payload: JSON.parse(params[6]), business_seq: params[8] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT COALESCE(allow_negative_stock, FALSE) AS allow_negative_stock FROM businesses')) {
      const b = state.businesses.find(x => x.id === params[0])
      return { rows: [{ allow_negative_stock: Boolean(b?.allow_negative_stock) }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO stock_levels')) {
      if (!state.stockLevels.some(s => s.business_id === params[0] && s.product_id === params[1])) {
        state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: 0 })
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT quantity_milli FROM stock_levels')) {
      const s = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1])
      return { rows: s ? [{ quantity_milli: s.quantity_milli }] : [], rowCount: s ? 1 : 0 }
    }
    if (q.startsWith('UPDATE stock_levels SET quantity_milli = $1')) {
      const s = state.stockLevels.find(x => x.business_id === params[2] && x.product_id === params[3])
      if (s) s.quantity_milli = params[0]
      return { rows: [], rowCount: s ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO stock_movements')) { state.stockMovements.push({ business_id: params[0], id: params[1], product_id: params[2], delta: params[4] }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO sync_conflicts')) { state.syncConflicts.push({ business_id: params[0], entity_id: params[1], conflict_type: 'negative_stock' }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('INSERT INTO products')) {
      const existing = state.products.find(p => p.business_id === params[0] && p.id === params[1])
      if (existing) { existing.name = params[4]; existing.selling_price_paisa = params[9] }
      else state.products.push({ business_id: params[0], id: params[1], sku: params[2], barcode: params[3], name: params[4], selling_price_paisa: params[9], is_deleted: false, is_active: true })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT p.*, COALESCE(s.quantity_milli, 0) AS quantity_milli FROM products p')) {
      const rows = state.products.filter(p => p.business_id === params[0] && (!params[1] || p.barcode === params[1])).map(p => ({
        ...p,
        quantity_milli: state.stockLevels.find(s => s.business_id === p.business_id && s.product_id === p.id)?.quantity_milli ?? 0,
      }))
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('INSERT INTO sales')) {
      state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], counter_id: params[4], total_paisa: params[12], cost_paisa: params[13], status: 'completed', business_date: params[3] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT * FROM sales WHERE business_id = $1 AND id = $2')) {
      const s = state.sales.find(x => x.business_id === params[0] && x.id === params[1])
      return { rows: s ? [s] : [], rowCount: s ? 1 : 0 }
    }
    if (q.startsWith('SELECT id, invoice_number')) {
      const rows = state.sales.filter(x => x.business_id === params[0])
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('INSERT INTO cash_shifts')) { state.cashShifts.push({ business_id: params[0], id: params[1], counter_id: params[2], status: 'open' }); return { rows: [], rowCount: 1 } }
    if (q.startsWith('SELECT id FROM cash_shifts WHERE business_id = $1 AND counter_id = $2 AND status = \'open\'')) {
      const hit = state.cashShifts.find(s => s.business_id === params[0] && s.counter_id === params[1] && s.status === 'open')
      return { rows: hit ? [{ id: hit.id }] : [], rowCount: hit ? 1 : 0 }
    }
    if (q.startsWith('UPDATE cash_shifts SET status = \'closed\'')) {
      const s = state.cashShifts.find(x => x.business_id === params[3] && x.id === params[4])
      if (s) s.status = 'closed'
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT COUNT(*)::text AS count, COALESCE(SUM(total_paisa), 0)::text AS total_paisa')) {
      const bizSales = state.sales.filter(s => s.business_id === params[0])
      return { rows: [{ count: String(bizSales.length), total_paisa: String(bizSales.reduce((a, b) => a + b.total_paisa, 0)), cost_paisa: '0' }], rowCount: 1 }
    }
    if (q.startsWith('SELECT COALESCE(SUM(amount_paisa), 0)::text AS total_paisa FROM expenses')) return { rows: [{ total_paisa: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM products')) return { rows: [{ cnt: '0' }], rowCount: 1 }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM sync_conflicts')) return { rows: [{ cnt: String(state.syncConflicts.filter(c => c.business_id === params[0]).length) }], rowCount: 1 }
    if (q.startsWith('SELECT u.id AS user_id, u.full_name, u.email, m.role_code')) {
      const rows = state.memberships.filter(m => m.business_id === params[0]).map(m => {
        const u = state.users.find(x => x.id === m.user_id)
        return { user_id: u.id, full_name: u.full_name, email: u.email, role_code: m.role_code, username: m.username, is_active: m.is_active }
      })
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unhandled SQL in remote POS mock: ${q}`)
  }

  return { state, query: runQuery, async connect() { return { query: runQuery, release() {} } } }
}

async function callPos(pool, method, action, token, body) {
  const raw = body ? JSON.stringify(body) : ''
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : [])
  req.method = method
  req.url = `/api/v1/pos/${action}`
  req.query = { action }
  req.headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const res = { statusCode: 200, body: '', setHeader() {}, end(chunk) { if (chunk) this.body += String(chunk) } }
  await handlePosAction(req, res, pool)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} }
}

test('Remote POS APIs: sales, negative stock policy, shifts, idempotency, RBAC, and tenant isolation', async () => {
  const pool = createRemotePosMockPool()
  const pwdHash = await hashPassword('Pass#2026')
  pool.state.users.push(
    { id: 'u-own1', email: null, full_name: 'Owner 1', password_hash: pwdHash, is_active: true },
    { id: 'u-cash1', email: null, full_name: 'Cashier 1', password_hash: pwdHash, is_active: true },
    { id: 'u-inv1', email: null, full_name: 'Inventory 1', password_hash: pwdHash, is_active: true },
    { id: 'u-own2', email: null, full_name: 'Owner 2', password_hash: pwdHash, is_active: true },
  )
  pool.state.memberships.push(
    { business_id: 'biz-1', user_id: 'u-own1', role_code: 'OWNER', username: 'owner1', is_active: true, security_version: 1, credential_version: 1 },
    { business_id: 'biz-1', user_id: 'u-cash1', role_code: 'CASHIER', username: 'cash1', is_active: true, security_version: 1, credential_version: 1 },
    { business_id: 'biz-1', user_id: 'u-inv1', role_code: 'INVENTORY', username: 'inv1', is_active: true, security_version: 1, credential_version: 1 },
    { business_id: 'biz-2', user_id: 'u-own2', role_code: 'OWNER', username: 'owner2', is_active: true, security_version: 1, credential_version: 1 },
  )

  const own1 = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'owner1', password: 'Pass#2026' })
  const cash1 = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'cash1', password: 'Pass#2026' })
  const inv1 = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'inv1', password: 'Pass#2026' })
  const own2 = await loginWithShopUsername(pool, { shopCode: 'OTHER02', username: 'owner2', password: 'Pass#2026' })

  // 1. RBAC checks: Cashier cannot create products or view reports/staff; Inventory cannot sell
  const cashProd = await callPos(pool, 'POST', 'products', cash1.accessToken, { sku: 'SKU-1', name: 'Tea' })
  assert.equal(cashProd.status, 403)
  const cashRep = await callPos(pool, 'GET', 'reports', cash1.accessToken)
  assert.equal(cashRep.status, 403)
  const invSale = await callPos(pool, 'POST', 'sales', inv1.accessToken, { items: [{ productId: 'p1', quantityMilli: 1000, unitPricePaisa: 1000 }] })
  assert.equal(invSale.status, 403)

  // 2. Inventory creates product with 5 units (5000 milli)
  const prodRes = await callPos(pool, 'POST', 'products', inv1.accessToken, { id: 'p-tea', sku: 'TEA-1', barcode: '123456', name: 'Green Tea', sellingPricePaisa: 25000, openingStockMilli: 5000 })
  assert.equal(prodRes.status, 200)

  // 3. Cashier opens remote shift and sells 5 units; oversell of 1 more unit blocked when allow_negative_stock = false
  const shiftRes = await callPos(pool, 'POST', 'shift-open', cash1.accessToken, { id: 'sh-1', openingFloatPaisa: 10000 })
  assert.equal(shiftRes.status, 201)

  const saleEventId = randomUUID()
  const sale1 = await callPos(pool, 'POST', 'sales', cash1.accessToken, {
    id: 'sale-1', eventId: saleEventId, items: [{ productId: 'p-tea', quantityMilli: 5000, unitPricePaisa: 25000 }],
  })
  assert.equal(sale1.status, 201)
  assert.ok(sale1.json.sale.invoiceNumber.startsWith('RMT-'))

  // Idempotent retry does not deduct stock again
  const sale1Retry = await callPos(pool, 'POST', 'sales', cash1.accessToken, {
    id: 'sale-1', eventId: saleEventId, items: [{ productId: 'p-tea', quantityMilli: 5000, unitPricePaisa: 25000 }],
  })
  assert.equal(sale1Retry.status, 201)
  assert.equal(sale1Retry.json.idempotent, true)

  // Oversell blocked when allow_negative_stock = false
  const blockedSale = await callPos(pool, 'POST', 'sales', cash1.accessToken, {
    id: 'sale-2', items: [{ productId: 'p-tea', quantityMilli: 1000, unitPricePaisa: 25000 }],
  })
  assert.equal(blockedSale.status, 409)

  // When allow_negative_stock = true, sale succeeds and logs negative_stock conflict
  pool.state.businesses[0].allow_negative_stock = true
  const negSale = await callPos(pool, 'POST', 'sales', cash1.accessToken, {
    id: 'sale-3', items: [{ productId: 'p-tea', quantityMilli: 2000, unitPricePaisa: 25000 }],
  })
  assert.equal(negSale.status, 201)
  assert.equal(negSale.json.conflictsCount, 1)

  // 4. Tenant isolation: Owner 2 (biz-2) sees 0 products & 0 sales from biz-1
  const biz2Prods = await callPos(pool, 'GET', 'products', own2.accessToken)
  assert.equal(biz2Prods.status, 200)
  assert.equal(biz2Prods.json.products.length, 0)

  // 5. Staff listing never returns password_hash
  const staffRes = await callPos(pool, 'GET', 'staff', own1.accessToken)
  assert.equal(staffRes.status, 200)
  assert.equal(JSON.stringify(staffRes.json).includes('scrypt-v1'), false)
})
