import { createHash, randomUUID } from 'node:crypto'
import type { Db } from 'mongodb'
import { getBusinessDb, type MongoCloudContext } from '../db/client.mjs'
import { AuthError, normalizeCloudRole, type AuthenticatedPrincipal } from '../auth/errors.mjs'
import type { VerifiedNodeContext } from './hmac.mjs'
import { encryptNodeSecret, generatePerNodeSecret } from './node-crypto.mjs'
import { hashPassword } from '../auth/crypto.mjs'

export interface IncomingSyncEvent {
  eventId: string
  entityType: string
  entityId: string
  operation: string
  counterId?: string
  syncEpoch?: number
  payload: Record<string, unknown>
  payloadHash?: string
  createdAt?: string
  occurredAt?: string
}

export interface ProvisionStaffInput {
  localUserId: string
  username: string
  fullName: string
  role: string
  passwordHash: string
  isActive: boolean
  allowedTabs?: string[]
  syncVersion?: number
}

function stableSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSort)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stableSort(v)]),
    )
  }
  return value
}

export function computePayloadHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(stableSort(payload ?? {}))).digest('hex')
}

async function allocateSeq(db: Db): Promise<number> {
  const res = await db.collection<any>('sync_counters').findOneAndUpdate(
    { _id: 'seq' as any },
    { $inc: { lastSeq: 1 }, $set: { updatedAt: new Date().toISOString() } },
    { upsert: true, returnDocument: 'after' },
  )
  return Number(res?.lastSeq ?? 1)
}

