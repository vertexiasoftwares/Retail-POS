import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { AuthError, type AuthenticatedPrincipal } from '../auth/service.mjs'
import { withPgTransaction } from '../db/pool.mjs'
import { encryptNodeSecret, generatePerNodeSecret } from './node-crypto.mjs'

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

export interface SyncConflictRecord {
  entityType: string
  entityId: string
  conflictType: string
  resolution: string
}

export interface SyncPushResult {
  ok: true
  ackedEventIds: string[]
  duplicateEventIds: string[]
  rejectedEvents: Array<{ eventId: string; code: string; message: string }>
  conflicts: SyncConflictRecord[]
  lastBusinessSeq: number
}

export interface SyncPullResult {
  ok: true
  events: Array<{
    cloudSeq: number
    eventId: string
    originSource: string
    counterId: string
    entityType: string
    entityId: string
    operation: string
    payload: Record<string, unknown>
    createdAt: string
  }>
  nextSeq: number
  hasMore: boolean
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

async function allocateBusinessSeq(client: PoolClient, businessId: string): Promise<number> {
  const res = await client.query<{ last_seq: string | number }>(
    `INSERT INTO business_sync_counters (business_id, last_seq, updated_at)
     VALUES ($1, 1, NOW())
     ON CONFLICT (business_id) DO UPDATE SET
       last_seq = business_sync_counters.last_seq + 1,
       updated_at = NOW()
     RETURNING last_seq`,
    [businessId],
  )
  return Number(res.rows[0].last_seq)
}

async function logConflict(
  client: PoolClient,
  params: {
    businessId: string
    entityType: string
    entityId: string
    counterId: string
    eventId: string
    conflictType: string
    localSummary: string
    cloudSummary: string
    resolution: string
  },
): Promise<SyncConflictRecord> {
  await client.query(
    `INSERT INTO sync_conflicts (
       business_id, entity_type, entity_id, counter_id, event_id,
       conflict_type, local_summary, cloud_summary, resolution
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      params.businessId,
      params.entityType,
      params.entityId,
      params.counterId,
      params.eventId,
      params.conflictType,
      params.localSummary,
      params.cloudSummary,
      params.resolution,
    ],
  )
  return {
    entityType: params.entityType,
    entityId: params.entityId,
    conflictType: params.conflictType,
    resolution: params.resolution,
  }
}

async function applyStockMovementRecord(
  client: PoolClient,
  params: {
    businessId: string
    movementId: string
    productId: string
    movementType: string
    quantityDeltaMilli: number
    referenceType: string
    referenceId: string
    counterId: string
    note: string
    occurredAt: string
    eventId: string
  },
): Promise<SyncConflictRecord | null> {
  const ins = await client.query(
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
      params.quantityDeltaMilli,
      params.referenceType,
      params.referenceId,
      params.counterId,
      params.note,
      params.occurredAt,
    ],
  )
  if ((ins.rowCount ?? 0) === 0) return null

  const slRes = await client.query<{ quantity_milli: string | number }>(
    'SELECT quantity_milli FROM stock_levels WHERE business_id = $1 AND product_id = $2 FOR UPDATE',
    [params.businessId, params.productId],
  )
  const currentQty = slRes.rows[0] ? Number(slRes.rows[0].quantity_milli) : 0
  const exactNext = currentQty + params.quantityDeltaMilli

  // Preserve the true algebraic ledger balance (matching SUM(stock_movements)) without silent clamping
  await client.query(
    `INSERT INTO stock_levels (business_id, product_id, quantity_milli, sync_version, updated_at)
     VALUES ($1, $2, $3, 1, $4)
     ON CONFLICT (business_id, product_id) DO UPDATE SET
       quantity_milli = $3,
       sync_version = stock_levels.sync_version + 1,
       updated_at = $4`,
    [params.businessId, params.productId, exactNext, params.occurredAt],
  )

  if (exactNext < 0) {
    return logConflict(client, {
      businessId: params.businessId,
      entityType: 'stock_level',
      entityId: params.productId,
      counterId: params.counterId,
      eventId: params.eventId,
      conflictType: 'negative_stock_detected',
      localSummary: `delta=${params.quantityDeltaMilli} ref=${params.referenceType}:${params.referenceId}`,
      cloudSummary: `before=${currentQty} algebraic_next=${exactNext}`,
      resolution: 'ledger_preserved_flagged_for_owner_review',
    })
  }
  return null
}

async function applyEmbeddedStockMovements(
  client: PoolClient,
  params: {
    businessId: string
    movements: unknown
    movementType: string
    referenceType: string
    referenceId: string
    counterId: string
    note: string
    occurredAt: string
    eventId: string
  },
): Promise<SyncConflictRecord[]> {
  if (!Array.isArray(params.movements) || !params.movements.length) return []
  const conflicts: SyncConflictRecord[] = []
  for (let idx = 0; idx < params.movements.length; idx++) {
    const raw = params.movements[idx] as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object') continue
    const productId = String(raw.productId || '').trim()
    if (!productId) continue
    const movementId = String(raw.movementId || raw.id || `${params.referenceId}-mv-${idx}`).trim()
    const deltaMilli = Math.round(Number(raw.quantityDeltaMilli ?? 0))
    const conflict = await applyStockMovementRecord(client, {
      businessId: params.businessId,
      movementId,
      productId,
      movementType: String(raw.movementType || params.movementType),
      quantityDeltaMilli: deltaMilli,
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      counterId: params.counterId,
      note: String(raw.note || params.note || ''),
      occurredAt: params.occurredAt,
      eventId: params.eventId,
    })
    if (conflict) conflicts.push(conflict)
  }
  return conflicts
}

function extractPaymentMethod(p: Record<string, unknown>): string {
  if (Array.isArray(p.payments) && p.payments.length > 0) {
    const methods = p.payments
      .map(item => (item && typeof item === 'object' ? String((item as Record<string, unknown>).method || '').trim() : ''))
      .filter(Boolean)
    if (methods.length > 0) return methods.join(', ')
  }
  return String(p.paymentMethod || p.refundMethod || 'Cash')
}

function extractLineItems(p: Record<string, unknown>): unknown[] {
  if (Array.isArray(p.lines)) return p.lines
  if (Array.isArray(p.items)) return p.items
  return []
}

function normalizeCounterStatus(rawStatus: unknown, operation: string, isActive?: unknown): 'pending' | 'active' | 'inactive' | 'revoked' {
  if (operation === 'revoke') return 'revoked'
  const s = String(rawStatus || '').trim().toLowerCase()
  if (s === 'pending' || s === 'active' || s === 'inactive' || s === 'revoked') return s
  return isActive === false ? 'inactive' : 'active'
}

async function applyEventToDomainTables(
  client: PoolClient,
  businessId: string,
  evt: IncomingSyncEvent,
  occurredAt: string,
): Promise<SyncConflictRecord[]> {
  const p = evt.payload || {}
  const counterId = String(evt.counterId || p.counterId || 'counter-1')
  const businessDate = String(p.businessDate || occurredAt.slice(0, 10)).slice(0, 10)
  const conflicts: SyncConflictRecord[] = []

  switch (evt.entityType) {
    case 'product': {
      const incomingVer = Number(p.syncVersion ?? 1)
      const existing = await client.query<{ sync_version: number; name: string; selling_price_paisa: string | number }>(
        'SELECT sync_version, name, selling_price_paisa FROM products WHERE business_id = $1 AND id = $2',
        [businessId, evt.entityId],
      )
      const cur = existing.rows[0]
      if (cur && incomingVer < Number(cur.sync_version)) {
        conflicts.push(
          await logConflict(client, {
            businessId,
            entityType: 'product',
            entityId: evt.entityId,
            counterId,
            eventId: evt.eventId,
            conflictType: 'catalog_stale_overwrite',
            localSummary: `incoming v${incomingVer} (${String(p.name ?? evt.entityId)})`,
            cloudSummary: `cloud v${cur.sync_version} (${cur.name}, price=${cur.selling_price_paisa})`,
            resolution: 'cloud_newer_version_preserved',
          }),
        )
        return conflicts
      }

      const isDeleted = evt.operation === 'delete' || p.isDeleted === true
      const costPaisa = Math.round(Number(p.costPricePaisa ?? p.purchasePricePaisa ?? 0))
      const salePaisa = Math.round(Number(p.salePricePaisa ?? p.sellingPricePaisa ?? 0))
      await client.query(
        `INSERT INTO products (
           business_id, id, sku, barcode, name, category, brand, unit,
           purchase_price_paisa, selling_price_paisa, mrp_paisa, low_stock_milli,
           is_active, is_deleted, sync_version, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (business_id, id) DO UPDATE SET
           sku = EXCLUDED.sku,
           barcode = EXCLUDED.barcode,
           name = EXCLUDED.name,
           category = EXCLUDED.category,
           brand = EXCLUDED.brand,
           unit = EXCLUDED.unit,
           purchase_price_paisa = EXCLUDED.purchase_price_paisa,
           selling_price_paisa = EXCLUDED.selling_price_paisa,
           mrp_paisa = EXCLUDED.mrp_paisa,
           low_stock_milli = EXCLUDED.low_stock_milli,
           is_active = EXCLUDED.is_active,
           is_deleted = EXCLUDED.is_deleted,
           sync_version = GREATEST(products.sync_version, EXCLUDED.sync_version),
           updated_at = EXCLUDED.updated_at`,
        [
          businessId,
          evt.entityId,
          String(p.sku || evt.entityId),
          String(p.barcode || ''),
          String(p.name || 'Unnamed Product'),
          String(p.category || ''),
          String(p.brand || ''),
          String(p.unit || 'Piece'),
          costPaisa,
          salePaisa,
          Math.round(Number(p.mrpPaisa ?? 0)),
          Math.round(Number(p.lowStockMilli ?? p.minimumStockMilli ?? 0)),
          p.isActive !== false && !isDeleted,
          isDeleted,
          Math.max(1, incomingVer),
          occurredAt,
        ],
      )

      const openingQty = Math.round(Number(p.openingStockMilli ?? 0))
      if (!cur && !isDeleted && openingQty !== 0) {
        const c = await applyStockMovementRecord(client, {
          businessId,
          movementId: `opening-${evt.entityId}`,
          productId: evt.entityId,
          movementType: 'opening_stock',
          quantityDeltaMilli: openingQty,
          referenceType: 'product_create',
          referenceId: evt.entityId,
          counterId,
          note: 'Initial opening stock',
          occurredAt,
          eventId: evt.eventId,
        })
        if (c) conflicts.push(c)
      }
      return conflicts
    }

    case 'stock_movement': {
      const c = await applyStockMovementRecord(client, {
        businessId,
        movementId: evt.entityId,
        productId: String(p.productId || evt.entityId),
        movementType: String(p.movementType || 'adjustment'),
        quantityDeltaMilli: Math.round(Number(p.quantityDeltaMilli ?? 0)),
        referenceType: String(p.referenceType || ''),
        referenceId: String(p.referenceId || ''),
        counterId,
        note: String(p.note || ''),
        occurredAt,
        eventId: evt.eventId,
      })
      if (c) conflicts.push(c)
      return conflicts
    }

    case 'sale': {
      const saleId = String(p.saleId || evt.entityId)
      const ins = await client.query(
        `INSERT INTO sales (
           business_id, id, invoice_number, business_date, counter_id, cashier_id,
           cashier_name, customer_id, customer_name, payment_method, subtotal_paisa,
           discount_paisa, total_paisa, cost_paisa, status, items, completed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          saleId,
          String(p.invoiceNumber || saleId),
          businessDate,
          counterId,
          String(p.cashierId || 'unknown'),
          String(p.cashierName || ''),
          p.customerId ? String(p.customerId) : null,
          String(p.customerName || 'Walk-in Customer'),
          extractPaymentMethod(p),
          Math.round(Number(p.subtotalPaisa ?? p.totalPaisa ?? 0)),
          Math.round(Number(p.discountPaisa ?? 0)),
          Math.round(Number(p.totalPaisa ?? 0)),
          Math.round(Number(p.costPaisa ?? 0)),
          String(p.status || 'completed'),
          JSON.stringify(extractLineItems(p)),
          String(p.completedAt || occurredAt),
        ],
      )
      if ((ins.rowCount ?? 0) > 0) {
        const embeddedConflicts = await applyEmbeddedStockMovements(client, {
          businessId,
          movements: p.stockMovements,
          movementType: 'sale',
          referenceType: 'sale',
          referenceId: saleId,
          counterId,
          note: String(p.invoiceNumber || saleId),
          occurredAt,
          eventId: evt.eventId,
        })
        conflicts.push(...embeddedConflicts)
      }
      return conflicts
    }

    case 'sale_return': {
      const returnId = String(p.returnId || evt.entityId)
      const ins = await client.query(
        `INSERT INTO sale_returns (
           business_id, id, return_number, sale_id, business_date, counter_id,
           total_paisa, refund_method, reason, items, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          returnId,
          String(p.returnNumber || returnId),
          String(p.saleId || ''),
          businessDate,
          counterId,
          Math.round(Number(p.totalPaisa ?? 0)),
          String(p.refundMethod || 'cash'),
          String(p.note || p.reason || ''),
          JSON.stringify(extractLineItems(p)),
          occurredAt,
        ],
      )
      if ((ins.rowCount ?? 0) > 0) {
        if (p.saleId) {
          const nextStatus = p.saleFullyReturned ? 'returned_full' : 'returned_partial'
          await client.query(
            `UPDATE sales SET status = $1 WHERE business_id = $2 AND id = $3 AND status <> 'voided'`,
            [nextStatus, businessId, String(p.saleId)],
          )
        }
        const embeddedConflicts = await applyEmbeddedStockMovements(client, {
          businessId,
          movements: p.stockMovements,
          movementType: 'sale_return',
          referenceType: 'sale_return',
          referenceId: returnId,
          counterId,
          note: String(p.returnNumber || returnId),
          occurredAt,
          eventId: evt.eventId,
        })
        conflicts.push(...embeddedConflicts)
      }
      return conflicts
    }

    case 'manual_return': {
      const returnId = String(p.returnId || evt.entityId)
      const ins = await client.query(
        `INSERT INTO manual_returns (
           business_id, id, return_number, business_date, counter_id, customer_name,
           total_paisa, refund_method, reason, items, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          returnId,
          String(p.returnNumber || returnId),
          businessDate,
          counterId,
          String(p.customerName || 'Walk-in Customer'),
          Math.round(Number(p.totalPaisa ?? 0)),
          String(p.refundMethod || 'cash'),
          String(p.note || p.reason || ''),
          JSON.stringify(extractLineItems(p)),
          occurredAt,
        ],
      )
      if ((ins.rowCount ?? 0) > 0) {
        const embeddedConflicts = await applyEmbeddedStockMovements(client, {
          businessId,
          movements: p.stockMovements,
          movementType: 'manual_return',
          referenceType: 'manual_return',
          referenceId: returnId,
          counterId,
          note: String(p.returnNumber || returnId),
          occurredAt,
          eventId: evt.eventId,
        })
        conflicts.push(...embeddedConflicts)
      }
      return conflicts
    }

    case 'expense': {
      if (evt.operation === 'reverse') {
        const targetId = p.reversalOf ? String(p.reversalOf) : p.originalExpenseId ? String(p.originalExpenseId) : ''
        let reversedOriginal = false
        if (targetId) {
          const upd = await client.query(
            `UPDATE expenses SET status = 'reversed', reversal_reason = $1 WHERE business_id = $2 AND id = $3`,
            [String(p.reason || p.note || 'Reversed'), businessId, targetId],
          )
          reversedOriginal = (upd.rowCount ?? 0) > 0
        }
        await client.query(
          `INSERT INTO expenses (
             business_id, id, expense_number, business_date, category, description,
             method, amount_paisa, status, reversal_of, reversal_reason, occurred_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'reversed',$9,$10,$11)
           ON CONFLICT (business_id, id) DO NOTHING`,
          [
            businessId,
            evt.entityId,
            String(p.expenseNumber || evt.entityId),
            businessDate,
            String(p.category || 'Reversal'),
            String(p.description || ''),
            String(p.method || 'cash'),
            Math.max(0, Math.round(Number(p.amountPaisa ?? 0))),
            targetId || null,
            String(p.reason || p.note || 'Reversed'),
            occurredAt,
          ],
        )
        if (targetId && !reversedOriginal) {
          conflicts.push(
            await logConflict(client, {
              businessId,
              entityType: 'expense',
              entityId: targetId,
              counterId,
              eventId: evt.eventId,
              conflictType: 'out_of_order_expense_reversal',
              localSummary: `reversal=${evt.entityId} target=${targetId}`,
              cloudSummary: 'original expense not yet synced',
              resolution: 'reversal_recorded_pending_original',
            }),
          )
        }
        return conflicts
      }

      // Check if an out-of-order reversal already arrived for this expense
      const priorReversal = await client.query(
        'SELECT 1 FROM expenses WHERE business_id = $1 AND reversal_of = $2 LIMIT 1',
        [businessId, evt.entityId],
      )
      const status = (priorReversal.rowCount ?? 0) > 0 ? 'reversed' : String(p.status || 'posted')
      await client.query(
        `INSERT INTO expenses (
           business_id, id, expense_number, business_date, category, description,
           method, amount_paisa, status, occurred_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          evt.entityId,
          String(p.expenseNumber || evt.entityId),
          businessDate,
          String(p.category || 'General'),
          String(p.description || ''),
          String(p.method || 'cash'),
          Math.max(0, Math.round(Number(p.amountPaisa ?? 0))),
          status,
          occurredAt,
        ],
      )
      return conflicts
    }

    case 'customer': {
      await client.query(
        `INSERT INTO customers (business_id, id, name, phone, balance_paisa, is_walk_in, is_active, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (business_id, id) DO UPDATE SET
           name = EXCLUDED.name,
           phone = EXCLUDED.phone,
           balance_paisa = EXCLUDED.balance_paisa,
           is_active = EXCLUDED.is_active,
           updated_at = EXCLUDED.updated_at`,
        [
          businessId,
          evt.entityId,
          String(p.name || 'Customer'),
          String(p.phone || ''),
          Math.round(Number(p.balancePaisa ?? 0)),
          Boolean(p.isWalkIn),
          p.isActive !== false,
          occurredAt,
        ],
      )
      return conflicts
    }

    case 'customer_receipt': {
      await client.query(
        `INSERT INTO customer_receipts (business_id, id, receipt_number, customer_id, business_date, amount_paisa, method, note, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          evt.entityId,
          String(p.receiptNumber || evt.entityId),
          String(p.customerId || ''),
          businessDate,
          Math.round(Number(p.amountPaisa ?? 0)),
          String(p.method || 'cash'),
          String(p.note || ''),
          occurredAt,
        ],
      )
      return conflicts
    }

    case 'supplier': {
      const active = evt.operation === 'deactivate' || evt.operation === 'delete' ? false : p.isActive !== false
      await client.query(
        `INSERT INTO suppliers (business_id, id, name, phone, balance_paisa, is_active, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (business_id, id) DO UPDATE SET
           name = CASE WHEN $6 = FALSE AND suppliers.name <> '' THEN suppliers.name ELSE EXCLUDED.name END,
           phone = CASE WHEN $6 = FALSE AND suppliers.phone <> '' THEN suppliers.phone ELSE EXCLUDED.phone END,
           balance_paisa = EXCLUDED.balance_paisa,
           is_active = EXCLUDED.is_active,
           updated_at = EXCLUDED.updated_at`,
        [
          businessId,
          evt.entityId,
          String(p.name || 'Supplier'),
          String(p.phone || ''),
          Math.round(Number(p.balancePaisa ?? 0)),
          active,
          occurredAt,
        ],
      )
      return conflicts
    }

    case 'purchase': {
      const ins = await client.query(
        `INSERT INTO purchases (business_id, id, purchase_number, supplier_id, supplier_name, business_date, total_paisa, paid_paisa, status, items, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          evt.entityId,
          String(p.purchaseNumber || evt.entityId),
          p.supplierId ? String(p.supplierId) : null,
          String(p.supplierName || ''),
          businessDate,
          Math.round(Number(p.totalPaisa ?? 0)),
          Math.round(Number(p.paidPaisa ?? 0)),
          String(p.status || 'received'),
          JSON.stringify(extractLineItems(p)),
          occurredAt,
        ],
      )
      if ((ins.rowCount ?? 0) > 0) {
        const embeddedConflicts = await applyEmbeddedStockMovements(client, {
          businessId,
          movements: p.stockMovements,
          movementType: 'purchase',
          referenceType: 'purchase',
          referenceId: evt.entityId,
          counterId,
          note: String(p.purchaseNumber || evt.entityId),
          occurredAt,
          eventId: evt.eventId,
        })
        conflicts.push(...embeddedConflicts)
      }
      return conflicts
    }

    case 'supplier_payment': {
      await client.query(
        `INSERT INTO supplier_payments (business_id, id, payment_number, supplier_id, business_date, amount_paisa, method, note, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          evt.entityId,
          String(p.paymentNumber || evt.entityId),
          String(p.supplierId || ''),
          businessDate,
          Math.round(Number(p.amountPaisa ?? 0)),
          String(p.method || 'cash'),
          String(p.note || ''),
          occurredAt,
        ],
      )
      return conflicts
    }

    case 'cash_shift': {
      const openedBy = String(p.cashierId || p.openedBy || 'unknown')
      const openingFloatPaisa = Math.round(Number(p.openingCashPaisa ?? p.openingFloatPaisa ?? 0))
      const closingCashPaisa =
        p.actualCashPaisa != null
          ? Math.round(Number(p.actualCashPaisa))
          : p.closingCashPaisa != null
            ? Math.round(Number(p.closingCashPaisa))
            : null
      const expectedCashPaisa = p.expectedCashPaisa != null ? Math.round(Number(p.expectedCashPaisa)) : null
      const status =
        evt.operation === 'force_close'
          ? 'force_closed'
          : evt.operation === 'close' || p.status === 'closed'
            ? 'closed'
            : 'open'

      await client.query(
        `INSERT INTO cash_shifts (business_id, id, counter_id, opened_by, closed_by, opening_float_paisa, closing_cash_paisa, expected_cash_paisa, status, opened_at, closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (business_id, id) DO UPDATE SET
           closed_by = COALESCE(EXCLUDED.closed_by, cash_shifts.closed_by),
           closing_cash_paisa = COALESCE(EXCLUDED.closing_cash_paisa, cash_shifts.closing_cash_paisa),
           expected_cash_paisa = COALESCE(EXCLUDED.expected_cash_paisa, cash_shifts.expected_cash_paisa),
           status = EXCLUDED.status,
           closed_at = COALESCE(EXCLUDED.closed_at, cash_shifts.closed_at)`,
        [
          businessId,
          evt.entityId,
          counterId,
          openedBy,
          p.closedBy ? String(p.closedBy) : null,
          openingFloatPaisa,
          closingCashPaisa,
          expectedCashPaisa,
          status,
          String(p.openedAt || occurredAt),
          p.closedAt ? String(p.closedAt) : null,
        ],
      )
      return conflicts
    }

    case 'cash_movement': {
      await client.query(
        `INSERT INTO cash_movements (business_id, id, shift_id, counter_id, movement_type, amount_paisa, note, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (business_id, id) DO NOTHING`,
        [
          businessId,
          evt.entityId,
          String(p.shiftId || ''),
          counterId,
          String(p.movementType || 'in'),
          Math.round(Number(p.amountPaisa ?? 0)),
          String(p.reason ?? p.note ?? ''),
          occurredAt,
        ],
      )
      return conflicts
    }

    case 'counter': {
      const status = normalizeCounterStatus(p.status, evt.operation, p.isActive)
      await client.query(
        `INSERT INTO counters (business_id, id, counter_number, name, status, last_seen_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6)
         ON CONFLICT (business_id, id) DO UPDATE SET
           name = EXCLUDED.name,
           status = EXCLUDED.status,
           last_seen_at = COALESCE(EXCLUDED.last_seen_at, counters.last_seen_at),
           sync_version = counters.sync_version + 1,
           updated_at = EXCLUDED.updated_at`,
        [
          businessId,
          evt.entityId,
          Math.max(1, Math.round(Number(p.counterNumber ?? 1))),
          String(p.name || 'Counter'),
          status,
          p.lastSeenAt ? String(p.lastSeenAt) : occurredAt,
        ],
      )
      return conflicts
    }

    case 'business_profile': {
      const nextName = p.businessName ? String(p.businessName) : p.name ? String(p.name) : null
      await client.query(
        'UPDATE businesses SET name = COALESCE($1, name), city = COALESCE($2, city), phone = COALESCE($3, phone), updated_at = $4 WHERE id = $5',
        [nextName, p.city ? String(p.city) : null, p.phone ? String(p.phone) : null, occurredAt, businessId],
      )
      return conflicts
    }

    default:
      // e.g. 'user': recorded in sync_events only; see docs/STAFF_CLOUD_SYNC_DESIGN.md
      return conflicts
  }
}

export async function registerSyncNode(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  input: {
    nodeId?: string
    shopUuid?: string
    deviceName?: string
    appVersion?: string
    platform?: string
  } = {},
): Promise<{
  ok: true
  businessId: string
  shopUuid: string
  nodeId: string
  deviceId: string
  nodeSecret: string
  credentialIssuedAt: string
}> {
  if (principal.role !== 'OWNER') {
    throw new AuthError(403, 'Forbidden', 'Only the business Owner can link a POS node.')
  }

  const requestedShop = String(input.shopUuid || '').trim().toLowerCase()
  if (requestedShop && requestedShop !== principal.shopUuid.toLowerCase()) {
    throw new AuthError(403, 'CrossTenantForbidden', 'Cannot link a node to an external business.')
  }

  const nodeId = String(input.nodeId || '').trim()
  if (!nodeId || nodeId.length > 120) {
    throw new AuthError(400, 'InvalidNodeId', 'A valid node identifier is required.')
  }

  const deviceName = String(input.deviceName || 'Shop Main PC').trim().slice(0, 100) || 'Shop Main PC'
  const appVersion = String(input.appVersion || '1.0.0').trim().slice(0, 30)
  const platform = String(input.platform || 'win32').trim().slice(0, 60)
  const nodeSecret = generatePerNodeSecret()
  const encryptedSecret = encryptNodeSecret(nodeSecret)
  const issuedAt = new Date().toISOString()

  return withPgTransaction(async client => {
    await client.query(
      `INSERT INTO counters (business_id, id, counter_number, name, status)
       VALUES ($1, 'counter-1', 1, 'Main Counter', 'active')
       ON CONFLICT (business_id, id) DO NOTHING`,
      [principal.businessId],
    )

    const existingDev = await client.query<{ id: string; is_revoked: boolean }>(
      'SELECT id, is_revoked FROM devices WHERE business_id = $1 AND node_id = $2 LIMIT 1',
      [principal.businessId, nodeId],
    )
    if (existingDev.rows[0]?.is_revoked) {
      throw new AuthError(403, 'NodeRevoked', 'This POS node was revoked. Use a new node ID or unrevoke it first.')
    }

    const devRes = await client.query<{ id: string }>(
      `INSERT INTO devices (
         business_id, user_id, device_type, device_name, node_id, platform, app_version,
         is_revoked, node_secret_enc, credential_issued_at, last_seen_at
       ) VALUES ($1, $2, 'desktop_pos', $3, $4, $5, $6, FALSE, $7, $8, NOW())
       ON CONFLICT (business_id, node_id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         device_name = EXCLUDED.device_name,
         platform = EXCLUDED.platform,
         app_version = EXCLUDED.app_version,
         node_secret_enc = EXCLUDED.node_secret_enc,
         credential_issued_at = EXCLUDED.credential_issued_at,
         last_seen_at = NOW()
       RETURNING id`,
      [principal.businessId, principal.userId, deviceName, nodeId, platform, appVersion, encryptedSecret, issuedAt],
    )
    const deviceId = devRes.rows[0].id

    await client.query(
      `INSERT INTO sync_checkpoints (business_id, node_id, last_sync_at, status, updated_at)
       VALUES ($1, $2, NOW(), 'healthy', NOW())
       ON CONFLICT (business_id, node_id) DO UPDATE SET
         last_sync_at = NOW(),
         status = 'healthy',
         updated_at = NOW()`,
      [principal.businessId, nodeId],
    )

    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1, $2, $3, 'Security', 'sync.node_linked', $4, $5::jsonb)`,
      [principal.businessId, principal.userId, deviceId, nodeId, JSON.stringify({ deviceName, appVersion })],
    )

    return {
      ok: true,
      businessId: principal.businessId,
      shopUuid: principal.shopUuid,
      nodeId,
      deviceId,
      nodeSecret,
      credentialIssuedAt: issuedAt,
    }
  }, pool)
}

export async function pushSyncBatch(
  pool: Pool,
  context: { businessId: string; nodeId: string },
  events: IncomingSyncEvent[],
): Promise<SyncPushResult> {
  if (!Array.isArray(events)) {
    throw new AuthError(400, 'InvalidSyncPayload', 'events array is required.')
  }
  if (events.length > 200) {
    throw new AuthError(400, 'BatchTooLarge', 'Maximum 200 sync events per push request.')
  }

  return withPgTransaction(async client => {
    const ackedEventIds: string[] = []
    const duplicateEventIds: string[] = []
    const rejectedEvents: Array<{ eventId: string; code: string; message: string }> = []
    const conflicts: SyncConflictRecord[] = []
    let lastBusinessSeq = 0

    for (let i = 0; i < events.length; i++) {
      const evt = events[i]
      const eventId = String(evt?.eventId || '').trim()
      if (!eventId || !evt?.entityType || !evt?.entityId || !evt?.operation) {
        rejectedEvents.push({ eventId: eventId || `index-${i}`, code: 'MalformedEvent', message: 'Missing required sync event fields.' })
        continue
      }

      const payloadHash = evt.payloadHash && /^[a-f0-9]{64}$/i.test(evt.payloadHash)
        ? evt.payloadHash.toLowerCase()
        : computePayloadHash(evt.payload)

      const existing = await client.query<{ payload_hash: string; business_seq: string | number | null }>(
        'SELECT payload_hash, business_seq FROM sync_events WHERE business_id = $1 AND event_id = $2 LIMIT 1',
        [context.businessId, eventId],
      )

      if ((existing.rowCount ?? 0) > 0) {
        const row = existing.rows[0]
        if (row.payload_hash === payloadHash) {
          ackedEventIds.push(eventId)
          duplicateEventIds.push(eventId)
          if (row.business_seq) lastBusinessSeq = Math.max(lastBusinessSeq, Number(row.business_seq))
        } else {
          const conflict = await logConflict(client, {
            businessId: context.businessId,
            entityType: evt.entityType,
            entityId: evt.entityId,
            counterId: String(evt.counterId || 'counter-1'),
            eventId,
            conflictType: 'event_payload_mismatch',
            localSummary: `hash=${payloadHash}`,
            cloudSummary: `existing_hash=${row.payload_hash}`,
            resolution: 'rejected_mismatched_replay',
          })
          conflicts.push(conflict)
          rejectedEvents.push({ eventId, code: 'PayloadHashMismatch', message: 'Event ID already exists with a different payload hash.' })
        }
        continue
      }

      const spName = `sp_evt_${i}`
      await client.query(`SAVEPOINT ${spName}`)
      try {
        const occurredAt = String(evt.occurredAt || evt.createdAt || new Date().toISOString())
        const evtConflicts = await applyEventToDomainTables(client, context.businessId, evt, occurredAt)
        if (evtConflicts.length) conflicts.push(...evtConflicts)

        const bSeq = await allocateBusinessSeq(client, context.businessId)
        lastBusinessSeq = Math.max(lastBusinessSeq, bSeq)

        await client.query(
          `INSERT INTO sync_events (
             business_id, business_seq, event_id, entity_type, entity_id,
             operation, counter_id, node_id, sync_epoch, payload, payload_hash,
             origin_source, occurred_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,'local',$12)`,
          [
            context.businessId,
            bSeq,
            eventId,
            evt.entityType,
            evt.entityId,
            evt.operation,
            String(evt.counterId || 'counter-1'),
            context.nodeId,
            Math.max(1, Math.round(Number(evt.syncEpoch ?? 1))),
            JSON.stringify(evt.payload ?? {}),
            payloadHash,
            occurredAt,
          ],
        )

        await client.query(`RELEASE SAVEPOINT ${spName}`)
        ackedEventIds.push(eventId)
      } catch (err: unknown) {
        await client.query(`ROLLBACK TO SAVEPOINT ${spName}`)
        await client.query(`RELEASE SAVEPOINT ${spName}`)
        rejectedEvents.push({
          eventId,
          code: 'EventApplyFailed',
          message: err instanceof Error ? err.message : 'Failed to apply sync event.',
        })
      }
    }

    await client.query(
      `INSERT INTO sync_checkpoints (business_id, node_id, last_pushed_seq, last_sync_at, status, updated_at)
       VALUES ($1, $2, $3, NOW(), 'healthy', NOW())
       ON CONFLICT (business_id, node_id) DO UPDATE SET
         last_pushed_seq = GREATEST(sync_checkpoints.last_pushed_seq, EXCLUDED.last_pushed_seq),
         last_sync_at = NOW(),
         status = 'healthy',
         last_error = NULL,
         updated_at = NOW()`,
      [context.businessId, context.nodeId, lastBusinessSeq],
    )

    return {
      ok: true,
      ackedEventIds,
      duplicateEventIds,
      rejectedEvents,
      conflicts,
      lastBusinessSeq,
    }
  }, pool)
}

export async function pullSyncEvents(
  pool: Pool,
  context: { businessId: string; nodeId: string },
  params: { sinceSeq?: number; limit?: number; originFilter?: 'all' | 'cloud_owner' | 'exclude_self' } = {},
): Promise<SyncPullResult> {
  const sinceSeq = Math.max(0, Math.floor(Number(params.sinceSeq ?? 0) || 0))
  const limit = Math.max(1, Math.min(200, Math.floor(Number(params.limit ?? 100) || 100)))
  const originFilter = params.originFilter ?? 'cloud_owner'

  let whereExtra = ''
  const queryParams: unknown[] = [context.businessId, sinceSeq]
  if (originFilter === 'cloud_owner') {
    whereExtra = "AND origin_source = 'cloud_owner'"
  } else if (originFilter === 'exclude_self') {
    whereExtra = 'AND node_id <> $4'
  }
  queryParams.push(limit + 1)
  if (originFilter === 'exclude_self') {
    queryParams.push(context.nodeId)
  }

  const res = await pool.query<{
    business_seq: string | number
    event_id: string
    origin_source: string
    counter_id: string
    entity_type: string
    entity_id: string
    operation: string
    payload: Record<string, unknown>
    occurred_at: Date
  }>(
    `SELECT business_seq, event_id, origin_source, counter_id, entity_type, entity_id, operation, payload, occurred_at
     FROM sync_events
     WHERE business_id = $1 AND business_seq > $2 ${whereExtra}
     ORDER BY business_seq ASC
     LIMIT $3`,
    queryParams,
  )

  const hasMore = res.rows.length > limit
  const slice = hasMore ? res.rows.slice(0, limit) : res.rows
  const events = slice.map(r => ({
    cloudSeq: Number(r.business_seq),
    eventId: r.event_id,
    originSource: r.origin_source,
    counterId: r.counter_id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    operation: r.operation,
    payload: r.payload,
    createdAt: new Date(r.occurred_at).toISOString(),
  }))

  const nextSeq = events.length ? events[events.length - 1].cloudSeq : sinceSeq

  if (events.length > 0) {
    await pool.query(
      `INSERT INTO sync_checkpoints (business_id, node_id, last_pulled_seq, last_sync_at, status, updated_at)
       VALUES ($1, $2, $3, NOW(), 'healthy', NOW())
       ON CONFLICT (business_id, node_id) DO UPDATE SET
         last_pulled_seq = GREATEST(sync_checkpoints.last_pulled_seq, EXCLUDED.last_pulled_seq),
         last_sync_at = NOW(),
         updated_at = NOW()`,
      [context.businessId, context.nodeId, nextSeq],
    )
  }

  return {
    ok: true,
    events,
    nextSeq,
    hasMore,
  }
}

export async function getSyncStatus(pool: Pool, businessId: string) {
  const [seqRes, cpRes, confRes, countsRes] = await Promise.all([
    pool.query<{ last_seq: string | number }>('SELECT last_seq FROM business_sync_counters WHERE business_id = $1', [businessId]),
    pool.query(
      'SELECT node_id, last_pushed_seq, last_pulled_seq, last_sync_at, status, last_error FROM sync_checkpoints WHERE business_id = $1 ORDER BY last_sync_at DESC NULLS LAST',
      [businessId],
    ),
    pool.query(
      'SELECT id, entity_type, entity_id, counter_id, conflict_type, resolution, resolved_at FROM sync_conflicts WHERE business_id = $1 ORDER BY resolved_at DESC LIMIT 10',
      [businessId],
    ),
    pool.query<{ sales_count: number; products_count: number; events_count: number }>(
      `SELECT
         (SELECT count(*)::int FROM sales WHERE business_id = $1) AS sales_count,
         (SELECT count(*)::int FROM products WHERE business_id = $1 AND is_deleted = FALSE) AS products_count,
         (SELECT count(*)::int FROM sync_events WHERE business_id = $1) AS events_count`,
      [businessId],
    ),
  ])

  const checkpoints = cpRes.rows.map(r => ({
    nodeId: r.node_id,
    lastPushedSeq: Number(r.last_pushed_seq),
    lastPulledSeq: Number(r.last_pulled_seq),
    lastSyncAt: r.last_sync_at,
    status: r.status,
    lastError: r.last_error,
  }))

  return {
    ok: true,
    latestBusinessSeq: seqRes.rows[0] ? Number(seqRes.rows[0].last_seq) : 0,
    lastSyncAt: checkpoints[0]?.lastSyncAt ?? null,
    checkpoints,
    recentConflictsCount: confRes.rowCount ?? 0,
    recentConflicts: confRes.rows,
    counts: countsRes.rows[0] ?? { sales_count: 0, products_count: 0, events_count: 0 },
  }
}

export interface ProvisionStaffInput {
  localUserId: string
  username: string
  fullName: string
  role: string
  isActive: boolean
  allowedTabs?: string[]
  mustChangePassword?: boolean
  expectedSecurityVersion?: number
  passwordHash?: string
}

const SCRYPT_FORMAT_RE = /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/
const USERNAME_FORMAT_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/

export async function provisionStaffUsers(
  pool: Pool,
  nodeCtx: { businessId: string; nodeId: string },
  users: ProvisionStaffInput[],
): Promise<{
  ok: true
  provisionedCount: number
  conflicts: Array<{ localUserId: string; reason: string }>
}> {
  if (!Array.isArray(users)) {
    throw new AuthError(400, 'ValidationError', 'users array is required.')
  }
  if (users.length > 200) {
    throw new AuthError(400, 'BatchTooLarge', 'Maximum 200 staff records per batch.')
  }

  const conflicts: Array<{ localUserId: string; reason: string }> = []
  let provisionedCount = 0

  await withPgTransaction(async client => {
    for (const u of users) {
      const localUserId = String(u.localUserId || '').trim()
      const username = String(u.username || '').trim().toLowerCase()
      const fullName = String(u.fullName || '').trim().slice(0, 100)
      const role = String(u.role || '').trim().toUpperCase()
      if (!localUserId || !USERNAME_FORMAT_RE.test(username) || !fullName) {
        conflicts.push({ localUserId: localUserId || 'unknown', reason: 'Invalid localUserId, username, or fullName.' })
        continue
      }
      if (role === 'OWNER') {
        throw new AuthError(403, 'OwnerElevationForbidden', 'Linked POS nodes cannot provision or modify OWNER credentials.')
      }
      if (role !== 'MANAGER' && role !== 'CASHIER' && role !== 'INVENTORY' && role !== 'STAFF') {
        conflicts.push({ localUserId, reason: `Unsupported role '${role}'.` })
        continue
      }
      if (u.passwordHash !== undefined && !SCRYPT_FORMAT_RE.test(u.passwordHash)) {
        conflicts.push({ localUserId, reason: 'Invalid scrypt-v1 passwordHash format.' })
        continue
      }

      const existing = await client.query<{
        user_id: string
        role_code: string
        is_active: boolean
        security_version: number
      }>(
        `SELECT user_id, role_code, is_active, COALESCE(security_version, credential_version) AS security_version
         FROM business_memberships
         WHERE business_id = $1 AND (local_user_id = $2 OR LOWER(username) = $3)
         FOR UPDATE`,
        [nodeCtx.businessId, localUserId, username],
      )

      const row = existing.rows[0]
      if (row) {
        if (row.role_code === 'OWNER') {
          throw new AuthError(403, 'OwnerElevationForbidden', 'Linked POS nodes cannot modify an existing OWNER account.')
        }
        if (role === 'MANAGER' && row.role_code !== 'MANAGER') {
          throw new AuthError(403, 'ManagerElevationForbidden', 'Linked POS nodes cannot elevate a staff member to MANAGER without Owner authorization.')
        }
        const isDeactivating = u.isActive === false && row.is_active === true
        if (!isDeactivating && u.expectedSecurityVersion != null && Number(u.expectedSecurityVersion) !== Number(row.security_version)) {
          conflicts.push({ localUserId, reason: 'SecurityVersionConflict' })
          continue
        }

        await client.query(
          `UPDATE users
           SET full_name = $1,
               is_active = $2,
               password_hash = COALESCE($3, password_hash),
               updated_at = NOW()
           WHERE id = $4`,
          [fullName, Boolean(u.isActive), u.passwordHash ?? null, row.user_id],
        )

        const securityChanged = Boolean(u.passwordHash) || row.role_code !== role || row.is_active !== Boolean(u.isActive)
        await client.query(
          `UPDATE business_memberships
           SET local_user_id = $1,
               username = $2,
               role_code = $3,
               is_active = $4,
               allowed_tabs = COALESCE($5::jsonb, allowed_tabs),
               must_change_password = COALESCE($6, must_change_password),
               security_version = security_version + $7,
               credential_version = credential_version + $7,
               profile_revision = profile_revision + 1,
               updated_at = NOW()
           WHERE business_id = $8 AND user_id = $9`,
          [
            localUserId,
            username,
            role,
            Boolean(u.isActive),
            Array.isArray(u.allowedTabs) ? JSON.stringify(u.allowedTabs.map(String)) : null,
            u.mustChangePassword ?? null,
            securityChanged ? 1 : 0,
            nodeCtx.businessId,
            row.user_id,
          ],
        )

        if (securityChanged) {
          await client.query(
            'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL',
            [row.user_id, nodeCtx.businessId],
          )
        }
        provisionedCount += 1
      } else {
        if (role === 'MANAGER') {
          throw new AuthError(403, 'ManagerElevationForbidden', 'Linked POS nodes cannot create MANAGER accounts without Owner authorization.')
        }
        if (!u.passwordHash) {
          conflicts.push({ localUserId, reason: 'Initial provisioning requires a scrypt-v1 passwordHash.' })
          continue
        }
        const userIns = await client.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, is_active, email_verified)
           VALUES (NULL, $1, $2, $3, FALSE)
           RETURNING id`,
          [fullName, u.passwordHash, Boolean(u.isActive)],
        )
        await client.query(
          `INSERT INTO business_memberships (
             business_id, user_id, role_code, local_user_id, username, allowed_tabs,
             is_active, must_change_password, security_version, profile_revision, credential_version
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, 1, 1, 1)`,
          [
            nodeCtx.businessId,
            userIns.rows[0].id,
            role,
            localUserId,
            username,
            Array.isArray(u.allowedTabs) ? JSON.stringify(u.allowedTabs.map(String)) : null,
            Boolean(u.isActive),
            Boolean(u.mustChangePassword),
          ],
        )
        provisionedCount += 1
      }
    }
  }, pool)

  return { ok: true, provisionedCount, conflicts }
}

