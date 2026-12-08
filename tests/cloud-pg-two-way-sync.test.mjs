import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { VertexiaDatabase } from '../electron-dist/electron/database/database.mjs'
import { AuthRepository } from '../electron-dist/electron/database/auth.mjs'
import {
  DEFAULT_CLOUD_API_URL,
  HybridSyncEngine,
  validateCloudApiUrl,
} from '../electron-dist/electron/sync/engine.mjs'
import { getShopUuid, getSyncStateValue } from '../electron-dist/electron/sync/outbox.mjs'
import { registerBusinessOwner } from '../cloud-pg-dist/cloud-pg/auth/service.mjs'
import { handleSyncAction } from '../cloud-pg-dist/api/v1/sync/[action].js'

process.env.NODE_ENV = 'test'

function createTwoWayMockPool() {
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
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'sync.read', 'devices.manage']],
    ]),
    syncEvents: [],
    syncCheckpoints: [],
    syncConflicts: [],
    products: [],
    stockLevels: [],
    stockMovements: [],
    sales: [],
  }

  let savepoint = null
  const clone = v => JSON.parse(JSON.stringify(v))

  const execQuery = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (q.startsWith('SAVEPOINT ')) {
      savepoint = clone({
        syncEvents: state.syncEvents,
        products: state.products,
        stockLevels: state.stockLevels,
        stockMovements: state.stockMovements,
        sales: state.sales,
      })
      return { rows: [], rowCount: 0 }
    }
    if (q.startsWith('ROLLBACK TO SAVEPOINT ') && savepoint) {
      Object.assign(state, savepoint)
      return { rows: [], rowCount: 0 }
    }
    if (q.startsWith('RELEASE SAVEPOINT ')) { savepoint = null; return { rows: [], rowCount: 0 } }

    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      return { rows: [{ attempt_count: 1, reset_at: new Date(params[1]) }], rowCount: 1 }
    }
    if (q.startsWith('SELECT 1 FROM users WHERE email = $1')) return { rows: [], rowCount: 0 }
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
    if (q.startsWith('INSERT INTO businesses')) {
      const row = { id: randomUUID(), shop_uuid: params[0], name: params[1], city: params[2], phone: params[3], currency: 'PKR', timezone: 'Asia/Karachi', is_active: true }
      state.businesses.push(row)
      return { rows: [row], rowCount: 1 }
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
    if (q.startsWith('INSERT INTO counters')) return { rows: [], rowCount: 1 }
    if (q.startsWith('SELECT user_id FROM business_memberships')) return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO sync_checkpoints')) {
      const existing = state.syncCheckpoints.find(x => x.business_id === params[0] && x.node_id === params[1])
      if (!existing) state.syncCheckpoints.push({ business_id: params[0], node_id: params[1], last_pushed_seq: 0, last_pulled_seq: 0 })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT payload_hash, business_seq FROM sync_events')) {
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
    if (q.startsWith('SELECT sync_version, name, selling_price_paisa FROM products')) {
      const p = state.products.find(x => x.business_id === params[0] && x.id === params[1])
      return { rows: p ? [p] : [], rowCount: p ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO products')) {
      const existing = state.products.find(x => x.business_id === params[0] && x.id === params[1])
      if (existing) { existing.name = params[4]; existing.selling_price_paisa = params[9] }
      else state.products.push({ business_id: params[0], id: params[1], name: params[4], selling_price_paisa: params[9], sync_version: params[14] })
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
      state.sales.push({ business_id: params[0], id: params[1], invoice_number: params[2], total_paisa: params[12] })
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO cash_shifts') || q.startsWith('INSERT INTO customers') || q.startsWith('INSERT INTO audit_logs') || q.startsWith('UPDATE businesses SET name')) {
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('SELECT business_seq, event_id, origin_source, counter_id, entity_type')) {
      const [bizId, sinceSeq, limit] = params
      const rows = state.syncEvents
        .filter(e => e.business_id === bizId && e.business_seq > sinceSeq && e.origin_source === 'cloud_owner')
        .sort((a, b) => a.business_seq - b.business_seq)
        .slice(0, limit)
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unhandled two-way mock SQL: ${q}`)
  }

  return {
    state,
    query: execQuery,
    async connect() { return { query: execQuery, release() {} } },
  }
}

test('HybridSyncEngine end-to-end two-way sync with /api/v1/sync/*, offline recovery, and zero sync loops', async t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  const auth = new AuthRepository(db.connection)
  await auth.setup({
    businessName: 'TwoWay Mart',
    branchName: 'Main Counter',
    city: 'Karachi',
    ownerName: 'Owner TwoWay',
    username: 'owner.twoway',
    password: 'StrongPassword#2026',
  })

  // Create a local product while offline
  const prod = db.saveProduct('branch-main', {
    name: 'Basmati Rice 5kg',
    sku: 'RICE-5KG',
    barcode: '8901234567890',
    category: 'Grocery',
    subcategory: '',
    brand: 'Guard',
    unit: 'Pack',
    purchasePricePaisa: 120000,
    sellingPricePaisa: 150000,
    mrpPaisa: 160000,
    minimumStockMilli: 5000,
    openingStockMilli: 20000,
    status: 'active',
    imageDataUrl: null,
  })

  const pool = createTwoWayMockPool()
  const cloudOwner = await registerBusinessOwner(pool, {
    businessName: 'TwoWay Mart',
    fullName: 'Owner TwoWay',
    email: 'owner@twoway.pk',
    password: 'StrongPassword#2026',
  })
  // Align local shop_uuid with the Owner's cloud business shopUuid
  db.connection.prepare("UPDATE app_meta SET value = ? WHERE key = 'shop_uuid'").run(cloudOwner.business.shopUuid)

  let online = false

  const fetchImpl = async (url, init = {}) => {
    if (!online) throw new Error('ECONNREFUSED: offline')
    const res = new EventEmitter()
    res.statusCode = 200
    res.body = ''
    res.setHeader = () => {}
    res.end = chunk => { if (chunk) res.body += String(chunk) }
    await handleSyncAction(
      {
        method: init.method || 'POST',
        url: new URL(String(url)).pathname,
        headers: init.headers || {},
        body: init.body,
      },
      res,
      pool,
    )
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      async json() { return JSON.parse(res.body) },
      async text() { return res.body },
    }
  }

  const secretStore = {
    encrypt: plain => `safeStorage:v1:${Buffer.from(plain, 'utf8').toString('base64')}`,
    decrypt: stored => Buffer.from(stored.slice('safeStorage:v1:'.length), 'base64').toString('utf8'),
  }

  const engine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    ownerAccessToken: cloudOwner.accessToken,
    secretStore,
    apiMode: 'v1',
    fetchImpl,
  })

  // 1. Offline cycle: fails gracefully, local outbox remains pending/failed
  const offlineRes = await engine.triggerNow()
  assert.equal(offlineRes.synced, false)
  const pendingBefore = db.connection.prepare("SELECT COUNT(*) AS cnt FROM sync_outbox WHERE status <> 'acked'").get().cnt
  assert.ok(pendingBefore > 0)

  // 2. Reconnect: registers node, pushes local product to /api/v1/sync/push, acks outbox
  online = true
  // Reset next_attempt_at so immediate trigger picks up the previously failed batch
  db.connection.prepare("UPDATE sync_outbox SET next_attempt_at = '2000-01-01T00:00:00Z'").run()
  const onlineRes = await engine.triggerNow()
  assert.equal(onlineRes.synced, true, String(onlineRes.error || ''))
  assert.ok(onlineRes.pushedCount > 0)
  assert.equal(pool.state.products.length, 1)
  assert.equal(pool.state.products[0].selling_price_paisa, 150000)

  // 3. Owner edits product price remotely -> queued as cloud_owner event -> pulled & reconciled into local SQLite
  const bizId = pool.state.businesses[0].id
  const nextSeq = (pool.state.syncCounters.get(bizId) ?? 0) + 1
  pool.state.syncCounters.set(bizId, nextSeq)
  pool.state.syncEvents.push({
    business_id: bizId,
    business_seq: nextSeq,
    event_id: 'cloud-evt-price-1',
    origin_source: 'cloud_owner',
    counter_id: 'counter-1',
    entity_type: 'product',
    entity_id: prod.id,
    operation: 'upsert',
    payload: {
      id: prod.id,
      branchId: 'branch-main',
      sku: 'RICE-5KG',
      name: 'Basmati Rice 5kg',
      category: 'Grocery',
      unit: 'Pack',
      costPricePaisa: 120000,
      salePricePaisa: 165000,
      minimumStockMilli: 5000,
      isActive: true,
      syncVersion: 9,
      updatedAt: new Date().toISOString(),
    },
    occurred_at: new Date().toISOString(),
  })

  const pullRes = await engine.triggerNow()
  assert.equal(pullRes.synced, true)
  assert.equal(pullRes.pulledCount, 1)

  const updatedLocalProd = db.connection.prepare('SELECT selling_price_paisa FROM products WHERE id = ?').get(prod.id)
  assert.equal(Number(updatedLocalProd.selling_price_paisa), 165000)
  assert.equal(Number(getSyncStateValue(db.connection, 'last_pulled_seq', '0')), nextSeq)

  // Zero sync loop: no new outbox event was generated by reconcileCloudEvents!
  const unackedAfterPull = db.connection.prepare("SELECT COUNT(*) AS cnt FROM sync_outbox WHERE status <> 'acked'").get().cnt
  assert.equal(unackedAfterPull, 0)

  // Subsequent cycle pulls 0 events and verifies encrypted local secret & Owner-JWT-free sync
  const storedSecret = getSyncStateValue(db.connection, 'cloud_node_secret', '')
  assert.ok(storedSecret.startsWith('safeStorage:v1:'))
  const secondPull = await engine.triggerNow()
  assert.equal(secondPull.pulledCount, 0)

  // Re-instantiate engine without ownerAccessToken (simulating restart after Owner JWT expired) -> still syncs!
  const restartedEngine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    secretStore,
    apiMode: 'v1',
    fetchImpl,
  })
  const postRestart = await restartedEngine.triggerNow()
  assert.equal(postRestart.synced, true)

  // Re-instantiate on another machine where OS DPAPI cannot decrypt -> forces clean re-link instead of crashing
  const wrongOsEngine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    secretStore: {
      encrypt: s => s,
      decrypt: () => { throw new Error('DPAPI decrypt failed') },
    },
    apiMode: 'v1',
    fetchImpl,
  })
  assert.equal(wrongOsEngine.isConfigured(), false)
})

test('V1 node credential storage is strictly fail-closed when secretStore is unavailable, fails, or encounters plaintext', async t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  const auth = new AuthRepository(db.connection)
  await auth.setup({
    businessName: 'FailClosed Mart',
    branchName: 'Main Counter',
    city: 'Karachi',
    ownerName: 'FailClosed Owner',
    username: 'owner.failclosed',
    password: 'StrongPassword#2026',
  })

  // 1. V1 registration fails when secretStore is unavailable (no remote register-node call made)
  let remoteCalled = false
  const noStoreEngine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    ownerAccessToken: 'owner-jwt-placeholder',
    apiMode: 'v1',
    fetchImpl: async () => {
      remoteCalled = true
      throw new Error('Should not be called without secretStore')
    },
  })
  assert.equal(noStoreEngine.isConfigured(), false)
  const noStoreRes = await noStoreEngine.triggerNow()
  assert.equal(noStoreRes.synced, false)
  assert.equal(remoteCalled, false)
  assert.equal(getSyncStateValue(db.connection, 'cloud_node_secret', ''), '')

  // 2. Encryption failure does not mark the node registered or persist plaintext
  const failingEncryptEngine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    ownerAccessToken: 'owner-jwt-placeholder',
    secretStore: {
      encrypt: () => { throw new Error('DPAPI encrypt failed') },
      decrypt: () => { throw new Error('DPAPI decrypt failed') },
    },
    apiMode: 'v1',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { nodeSecret: 'plaintext-secret-must-never-persist' } },
      async text() { return '' },
    }),
  })
  const failRes = await failingEncryptEngine.triggerNow()
  assert.equal(failRes.synced, false)
  assert.equal(failingEncryptEngine.status().registered, false)
  assert.equal(getSyncStateValue(db.connection, 'cloud_node_secret', ''), '')

  // 3. Existing plaintext cloud_node_secret in SQLite is rejected and deleted on initialization
  db.connection.prepare(
    "INSERT INTO sync_state(key, value, updated_at) VALUES ('cloud_node_secret', 'legacy-plaintext-secret', datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run()
  const plaintextCheckEngine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    secretStore: {
      encrypt: p => `safeStorage:v1:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: s => Buffer.from(s.slice('safeStorage:v1:'.length), 'base64').toString('utf8'),
    },
    apiMode: 'v1',
  })
  assert.equal(plaintextCheckEngine.isConfigured(), false)
  assert.equal(plaintextCheckEngine.status().registered, false)
  assert.equal(getSyncStateValue(db.connection, 'cloud_node_secret', ''), '')
})

