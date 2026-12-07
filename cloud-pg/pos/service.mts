import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { hashPassword } from '../auth/crypto.mjs'
import { AuthError, type AuthenticatedPrincipal, type CloudRole } from '../auth/service.mjs'
import { assertCanManageTargetRole, normalizeCloudRole } from '../auth/unified.mjs'
import { withPgTransaction } from '../db/pool.mjs'

function todayIsoDate(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function remoteCounterId(principal: Pick<AuthenticatedPrincipal, 'userId' | 'deviceId'>): string {
  return `remote-${principal.userId.slice(0, 8)}-${principal.deviceId.slice(0, 8)}`
}

async function claimIdempotentEvent(
  client: PoolClient,
  params: {
    businessId: string
    eventId: string
    counterId: string
    entityType: string
    entityId: string
    operation: string
    payload: Record<string, unknown>
    occurredAt: string
  },
): Promise<{ duplicate: boolean }> {
  const existing = await client.query(
    'SELECT 1 FROM sync_events WHERE business_id = $1 AND event_id = $2 LIMIT 1',
    [params.businessId, params.eventId],
  )
  if ((existing.rowCount ?? 0) > 0) {
    return { duplicate: true }
  }

  const seqRes = await client.query<{ last_seq: string | number }>(
    `INSERT INTO business_sync_counters (business_id, last_seq, updated_at)
     VALUES ($1, 1, NOW())
     ON CONFLICT (business_id) DO UPDATE SET
       last_seq = business_sync_counters.last_seq + 1,
       updated_at = NOW()
     RETURNING last_seq`,
    [params.businessId],
  )
  const businessSeq = Number(seqRes.rows[0]?.last_seq ?? 1)

  await client.query(
    `INSERT INTO sync_events (
       business_id, event_id, origin_source, counter_id, entity_type, entity_id,
       operation, sync_epoch, payload, payload_hash, business_seq, created_at
     ) VALUES ($1, $2, 'cloud_owner', $3, $4, $5, $6, 1, $7::jsonb, $8, $9, $10)`,
    [
      params.businessId,
      params.eventId,
      params.counterId,
      params.entityType,
      params.entityId,
      params.operation,
      JSON.stringify(params.payload),
      params.eventId,
      businessSeq,
      params.occurredAt,
    ],
  )
  return { duplicate: false }
}

async function applyStockDelta(
  client: PoolClient,
  params: {
    businessId: string
    productId: string
    deltaMilli: number
    movementId: string
    movementType: string
    referenceType: string
    referenceId: string
    counterId: string
    note: string
    occurredAt: string
    enforceNegativeStockPolicy: boolean
    allowNegativeStock: boolean
    eventId: string
  },
): Promise<{ newQtyMilli: number; negativeConflict: boolean }> {
  await client.query(
    `INSERT INTO stock_levels (business_id, product_id, quantity_milli, sync_version, updated_at)
     VALUES ($1, $2, 0, 1, $3)
     ON CONFLICT (business_id, product_id) DO NOTHING`,
    [params.businessId, params.productId, params.occurredAt],
  )
  const stockRes = await client.query<{ quantity_milli: string | number }>(
    'SELECT quantity_milli FROM stock_levels WHERE business_id = $1 AND product_id = $2 FOR UPDATE',
    [params.businessId, params.productId],
  )
  const currentQty = Number(stockRes.rows[0]?.quantity_milli ?? 0)
  const nextQty = currentQty + params.deltaMilli

  if (params.enforceNegativeStockPolicy && !params.allowNegativeStock && params.deltaMilli < 0 && nextQty < 0) {
    throw new AuthError(409, 'InsufficientStock', `Insufficient stock for product ${params.productId}.`)
  }

  await client.query(
    `UPDATE stock_levels
     SET quantity_milli = $1, sync_version = sync_version + 1, updated_at = $2
     WHERE business_id = $3 AND product_id = $4`,
    [nextQty, params.occurredAt, params.businessId, params.productId],
  )

  await client.query(
    `INSERT INTO stock_movements (
       business_id, id, product_id, movement_type, quantity_delta_milli,
       reference_type, reference_id, counter_id, note, occurred_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (business_id, id) DO NOTHING`,
    [
      params.businessId,
      params.movementId,
      params.productId,
      params.movementType,
      params.deltaMilli,
      params.referenceType,
      params.referenceId,
      params.counterId,
      params.note,
      params.occurredAt,
    ],
  )

  let negativeConflict = false
  if (nextQty < 0 && params.deltaMilli < 0) {
    negativeConflict = true
    await client.query(
      `INSERT INTO sync_conflicts (
         business_id, entity_type, entity_id, counter_id, event_id,
         conflict_type, local_summary, cloud_summary, resolution
       ) VALUES ($1, 'product', $2, $3, $4, 'negative_stock', $5, $6, 'pending_review')`,
      [
        params.businessId,
        params.productId,
        params.counterId,
        params.eventId,
        `delta=${params.deltaMilli}`,
        `resulting_stock_milli=${nextQty}`,
      ],
    )
  }

  return { newQtyMilli: nextQty, negativeConflict }
}

// 1. Sales & Billing
export async function listRemoteSales(pool: Pool, businessId: string, limit = 100) {
  const res = await pool.query(
    `SELECT id, invoice_number, business_date, counter_id, cashier_id, cashier_name,
            customer_id, customer_name, payment_method, subtotal_paisa, discount_paisa,
            total_paisa, cost_paisa, status, items, completed_at
     FROM sales WHERE business_id = $1
     ORDER BY completed_at DESC LIMIT $2`,
    [businessId, Math.min(200, Math.max(1, limit))],
  )
  return { ok: true, sales: res.rows }
}

export async function createRemoteSale(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: {
    id?: string
    eventId?: string
    customerId?: string | null
    customerName?: string
    paymentMethod?: string
    discountPaisa?: number
    items: Array<{ productId: string; productName?: string; quantityMilli: number; unitPricePaisa: number; costPricePaisa?: number }>
  },
) {
  const items = Array.isArray(input.items) ? input.items : []
  if (!items.length) throw new AuthError(400, 'ValidationError', 'At least one sale item is required.')

  const saleId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || saleId).trim()
  const nowIso = new Date().toISOString()
  const businessDate = todayIsoDate()
  const counterId = remoteCounterId(principal)
  const invoiceNumber = `RMT-${Date.now().toString(36).toUpperCase()}-${saleId.slice(0, 4).toUpperCase()}`

  let subtotalPaisa = 0
  let costPaisa = 0
  for (const it of items) {
    const qty = Math.round(Number(it.quantityMilli ?? 0))
    const price = Math.round(Number(it.unitPricePaisa ?? 0))
    const cost = Math.round(Number(it.costPricePaisa ?? 0))
    if (!it.productId || qty <= 0 || price < 0) {
      throw new AuthError(400, 'ValidationError', 'Invalid sale line item.')
    }
    subtotalPaisa += Math.round((qty * price) / 1000)
    costPaisa += Math.round((qty * cost) / 1000)
  }
  const discountPaisa = Math.max(0, Math.round(Number(input.discountPaisa ?? 0)))
  const totalPaisa = Math.max(0, subtotalPaisa - discountPaisa)
  const paymentMethod = String(input.paymentMethod || 'cash')
  const customerId = input.customerId ? String(input.customerId) : null
  const customerName = String(input.customerName || 'Walk-in Customer')

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'sale',
      entityId: saleId,
      operation: 'create',
      occurredAt: nowIso,
      payload: {
        id: saleId,
        invoiceNumber,
        businessDate,
        counterId,
        cashierId: principal.userId,
        cashierName: principal.fullName,
        customerId,
        customerName,
        paymentMethod,
        subtotalPaisa,
        discountPaisa,
        totalPaisa,
        costPaisa,
        items,
        completedAt: nowIso,
      },
    })
    if (claimed.duplicate) {
      const existing = await client.query('SELECT * FROM sales WHERE business_id = $1 AND id = $2 LIMIT 1', [principal.businessId, saleId])
      return { ok: true, idempotent: true, sale: existing.rows[0] ?? { id: saleId } }
    }

    const bizRes = await client.query<{ allow_negative_stock: boolean }>(
      'SELECT COALESCE(allow_negative_stock, FALSE) AS allow_negative_stock FROM businesses WHERE id = $1 LIMIT 1',
      [principal.businessId],
    )
    const allowNegativeStock = Boolean(bizRes.rows[0]?.allow_negative_stock)

    let conflicts = 0
    for (const it of items) {
      const res = await applyStockDelta(client, {
        businessId: principal.businessId,
        productId: String(it.productId),
        deltaMilli: -Math.round(Number(it.quantityMilli)),
        movementId: `sm-${saleId}-${it.productId}-${randomUUID().slice(0, 6)}`,
        movementType: 'sale',
        referenceType: 'sale',
        referenceId: saleId,
        counterId,
        note: `Remote sale ${invoiceNumber}`,
        occurredAt: nowIso,
        enforceNegativeStockPolicy: true,
        allowNegativeStock,
        eventId,
      })
      if (res.negativeConflict) conflicts += 1
    }

    await client.query(
      `INSERT INTO sales (
         business_id, id, invoice_number, business_date, counter_id, cashier_id, cashier_name,
         customer_id, customer_name, payment_method, subtotal_paisa, discount_paisa,
         total_paisa, cost_paisa, status, items, completed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'completed',$15::jsonb,$16)`,
      [
        principal.businessId, saleId, invoiceNumber, businessDate, counterId,
        principal.userId, principal.fullName, customerId, customerName, paymentMethod,
        subtotalPaisa, discountPaisa, totalPaisa, costPaisa, JSON.stringify(items), nowIso,
      ],
    )

    if (paymentMethod === 'credit' && customerId) {
      await client.query(
        'UPDATE customers SET balance_paisa = balance_paisa + $1, updated_at = $2 WHERE business_id = $3 AND id = $4',
        [totalPaisa, nowIso, principal.businessId, customerId],
      )
    }

    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1,$2,$3,'POS','pos.remote_sale',$4,$5::jsonb)`,
      [principal.businessId, principal.userId, principal.deviceId, saleId, JSON.stringify({ invoiceNumber, totalPaisa })],
    )

    return { ok: true, idempotent: false, conflictsCount: conflicts, sale: { id: saleId, invoiceNumber, totalPaisa, status: 'completed' } }
  }, pool)
}

// 2. Sales Returns & Refunds
export async function listRemoteReturns(pool: Pool, businessId: string, limit = 100) {
  const res = await pool.query(
    'SELECT * FROM sale_returns WHERE business_id = $1 ORDER BY created_at DESC LIMIT $2',
    [businessId, Math.min(200, Math.max(1, limit))],
  )
  return { ok: true, returns: res.rows }
}

export async function createRemoteSaleReturn(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: {
    id?: string
    eventId?: string
    saleId: string
    refundMethod?: string
    reason?: string
    fullReturn?: boolean
    items: Array<{ productId: string; quantityMilli: number; refundPaisa: number }>
  },
) {
  const saleId = String(input.saleId || '').trim()
  const items = Array.isArray(input.items) ? input.items : []
  if (!saleId || !items.length) throw new AuthError(400, 'ValidationError', 'saleId and return items are required.')

  const returnId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || returnId).trim()
  const nowIso = new Date().toISOString()
  const businessDate = todayIsoDate()
  const counterId = remoteCounterId(principal)
  const returnNumber = `RMR-${Date.now().toString(36).toUpperCase()}`
  const totalPaisa = items.reduce((sum, it) => sum + Math.max(0, Math.round(Number(it.refundPaisa ?? 0))), 0)

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'sale_return',
      entityId: returnId,
      operation: 'create',
      occurredAt: nowIso,
      payload: { id: returnId, returnNumber, saleId, businessDate, totalPaisa, refundMethod: input.refundMethod || 'cash', reason: input.reason || '', items, createdAt: nowIso },
    })
    if (claimed.duplicate) {
      return { ok: true, idempotent: true, returnId }
    }

    for (const it of items) {
      await applyStockDelta(client, {
        businessId: principal.businessId,
        productId: String(it.productId),
        deltaMilli: Math.abs(Math.round(Number(it.quantityMilli ?? 0))),
        movementId: `sm-ret-${returnId}-${it.productId}`,
        movementType: 'sale_return',
        referenceType: 'sale_return',
        referenceId: returnId,
        counterId,
        note: `Remote return ${returnNumber}`,
        occurredAt: nowIso,
        enforceNegativeStockPolicy: false,
        allowNegativeStock: true,
        eventId,
      })
    }

    await client.query(
      `INSERT INTO sale_returns (
         business_id, id, return_number, sale_id, business_date, counter_id,
         total_paisa, refund_method, reason, items, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
      [
        principal.businessId, returnId, returnNumber, saleId, businessDate, counterId,
        totalPaisa, String(input.refundMethod || 'cash'), String(input.reason || ''), JSON.stringify(items), nowIso,
      ],
    )

    await client.query(
      'UPDATE sales SET status = $1 WHERE business_id = $2 AND id = $3',
      [input.fullReturn ? 'returned_full' : 'returned_partial', principal.businessId, saleId],
    )

    return { ok: true, idempotent: false, saleReturn: { id: returnId, returnNumber, saleId, totalPaisa } }
  }, pool)
}