async function applyEventToBusinessDb(
  ctx: MongoCloudContext,
  nodeCtx: VerifiedNodeContext,
  db: Db,
  ev: IncomingSyncEvent,
): Promise<void> {
  const p = ev.payload || {}
  const nowIso = new Date().toISOString()

  switch (ev.entityType) {
    case 'product': {
      const id = String(p.id || ev.entityId)
      const isDeleted = ev.operation === 'delete' || p.isActive === false || p.isDeleted === true
      await db.collection('products').updateOne(
        { id },
        {
          $set: {
            id,
            sku: p.sku ?? null,
            barcode: p.barcode ?? null,
            name: String(p.name || 'Product'),
            category: String(p.category || 'General'),
            brand: p.brand ? String(p.brand) : null,
            unit: String(p.unit || 'Piece'),
            visualKind: String(p.visualKind || 'default'),
            purchasePricePaisa: Number(p.purchasePricePaisa ?? 0),
            sellingPricePaisa: Number(p.sellingPricePaisa ?? 0),
            minimumStockMilli: Number(p.minimumStockMilli ?? 0),
            isDeleted,
            updatedAt: String(p.updatedAt || ev.occurredAt || nowIso),
          },
          $setOnInsert: { createdAt: String(p.createdAt || nowIso) },
        },
        { upsert: true },
      )
      if (p.stockMilli !== undefined) {
        await db.collection('stock_levels').updateOne(
          { productId: id },
          { $set: { productId: id, quantityMilli: Number(p.stockMilli), updatedAt: nowIso } },
          { upsert: true },
        )
      }
      break
    }
    case 'stock_movement': {
      const productId = String(p.productId || '')
      if (!productId) break
      const delta = Number(p.quantityDeltaMilli ?? p.deltaMilli ?? 0)
      await db.collection('stock_levels').updateOne(
        { productId },
        { $inc: { quantityMilli: delta }, $set: { updatedAt: nowIso } },
        { upsert: true },
      )
      await db.collection('stock_movements').updateOne(
        { id: String(p.id || ev.entityId) },
        {
          $setOnInsert: {
            id: String(p.id || ev.entityId),
            productId,
            movementType: String(p.movementType || 'adjustment'),
            quantityDeltaMilli: delta,
            reason: String(p.reason || ''),
            occurredAt: String(p.occurredAt || ev.occurredAt || nowIso),
          },
        },
        { upsert: true },
      )
      break
    }
    case 'customer': {
      const id = String(p.id || ev.entityId)
      const isDeleted = ev.operation === 'delete' || p.isActive === false || p.isDeleted === true
      await db.collection('customers').updateOne(
        { id },
        {
          $set: {
            id,
            name: String(p.name || 'Customer'),
            phone: p.phone ? String(p.phone) : null,
            isWalkIn: Boolean(p.isWalkIn),
            balancePaisa: Number(p.balancePaisa ?? 0),
            isDeleted,
            updatedAt: nowIso,
          },
          $setOnInsert: { createdAt: String(p.createdAt || nowIso) },
        },
        { upsert: true },
      )
      break
    }
    case 'customer_receipt': {
      const id = String(p.id || ev.entityId)
      await db.collection('customer_receipts').updateOne(
        { id },
        { $setOnInsert: { ...p, id, receivedAt: String(p.receivedAt || ev.occurredAt || nowIso) } },
        { upsert: true },
      )
      break
    }
    case 'supplier': {
      const id = String(p.id || ev.entityId)
      const isDeleted = ev.operation === 'delete' || p.isActive === false || p.isDeleted === true
      await db.collection('suppliers').updateOne(
        { id },
        {
          $set: {
            id,
            name: String(p.name || 'Supplier'),
            phone: p.phone ? String(p.phone) : null,
            balancePaisa: Number(p.balancePaisa ?? 0),
            isDeleted,
            updatedAt: nowIso,
          },
          $setOnInsert: { createdAt: String(p.createdAt || nowIso) },
        },
        { upsert: true },
      )
      break
    }
    case 'supplier_payment': {
      const id = String(p.id || ev.entityId)
      await db.collection('supplier_payments').updateOne(
        { id },
        { $setOnInsert: { ...p, id, paidAt: String(p.paidAt || ev.occurredAt || nowIso) } },
        { upsert: true },
      )
      break
    }
    case 'sale': {
      const id = String(p.id || ev.entityId)
      await db.collection('sales').updateOne(
        { id },
        {
          $set: {
            ...p,
            id,
            completedAt: String(p.completedAt || ev.occurredAt || nowIso),
            updatedAt: nowIso,
          },
        },
        { upsert: true },
      )
      break
    }
    case 'sale_return':
    case 'manual_return': {
      const id = String(p.id || ev.entityId)
      await db.collection('sale_returns').updateOne(
        { id },
        { $setOnInsert: { ...p, id, returnType: ev.entityType, returnedAt: String(p.returnedAt || ev.occurredAt || nowIso) } },
        { upsert: true },
      )
      break
    }
    case 'purchase': {
      const id = String(p.id || ev.entityId)
      await db.collection('purchases').updateOne(
        { id },
        { $setOnInsert: { ...p, id, purchasedAt: String(p.purchasedAt || ev.occurredAt || nowIso) } },
        { upsert: true },
      )
      break
    }
    case 'expense': {
      const id = String(p.id || ev.entityId)
      await db.collection('expenses').updateOne(
        { id },
        { $set: { ...p, id, updatedAt: nowIso } },
        { upsert: true },
      )
      break
    }
    case 'cash_shift': {
      const id = String(p.id || ev.entityId)
      await db.collection('cash_shifts').updateOne(
        { id },
        { $set: { ...p, id, updatedAt: nowIso } },
        { upsert: true },
      )
      break
    }
    case 'counter': {
      const id = String(p.id || ev.entityId)
      await db.collection('counters').updateOne(
        { id },
        { $set: { ...p, id, updatedAt: nowIso } },
        { upsert: true },
      )
      break
    }
    case 'business_profile': {
      const nextName = p.businessName ?? p.name
      const nextCity = p.city
      const updates: Record<string, unknown> = { updatedAt: nowIso }
      if (typeof nextName === 'string' && nextName.trim()) updates.name = nextName.trim().slice(0, 120)
      if (typeof nextCity === 'string') updates.city = nextCity.trim().slice(0, 80)
      if (typeof p.allowNegativeStock === 'boolean') updates.allowNegativeStock = p.allowNegativeStock
      await ctx.registryDb.collection('businesses').updateOne(
        { id: nodeCtx.businessId },
        { $set: updates },
      )
      break
    }
    default:
      break
  }
}

export async function registerSyncNode(
  ctx: MongoCloudContext,
  principal: AuthenticatedPrincipal,
  input: { nodeId?: string; shopUuid?: string; deviceName?: string; appVersion?: string; platform?: string },
) {
  const nodeId = String(input.nodeId || '').trim() || randomUUID()
  const nodeSecret = generatePerNodeSecret()
  const nowIso = new Date().toISOString()

  await ctx.registryDb.collection('sync_nodes').updateOne(
    { nodeId },
    {
      $set: {
        nodeId,
        businessId: principal.businessId,
        shopUuid: principal.shopUuid,
        deviceName: String(input.deviceName || 'POS Node').slice(0, 100),
        appVersion: String(input.appVersion || '').slice(0, 30),
        platform: String(input.platform || '').slice(0, 60),
        nodeSecretEncrypted: encryptNodeSecret(nodeSecret),
        isRevoked: false,
        updatedAt: nowIso,
      },
      $setOnInsert: { createdAt: nowIso },
    },
    { upsert: true },
  )

  return { ok: true, nodeId, shopUuid: principal.shopUuid, businessId: principal.businessId, nodeSecret }
}