test('Priority 1: Cloud URL defaults, HTTPS validation, persistence, and Owner cloud linking', async t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  const auth = new AuthRepository(db.connection)
  await auth.setup({
    businessName: 'Cloud Link Mart',
    branchName: 'Main Counter',
    city: 'Lahore',
    ownerName: 'Link Owner',
    username: 'owner.link',
    password: 'StrongPassword#2026',
  })

  // 1. Default cloud URL and validation rules
  assert.equal(DEFAULT_CLOUD_API_URL, 'https://vertexia-retail-pos-cloud.vercel.app')
  assert.equal(validateCloudApiUrl('https://vertexia-retail-pos-cloud.vercel.app/'), 'https://vertexia-retail-pos-cloud.vercel.app')
  assert.equal(validateCloudApiUrl('http://localhost:3000/'), 'http://localhost:3000')
  assert.equal(validateCloudApiUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000')
  assert.equal(validateCloudApiUrl('http://[::1]:3000/'), 'http://[::1]:3000')
  assert.throws(() => validateCloudApiUrl('http://example.com'), /HTTPS/i)
  assert.throws(() => validateCloudApiUrl('http://[::1].evil.com'), /HTTPS/i)
  assert.throws(() => validateCloudApiUrl('not-a-url'), /valid Cloud API URL/i)

  const secretStore = {
    encrypt: p => `safeStorage:v1:${Buffer.from(p, 'utf8').toString('base64')}`,
    decrypt: s => Buffer.from(s.slice('safeStorage:v1:'.length), 'base64').toString('utf8'),
  }

  const defaultEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
  })
  assert.equal(defaultEngine.status().cloudUrl, DEFAULT_CLOUD_API_URL)
  assert.equal(defaultEngine.status().linked, false)

  // 2. Persistent cloud_url setting
  defaultEngine.setCloudUrl('https://custom-cloud.vertexia.test/')
  assert.equal(getSyncStateValue(db.connection, 'cloud_url', ''), 'https://custom-cloud.vertexia.test')
  const reloadedEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
  })
  assert.equal(reloadedEngine.status().cloudUrl, 'https://custom-cloud.vertexia.test')

  // 3. Auth failure rejects cleanly
  const authFailEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async json() { return { error: 'Invalid credentials' } },
      async text() { return 'Invalid credentials' },
    }),
  })
  await assert.rejects(
    () => authFailEngine.linkWithOwnerCredentials({ email: 'owner@shop.test', password: 'wrong' }),
    /Cloud authentication failed/i,
  )
  assert.equal(authFailEngine.status().linked, false)

  const localShopUuid = getShopUuid(db.connection)

  // 4. Non-OWNER role is rejected before node registration
  let registerCalledForNonOwner = false
  const nonOwnerEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
    fetchImpl: async url => {
      if (String(url).endsWith('/api/v1/auth/login')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              accessToken: 'cashier-jwt',
              business: { id: 'biz-1', shopUuid: localShopUuid },
              membership: { role: 'CASHIER', permissions: ['pos.sell'] },
            }
          },
          async text() { return '' },
        }
      }
      registerCalledForNonOwner = true
      throw new Error('Should not register node for non-OWNER')
    },
  })
  await assert.rejects(
    () => nonOwnerEngine.linkWithOwnerCredentials({ email: 'cashier@shop.test', password: 'secret' }),
    /Owner/i,
  )
  assert.equal(registerCalledForNonOwner, false)

  // 4b. Mismatched cloud business.shopUuid is rejected before node registration
  let registerCalledForWrongShop = false
  const wrongShopEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
    fetchImpl: async url => {
      if (String(url).endsWith('/api/v1/auth/login')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              accessToken: 'other-owner-jwt',
              business: { id: 'biz-other', shopUuid: 'other-shop-uuid-999' },
              membership: { role: 'OWNER', permissions: ['devices.manage'] },
            }
          },
          async text() { return '' },
        }
      }
      registerCalledForWrongShop = true
      throw new Error('Should not register node for mismatched business')
    },
  })
  await assert.rejects(
    () => wrongShopEngine.linkWithOwnerCredentials({ email: 'other@shop.test', password: 'secret' }),
    /does not match this shop PC/i,
  )
  assert.equal(registerCalledForWrongShop, false)

  // 5. Missing DPAPI secretStore fails closed
  const noSecretStoreEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { accessToken: 'owner-jwt', user: { role: 'OWNER' } } },
      async text() { return '' },
    }),
  })
  await assert.rejects(
    () => noSecretStoreEngine.linkWithOwnerCredentials({ email: 'owner@shop.test', password: 'secret' }),
    /secure/i,
  )

  // 6. Registration failure fails cleanly and does not mark linked
  const regFailEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
    fetchImpl: async url => {
      if (String(url).endsWith('/api/v1/auth/login')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              accessToken: 'owner-jwt',
              business: { id: 'biz-1', shopUuid: localShopUuid },
              membership: { role: 'OWNER', permissions: ['devices.manage'] },
            }
          },
          async text() { return '' },
        }
      }
      return {
        ok: false,
        status: 403,
        async json() { return { error: 'Node registration denied' } },
        async text() { return 'Node registration denied' },
      }
    },
  })
  await assert.rejects(
    () => regFailEngine.linkWithOwnerCredentials({ email: 'owner@shop.test', password: 'secret' }),
    /register|denied|403/i,
  )
  assert.equal(regFailEngine.status().linked, false)
  assert.equal(getSyncStateValue(db.connection, 'cloud_node_secret', ''), '')

  // 7. Successful Owner cloud linking persists encrypted node secret and clears owner token
  const seenUrls = []
  const successEngine = new HybridSyncEngine({
    db: db.connection,
    apiMode: 'v1',
    secretStore,
    fetchImpl: async (url, init) => {
      const sUrl = String(url)
      seenUrls.push(sUrl)
      if (sUrl.endsWith('/api/v1/auth/login')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              accessToken: 'ephemeral-owner-jwt',
              business: { id: 'biz-1', shopUuid: localShopUuid },
              membership: { role: 'OWNER', permissions: ['devices.manage'] },
            }
          },
          async text() { return '' },
        }
      }
      if (sUrl.endsWith('/api/v1/sync/register-node')) {
        assert.equal(init?.headers?.Authorization || init?.headers?.authorization, 'Bearer ephemeral-owner-jwt')
        return {
          ok: true,
          status: 200,
          async json() { return { nodeId: 'node-1', nodeSecret: 'node-secret-abc-123' } },
          async text() { return '' },
        }
      }
      if (sUrl.endsWith('/api/v1/sync/push')) {
        return {
          ok: true,
          status: 200,
          async json() { return { ackedEventIds: [], rejected: [] } },
          async text() { return '' },
        }
      }
      if (sUrl.includes('/api/v1/sync/pull')) {
        return {
          ok: true,
          status: 200,
          async json() { return { cursor: 0, hasMore: false, events: [] } },
          async text() { return '' },
        }
      }
      throw new Error(`Unexpected URL: ${sUrl}`)
    },
  })

  const linkRes = await successEngine.linkWithOwnerCredentials({
    email: 'owner@shop.test',
    password: 'StrongPassword#2026',
    cloudUrl: 'https://vertexia-retail-pos-cloud.vercel.app',
  })
  assert.equal(linkRes.ok, true)
  assert.equal(linkRes.cloudUrl, 'https://vertexia-retail-pos-cloud.vercel.app')
  assert.equal(successEngine.status().linked, true)
  assert.equal(successEngine.status().cloudUrl, 'https://vertexia-retail-pos-cloud.vercel.app')
  const storedSecret = getSyncStateValue(db.connection, 'cloud_node_secret', '')
  assert.ok(storedSecret.startsWith('safeStorage:v1:'))
  assert.ok(!storedSecret.includes('node-secret-abc-123'))
  assert.ok(seenUrls.some(u => u.startsWith('https://vertexia-retail-pos-cloud.vercel.app/api/v1/auth/login')))
  assert.ok(seenUrls.some(u => u.startsWith('https://vertexia-retail-pos-cloud.vercel.app/api/v1/sync/register-node')))
})