export interface SyncedStaffCredential {
  localUserId: string
  username: string
  fullName: string
  role: string
  isActive: boolean
  mustChangePassword: boolean
  securityVersion: number
  allowedTabs?: string[]
  passwordHash: string
}

export async function pullStaffCredentials(
  pool: Pool,
  nodeCtx: { businessId: string; nodeId: string },
): Promise<{ ok: true; credentials: SyncedStaffCredential[] }> {
  const res = await pool.query<{
    local_user_id: string | null
    user_id: string
    username: string | null
    full_name: string
    role_code: string
    is_active: boolean
    must_change_password: boolean
    security_version: number
    allowed_tabs: unknown
    password_hash: string
  }>(
    `SELECT m.local_user_id, m.user_id, m.username, u.full_name, m.role_code,
            m.is_active, COALESCE(m.must_change_password, FALSE) AS must_change_password,
            COALESCE(m.security_version, m.credential_version) AS security_version,
            m.allowed_tabs, u.password_hash
     FROM business_memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.business_id = $1
       AND m.role_code <> 'OWNER'
       AND m.username IS NOT NULL`,
    [nodeCtx.businessId],
  )

  const credentials: SyncedStaffCredential[] = res.rows.map(r => ({
    localUserId: String(r.local_user_id || r.user_id),
    username: String(r.username || ''),
    fullName: String(r.full_name),
    role: String(r.role_code),
    isActive: Boolean(r.is_active),
    mustChangePassword: Boolean(r.must_change_password),
    securityVersion: Number(r.security_version ?? 1),
    allowedTabs: Array.isArray(r.allowed_tabs) ? r.allowed_tabs.map(String) : undefined,
    passwordHash: String(r.password_hash),
  }))

  return { ok: true, credentials }
}

