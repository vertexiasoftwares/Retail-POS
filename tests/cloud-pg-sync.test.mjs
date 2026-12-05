import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { registerBusinessOwner } from '../cloud-pg-dist/cloud-pg/auth/service.mjs'
import { signSyncPayload } from '../cloud-pg-dist/cloud-pg/sync/hmac.mjs'
import { computePayloadHash } from '../cloud-pg-dist/cloud-pg/sync/service.mjs'
import { handleSyncAction } from '../cloud-pg-dist/api/v1/sync/[action].js'

process.env.NODE_ENV = 'test'

function createInMemorySyncPool() {
  const state = {
    businesses: [],
    counters: [],
    users: [],
    memberships: [],
    devices: [],
    sessions: [],
    rateLimits: new Map(),
    auditLogs: [],
    syncCounters: new Map(),
    syncEvents: [],
    syncCheckpoints: [],
    syncConflicts: [],
    products: [],
    stockLevels: [],
    stockMovements: [],
    sales: [],
    saleReturns: [],
    manualReturns: [],
    expenses: [],
    suppliers: [],
    purchases: [],
    cashShifts: [],
    cashMovements: [],
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sync.read', 'devices.manage']],
    ]),
  }

  let savepointSnapshot = null
  const clone = obj => JSON.parse(JSON.stringify(obj))

  const execQuery = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (q.startsWith('SAVEPOINT ')) {
      savepointSnapshot = {
        syncCounters: Array.from(state.syncCounters.entries()),
        syncEvents: clone(state.syncEvents),
        syncConflicts: clone(state.syncConflicts),
        products: clone(state.products),
        stockLevels: clone(state.stockLevels),
        stockMovements: clone(state.stockMovements),
        sales: clone(state.sales),
        saleReturns: clone(state.saleReturns),
        manualReturns: clone(state.manualReturns),
        expenses: clone(state.expenses),
        suppliers: clone(state.suppliers),
        purchases: clone(state.purchases),
        cashShifts: clone(state.cashShifts),
        cashMovements: clone(state.cashMovements),
      }
      return { rows: [], rowCount: 0 }
    }
    if (q.startsWith('ROLLBACK TO SAVEPOINT ') && savepointSnapshot) {
      state.syncCounters = new Map(savepointSnapshot.syncCounters)
      state.syncEvents = savepointSnapshot.syncEvents
      state.syncConflicts = savepointSnapshot.syncConflicts
      state.products = savepointSnapshot.products
      state.stockLevels = savepointSnapshot.stockLevels
      state.stockMovements = savepointSnapshot.stockMovements
      state.sales = savepointSnapshot.sales
      state.saleReturns = savepointSnapshot.saleReturns
      state.manualReturns = savepointSnapshot.manualReturns
      state.expenses = savepointSnapshot.expenses
      state.suppliers = savepointSnapshot.suppliers
      state.purchases = savepointSnapshot.purchases
      state.cashShifts = savepointSnapshot.cashShifts
      state.cashMovements = savepointSnapshot.cashMovements
      return { rows: [], rowCount: 0 }
    }
    if (q.startsWith('RELEASE SAVEPOINT ')) {
      savepointSnapshot = null
      return { rows: [], rowCount: 0 }
    }

    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      return { rows: [{ attempt_count: 1, reset_at: new Date(params[1]) }], rowCount: 1 }
    }
    if (q.startsWith('SELECT 1 FROM users WHERE email = $1')) return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO businesses')) {
      const row = { id: randomUUID(), shop_uuid: params[0], name: params[1], city: params[2], phone: params[3], currency: 'PKR', timezone: 'Asia/Karachi', is_active: true }
      state.businesses.push(row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO counters')) {
      const existing = state.counters.find(x => x.business_id === params[0] && x.id === params[1])
      if (existing) {
        existing.name = params[3] ?? existing.name
        existing.status = params[4] ?? existing.status
      } else {
        state.counters.push({ business_id: params[0], id: params[1] || 'counter-1', counter_number: params[2] || 1, name: params[3] || 'Main Counter', status: params[4] || 'active' })
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO users')) {
      const row = { id: randomUUID(), email: params[0], full_name: params[1], password_hash: params[2], is_active: true }
      state.users.push(row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO business_memberships')) {
      const row = { id: randomUUID(), business_id: params[0], user_id: params[1], role_code: 'OWNER', custom_permissions: [], is_active: true, credential_version: 1 }
      state.memberships.push(row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO devices')) {
      if (q.includes('node_secret_enc')) {
        const [business_id, user_id, device_name, node_id, platform, app_version, node_secret_enc, credential_issued_at] = params
        const existing = state.devices.find(x => x.business_id === business_id && x.node_id === node_id)
        if (existing) {
          existing.user_id = user_id
          existing.device_name = device_name
          existing.node_secret_enc = node_secret_enc
          existing.credential_issued_at = credential_issued_at
          return { rows: [{ id: existing.id }], rowCount: 1 }
        }
        const row = {
          id: randomUUID(), business_id, user_id, device_type: 'desktop_pos', device_name, node_id,
          platform, app_version, is_revoked: false, node_secret_enc, credential_issued_at, credential_expires_at: null,
        }
        state.devices.push(row)
        return { rows: [{ id: row.id }], rowCount: 1 }
      }
      const row = { id: randomUUID(), business_id: params[0], user_id: params[1], device_type: params[2], device_name: params[3], node_id: null, is_revoked: false, node_secret_enc: null, credential_expires_at: null }
      state.devices.push(row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sessions')) {
      const row = { id: randomUUID(), user_id: params[0], business_id: params[1], device_id: params[2], refresh_token_hash: params[3], token_family_id: params[4], credential_version: params[5], expires_at: new Date(params[8]), revoked_at: null }
      state.sessions.push(row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('SELECT permission_code FROM role_permissions')) {
      const perms = state.rolePermissions.get(params[0]) ?? []
      return { rows: perms.map(p => ({ permission_code: p })), rowCount: perms.length }
    }
    if (q.startsWith('INSERT INTO audit_logs')) {
      state.auditLogs.push(params)
      return { rows: [], rowCount: 1 }
    }
    if (q.includes('WHERE s.id = $1 AND s.user_id = $2 AND s.business_id = $3')) {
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
          device_id: d.id, device_revoked: d.is_revoked,
          role_code: m.role_code, custom_permissions: m.custom_permissions, membership_active: m.is_active, credential_version: m.credential_version,
        }],
        rowCount: 1,
      }
    }

    if (q.startsWith('SELECT id, shop_uuid, is_active FROM businesses WHERE shop_uuid = $1')) {
      const b = state.businesses.find(x => x.shop_uuid.toLowerCase() === params[0].toLowerCase())
      return { rows: b ? [b] : [], rowCount: b ? 1 : 0 }
    }
    if (q.startsWith('SELECT id, is_revoked FROM devices WHERE business_id = $1 AND node_id = $2')) {
      const d = state.devices.find(x => x.business_id === params[0] && x.node_id === params[1])
      return { rows: d ? [{ id: d.id, is_revoked: d.is_revoked }] : [], rowCount: d ? 1 : 0 }
    }
    if (q.startsWith('SELECT id, is_revoked, node_secret_enc, credential_expires_at FROM devices WHERE business_id = $1 AND node_id = $2')) {
      const d = state.devices.find(x => x.business_id === params[0] && x.node_id === params[1])
      return { rows: d ? [d] : [], rowCount: d ? 1 : 0 }
    }

    if (q.startsWith('SELECT payload_hash, business_seq FROM sync_events WHERE business_id = $1 AND event_id = $2')) {
      const e = state.syncEvents.find(x => x.business_id === params[0] && x.event_id === params[1])
      return { rows: e ? [e] : [], rowCount: e ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO business_sync_counters')) {
      const next = (state.syncCounters.get(params[0]) ?? 0) + 1
      state.syncCounters.set(params[0], next)
      return { rows: [{ last_seq: next }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_events')) {
      state.syncEvents.push({
        business_id: params[0], business_seq: params[1], event_id: params[2],
        entity_type: params[3], entity_id: params[4], operation: params[5],
        counter_id: params[6], node_id: params[7], sync_epoch: params[8],
        payload: JSON.parse(params[9]), payload_hash: params[10], origin_source: 'local', occurred_at: new Date(params[11]),
      })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_conflicts')) {
      state.syncConflicts.push({
        id: randomUUID(), business_id: params[0], entity_type: params[1], entity_id: params[2],
        counter_id: params[3], event_id: params[4], conflict_type: params[5],
        local_summary: params[6], cloud_summary: params[7], resolution: params[8], resolved_at: new Date(),
      })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_checkpoints')) {
      const existing = state.syncCheckpoints.find(x => x.business_id === params[0] && x.node_id === params[1])
      const isPulled = q.includes('last_pulled_seq')
      if (existing) {
        if (isPulled) existing.last_pulled_seq = Math.max(existing.last_pulled_seq, Number(params[2]))
        else existing.last_pushed_seq = Math.max(existing.last_pushed_seq, Number(params[2]))
        existing.last_sync_at = new Date()
      } else {
        state.syncCheckpoints.push({
          business_id: params[0], node_id: params[1],
          last_pushed_seq: isPulled ? 0 : Number(params[2]),
          last_pulled_seq: isPulled ? Number(params[2]) : 0,
          last_sync_at: new Date(), status: 'healthy', last_error: null,
        })
      }
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('SELECT sync_version, name, selling_price_paisa FROM products')) {
      const p = state.products.find(x => x.business_id === params[0] && x.id === params[1])
      return { rows: p ? [p] : [], rowCount: p ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO products')) {
      const existing = state.products.find(x => x.business_id === params[0] && x.id === params[1])
      if (existing) {
        existing.name = params[4]
        existing.purchase_price_paisa = params[8]
        existing.selling_price_paisa = params[9]
        existing.sync_version = Math.max(existing.sync_version, params[14])
      } else {
        state.products.push({
          business_id: params[0], id: params[1], sku: params[2], name: params[4],
          purchase_price_paisa: params[8], selling_price_paisa: params[9], is_deleted: params[13], sync_version: params[14],
        })
      }
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO stock_movements')) {
      if (state.stockMovements.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      state.stockMovements.push({ business_id: params[0], id: params[1], product_id: params[2], quantity_delta_milli: params[4] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT quantity_milli FROM stock_levels')) {
      const sl = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1])
      return { rows: sl ? [sl] : [], rowCount: sl ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO stock_levels')) {
      const sl = state.stockLevels.find(x => x.business_id === params[0] && x.product_id === params[1])
      if (sl) sl.quantity_milli = params[2]
      else state.stockLevels.push({ business_id: params[0], product_id: params[1], quantity_milli: params[2] })
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO sales')) {
      if (state.sales.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      state.sales.push({
        business_id: params[0], id: params[1], invoice_number: params[2], counter_id: params[4],
        payment_method: params[9], total_paisa: params[12], status: params[14], items: JSON.parse(params[15]),
      })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE sales SET status = $1')) {
      const s = state.sales.find(x => x.business_id === params[1] && x.id === params[2] && x.status !== 'voided')
      if (s) s.status = params[0]
      return { rows: [], rowCount: s ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO sale_returns')) {
      if (state.saleReturns.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      state.saleReturns.push({ business_id: params[0], id: params[1], sale_id: params[3], total_paisa: params[6] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO manual_returns')) {
      if (state.manualReturns.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      state.manualReturns.push({ business_id: params[0], id: params[1], total_paisa: params[6] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE expenses SET status = \'reversed\'')) {
      const e = state.expenses.find(x => x.business_id === params[1] && x.id === params[2])
      if (e) { e.status = 'reversed'; e.reversal_reason = params[0] }
      return { rows: [], rowCount: e ? 1 : 0 }
    }
    if (q.startsWith('SELECT 1 FROM expenses WHERE business_id = $1 AND reversal_of = $2')) {
      const found = state.expenses.some(x => x.business_id === params[0] && x.reversal_of === params[1])
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO expenses')) {
      if (state.expenses.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      const isRev = q.includes("'reversed'")
      state.expenses.push({
        business_id: params[0], id: params[1], expense_number: params[2], amount_paisa: params[7],
        status: isRev ? 'reversed' : params[8],
        reversal_of: isRev ? params[8] : null,
      })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO suppliers')) {
      const existing = state.suppliers.find(x => x.business_id === params[0] && x.id === params[1])
      if (existing) { existing.is_active = params[5] }
      else state.suppliers.push({ business_id: params[0], id: params[1], name: params[2], is_active: params[5] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO purchases')) {
      if (state.purchases.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      state.purchases.push({ business_id: params[0], id: params[1], total_paisa: params[6] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO cash_shifts')) {
      const existing = state.cashShifts.find(x => x.business_id === params[0] && x.id === params[1])
      if (existing) {
        existing.closed_by = params[4] ?? existing.closed_by
        existing.closing_cash_paisa = params[6] ?? existing.closing_cash_paisa
        existing.expected_cash_paisa = params[7] ?? existing.expected_cash_paisa
        existing.status = params[8]
      } else {
        state.cashShifts.push({
          business_id: params[0], id: params[1], opened_by: params[3], opening_float_paisa: params[5],
          closing_cash_paisa: params[6], expected_cash_paisa: params[7], status: params[8],
        })
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO cash_movements')) {
      if (state.cashMovements.some(x => x.business_id === params[0] && x.id === params[1])) return { rows: [], rowCount: 0 }
      state.cashMovements.push({ business_id: params[0], id: params[1], note: params[6], amount_paisa: params[5] })
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('SELECT business_seq, event_id, origin_source, counter_id, entity_type')) {
      const [bizId, sinceSeq, limit] = params
      let rows = state.syncEvents.filter(e => e.business_id === bizId && e.business_seq > sinceSeq)
      if (q.includes("origin_source = 'cloud_owner'")) rows = rows.filter(e => e.origin_source === 'cloud_owner')
      rows = rows.sort((a, b) => a.business_seq - b.business_seq).slice(0, limit)
      return { rows, rowCount: rows.length }
    }

    if (q.startsWith('SELECT last_seq FROM business_sync_counters')) {
      const v = state.syncCounters.get(params[0])
      return { rows: v ? [{ last_seq: v }] : [], rowCount: v ? 1 : 0 }
    }
    if (q.startsWith('SELECT node_id, last_pushed_seq')) {
      const rows = state.syncCheckpoints.filter(x => x.business_id === params[0])
      return { rows, rowCount: rows.length }
    }
    if (q.startsWith('SELECT id, entity_type, entity_id, counter_id, conflict_type')) {
      const rows = state.syncConflicts.filter(x => x.business_id === params[0])
      return { rows, rowCount: rows.length }
    }
    if (q.includes('AS sales_count')) {
      return {
        rows: [{
          sales_count: state.sales.filter(x => x.business_id === params[0]).length,
          products_count: state.products.filter(x => x.business_id === params[0] && !x.is_deleted).length,
          events_count: state.syncEvents.filter(x => x.business_id === params[0]).length,
        }],
        rowCount: 1,
      }
    }

    throw new Error(`Unhandled sync mock SQL: ${q}`)
  }

  return {
    state,
    query: execQuery,
    async connect() { return { query: execQuery, release() {} } },
  }
}

function signedHeaders(secret, shopUuid, nodeId, rawBody, tsOverride) {
  const ts = String(tsOverride ?? Date.now())
  const sig = signSyncPayload(secret, shopUuid, ts, rawBody)
  return {
    'content-type': 'application/json',
    'x-vertexia-shop-uuid': shopUuid,
    'x-vertexia-node-id': nodeId,
    'x-vertexia-timestamp': ts,
    'x-vertexia-signature': sig,
  }
}

async function linkNode(pool, ownerAccessToken, shopUuid, nodeId) {
  const res = await callSync(
    pool,
    'POST',
    '/api/v1/sync/register-node',
    { 'content-type': 'application/json', authorization: `Bearer ${ownerAccessToken}` },
    { nodeId, shopUuid, deviceName: `POS ${nodeId}` },
  )
  assert.equal(res.status, 200, JSON.stringify(res.json))
  return res.json
}

async function callSync(pool, method, path, headers, bodyObj) {
  const rawBody = bodyObj !== undefined ? JSON.stringify(bodyObj) : ''
  const res = new EventEmitter()
  res.statusCode = 200
  res.body = ''
  res.setHeader = () => {}
  res.end = chunk => { if (chunk) res.body += String(chunk) }
  await handleSyncAction(
    {
      method,
      url: path,
      headers,
      body: rawBody || undefined,
    },
    res,
    pool,
  )
  return { status: res.statusCode, json: JSON.parse(res.body) }
}

test('duplicate event delivery, interrupted retry, and offline-to-online recovery are idempotent', async () => {
  const pool = createInMemorySyncPool()
  const reg = await registerBusinessOwner(pool, {
    businessName: 'Sync Shop',
    fullName: 'Owner Sync',
    email: 'sync@shop.pk',
    password: 'StrongPassword#2026',
  })

  const linked = await linkNode(pool, reg.accessToken, reg.business.shopUuid, 'node-pc-1')

  const salePayload = { invoiceNumber: 'INV-1001', totalPaisa: 50000, counterId: 'counter-1' }
  const mvPayload = { productId: 'prod-1', movementType: 'sale', quantityDeltaMilli: -2000 }
  const events = [
    { eventId: 'evt-open-1', entityType: 'stock_movement', entityId: 'mv-open-1', operation: 'insert', counterId: 'counter-1', payload: { productId: 'prod-1', movementType: 'opening', quantityDeltaMilli: 10000 } },
    { eventId: 'evt-sale-1', entityType: 'sale', entityId: 'sale-1', operation: 'insert', counterId: 'counter-1', payload: salePayload, payloadHash: computePayloadHash(salePayload) },
    { eventId: 'evt-mv-1', entityType: 'stock_movement', entityId: 'mv-1', operation: 'insert', counterId: 'counter-1', payload: mvPayload, payloadHash: computePayloadHash(mvPayload) },
  ]

  const body = { events }
  const raw = JSON.stringify(body)
  const r1 = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linked.nodeSecret, reg.business.shopUuid, 'node-pc-1', raw), body)
  assert.equal(r1.status, 200)
  assert.equal(r1.json.ackedEventIds.length, 3)
  assert.equal(pool.state.sales.length, 1)
  assert.equal(pool.state.stockLevels[0].quantity_milli, 8000)

  // Retry exact same batch -> idempotent, zero duplicate sales or double stock deduction
  const r2 = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linked.nodeSecret, reg.business.shopUuid, 'node-pc-1', raw), body)
  assert.equal(r2.status, 200)
  assert.equal(r2.json.duplicateEventIds.length, 3)
  assert.equal(pool.state.sales.length, 1)
  assert.equal(pool.state.stockLevels[0].quantity_milli, 8000)
})

test('concurrent counters, partial batch failures, and conflict detection work safely', async () => {
  const pool = createInMemorySyncPool()
  const reg = await registerBusinessOwner(pool, {
    businessName: 'Multi Counter Shop',
    fullName: 'Owner',
    email: 'multi@shop.pk',
    password: 'StrongPassword#2026',
  })

  const linked = await linkNode(pool, reg.accessToken, reg.business.shopUuid, 'node-1')

  // Concurrent counter-1 and counter-2 pushes + 1 malformed event
  const batch1 = {
    events: [
      { eventId: 'c1-prod', entityType: 'product', entityId: 'prod-a', operation: 'upsert', counterId: 'counter-1', payload: { name: 'Tea', sku: 'TEA-1', salePricePaisa: 25000, syncVersion: 3 } },
      { eventId: 'c1-sale', entityType: 'sale', entityId: 'sale-c1', operation: 'insert', counterId: 'counter-1', payload: { invoiceNumber: 'INV-C1', totalPaisa: 25000 } },
      { eventId: 'bad-evt', entityType: 'sale', entityId: '', operation: 'insert', payload: {} },
    ],
  }
  const batch2 = {
    events: [
      { eventId: 'c2-sale', entityType: 'sale', entityId: 'sale-c2', operation: 'insert', counterId: 'counter-2', payload: { invoiceNumber: 'INV-C2', totalPaisa: 15000 } },
      { eventId: 'c2-neg-mv', entityType: 'stock_movement', entityId: 'mv-neg', operation: 'insert', counterId: 'counter-2', payload: { productId: 'prod-a', movementType: 'sale', quantityDeltaMilli: -5000 } },
      { eventId: 'c2-stale-prod', entityType: 'product', entityId: 'prod-a', operation: 'upsert', counterId: 'counter-2', payload: { name: 'Old Tea', sku: 'TEA-1', salePricePaisa: 20000, syncVersion: 1 } },
    ],
  }

  const [res1, res2] = await Promise.all([
    callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linked.nodeSecret, reg.business.shopUuid, 'node-1', JSON.stringify(batch1)), batch1),
    callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linked.nodeSecret, reg.business.shopUuid, 'node-1', JSON.stringify(batch2)), batch2),
  ])

  assert.equal(res1.status, 200)
  assert.equal(res1.json.ackedEventIds.length, 2)
  assert.equal(res1.json.rejectedEvents.length, 1)
  assert.equal(res2.status, 200)
  assert.equal(res2.json.ackedEventIds.length, 3)

  // Both conflicts logged (negative_stock_detected + catalog_stale_overwrite) and algebraic ledger preserved (-5000)
  assert.equal(pool.state.syncConflicts.length, 2)
  assert.equal(pool.state.syncConflicts[0].conflict_type, 'negative_stock_detected')
  assert.equal(pool.state.products[0].sync_version, 3)
  assert.equal(pool.state.stockLevels[0].quantity_milli, -5000)

  // Payload hash mismatch replay -> rejected & conflict logged
  const tampered = {
    events: [{ eventId: 'c1-sale', entityType: 'sale', entityId: 'sale-c1', operation: 'insert', payload: { invoiceNumber: 'INV-C1', totalPaisa: 999999 } }],
  }
  const resMismatch = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linked.nodeSecret, reg.business.shopUuid, 'node-1', JSON.stringify(tampered)), tampered)
  assert.equal(resMismatch.json.rejectedEvents[0].code, 'PayloadHashMismatch')
})

test('incremental pull checkpoints, HMAC replay/signature checks, cross-tenant isolation, and status endpoint', async () => {
  const pool = createInMemorySyncPool()
  const bizA = await registerBusinessOwner(pool, { businessName: 'Shop A', fullName: 'Owner A', email: 'a@sync.pk', password: 'PasswordA#2026' })
  const bizB = await registerBusinessOwner(pool, { businessName: 'Shop B', fullName: 'Owner B', email: 'b@sync.pk', password: 'PasswordB#2026' })

  const linkA = await linkNode(pool, bizA.accessToken, bizA.business.shopUuid, 'node-a')
  const linkB = await linkNode(pool, bizB.accessToken, bizB.business.shopUuid, 'node-b')

  const pushA = {
    events: [
      { eventId: 'a-1', entityType: 'sale', entityId: 'sa-1', operation: 'insert', payload: { invoiceNumber: 'A-1', totalPaisa: 1000 } },
      { eventId: 'a-2', entityType: 'sale', entityId: 'sa-2', operation: 'insert', payload: { invoiceNumber: 'A-2', totalPaisa: 2000 } },
      { eventId: 'a-3', entityType: 'sale', entityId: 'sa-3', operation: 'insert', payload: { invoiceNumber: 'A-3', totalPaisa: 3000 } },
    ],
  }
  await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linkA.nodeSecret, bizA.business.shopUuid, 'node-a', JSON.stringify(pushA)), pushA)

  // Paginated pull with checkpoint recovery
  const pull1Body = { sinceSeq: 0, limit: 2, originFilter: 'all' }
  const pull1 = await callSync(pool, 'POST', '/api/v1/sync/pull', signedHeaders(linkA.nodeSecret, bizA.business.shopUuid, 'node-a', JSON.stringify(pull1Body)), pull1Body)
  assert.equal(pull1.json.events.length, 2)
  assert.equal(pull1.json.hasMore, true)
  assert.equal(pull1.json.nextSeq, 2)

  const pull2Body = { sinceSeq: pull1.json.nextSeq, limit: 2, originFilter: 'all' }
  const pull2 = await callSync(pool, 'POST', '/api/v1/sync/pull', signedHeaders(linkA.nodeSecret, bizA.business.shopUuid, 'node-a', JSON.stringify(pull2Body)), pull2Body)
  assert.equal(pull2.json.events.length, 1)
  assert.equal(pull2.json.hasMore, false)

  // Invalid HMAC signature rejected
  const badSigHeaders = { ...signedHeaders(linkA.nodeSecret, bizA.business.shopUuid, 'node-a', JSON.stringify(pull1Body)), 'x-vertexia-signature': '0'.repeat(64) }
  const badSig = await callSync(pool, 'POST', '/api/v1/sync/pull', badSigHeaders, pull1Body)
  assert.equal(badSig.status, 401)
  assert.equal(badSig.json.error, 'InvalidHmacSignature')

  // Replay timestamp > 5 mins old rejected
  const oldTsHeaders = signedHeaders(linkA.nodeSecret, bizA.business.shopUuid, 'node-a', JSON.stringify(pull1Body), Date.now() - 10 * 60 * 1000)
  const oldTs = await callSync(pool, 'POST', '/api/v1/sync/pull', oldTsHeaders, pull1Body)
  assert.equal(oldTs.status, 401)
  assert.equal(oldTs.json.error, 'ReplayRejected')

  // Cross-tenant: Shop B cannot pull Shop A's events, and Shop B bearer token on Shop A node fails
  const pullB = await callSync(pool, 'POST', '/api/v1/sync/pull', signedHeaders(linkB.nodeSecret, bizB.business.shopUuid, 'node-b', JSON.stringify(pull1Body)), pull1Body)
  assert.equal(pullB.json.events.length, 0)

  const crossHeaders = { ...signedHeaders(linkA.nodeSecret, bizA.business.shopUuid, 'node-a', JSON.stringify(pull1Body)), authorization: `Bearer ${bizB.accessToken}` }
  const cross = await callSync(pool, 'POST', '/api/v1/sync/pull', crossHeaders, pull1Body)
  assert.equal(cross.status, 403)
  assert.equal(cross.json.error, 'CrossTenantForbidden')

  // Status endpoint via Bearer token
  const statusRes = await callSync(pool, 'GET', '/api/v1/sync/status', { authorization: `Bearer ${bizA.accessToken}` })
  assert.equal(statusRes.status, 200)
  assert.equal(statusRes.json.latestBusinessSeq, 3)
  assert.equal(statusRes.json.counts.sales_count, 3)
})

test('full local payload compatibility: embedded stockMovements, product openingStock, expense reversals, cash shifts, suppliers, and counter states', async () => {
  const pool = createInMemorySyncPool()
  const reg = await registerBusinessOwner(pool, { businessName: 'Compat Mart', fullName: 'Compat Owner', email: 'compat@mart.pk', password: 'Password#2026' })

  const events = [
    // 1. Product with costPricePaisa + openingStockMilli = 10000
    {
      eventId: 'e-prod-1',
      entityType: 'product',
      entityId: 'p-1',
      operation: 'upsert',
      payload: { name: 'Sugar', sku: 'SUG-1', costPricePaisa: 12000, salePricePaisa: 15000, openingStockMilli: 10000, syncVersion: 1 },
    },
    // 2. Purchase adding +5000 via embedded stockMovements
    {
      eventId: 'e-pur-1',
      entityType: 'purchase',
      entityId: 'pur-1',
      operation: 'create',
      payload: {
        purchaseNumber: 'PUR-001',
        totalPaisa: 60000,
        paidPaisa: 60000,
        items: [{ productId: 'p-1', quantityMilli: 5000 }],
        stockMovements: [{ movementId: 'mv-pur-1', productId: 'p-1', quantityDeltaMilli: 5000 }],
      },
    },
    // 3. Sale with payments[], lines[], and embedded stockMovements (-3000 -> net 12000)
    {
      eventId: 'e-sale-1',
      entityType: 'sale',
      entityId: 'sale-1',
      operation: 'create',
      payload: {
        saleId: 'sale-1',
        invoiceNumber: 'INV-001',
        cashierId: 'user-1',
        payments: [{ method: 'Cash', amountPaisa: 45000 }],
        lines: [{ productId: 'p-1', quantityMilli: 3000 }],
        totalPaisa: 45000,
        stockMovements: [{ movementId: 'mv-sale-1', productId: 'p-1', quantityDeltaMilli: -3000 }],
      },
    },
    // 4. Sale return with embedded stockMovements (+1000 -> net 13000) and saleFullyReturned
    {
      eventId: 'e-sret-1',
      entityType: 'sale_return',
      entityId: 'sret-1',
      operation: 'create',
      payload: {
        returnId: 'sret-1',
        saleId: 'sale-1',
        returnNumber: 'RET-001',
        saleFullyReturned: true,
        refundMethod: 'Cash',
        totalPaisa: 15000,
        stockMovements: [{ movementId: 'mv-sret-1', productId: 'p-1', quantityDeltaMilli: 1000 }],
      },
    },
    // 5. Out-of-order expense reversal arriving BEFORE original expense
    {
      eventId: 'e-exp-rev-1',
      entityType: 'expense',
      entityId: 'exp-rev-1',
      operation: 'reverse',
      payload: { expenseNumber: 'EXP-REV-1', reversalOf: 'exp-1', amountPaisa: 5000, reason: 'Duplicate entry' },
    },
    {
      eventId: 'e-exp-1',
      entityType: 'expense',
      entityId: 'exp-1',
      operation: 'create',
      payload: { expenseNumber: 'EXP-1', category: 'Utilities', amountPaisa: 5000 },
    },
    // 6. Supplier upsert then deactivate
    {
      eventId: 'e-sup-1',
      entityType: 'supplier',
      entityId: 'sup-1',
      operation: 'upsert',
      payload: { name: 'Al-Karam Traders', phone: '03001112222', balancePaisa: 0, isActive: true },
    },
    {
      eventId: 'e-sup-2',
      entityType: 'supplier',
      entityId: 'sup-1',
      operation: 'deactivate',
      payload: {},
    },
    // 7. Cash shift open + close + cash movement
    {
      eventId: 'e-shift-open',
      entityType: 'cash_shift',
      entityId: 'shift-1',
      operation: 'open',
      payload: { cashierId: 'cashier-1', openingCashPaisa: 100000, openedAt: '2026-12-04T09:00:00Z' },
    },
    {
      eventId: 'e-shift-close',
      entityType: 'cash_shift',
      entityId: 'shift-1',
      operation: 'close',
      payload: { closedBy: 'cashier-1', actualCashPaisa: 145000, expectedCashPaisa: 145000, status: 'closed', closedAt: '2026-12-04T21:00:00Z' },
    },
    {
      eventId: 'e-cmv-1',
      entityType: 'cash_movement',
      entityId: 'cmv-1',
      operation: 'create',
      payload: { shiftId: 'shift-1', movementType: 'cash_out', amountPaisa: -2000, reason: 'Tea for staff' },
    },
    // 8. Counter pending -> active -> revoked
    {
      eventId: 'e-cnt-pending',
      entityType: 'counter',
      entityId: 'counter-2',
      operation: 'upsert',
      payload: { counterNumber: 2, name: 'Counter 2', status: 'pending' },
    },
    {
      eventId: 'e-cnt-revoke',
      entityType: 'counter',
      entityId: 'counter-2',
      operation: 'revoke',
      payload: { counterNumber: 2, name: 'Counter 2', status: 'revoked' },
    },
  ]

  const linked = await linkNode(pool, reg.accessToken, reg.business.shopUuid, 'node-compat')
  const body = { events }
  const res = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(linked.nodeSecret, reg.business.shopUuid, 'node-compat', JSON.stringify(body)), body)
  assert.equal(res.status, 200)
  assert.equal(res.json.ackedEventIds.length, events.length)

  // Verify stock ledger: 10000 + 5000 - 3000 + 1000 = 13000
  assert.equal(pool.state.products[0].purchase_price_paisa, 12000)
  assert.equal(pool.state.stockLevels[0].quantity_milli, 13000)
  assert.equal(pool.state.stockMovements.length, 4)

  // Verify sale payments[], lines[], and returned_full status
  assert.equal(pool.state.sales[0].payment_method, 'Cash')
  assert.equal(pool.state.sales[0].items.length, 1)
  assert.equal(pool.state.sales[0].status, 'returned_full')

  // Verify out-of-order expense reversal marked original reversed
  const origExp = pool.state.expenses.find(e => e.id === 'exp-1')
  assert.equal(origExp.status, 'reversed')

  // Verify supplier deactivated
  assert.equal(pool.state.suppliers[0].is_active, false)

  // Verify cash shift & cash movement
  assert.equal(pool.state.cashShifts[0].opened_by, 'cashier-1')
  assert.equal(pool.state.cashShifts[0].opening_float_paisa, 100000)
  assert.equal(pool.state.cashShifts[0].closing_cash_paisa, 145000)
  assert.equal(pool.state.cashMovements[0].note, 'Tea for staff')

  // Verify counter-2 preserved 'revoked'
  const c2 = pool.state.counters.find(c => c.id === 'counter-2')
  assert.equal(c2.status, 'revoked')
})

test('per-node security: blocks unauthorized registration, cross-business impersonation, per-node secret mixing, and revoked nodes', async () => {
  const pool = createInMemorySyncPool()
  const bizA = await registerBusinessOwner(pool, { businessName: 'Secure A', fullName: 'Owner A', email: 'seca@shop.pk', password: 'PasswordA#2026' })
  const bizB = await registerBusinessOwner(pool, { businessName: 'Secure B', fullName: 'Owner B', email: 'secb@shop.pk', password: 'PasswordB#2026' })

  // 1. Unauthorized initial registration without Owner JWT -> 401
  const noJwtRes = await callSync(pool, 'POST', '/api/v1/sync/register-node', { 'content-type': 'application/json' }, { nodeId: 'rogue-node', shopUuid: bizA.business.shopUuid })
  assert.equal(noJwtRes.status, 401)

  // 2. Non-OWNER (CASHIER) cannot link a node -> 403 Forbidden
  pool.state.memberships[0].role_code = 'CASHIER'
  const cashierLink = await callSync(pool, 'POST', '/api/v1/sync/register-node', { 'content-type': 'application/json', authorization: `Bearer ${bizA.accessToken}` }, { nodeId: 'cashier-node' })
  assert.equal(cashierLink.status, 403)
  pool.state.memberships[0].role_code = 'OWNER'

  // 3. Cross-business node impersonation: Owner A cannot link a node to Business B's shopUuid -> 403 CrossTenantForbidden
  const crossLink = await callSync(pool, 'POST', '/api/v1/sync/register-node', { 'content-type': 'application/json', authorization: `Bearer ${bizA.accessToken}` }, { nodeId: 'node-x', shopUuid: bizB.business.shopUuid })
  assert.equal(crossLink.status, 403)
  assert.equal(crossLink.json.error, 'CrossTenantForbidden')

  // 4. Per-node credential isolation: Node 1 and Node 2 get distinct secrets; cross-use fails
  const node1 = await linkNode(pool, bizA.accessToken, bizA.business.shopUuid, 'node-1')
  const node2 = await linkNode(pool, bizA.accessToken, bizA.business.shopUuid, 'node-2')
  assert.notEqual(node1.nodeSecret, node2.nodeSecret)

  const pushBody = { events: [{ eventId: 'iso-1', entityType: 'sale', entityId: 's-iso-1', operation: 'insert', payload: { invoiceNumber: 'ISO-1', totalPaisa: 100 } }] }
  const rawPush = JSON.stringify(pushBody)

  // Node 1 signing with Node 2's secret -> 401 InvalidHmacSignature
  const wrongSecret = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(node2.nodeSecret, bizA.business.shopUuid, 'node-1', rawPush), pushBody)
  assert.equal(wrongSecret.status, 401)
  assert.equal(wrongSecret.json.error, 'InvalidHmacSignature')

  // Node 1 trying to impersonate Business B's shopUuid -> 401 NodeNotRegistered
  const impersonateB = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(node1.nodeSecret, bizB.business.shopUuid, 'node-1', rawPush), pushBody)
  assert.equal(impersonateB.status, 401)
  assert.equal(impersonateB.json.error, 'NodeNotRegistered')

  // 5. Revoked node immediately rejected -> 403 NodeRevoked
  const dev1 = pool.state.devices.find(d => d.node_id === 'node-1')
  dev1.is_revoked = true
  const revokedRes = await callSync(pool, 'POST', '/api/v1/sync/push', signedHeaders(node1.nodeSecret, bizA.business.shopUuid, 'node-1', rawPush), pushBody)
  assert.equal(revokedRes.status, 403)
  assert.equal(revokedRes.json.error, 'NodeRevoked')
})