export async function pushSyncBatch(
  ctx: MongoCloudContext,
  nodeCtx: VerifiedNodeContext,
  events: IncomingSyncEvent[],
) {
  const { db } = await getBusinessDb(ctx, nodeCtx.businessId)
  const ackedEventIds: string[] = []
  const duplicateEventIds: string[] = []
  const rejectedEvents: Array<{ eventId: string; code: string; message: string }> = []
  let lastBusinessSeq = 0

  for (const ev of events) {
    const eventId = String(ev?.eventId || '').trim()
    if (!eventId) continue

    const existing = await db.collection('sync_events').findOne({ eventId })
    if (existing) {
      duplicateEventIds.push(eventId)
      continue
    }

    try {
      await applyEventToBusinessDb(ctx, nodeCtx, db, ev)
      const cloudSeq = await allocateSeq(db)
      lastBusinessSeq = cloudSeq
      await db.collection('sync_events').insertOne({
        eventId,
        cloudSeq,
        originSource: 'desktop',
        counterId: String(ev.counterId || 'counter-1'),
        entityType: ev.entityType,
        entityId: ev.entityId,
        operation: ev.operation,
        payload: ev.payload || {},
        payloadHash: ev.payloadHash || computePayloadHash(ev.payload),
        createdAt: ev.createdAt || new Date().toISOString(),
      })
      ackedEventIds.push(eventId)
    } catch (err: any) {
      rejectedEvents.push({
        eventId,
        code: String(err?.code || 'SyncApplyError'),
        message: err instanceof Error ? err.message : 'Failed to apply sync event.',
      })
    }
  }

  if (lastBusinessSeq === 0) {
    const counter = await db.collection<any>('sync_counters').findOne({ _id: 'seq' as any })
    lastBusinessSeq = Number(counter?.lastSeq ?? 0)
  }

  return {
    ok: true as const,
    ackedEventIds,
    duplicateEventIds,
    rejectedEvents,
    conflicts: [],
    lastBusinessSeq,
  }
}

export async function pullSyncEvents(
  ctx: MongoCloudContext,
  nodeCtx: VerifiedNodeContext,
  params: { afterSeq?: number; limit?: number },
) {
  const { db } = await getBusinessDb(ctx, nodeCtx.businessId)
  const afterSeq = Math.max(0, Number(params.afterSeq ?? 0))
  const limit = Math.min(200, Math.max(1, Number(params.limit ?? 100)))

  const rows = await db
    .collection<any>('sync_events')
    .find({ cloudSeq: { $gt: afterSeq } })
    .sort({ cloudSeq: 1 })
    .limit(limit + 1)
    .toArray()

  const hasMore = rows.length > limit
  const slice = rows.slice(0, limit)
  const nextSeq = slice.length > 0 ? Number(slice[slice.length - 1].cloudSeq) : afterSeq

  return {
    ok: true as const,
    events: slice.map(r => ({
      cloudSeq: Number(r.cloudSeq),
      eventId: String(r.eventId),
      originSource: String(r.originSource || 'cloud'),
      counterId: String(r.counterId || 'counter-1'),
      entityType: String(r.entityType),
      entityId: String(r.entityId),
      operation: String(r.operation),
      payload: (r.payload || {}) as Record<string, unknown>,
      createdAt: String(r.createdAt || new Date().toISOString()),
    })),
    nextSeq,
    hasMore,
  }
}

export async function getSyncStatus(ctx: MongoCloudContext, businessId: string) {
  const { db, business } = await getBusinessDb(ctx, businessId)
  const counter = await db.collection<any>('sync_counters').findOne({ _id: 'seq' as any })
  return {
    ok: true,
    businessId: business.id,
    shopUuid: business.shopUuid,
    dbName: business.dbName,
    lastBusinessSeq: Number(counter?.lastSeq ?? 0),
  }
}