// 3. Products & Barcode Management
export async function listRemoteProducts(pool: Pool, businessId: string, opts: { barcode?: string; search?: string } = {}) {
  if (opts.barcode) {
    const res = await pool.query(
      `SELECT p.*, COALESCE(s.quantity_milli, 0) AS quantity_milli
       FROM products p LEFT JOIN stock_levels s ON s.business_id = p.business_id AND s.product_id = p.id
       WHERE p.business_id = $1 AND p.is_deleted = FALSE AND p.barcode = $2`,
      [businessId, opts.barcode.trim()],
    )
    return { ok: true, products: res.rows }
  }
  const res = await pool.query(
    `SELECT p.*, COALESCE(s.quantity_milli, 0) AS quantity_milli
     FROM products p LEFT JOIN stock_levels s ON s.business_id = p.business_id AND s.product_id = p.id
     WHERE p.business_id = $1 AND p.is_deleted = FALSE
     ORDER BY p.name ASC LIMIT 500`,
    [businessId],
  )
  return { ok: true, products: res.rows }
}

export async function upsertRemoteProduct(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: {
    id?: string
    eventId?: string
    sku: string
    barcode?: string
    name: string
    category?: string
    brand?: string
    unit?: string
    purchasePricePaisa?: number
    sellingPricePaisa?: number
    mrpPaisa?: number
    lowStockMilli?: number
    openingStockMilli?: number
    isActive?: boolean
  },
) {
  const sku = String(input.sku || '').trim()
  const name = String(input.name || '').trim()
  if (!sku || !name) throw new AuthError(400, 'ValidationError', 'sku and name are required.')

  const productId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || `prod-${productId}-${Date.now()}`).trim()
  const nowIso = new Date().toISOString()
  const counterId = remoteCounterId(principal)

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'product',
      entityId: productId,
      operation: 'upsert',
      occurredAt: nowIso,
      payload: { ...input, id: productId },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, productId }

    await client.query(
      `INSERT INTO products (
         business_id, id, sku, barcode, name, category, brand, unit,
         purchase_price_paisa, selling_price_paisa, mrp_paisa, low_stock_milli,
         is_active, is_deleted, sync_version, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,1,$14)
       ON CONFLICT (business_id, id) DO UPDATE SET
         sku = EXCLUDED.sku, barcode = EXCLUDED.barcode, name = EXCLUDED.name,
         category = EXCLUDED.category, brand = EXCLUDED.brand, unit = EXCLUDED.unit,
         purchase_price_paisa = EXCLUDED.purchase_price_paisa,
         selling_price_paisa = EXCLUDED.selling_price_paisa,
         mrp_paisa = EXCLUDED.mrp_paisa, low_stock_milli = EXCLUDED.low_stock_milli,
         is_active = EXCLUDED.is_active, sync_version = products.sync_version + 1, updated_at = EXCLUDED.updated_at`,
      [
        principal.businessId, productId, sku, String(input.barcode || ''), name,
        String(input.category || ''), String(input.brand || ''), String(input.unit || 'Piece'),
        Math.round(Number(input.purchasePricePaisa ?? 0)),
        Math.round(Number(input.sellingPricePaisa ?? 0)),
        Math.round(Number(input.mrpPaisa ?? 0)),
        Math.round(Number(input.lowStockMilli ?? 0)),
        input.isActive !== false, nowIso,
      ],
    )

    if (input.openingStockMilli && Number(input.openingStockMilli) !== 0) {
      await applyStockDelta(client, {
        businessId: principal.businessId,
        productId,
        deltaMilli: Math.round(Number(input.openingStockMilli)),
        movementId: `sm-open-${productId}`,
        movementType: 'opening_stock',
        referenceType: 'product',
        referenceId: productId,
        counterId,
        note: 'Opening stock',
        occurredAt: nowIso,
        enforceNegativeStockPolicy: false,
        allowNegativeStock: true,
        eventId,
      })
    } else {
      await client.query(
        'INSERT INTO stock_levels (business_id, product_id, quantity_milli, sync_version, updated_at) VALUES ($1,$2,0,1,$3) ON CONFLICT (business_id, product_id) DO NOTHING',
        [principal.businessId, productId, nowIso],
      )
    }

    return { ok: true, idempotent: false, product: { id: productId, sku, name } }
  }, pool)
}

