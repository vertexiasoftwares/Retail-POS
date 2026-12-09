import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { MongoClient } from 'mongodb'
import {
  ensureRegistryIndexes,
  resolveBusinessDbName,
  getBusinessDb,
} from '../cloud-mongo-dist/cloud-mongo/db/client.mjs'
import {
  registerBusinessOwner,
  loginWithEmailPassword,
  authenticateAccessToken,
  AuthError,
} from '../cloud-mongo-dist/cloud-mongo/auth/service.mjs'
import {
  upsertRemoteProduct,
  listRemoteProducts,
  createRemoteSale,
  listRemoteSales,
  upsertRemoteCustomer,
  listRemoteCustomers,
} from '../cloud-mongo-dist/cloud-mongo/pos/service.mjs'
import {
  pushSyncBatch,
  pullSyncEvents,
} from '../cloud-mongo-dist/cloud-mongo/sync/service.mjs'
import { VertexiaDatabase } from '../electron-dist/electron/database/database.mjs'
import { AuthRepository } from '../electron-dist/electron/database/auth.mjs'

process.env.CLOUD_JWT_SECRET ||= 'test-only-cloud-jwt-secret-minimum-32-chars-2026'
process.env.CLOUD_NODE_MASTER_KEY ||= 'test-only-node-master-key-minimum-32-chars-2026'

function loadMongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI
  if (fs.existsSync('.env')) {
    const match = fs.readFileSync('.env', 'utf8').match(/^MONGODB_URI=(.+)$/m)
    if (match?.[1]) return match[1].trim()
  }
  return ''
}

test('two newly registered businesses get separate MongoDB databases and cannot read each other’s products, sales, customers, or sync events', async (t) => {
  const uri = loadMongoUri()
  if (!uri) {
    t.skip('MONGODB_URI not configured')
    return
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 })
  await client.connect()
  const testRegistryName = `vtx_test_reg_${crypto.randomBytes(4).toString('hex')}`
  const registryDb = client.db(testRegistryName)
  await ensureRegistryIndexes(registryDb, testRegistryName)
  const ctx = { client, registryDb, registryDbName: testRegistryName }

  const provisionedDbs = []
  t.after(async () => {
    for (const dbName of provisionedDbs) {
      await client.db(dbName).dropDatabase().catch(() => {})
    }
    await registryDb.dropDatabase().catch(() => {})
    await client.close().catch(() => {})
  })

  // 1 & 2. Register Business A and Business B -> unique IDs & separate MongoDB databases.
  const regA = await registerBusinessOwner(ctx, {
    businessName: 'Alpha Mart',
    fullName: 'Owner Alpha',
    email: `alpha-${Date.now()}@example.test`,
    password: 'StrongPasswordA1!',
    city: 'Karachi',
    ipAddress: '127.0.0.1',
  })
  const dbNameA = resolveBusinessDbName(regA.business.id)
  provisionedDbs.push(dbNameA)

  const regB = await registerBusinessOwner(ctx, {
    businessName: 'Beta Mart',
    fullName: 'Owner Beta',
    email: `beta-${Date.now()}@example.test`,
    password: 'StrongPasswordB1!',
    city: 'Lahore',
    ipAddress: '127.0.0.1',
  })
  const dbNameB = resolveBusinessDbName(regB.business.id)
  provisionedDbs.push(dbNameB)

  assert.notEqual(regA.business.id, regB.business.id)
  assert.notEqual(regA.business.shopUuid, regB.business.shopUuid)
  assert.notEqual(dbNameA, dbNameB)
  assert.ok(dbNameA.startsWith('vtx_biz_'))
  assert.ok(dbNameB.startsWith('vtx_biz_'))

  const principalA = await authenticateAccessToken(ctx, regA.accessToken)
  const principalB = await authenticateAccessToken(ctx, regB.accessToken)

  // Verify Business B starts completely empty.
  assert.equal((await listRemoteProducts(ctx, principalB.businessId)).products.length, 0)
  assert.equal((await listRemoteSales(ctx, principalB.businessId)).sales.length, 0)
  assert.equal((await listRemoteCustomers(ctx, principalB.businessId)).customers.length, 0)

  // 3, 4, 5. Business A creates product, customer, and sale -> invisible to Business B.
  const prodA = await upsertRemoteProduct(ctx, principalA, {
    id: 'prod-alpha-1',
    sku: 'ALPHA-001',
    name: 'Alpha Secret Cola',
    purchasePricePaisa: 10000,
    sellingPricePaisa: 15000,
    stockMilli: 10000,
  })
  await upsertRemoteCustomer(ctx, principalA, { id: 'cust-alpha-1', name: 'Alpha Customer', phone: '03001112233' })
  await createRemoteSale(ctx, principalA, {
    id: 'sale-alpha-1',
    items: [{ productId: prodA.product.id, productName: 'Alpha Secret Cola', quantityMilli: 2000, unitPricePaisa: 15000, unitCostPaisa: 10000 }],
  })

  assert.equal((await listRemoteProducts(ctx, principalA.businessId)).products.length, 1)
  assert.equal((await listRemoteSales(ctx, principalA.businessId)).sales.length, 1)
  assert.equal((await listRemoteCustomers(ctx, principalA.businessId)).customers.length, 1)

  // Business B must still see ZERO products, sales, and customers!
  assert.equal((await listRemoteProducts(ctx, principalB.businessId)).products.length, 0)
  assert.equal((await listRemoteSales(ctx, principalB.businessId)).sales.length, 0)
  assert.equal((await listRemoteCustomers(ctx, principalB.businessId)).customers.length, 0)

  // 6 & 7. Login on Second PC resolves the SAME business database and does not create a new DB.
  const loginA2 = await loginWithEmailPassword(ctx, {
    email: regA.user.email,
    password: 'StrongPasswordA1!',
    deviceName: 'Second PC',
    ipAddress: '127.0.0.2',
  })
  assert.equal(loginA2.business.id, regA.business.id)
  assert.equal((await getBusinessDb(ctx, loginA2.business.id)).dbName, dbNameA)
  assert.equal((await listRemoteProducts(ctx, loginA2.business.id)).products.length, 1)

  // 9. Cloud sync push/pull is strictly isolated per business database.
  const nodeCtxB = { nodeId: 'node-b', businessId: regB.business.id, shopUuid: regB.business.shopUuid, dbName: dbNameB }
  await pushSyncBatch(ctx, nodeCtxB, [
    {
      eventId: 'ev-beta-1',
      entityType: 'product',
      entityId: 'prod-beta-1',
      operation: 'upsert',
      payload: { id: 'prod-beta-1', sku: 'BETA-001', name: 'Beta Tea', sellingPricePaisa: 5000, stockMilli: 5000 },
    },
  ])
  const pullA = await pullSyncEvents(ctx, { nodeId: 'node-a', businessId: regA.business.id, shopUuid: regA.business.shopUuid, dbName: dbNameA }, { afterSeq: 0 })
  assert.equal(pullA.events.some(e => e.entityId === 'prod-beta-1'), false)
  assert.equal((await listRemoteProducts(ctx, principalA.businessId)).products.some(p => p.id === 'prod-beta-1'), false)
})

