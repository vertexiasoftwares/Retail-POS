import { createHash } from 'node:crypto'
import { MongoClient, type Db } from 'mongodb'
import { AuthError } from '../auth/errors.mjs'

export interface BusinessRegistryRecord {
  id: string
  shopUuid: string
  shopCode: string | null
  licenseBusinessId: string | null
  dbName: string
  name: string
  city: string
  phone: string
  currency: string
  timezone: string
  allowNegativeStock: boolean
  createdAt: string
  updatedAt: string
}

export interface MongoCloudContext {
  client: MongoClient
  registryDb: Db
  registryDbName: string
}

declare global {
  var __vertexiaMongoPromise: Promise<MongoClient> | undefined
  var __vertexiaRegistryReady: Set<string> | undefined
}

const BUSINESS_DB_PREFIX = 'vtx_biz_'

export function resolveBusinessDbName(businessId: string): string {
  const clean = String(businessId || '').trim()
  if (!clean) {
    throw new AuthError(400, 'InvalidBusinessId', 'Business ID is required to resolve database.')
  }
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 24)
  return `${BUSINESS_DB_PREFIX}${digest}`
}

export function isValidBusinessDbName(dbName: string): boolean {
  return /^vtx_biz_[a-f0-9]{24}$/.test(String(dbName || ''))
}

export function getMongoUri(): string {
  const uri = String(process.env.MONGODB_URI || process.env.VERTEXIA_MONGO_URI || '').trim()
  if (!uri) {
    throw new Error('MONGODB_URI is not configured.')
  }
  return uri
}

export function getRegistryDbName(): string {
  return String(process.env.MONGODB_DB_NAME || 'vertexia_retail_registry').trim() || 'vertexia_retail_registry'
}

export async function getMongoClient(): Promise<MongoClient> {
  if (!globalThis.__vertexiaMongoPromise) {
    const client = new MongoClient(getMongoUri(), {
      maxPoolSize: Number(process.env.MONGODB_MAX_POOL_SIZE || 10) || 10,
      serverSelectionTimeoutMS: 8000,
    })
    globalThis.__vertexiaMongoPromise = client.connect().catch(err => {
      globalThis.__vertexiaMongoPromise = undefined
      throw err
    })
  }
  return globalThis.__vertexiaMongoPromise
}

export async function getMongoContext(override?: MongoCloudContext): Promise<MongoCloudContext> {
  if (override) return override
  const client = await getMongoClient()
  const registryDbName = getRegistryDbName()
  const registryDb = client.db(registryDbName)
  await ensureRegistryIndexes(registryDb, registryDbName)
  return { client, registryDb, registryDbName }
}

export async function ensureRegistryIndexes(registryDb: Db, registryKey = registryDb.databaseName): Promise<void> {
  globalThis.__vertexiaRegistryReady ??= new Set()
  if (globalThis.__vertexiaRegistryReady.has(registryKey)) return
  await Promise.all([
    registryDb.collection('businesses').createIndex({ id: 1 }, { unique: true }),
    registryDb.collection('businesses').createIndex({ shopUuid: 1 }, { unique: true }),
    registryDb.collection('businesses').createIndex({ dbName: 1 }, { unique: true }),
    registryDb.collection('businesses').createIndex({ licenseBusinessId: 1 }, { sparse: true }),
    registryDb.collection('users').createIndex({ id: 1 }, { unique: true }),
    registryDb.collection('users').createIndex({ email: 1 }, { unique: true, sparse: true }),
    registryDb.collection('business_memberships').createIndex({ businessId: 1, userId: 1 }, { unique: true }),
    registryDb.collection('business_memberships').createIndex({ businessId: 1, username: 1 }, { unique: true, sparse: true }),
    registryDb.collection('business_memberships').createIndex({ username: 1 }),
    registryDb.collection('devices').createIndex({ id: 1 }, { unique: true }),
    registryDb.collection('devices').createIndex({ businessId: 1, nodeId: 1 }, { sparse: true }),
    registryDb.collection('sessions').createIndex({ id: 1 }, { unique: true }),
    registryDb.collection('sessions').createIndex({ refreshTokenHash: 1 }, { unique: true }),
    registryDb.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    registryDb.collection('sync_nodes').createIndex({ nodeId: 1 }, { unique: true }),
    registryDb.collection('sync_nodes').createIndex({ businessId: 1, shopUuid: 1 }),
    registryDb.collection('rate_limits').createIndex({ key: 1 }, { unique: true }),
    registryDb.collection('rate_limits').createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 }),
    registryDb.collection('revoked_licenses').createIndex({ licenseId: 1 }, { unique: true }),
    registryDb.collection('consumed_bootstrap_tokens').createIndex({ jti: 1 }, { unique: true }),
    registryDb.collection('bootstrap_challenges').createIndex({ id: 1 }, { unique: true }),
    registryDb.collection('password_resets').createIndex({ tokenHash: 1 }, { unique: true }),
    registryDb.collection('audit_logs').createIndex({ businessId: 1, createdAt: -1 }),
  ])
  globalThis.__vertexiaRegistryReady.add(registryKey)
}