// 4. Inventory & Stock Adjustments
export async function adjustRemoteStock(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; productId: string; quantityDeltaMilli: number; reason?: string },
) {
  const productId = String(input.productId || '').trim()
  const deltaMilli = Math.round(Number(input.quantityDeltaMilli ?? 0))
  if (!productId || deltaMilli === 0) throw new AuthError(400, 'ValidationError', 'productId and non-zero quantityDeltaMilli are required.')

  const movementId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || movementId).trim()
  const nowIso = new Date().toISOString()
  const counterId = remoteCounterId(principal)

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'stock_movement',
      entityId: movementId,
      operation: 'adjust',
      occurredAt: nowIso,
      payload: { id: movementId, productId, movementType: 'adjustment', quantityDeltaMilli: deltaMilli, note: input.reason || 'Remote stock adjustment', occurredAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, movementId }

    const bizRes = await client.query<{ allow_negative_stock: boolean }>(
      'SELECT COALESCE(allow_negative_stock, FALSE) AS allow_negative_stock FROM businesses WHERE id = $1 LIMIT 1',
      [principal.businessId],
    )
    const res = await applyStockDelta(client, {
      businessId: principal.businessId,
      productId,
      deltaMilli,
      movementId,
      movementType: 'adjustment',
      referenceType: 'adjustment',
      referenceId: movementId,
      counterId,
      note: String(input.reason || 'Remote stock adjustment'),
      occurredAt: nowIso,
      enforceNegativeStockPolicy: true,
      allowNegativeStock: Boolean(bizRes.rows[0]?.allow_negative_stock),
      eventId,
    })

    return { ok: true, idempotent: false, movementId, ...res }
  }, pool)
}