export async function syncOwnerCredentials(
  pool: Pool,
  nodeCtx: { businessId: string; nodeId: string },
  input: { localUserId?: unknown; username?: unknown; fullName?: unknown; passwordHash?: unknown },
): Promise<{ ok: true; updated: boolean; securityVersion: number }> {
  const localUserId = String(input.localUserId || '').trim()
  const username = String(input.username || '').trim().toLowerCase()
  const fullName = String(input.fullName || '').trim().slice(0, 100)
  const passwordHash = String(input.passwordHash || '').trim()

  if (!localUserId || !USERNAME_FORMAT_RE.test(username) || !fullName) {
    throw new AuthError(400, 'ValidationError', 'Valid localUserId, username, and fullName are required.')
  }
  if (!SCRYPT_FORMAT_RE.test(passwordHash)) {
    throw new AuthError(400, 'ValidationError', 'Valid scrypt-v1 passwordHash is required.')
  }

  return withPgTransaction(async client => {
    const ownerRes = await client.query<{
      user_id: string
      username: string | null
      role_code: string
      security_version: number
    }>(
      `SELECT user_id, username, role_code, COALESCE(security_version, credential_version) AS security_version
       FROM business_memberships
       WHERE business_id = $1 AND local_user_id = $2 AND role_code = 'OWNER'
       FOR UPDATE`,
      [nodeCtx.businessId, localUserId],
    )
    const owner = ownerRes.rows[0]
    if (!owner) {
      throw new AuthError(404, 'OwnerNotFound', 'Matching Owner membership not found for this business.')
    }

    const dup = await client.query(
      `SELECT 1 FROM business_memberships
       WHERE business_id = $1 AND LOWER(username) = $2 AND local_user_id <> $3
       LIMIT 1`,
      [nodeCtx.businessId, username, localUserId],
    )
    if ((dup.rowCount ?? 0) > 0) {
      throw new AuthError(409, 'UsernameExists', 'Username is already in use by another member in this shop.')
    }

    await client.query(
      `UPDATE users
       SET full_name = $1,
           password_hash = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [fullName, passwordHash, owner.user_id],
    )

    const updMem = await client.query<{ security_version: number }>(
      `UPDATE business_memberships
       SET username = $1,
           security_version = COALESCE(security_version, credential_version) + 1,
           credential_version = COALESCE(security_version, credential_version) + 1,
           profile_revision = profile_revision + 1,
           updated_at = NOW()
       WHERE business_id = $2 AND user_id = $3 AND role_code = 'OWNER'
       RETURNING security_version`,
      [username, nodeCtx.businessId, owner.user_id],
    )
    const nextVersion = Number(updMem.rows[0]?.security_version ?? Number(owner.security_version) + 1)

    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, category, action, target_id, metadata)
       VALUES ($1, $2, 'Security', 'sync.owner_credentials_updated', $3, $4::jsonb)`,
      [nodeCtx.businessId, owner.user_id, owner.user_id, JSON.stringify({ nodeId: nodeCtx.nodeId, username })],
    )

    return { ok: true, updated: true, securityVersion: nextVersion }
  }, pool)
}