export async function provisionBusinessDatabase(
  client: MongoClient,
  businessId: string,
  explicitDbName?: string,
): Promise<{ db: Db; dbName: string }> {
  const dbName = explicitDbName || resolveBusinessDbName(businessId)
  if (!isValidBusinessDbName(dbName)) {
    throw new AuthError(500, 'InvalidTenantDatabase', 'Refusing to provision invalid tenant database name.')
  }
  const db = client.db(dbName)
  const nowIso = new Date().toISOString()

  await Promise.all([
    db.collection('counters').createIndex({ id: 1 }, { unique: true }),
    db.collection('products').createIndex({ id: 1 }, { unique: true }),
    db.collection('products').createIndex({ isDeleted: 1, name: 1 }),
    db.collection('stock_levels').createIndex({ productId: 1 }, { unique: true }),
    db.collection('stock_movements').createIndex({ id: 1 }, { unique: true }),
    db.collection('stock_movements').createIndex({ productId: 1, occurredAt: -1 }),
    db.collection('customers').createIndex({ id: 1 }, { unique: true }),
    db.collection('customers').createIndex({ isDeleted: 1, name: 1 }),
    db.collection('customer_receipts').createIndex({ id: 1 }, { unique: true }),
    db.collection('suppliers').createIndex({ id: 1 }, { unique: true }),
    db.collection('supplier_payments').createIndex({ id: 1 }, { unique: true }),
    db.collection('sales').createIndex({ id: 1 }, { unique: true }),
    db.collection('sales').createIndex({ completedAt: -1 }),
    db.collection('sale_items').createIndex({ id: 1 }, { unique: true }),
    db.collection('sale_items').createIndex({ saleId: 1 }),
    db.collection('sale_returns').createIndex({ id: 1 }, { unique: true }),
    db.collection('purchases').createIndex({ id: 1 }, { unique: true }),
    db.collection('expenses').createIndex({ id: 1 }, { unique: true }),
    db.collection('cash_shifts').createIndex({ id: 1 }, { unique: true }),
    db.collection('sync_events').createIndex({ eventId: 1 }, { unique: true }),
    db.collection('sync_events').createIndex({ cloudSeq: 1 }, { unique: true }),
    db.collection('staff_sync_events').createIndex({ seq: 1 }, { unique: true }),
    db.collection('sync_conflicts').createIndex({ createdAt: -1 }),
    db.collection('audit_logs').createIndex({ createdAt: -1 }),
  ])

  await db.collection('counters').updateOne(
    { id: 'counter-1' },
    {
      $setOnInsert: {
        id: 'counter-1',
        counterNumber: 1,
        name: 'Main Counter',
        status: 'active',
        createdAt: nowIso,
      },
    },
    { upsert: true },
  )

  await db.collection('sync_counters').updateOne(
    { _id: 'seq' as any },
    { $setOnInsert: { lastSeq: 0, updatedAt: nowIso } },
    { upsert: true },
  )
  await db.collection('sync_counters').updateOne(
    { _id: 'staff_seq' as any },
    { $setOnInsert: { lastSeq: 0, updatedAt: nowIso } },
    { upsert: true },
  )

  return { db, dbName }
}

export async function getBusinessDb(
  ctx: MongoCloudContext,
  businessId: string,
): Promise<{ db: Db; dbName: string; business: BusinessRegistryRecord }> {
  const business = await ctx.registryDb
    .collection<BusinessRegistryRecord>('businesses')
    .findOne({ id: String(businessId || '').trim() })
  if (!business || !isValidBusinessDbName(business.dbName)) {
    throw new AuthError(404, 'BusinessNotFound', 'Shop database mapping not found.')
  }
  return {
    db: ctx.client.db(business.dbName),
    dbName: business.dbName,
    business,
  }
}

export async function checkMongoHealth(override?: MongoCloudContext): Promise<{ ok: boolean; latencyMs: number; driver: 'mongodb' }> {
  const start = Date.now()
  const ctx = await getMongoContext(override)
  await ctx.registryDb.command({ ping: 1 })
  return { ok: true, latencyMs: Date.now() - start, driver: 'mongodb' }
}