// 5. Purchases & Purchase Receiving
export async function listRemotePurchases(pool: Pool, businessId: string, limit = 100) {
  const res = await pool.query('SELECT * FROM purchases WHERE business_id = $1 ORDER BY occurred_at DESC LIMIT $2', [businessId, Math.min(200, limit)])
  return { ok: true, purchases: res.rows }
}

export async function createRemotePurchase(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: {
    id?: string
    eventId?: string
    supplierId?: string | null
    supplierName?: string
    paidPaisa?: number
    items: Array<{ productId: string; quantityMilli: number; unitCostPaisa: number }>
  },
) {
  const items = Array.isArray(input.items) ? input.items : []
  if (!items.length) throw new AuthError(400, 'ValidationError', 'At least one purchase item is required.')

  const purchaseId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || purchaseId).trim()
  const nowIso = new Date().toISOString()
  const businessDate = todayIsoDate()
  const counterId = remoteCounterId(principal)
  const purchaseNumber = `RMP-${Date.now().toString(36).toUpperCase()}`
  const totalPaisa = items.reduce((sum, it) => sum + Math.round((Number(it.quantityMilli) * Number(it.unitCostPaisa)) / 1000), 0)
  const paidPaisa = Math.max(0, Math.round(Number(input.paidPaisa ?? 0)))

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'purchase',
      entityId: purchaseId,
      operation: 'receive',
      occurredAt: nowIso,
      payload: { id: purchaseId, purchaseNumber, supplierId: input.supplierId ?? null, supplierName: input.supplierName || '', businessDate, totalPaisa, paidPaisa, items, occurredAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, purchaseId }

    for (const it of items) {
      await applyStockDelta(client, {
        businessId: principal.businessId,
        productId: String(it.productId),
        deltaMilli: Math.abs(Math.round(Number(it.quantityMilli))),
        movementId: `sm-pur-${purchaseId}-${it.productId}`,
        movementType: 'purchase',
        referenceType: 'purchase',
        referenceId: purchaseId,
        counterId,
        note: `Purchase ${purchaseNumber}`,
        occurredAt: nowIso,
        enforceNegativeStockPolicy: false,
        allowNegativeStock: true,
        eventId,
      })
    }

    await client.query(
      `INSERT INTO purchases (
         business_id, id, purchase_number, supplier_id, supplier_name, business_date,
         total_paisa, paid_paisa, status, items, occurred_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'received',$9::jsonb,$10)`,
      [
        principal.businessId, purchaseId, purchaseNumber, input.supplierId ?? null,
        String(input.supplierName || ''), businessDate, totalPaisa, paidPaisa, JSON.stringify(items), nowIso,
      ],
    )

    if (input.supplierId && totalPaisa > paidPaisa) {
      await client.query(
        'UPDATE suppliers SET balance_paisa = balance_paisa + $1, updated_at = $2 WHERE business_id = $3 AND id = $4',
        [totalPaisa - paidPaisa, nowIso, principal.businessId, String(input.supplierId)],
      )
    }

    return { ok: true, idempotent: false, purchase: { id: purchaseId, purchaseNumber, totalPaisa, paidPaisa } }
  }, pool)
}