test('HybridSyncEngine.syncOwnerCredentials updates digest only on confirmation and retries idempotently', async t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  const auth = new AuthRepository(db.connection)
  await auth.setup({
    businessName: 'Digest Mart',
    branchName: 'Main Counter',
    city: 'Karachi',
    ownerName: 'Digest Owner',
    username: 'digest.owner',
    password: 'StrongPassword#2026',
  })

  const secretStore = {
    encrypt: s => `safeStorage:v1:${Buffer.from(s, 'utf8').toString('base64')}`,
    decrypt: s => Buffer.from(s.slice('safeStorage:v1:'.length), 'base64').toString('utf8'),
  }
  const setSecret = secretStore.encrypt('hmac-node-secret-for-owner-sync-test')
  db.connection
    .prepare("INSERT OR REPLACE INTO sync_state (key, value, updated_at) VALUES ('cloud_node_secret', ?, ?)")
    .run(setSecret, new Date().toISOString())

  let attempt = 0
  const engine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    secretStore,
    apiMode: 'v1',
    fetchImpl: async url => {
      if (String(url).endsWith('/api/v1/sync/sync-owner')) {
        attempt += 1
        if (attempt === 1) {
          return { ok: false, status: 500, async json() { return {} }, async text() { return 'fail' } }
        }
        return { ok: true, status: 200, async json() { return { ok: true, updated: true, securityVersion: 2 } }, async text() { return '' } }
      }
      throw new Error(`Unexpected URL: ${String(url)}`)
    },
  })

  // 1. Transient failure must NOT save owner_cred_digest
  await assert.rejects(() => engine.syncOwnerCredentials(), /HTTP 500/)
  assert.equal(getSyncStateValue(db.connection, 'owner_cred_digest', ''), '')

  // 2. Retry succeeds and persists owner_cred_digest
  const second = await engine.syncOwnerCredentials()
  assert.equal(second.ok, true)
  assert.equal(second.updated, true)
  const savedDigest = getSyncStateValue(db.connection, 'owner_cred_digest', '')
  assert.ok(savedDigest.length === 64)

  // 3. Subsequent call skips network when digest unchanged
  const third = await engine.syncOwnerCredentials()
  assert.equal(third.ok, true)
  assert.equal(third.skipped, true)
  assert.equal(attempt, 2)

  // 4. Owner password change changes digest and triggers sync again
  await auth.changePassword('StrongPassword#2026', 'NewStrongPass#2027')
  const fourth = await engine.syncOwnerCredentials()
  assert.equal(fourth.ok, true)
  assert.equal(fourth.updated, true)
  assert.equal(attempt, 3)
  assert.notEqual(getSyncStateValue(db.connection, 'owner_cred_digest', ''), savedDigest)
})