test('local SQLite auth.setup rotates shop_uuid and clears old products, sales, and sync_outbox for new business', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vtx-sqlite-reset-'))
  t.after(async () => { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}) })

  const dbPath = path.join(dir, 'vertexia.db')
  const database = new VertexiaDatabase(dbPath, () => new Date(), { seedDemoData: true })
  const auth = new AuthRepository(database.connection)

  // Old database has demo products (Coca Cola 1.5L, etc.) and sales!
  const oldProducts = database.connection.prepare('SELECT COUNT(*) AS cnt FROM products').get()
  assert.ok(Number(oldProducts.cnt) > 0)
  const oldShopUuid = database.connection.prepare("SELECT value FROM app_meta WHERE key='shop_uuid'").get().value

  // Registering a brand-new business rotates shop_uuid and clears all old products/sales/outbox!
  await auth.setup({
    businessName: 'Fresh Clean Store',
    branchName: 'Main Branch',
    city: 'Karachi',
    ownerName: 'Fresh Owner',
    username: 'freshowner',
    password: 'FreshPassword123!',
    force: true,
  })

  const newShopUuid = database.connection.prepare("SELECT value FROM app_meta WHERE key='shop_uuid'").get().value
  assert.notEqual(newShopUuid, oldShopUuid)
  assert.equal(Number(database.connection.prepare('SELECT COUNT(*) AS cnt FROM products').get().cnt), 0)
  assert.equal(Number(database.connection.prepare('SELECT COUNT(*) AS cnt FROM sales').get().cnt), 0)
  assert.equal(Number(database.connection.prepare('SELECT COUNT(*) AS cnt FROM suppliers').get().cnt), 0)
  const outboxTypes = database.connection.prepare('SELECT entity_type FROM sync_outbox').all().map(r => r.entity_type).sort()
  assert.deepEqual(outboxTypes, ['business_profile', 'user'])
})