// 6. Customers & Collections
export async function listRemoteCustomers(pool: Pool, businessId: string) {
  const res = await pool.query('SELECT * FROM customers WHERE business_id = $1 AND is_active = TRUE ORDER BY name ASC LIMIT 500', [businessId])
  return { ok: true, customers: res.rows }
}

export async function upsertRemoteCustomer(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; name: string; phone?: string },
) {
  const name = String(input.name || '').trim()
  if (!name) throw new AuthError(400, 'ValidationError', 'Customer name is required.')
  const customerId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || `cust-${customerId}-${Date.now()}`).trim()
  const nowIso = new Date().toISOString()

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId: remoteCounterId(principal),
      entityType: 'customer',
      entityId: customerId,
      operation: 'upsert',
      occurredAt: nowIso,
      payload: { id: customerId, name, phone: String(input.phone || '') },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, customerId }

    await client.query(
      `INSERT INTO customers (business_id, id, name, phone, balance_paisa, is_walk_in, is_active, updated_at)
       VALUES ($1,$2,$3,$4,0,FALSE,TRUE,$5)
       ON CONFLICT (business_id, id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, updated_at = EXCLUDED.updated_at`,
      [principal.businessId, customerId, name, String(input.phone || ''), nowIso],
    )
    return { ok: true, idempotent: false, customer: { id: customerId, name } }
  }, pool)
}

export async function collectRemoteCustomerReceipt(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; customerId: string; amountPaisa: number; method?: string; note?: string },
) {
  const customerId = String(input.customerId || '').trim()
  const amountPaisa = Math.round(Number(input.amountPaisa ?? 0))
  if (!customerId || amountPaisa <= 0) throw new AuthError(400, 'ValidationError', 'customerId and positive amountPaisa required.')
  const receiptId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || receiptId).trim()
  const nowIso = new Date().toISOString()
  const receiptNumber = `RMC-${Date.now().toString(36).toUpperCase()}`

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId: remoteCounterId(principal),
      entityType: 'customer_receipt',
      entityId: receiptId,
      operation: 'collect',
      occurredAt: nowIso,
      payload: { id: receiptId, receiptNumber, customerId, amountPaisa, method: input.method || 'cash', note: input.note || '', occurredAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, receiptId }

    await client.query(
      `INSERT INTO customer_receipts (business_id, id, receipt_number, customer_id, business_date, amount_paisa, method, note, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [principal.businessId, receiptId, receiptNumber, customerId, todayIsoDate(), amountPaisa, String(input.method || 'cash'), String(input.note || ''), nowIso],
    )
    await client.query(
      'UPDATE customers SET balance_paisa = balance_paisa - $1, updated_at = $2 WHERE business_id = $3 AND id = $4',
      [amountPaisa, nowIso, principal.businessId, customerId],
    )
    return { ok: true, idempotent: false, receipt: { id: receiptId, receiptNumber, amountPaisa } }
  }, pool)
}

export async function getRemoteCustomerReceipt(pool: Pool, businessId: string, receiptId: string) {
  const id = String(receiptId || '').trim()
  if (!id) throw new AuthError(400, 'ValidationError', 'receiptId is required.')
  const res = await pool.query(
    `SELECT r.id, r.receipt_number, r.customer_id, r.amount_paisa, r.method, r.note, r.occurred_at,
            c.name AS customer_name, c.phone AS customer_phone, c.balance_paisa,
            b.name AS business_name
     FROM customer_receipts r
     JOIN customers c ON c.business_id = r.business_id AND c.id = r.customer_id
     JOIN businesses b ON b.id = r.business_id
     WHERE r.business_id = $1 AND r.id = $2
     LIMIT 1`,
    [businessId, id],
  )
  const row = res.rows[0]
  if (!row) throw new AuthError(404, 'NotFound', 'Customer receipt not found.')
  return { ok: true, receipt: row }
}

// 7. Suppliers & Payments
export async function listRemoteSuppliers(pool: Pool, businessId: string) {
  const res = await pool.query('SELECT * FROM suppliers WHERE business_id = $1 AND is_active = TRUE ORDER BY name ASC LIMIT 500', [businessId])
  return { ok: true, suppliers: res.rows }
}

export async function upsertRemoteSupplier(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; name: string; phone?: string },
) {
  const name = String(input.name || '').trim()
  if (!name) throw new AuthError(400, 'ValidationError', 'Supplier name is required.')
  const supplierId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || `sup-${supplierId}-${Date.now()}`).trim()
  const nowIso = new Date().toISOString()

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId: remoteCounterId(principal),
      entityType: 'supplier',
      entityId: supplierId,
      operation: 'upsert',
      occurredAt: nowIso,
      payload: { id: supplierId, name, phone: String(input.phone || '') },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, supplierId }

    await client.query(
      `INSERT INTO suppliers (business_id, id, name, phone, balance_paisa, is_active, updated_at)
       VALUES ($1,$2,$3,$4,0,TRUE,$5)
       ON CONFLICT (business_id, id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, updated_at = EXCLUDED.updated_at`,
      [principal.businessId, supplierId, name, String(input.phone || ''), nowIso],
    )
    return { ok: true, idempotent: false, supplier: { id: supplierId, name } }
  }, pool)
}

export async function payRemoteSupplier(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; supplierId: string; amountPaisa: number; method?: string; note?: string },
) {
  const supplierId = String(input.supplierId || '').trim()
  const amountPaisa = Math.round(Number(input.amountPaisa ?? 0))
  if (!supplierId || amountPaisa <= 0) throw new AuthError(400, 'ValidationError', 'supplierId and positive amountPaisa required.')
  const paymentId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || paymentId).trim()
  const nowIso = new Date().toISOString()
  const paymentNumber = `RMSP-${Date.now().toString(36).toUpperCase()}`

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId: remoteCounterId(principal),
      entityType: 'supplier_payment',
      entityId: paymentId,
      operation: 'pay',
      occurredAt: nowIso,
      payload: { id: paymentId, paymentNumber, supplierId, amountPaisa, method: input.method || 'cash', note: input.note || '', occurredAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, paymentId }

    await client.query(
      `INSERT INTO supplier_payments (business_id, id, payment_number, supplier_id, business_date, amount_paisa, method, note, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [principal.businessId, paymentId, paymentNumber, supplierId, todayIsoDate(), amountPaisa, String(input.method || 'cash'), String(input.note || ''), nowIso],
    )
    await client.query(
      'UPDATE suppliers SET balance_paisa = balance_paisa - $1, updated_at = $2 WHERE business_id = $3 AND id = $4',
      [amountPaisa, nowIso, principal.businessId, supplierId],
    )
    return { ok: true, idempotent: false, payment: { id: paymentId, paymentNumber, amountPaisa } }
  }, pool)
}