test('HybridSyncEngine.syncLicenseIdentity tracks signed receipt digest and updates when receipt rotates', async t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  const auth = new AuthRepository(db.connection)
  await auth.setup({
    businessName: 'License Digest Mart',
    branchName: 'Main Counter',
    city: 'Karachi',
    ownerName: 'License Owner',
    username: 'lic.owner',
    password: 'StrongPassword#2026',
  })

  const secretStore = {
    encrypt: s => `safeStorage:v1:${Buffer.from(s, 'utf8').toString('base64')}`,
    decrypt: s => Buffer.from(s.slice('safeStorage:v1:'.length), 'base64').toString('utf8'),
  }
  db.connection
    .prepare("INSERT OR REPLACE INTO sync_state (key, value, updated_at) VALUES ('cloud_node_secret', ?, ?)")
    .run(secretStore.encrypt('hmac-node-secret-for-license-sync-test'), new Date().toISOString())

  let calls = 0
  let failNext = true
  let currentReceipt = 'signed.receipt.old.v1'
  const seenReceipts = []
  const engine = new HybridSyncEngine({
    db: db.connection,
    cloudUrl: 'https://cloud.vertexia.test',
    secretStore,
    apiMode: 'v1',
    getLicenseReceipt: () => currentReceipt,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/api/v1/sync/provision-users')) {
        calls += 1
        if (failNext) {
          return { ok: false, status: 500, async json() { return {} }, async text() { return 'fail' } }
        }
        const parsed = JSON.parse(String(init?.body || '{}'))
        seenReceipts.push(parsed.licenseReceipt)
        return { ok: true, status: 200, async json() { return { ok: true, provisionedCount: 0, conflicts: [] } }, async text() { return '' } }
      }
      throw new Error(`Unexpected URL: ${String(url)}`)
    },
  })

  // 1. Failed sync must NOT save license_business_id_digest
  await assert.rejects(() => engine.syncLicenseIdentity(), /HTTP 500/)
  assert.equal(getSyncStateValue(db.connection, 'license_business_id_digest', ''), '')

  // 2. Retry succeeds and stores digest
  failNext = false
  await engine.syncLicenseIdentity()
  const digest1 = getSyncStateValue(db.connection, 'license_business_id_digest', '')
  assert.equal(digest1.length, 64)
  assert.deepEqual(seenReceipts, ['signed.receipt.old.v1'])

  // 3. Same receipt skips network
  await engine.syncLicenseIdentity()
  assert.equal(calls, 2)

  // 4. Rotated receipt triggers sync and updates digest
  currentReceipt = 'signed.receipt.new.v2'
  await engine.syncLicenseIdentity()
  assert.equal(calls, 3)
  assert.deepEqual(seenReceipts, ['signed.receipt.old.v1', 'signed.receipt.new.v2'])
  assert.notEqual(getSyncStateValue(db.connection, 'license_business_id_digest', ''), digest1)
})
