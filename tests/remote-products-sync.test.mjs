import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { MongoClient } from 'mongodb'
import { ensureRegistryIndexes, resolveBusinessDbName } from '../cloud-mongo-dist/cloud-mongo/db/client.mjs'
import { registerBusinessOwner, authenticateAccessToken } from '../cloud-mongo-dist/cloud-mongo/auth/service.mjs'
import { verifyNodeHmacRequest } from '../cloud-mongo-dist/cloud-mongo/sync/hmac.mjs'
import { encryptNodeSecret, generatePerNodeSecret } from '../cloud-mongo-dist/cloud-mongo/sync/node-crypto.mjs'
import { pushSyncBatch } from '../cloud-mongo-dist/cloud-mongo/sync/service.mjs'
import { listRemoteProducts } from '../cloud-mongo-dist/cloud-mongo/pos/service.mjs'
import { CloudRemoteSessionManager } from '../electron-dist/electron/sync/remote-pos-adapter.mjs'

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

test('Main PC HMAC product push reaches dedicated MongoDB database, deduplicates retries, and RemotePosAdapter maps categories & brands cleanly', async (t) => {
  const uri = loadMongoUri()
  if (!uri) {
    t.skip('MONGODB_URI not configured')
    return
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 })
  await client.connect()
  const testRegistryName = `vtx_test_sync_${crypto.randomBytes(4).toString('hex')}`
  const registryDb = client.db(testRegistryName)
  await ensureRegistryIndexes(registryDb, testRegistryName)
  const ctx = { client, registryDb, registryDbName: testRegistryName }

  const provisionedDbs = []
  t.after(async () => {
    for (const dbName of provisionedDbs) await client.db(dbName).dropDatabase().catch(() => {})
    await registryDb.dropDatabase().catch(() => {})
    await client.close().catch(() => {})
  })

  const reg = await registerBusinessOwner(ctx, {
    businessName: 'Sync Shop',
    fullName: 'Owner',
    email: `sync-${Date.now()}@example.test`,
    password: 'StrongPassword1!',
    ipAddress: '127.0.0.1',
  })
  provisionedDbs.push(resolveBusinessDbName(reg.business.id))

  const nodeId = 'node-main-pc-test'
  const nodeSecret = generatePerNodeSecret()
  await registryDb.collection('sync_nodes').insertOne({
    nodeId,
    businessId: reg.business.id,
    shopUuid: reg.business.shopUuid,
    nodeSecretEncrypted: encryptNodeSecret(nodeSecret),
    isRevoked: false,
    createdAt: new Date().toISOString(),
  })

  const productEvent = {
    eventId: 'ev-prod-1',
    entityType: 'product',
    entityId: 'prod-1',
    operation: 'upsert',
    payload: {
      id: 'prod-1',
      sku: 'SKU-100',
      barcode: '1234567890',
      name: 'Verified Mango Juice',
      category: 'Beverages',
      brand: 'Vertexia',
      unit: 'Bottle',
      purchasePricePaisa: 12000,
      sellingPricePaisa: 15000,
      minimumStockMilli: 5000,
      stockMilli: 24000,
      isActive: true,
    },
  }
  const rawBody = JSON.stringify({ events: [productEvent] })
  const ts = String(Date.now())
  const sig = crypto.createHmac('sha256', nodeSecret).update(`${reg.business.shopUuid}|${ts}|${rawBody}`).digest('hex')

  const nodeCtx = await verifyNodeHmacRequest(ctx, {
    'x-vertexia-shop-uuid': reg.business.shopUuid,
    'x-vertexia-node-id': nodeId,
    'x-vertexia-timestamp': ts,
    'x-vertexia-signature': sig,
  }, rawBody)
  assert.equal(nodeCtx.businessId, reg.business.id)

  const push1 = await pushSyncBatch(ctx, nodeCtx, [productEvent])
  assert.deepEqual(push1.ackedEventIds, ['ev-prod-1'])
  const pushDup = await pushSyncBatch(ctx, nodeCtx, [productEvent])
  assert.deepEqual(pushDup.duplicateEventIds, ['ev-prod-1'])

  const principal = await authenticateAccessToken(ctx, reg.accessToken)
  const listed = await listRemoteProducts(ctx, principal.businessId)
  assert.equal(listed.products.length, 1)
  assert.equal(listed.products[0].name, 'Verified Mango Juice')
  assert.equal(listed.products[0].selling_price_paisa, 15000)
  assert.equal(listed.products[0].quantity_milli, 24000)

  // Verify RemotePosAdapter products:list returns categories, brands, and mapped products without throwing.
  const adapter = new CloudRemoteSessionManager({
    cloudUrl: 'https://cloud.example.test',
    fetchImpl: async (url) => {
      if (String(url).includes('/api/v1/pos/products')) {
        return new Response(JSON.stringify(listed), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    },
  })
  adapter.state = {
    cloudUrl: 'https://cloud.example.test',
    accessToken: reg.accessToken,
    refreshToken: '',
    shopUuid: reg.business.shopUuid,
    businessId: reg.business.id,
    licenseBusinessId: null,
    session: {
      userId: principal.userId,
      name: 'Owner',
      username: 'owner',
      role: 'Owner',
      businessId: reg.business.id,
      businessName: 'Sync Shop',
      branches: [{ id: 'branch-main', name: 'Main Branch', code: 'MAIN', city: 'Karachi' }],
      branchId: 'branch-main',
      permissions: ['products.read'],
      mustChangePassword: false,
    },
  }

  const catalog = await adapter.handleChannel('products:list', [{ branchId: 'branch-main', page: 1, pageSize: 12 }])
  assert.equal(catalog.products.length, 1)
  assert.equal(catalog.products[0].sellingPricePaisa, 15000)
  assert.equal(catalog.products[0].stockMilli, 24000)
  assert.deepEqual(catalog.categories, ['Beverages'])
  assert.deepEqual(catalog.brands, ['Vertexia'])
})