export async function provisionStaffUsers(
  ctx: MongoCloudContext,
  nodeCtx: VerifiedNodeContext,
  users: ProvisionStaffInput[],
) {
  const nowIso = new Date().toISOString()
  let provisioned = 0

  for (const u of users) {
    const username = String(u.username || '').trim().toLowerCase()
    if (!username) continue
    const roleCode = normalizeCloudRole(u.role)
    const existingMem = await ctx.registryDb.collection<any>('business_memberships').findOne({
      businessId: nodeCtx.businessId,
      $or: [{ localUserId: u.localUserId }, { username }],
    })

    if (existingMem) {
      await ctx.registryDb.collection('users').updateOne(
        { id: existingMem.userId },
        {
          $set: {
            fullName: String(u.fullName || username).slice(0, 100),
            ...(u.passwordHash ? { passwordHash: u.passwordHash } : {}),
            isActive: Boolean(u.isActive),
            updatedAt: nowIso,
          },
        },
      )
      await ctx.registryDb.collection('business_memberships').updateOne(
        { businessId: nodeCtx.businessId, userId: existingMem.userId },
        {
          $set: {
            localUserId: u.localUserId,
            username,
            roleCode,
            isActive: Boolean(u.isActive),
            allowedTabs: Array.isArray(u.allowedTabs) ? u.allowedTabs : existingMem.allowedTabs ?? null,
            updatedAt: nowIso,
          },
        },
      )
    } else {
      const userId = randomUUID()
      const passwordHash = u.passwordHash || (await hashPassword(randomUUID()))
      await ctx.registryDb.collection('users').insertOne({
        id: userId,
        fullName: String(u.fullName || username).slice(0, 100),
        passwordHash,
        isActive: Boolean(u.isActive),
        emailVerified: false,
        failedAttempts: 0,
        lockedUntil: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      await ctx.registryDb.collection('business_memberships').insertOne({
        businessId: nodeCtx.businessId,
        userId,
        localUserId: u.localUserId,
        username,
        roleCode,
        permissions: null,
        allowedTabs: Array.isArray(u.allowedTabs) ? u.allowedTabs : null,
        isActive: Boolean(u.isActive),
        mustChangePassword: false,
        securityVersion: 1,
        credentialVersion: 1,
        updatedAt: nowIso,
      })
    }
    provisioned += 1
  }
  return { ok: true, provisioned }
}

export async function pullStaffCredentials(
  ctx: MongoCloudContext,
  nodeCtx: VerifiedNodeContext,
  afterSeq = 0,
) {
  const { db } = await getBusinessDb(ctx, nodeCtx.businessId)
  const events = await db
    .collection<any>('staff_sync_events')
    .find({ seq: { $gt: afterSeq } })
    .sort({ seq: 1 })
    .limit(100)
    .toArray()

  const nextSeq = events.length ? Number(events[events.length - 1].seq) : afterSeq
  return { ok: true, events, nextSeq }
}

export async function syncOwnerCredentials(
  ctx: MongoCloudContext,
  nodeCtx: VerifiedNodeContext,
  input: { localUserId?: string; username?: string; fullName?: string; passwordHash?: string },
) {
  const username = String(input.username || '').trim().toLowerCase()
  const localUserId = String(input.localUserId || '').trim()
  const passwordHash = String(input.passwordHash || '').trim()
  if (!username || !localUserId || !/^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(passwordHash)) {
    throw new AuthError(400, 'ValidationError', 'Valid Owner username, localUserId, and scrypt-v1 passwordHash are required.')
  }

  const mem = await ctx.registryDb.collection<any>('business_memberships').findOne({
    businessId: nodeCtx.businessId,
    roleCode: 'OWNER',
    $or: [{ localUserId }, { localUserId: null }],
  })
  if (!mem) {
    throw new AuthError(404, 'OwnerNotFound', 'Owner membership not found for this business.')
  }

  const nowIso = new Date().toISOString()
  await ctx.registryDb.collection('users').updateOne(
    { id: mem.userId },
    {
      $set: {
        passwordHash,
        ...(input.fullName ? { fullName: String(input.fullName).slice(0, 100) } : {}),
        updatedAt: nowIso,
      },
    },
  )
  await ctx.registryDb.collection('business_memberships').updateOne(
    { businessId: nodeCtx.businessId, userId: mem.userId },
    {
      $set: {
        localUserId,
        username,
        updatedAt: nowIso,
      },
    },
  )
  return { ok: true, username, businessId: nodeCtx.businessId }
}