// 8. Expenses
export async function listRemoteExpenses(pool: Pool, businessId: string, limit = 100) {
  const res = await pool.query('SELECT * FROM expenses WHERE business_id = $1 ORDER BY occurred_at DESC LIMIT $2', [businessId, Math.min(200, limit)])
  return { ok: true, expenses: res.rows }
}

export async function createRemoteExpense(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; category: string; description?: string; method?: string; amountPaisa: number },
) {
  const category = String(input.category || '').trim()
  const amountPaisa = Math.round(Number(input.amountPaisa ?? 0))
  if (!category || amountPaisa <= 0) throw new AuthError(400, 'ValidationError', 'category and positive amountPaisa required.')
  const expenseId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || expenseId).trim()
  const nowIso = new Date().toISOString()
  const expenseNumber = `RME-${Date.now().toString(36).toUpperCase()}`

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId: remoteCounterId(principal),
      entityType: 'expense',
      entityId: expenseId,
      operation: 'post',
      occurredAt: nowIso,
      payload: { id: expenseId, expenseNumber, businessDate: todayIsoDate(), category, description: input.description || '', method: input.method || 'cash', amountPaisa, occurredAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, expenseId }

    await client.query(
      `INSERT INTO expenses (business_id, id, expense_number, business_date, category, description, method, amount_paisa, status, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'posted',$9)`,
      [principal.businessId, expenseId, expenseNumber, todayIsoDate(), category, String(input.description || ''), String(input.method || 'cash'), amountPaisa, nowIso],
    )
    return { ok: true, idempotent: false, expense: { id: expenseId, expenseNumber, amountPaisa } }
  }, pool)
}

// 9. Cash Shifts (Remote scoped to remote-<userId>-<deviceId>)
export async function listRemoteShifts(pool: Pool, businessId: string) {
  const res = await pool.query('SELECT * FROM cash_shifts WHERE business_id = $1 ORDER BY opened_at DESC LIMIT 100', [businessId])
  return { ok: true, shifts: res.rows }
}

export async function openRemoteShift(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { id?: string; eventId?: string; openingFloatPaisa?: number },
) {
  const shiftId = String(input.id || randomUUID()).trim()
  const eventId = String(input.eventId || shiftId).trim()
  const nowIso = new Date().toISOString()
  const counterId = remoteCounterId(principal)
  const openingFloatPaisa = Math.max(0, Math.round(Number(input.openingFloatPaisa ?? 0)))

  return withPgTransaction(async client => {
    const openCheck = await client.query(
      `SELECT id FROM cash_shifts WHERE business_id = $1 AND counter_id = $2 AND status = 'open' LIMIT 1`,
      [principal.businessId, counterId],
    )
    if ((openCheck.rowCount ?? 0) > 0) {
      throw new AuthError(409, 'ShiftAlreadyOpen', 'An open remote shift already exists for this user/device.')
    }

    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'cash_shift',
      entityId: shiftId,
      operation: 'open',
      occurredAt: nowIso,
      payload: { id: shiftId, counterId, cashierId: principal.userId, openingCashPaisa: openingFloatPaisa, openedAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, shiftId }

    await client.query(
      `INSERT INTO cash_shifts (business_id, id, counter_id, opened_by, opening_float_paisa, status, opened_at)
       VALUES ($1,$2,$3,$4,$5,'open',$6)`,
      [principal.businessId, shiftId, counterId, principal.userId, openingFloatPaisa, nowIso],
    )
    return { ok: true, idempotent: false, shift: { id: shiftId, counterId, openingFloatPaisa, status: 'open' } }
  }, pool)
}

export async function closeRemoteShift(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { shiftId: string; eventId?: string; closingCashPaisa: number },
) {
  const shiftId = String(input.shiftId || '').trim()
  const closingCashPaisa = Math.max(0, Math.round(Number(input.closingCashPaisa ?? 0)))
  if (!shiftId) throw new AuthError(400, 'ValidationError', 'shiftId is required.')
  const eventId = String(input.eventId || `close-${shiftId}`).trim()
  const nowIso = new Date().toISOString()
  const counterId = remoteCounterId(principal)

  return withPgTransaction(async client => {
    const claimed = await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId,
      counterId,
      entityType: 'cash_shift',
      entityId: shiftId,
      operation: 'close',
      occurredAt: nowIso,
      payload: { id: shiftId, closedBy: principal.userId, actualCashPaisa: closingCashPaisa, closedAt: nowIso },
    })
    if (claimed.duplicate) return { ok: true, idempotent: true, shiftId }

    await client.query(
      `UPDATE cash_shifts SET status = 'closed', closed_by = $1, closing_cash_paisa = $2, closed_at = $3
       WHERE business_id = $4 AND id = $5`,
      [principal.userId, closingCashPaisa, nowIso, principal.businessId, shiftId],
    )
    return { ok: true, idempotent: false, shift: { id: shiftId, status: 'closed', closingCashPaisa } }
  }, pool)
}

// 10. Dashboard & Reports
export async function getRemoteDashboardAndReports(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  opts: { dateFrom?: string; dateTo?: string; includeProfit?: boolean } = {},
) {
  const dateFrom = opts.dateFrom || todayIsoDate()
  const dateTo = opts.dateTo || todayIsoDate()
  const includeProfit = Boolean(opts.includeProfit && principal.permissions.includes('reports.profit'))

  const [salesRes, expRes, lowStockRes, conflictsRes] = await Promise.all([
    pool.query<{ count: string; total_paisa: string; cost_paisa: string }>(
      `SELECT COUNT(*)::text AS count, COALESCE(SUM(total_paisa), 0)::text AS total_paisa,
              COALESCE(SUM(cost_paisa), 0)::text AS cost_paisa
       FROM sales
       WHERE business_id = $1 AND business_date >= $2 AND business_date <= $3 AND status <> 'voided'`,
      [principal.businessId, dateFrom, dateTo],
    ),
    pool.query<{ total_paisa: string }>(
      `SELECT COALESCE(SUM(amount_paisa), 0)::text AS total_paisa
       FROM expenses
       WHERE business_id = $1 AND business_date >= $2 AND business_date <= $3 AND status = 'posted'`,
      [principal.businessId, dateFrom, dateTo],
    ),
    pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM products p LEFT JOIN stock_levels s ON s.business_id = p.business_id AND s.product_id = p.id
       WHERE p.business_id = $1 AND p.is_deleted = FALSE AND p.is_active = TRUE AND COALESCE(s.quantity_milli, 0) <= p.low_stock_milli`,
      [principal.businessId],
    ),
    pool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM sync_conflicts WHERE business_id = $1',
      [principal.businessId],
    ),
  ])

  const salesTotal = Number(salesRes.rows[0]?.total_paisa ?? 0)
  const costTotal = Number(salesRes.rows[0]?.cost_paisa ?? 0)
  const expensesTotal = Number(expRes.rows[0]?.total_paisa ?? 0)

  return {
    ok: true,
    dateFrom,
    dateTo,
    salesCount: Number(salesRes.rows[0]?.count ?? 0),
    salesTotalPaisa: salesTotal,
    expensesTotalPaisa: expensesTotal,
    lowStockCount: Number(lowStockRes.rows[0]?.cnt ?? 0),
    conflictsCount: Number(conflictsRes.rows[0]?.cnt ?? 0),
    ...(includeProfit ? { grossProfitPaisa: salesTotal - costTotal, netProfitPaisa: salesTotal - costTotal - expensesTotal } : {}),
  }
}

// 11. Staff Management (Never returns password_hash)
export async function listRemoteStaff(pool: Pool, businessId: string) {
  const res = await pool.query(
    `SELECT u.id AS user_id, u.full_name, u.email,
            m.role_code, m.username, m.local_user_id, m.allowed_tabs,
            m.is_active, COALESCE(m.security_version, m.credential_version) AS security_version,
            COALESCE(m.must_change_password, FALSE) AS must_change_password
     FROM business_memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.business_id = $1
     ORDER BY m.created_at ASC`,
    [businessId],
  )
  return { ok: true, staff: res.rows }
}

export async function createRemoteStaffMember(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { fullName: string; username: string; password: string; role: string; allowedTabs?: string[] },
) {
  const fullName = String(input.fullName || '').trim().slice(0, 100)
  const username = String(input.username || '').trim().toLowerCase()
  const password = String(input.password || '')
  const role = normalizeCloudRole(input.role)
  if (!fullName || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username) || password.length < 4 || password.length > 128) {
    throw new AuthError(400, 'ValidationError', 'Valid fullName, username, and password (4-128 chars) are required.')
  }
  assertCanManageTargetRole(principal.role, 'CASHIER', role)

  const passwordHash = await hashPassword(password)
  const localUserId = `remote-${randomUUID()}`

  return withPgTransaction(async client => {
    const dup = await client.query(
      'SELECT 1 FROM business_memberships WHERE business_id = $1 AND LOWER(username) = $2 LIMIT 1',
      [principal.businessId, username],
    )
    if ((dup.rowCount ?? 0) > 0) {
      throw new AuthError(409, 'UsernameExists', 'Username already exists in this business.')
    }
    const uRes = await client.query<{ id: string }>(
      `INSERT INTO users (email, full_name, password_hash, is_active, email_verified)
       VALUES (NULL, $1, $2, TRUE, FALSE) RETURNING id`,
      [fullName, passwordHash],
    )
    await client.query(
      `INSERT INTO business_memberships (
         business_id, user_id, role_code, local_user_id, username, allowed_tabs,
         is_active, must_change_password, temp_password_expires_at,
         security_version, profile_revision, credential_version
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,TRUE,TRUE,NOW() + INTERVAL '24 hours',1,1,1)`,
      [
        principal.businessId, uRes.rows[0].id, role, localUserId, username,
        Array.isArray(input.allowedTabs) ? JSON.stringify(input.allowedTabs.map(String)) : null,
      ],
    )
    const nowIso = new Date().toISOString()
    await claimIdempotentEvent(client, {
      businessId: principal.businessId,
      eventId: `staff-${localUserId}-${Date.now()}`,
      counterId: remoteCounterId(principal),
      entityType: 'user',
      entityId: localUserId,
      operation: 'upsert',
      occurredAt: nowIso,
      payload: {
        id: localUserId,
        cloudUserId: uRes.rows[0].id,
        name: fullName,
        username,
        role,
        isActive: true,
        allowedTabs: Array.isArray(input.allowedTabs) ? input.allowedTabs.map(String) : undefined,
        securityVersion: 1,
        mustChangePassword: true,
      },
    })
    return { ok: true, user: { id: uRes.rows[0].id, localUserId, fullName, username, role, mustChangePassword: true } }
  }, pool)
}

export async function getRemoteSaleDetail(pool: Pool, businessId: string, saleId: string) {
  const res = await pool.query('SELECT * FROM sales WHERE business_id = $1 AND id = $2 LIMIT 1', [businessId, saleId])
  const sale = res.rows[0]
  if (!sale) throw new AuthError(404, 'SaleNotFound', 'Sale not found.')
  return { ok: true, sale, items: Array.isArray(sale.items) ? sale.items : [] }
}

export async function updateRemoteBusinessProfile(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: { businessName?: string; branchAddress?: string; branchPhone?: string; allowNegativeStock?: boolean },
) {
  const businessName = input.businessName !== undefined ? String(input.businessName || '').trim().slice(0, 120) : undefined
  const branchAddress = input.branchAddress !== undefined ? String(input.branchAddress || '').trim().slice(0, 200) : undefined
  const branchPhone = input.branchPhone !== undefined ? String(input.branchPhone || '').trim().slice(0, 40) : undefined
  const allowNegativeStock = typeof input.allowNegativeStock === 'boolean' ? input.allowNegativeStock : undefined

  if (businessName !== undefined && businessName.length < 2) {
    throw new AuthError(400, 'ValidationError', 'Business name must be at least 2 characters.')
  }

  const res = await pool.query<{ name: string; city: string | null; phone: string | null; allow_negative_stock: boolean }>(
    `UPDATE businesses
     SET name = COALESCE($2, name),
         city = COALESCE($3, city),
         phone = COALESCE($4, phone),
         allow_negative_stock = COALESCE($5, allow_negative_stock),
         updated_at = NOW()
     WHERE id = $1
     RETURNING name, city, phone, allow_negative_stock`,
    [principal.businessId, businessName ?? null, branchAddress ?? null, branchPhone ?? null, allowNegativeStock ?? null],
  )
  const row = res.rows[0]
  if (!row) throw new AuthError(404, 'BusinessNotFound', 'Business not found.')
  return {
    ok: true,
    businessName: row.name,
    branchAddress: row.city ?? '',
    branchPhone: row.phone ?? '',
    allowNegativeStock: Boolean(row.allow_negative_stock),
  }
}

export async function listRemoteCounters(pool: Pool, businessId: string) {
  const res = await pool.query(
    'SELECT id, counter_number, name, status, last_seen_at FROM counters WHERE business_id = $1 ORDER BY counter_number ASC',
    [businessId],
  )
  return { ok: true, counters: res.rows }
}

export async function listRemoteConflicts(pool: Pool, businessId: string) {
  const res = await pool.query(
    'SELECT id, entity_type, entity_id, counter_id, conflict_type, local_summary, cloud_summary, resolution, resolved_at FROM sync_conflicts WHERE business_id = $1 ORDER BY resolved_at DESC LIMIT 100',
    [businessId],
  )
  return { ok: true, conflicts: res.rows }
}
