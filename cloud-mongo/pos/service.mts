import { randomUUID } from 'node:crypto'
import type { Db } from 'mongodb'
import { getBusinessDb, type MongoCloudContext } from '../db/client.mjs'
import { AuthError, assertCanManageTargetRole, normalizeCloudRole, type AuthenticatedPrincipal } from '../auth/errors.mjs'
import { hashPassword } from '../auth/crypto.mjs'

async function appendBusinessSyncEvent(
  db: Db,
  entityType: string,
  entityId: string,
  operation: string,
  payload: Record<string, unknown>,
  eventId = randomUUID(),
): Promise<number> {
  const counter = await db.collection<any>('sync_counters').findOneAndUpdate(
    { _id: 'seq' as any },
    { $inc: { lastSeq: 1 }, $set: { updatedAt: new Date().toISOString() } },
    { upsert: true, returnDocument: 'after' },
  )
  const cloudSeq = Number(counter?.lastSeq ?? 1)
  await db.collection('sync_events').insertOne({
    eventId,
    cloudSeq,
    originSource: 'cloud',
    counterId: 'cloud-remote',
    entityType,
    entityId,
    operation,
    payload,
    createdAt: new Date().toISOString(),
  })
  return cloudSeq
}

export async function listRemoteSales(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const sales = await db.collection('sales').find().sort({ completedAt: -1 }).limit(200).toArray()
  return { sales }
}

export async function getRemoteSaleDetail(ctx: MongoCloudContext, businessId: string, saleId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const sale = await db.collection('sales').findOne({ id: saleId })
  if (!sale) throw new AuthError(404, 'NotFound', 'Sale not found.')
  const items = await db.collection('sale_items').find({ saleId }).toArray()
  return { sale, items }
}

export async function createRemoteSale(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db, business } = await getBusinessDb(ctx, principal.businessId)
  const saleId = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const items = Array.isArray(input.items) ? input.items : []
  if (!items.length) throw new AuthError(400, 'ValidationError', 'Sale must contain at least one item.')

  const existing = await db.collection('sales').findOne({ id: saleId })
  if (existing) return { ok: true, sale: existing, duplicate: true }

  let subtotalPaisa = 0
  let costPaisa = 0
  for (const item of items) {
    const productId = String(item.productId)
    const qtyMilli = Number(item.quantityMilli ?? item.qtyMilli ?? 0)
    if (!productId || qtyMilli <= 0) throw new AuthError(400, 'ValidationError', 'Invalid sale item quantity.')
    const stock = await db.collection<any>('stock_levels').findOne({ productId })
    const available = Number(stock?.quantityMilli ?? 0)
    if (!business.allowNegativeStock && available < qtyMilli) {
      throw new AuthError(409, 'InsufficientStock', 'Insufficient stock for product.')
    }
    const unitPrice = Number(item.unitPricePaisa ?? 0)
    const unitCost = Number(item.unitCostPaisa ?? 0)
    subtotalPaisa += Math.round((unitPrice * qtyMilli) / 1000)
    costPaisa += Math.round((unitCost * qtyMilli) / 1000)
  }

  const discountPaisa = Number(input.discountPaisa ?? 0)
  const totalPaisa = Math.max(0, subtotalPaisa - discountPaisa)
  const invoiceNumber = String(input.invoiceNumber || `INV-${Date.now()}`)

  for (const item of items) {
    const qtyMilli = Number(item.quantityMilli ?? item.qtyMilli ?? 0)
    await db.collection('stock_levels').updateOne(
      { productId: String(item.productId) },
      { $inc: { quantityMilli: -qtyMilli }, $set: { updatedAt: nowIso } },
      { upsert: true },
    )
    await db.collection('sale_items').insertOne({
      id: randomUUID(),
      saleId,
      productId: String(item.productId),
      productName: String(item.productName || ''),
      quantityMilli: qtyMilli,
      unitPricePaisa: Number(item.unitPricePaisa ?? 0),
      unitCostPaisa: Number(item.unitCostPaisa ?? 0),
    })
  }

  const saleDoc = {
    id: saleId,
    invoiceNumber,
    customerId: input.customerId ? String(input.customerId) : null,
    cashierId: principal.userId,
    subtotalPaisa,
    discountPaisa,
    totalPaisa,
    costPaisa,
    paymentMethod: String(input.paymentMethod || 'Cash'),
    paidPaisa: Number(input.paidPaisa ?? totalPaisa),
    status: 'completed',
    completedAt: String(input.completedAt || nowIso),
    createdAt: nowIso,
  }
  await db.collection('sales').insertOne(saleDoc)
  await appendBusinessSyncEvent(db, 'sale', saleId, 'create', saleDoc, input.eventId || saleId)
  return { ok: true, sale: saleDoc }
}

export async function listRemoteReturns(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const returns = await db.collection('sale_returns').find().sort({ returnedAt: -1 }).limit(200).toArray()
  return { returns }
}

export async function createRemoteSaleReturn(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const returnId = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const doc = {
    id: returnId,
    saleId: input.saleId ? String(input.saleId) : null,
    returnNumber: String(input.returnNumber || `RET-${Date.now()}`),
    totalPaisa: Number(input.totalPaisa ?? 0),
    reason: String(input.reason || ''),
    actorId: principal.userId,
    returnedAt: nowIso,
  }
  await db.collection('sale_returns').insertOne(doc)
  if (doc.saleId && input.fullReturn) {
    await db.collection('sales').updateOne({ id: doc.saleId }, { $set: { status: 'returned_full', updatedAt: nowIso } })
  }
  await appendBusinessSyncEvent(db, 'sale_return', returnId, 'create', doc)
  return { ok: true, saleReturn: doc }
}

export async function listRemoteProducts(
  ctx: MongoCloudContext,
  businessId: string,
  filter?: { barcode?: string },
) {
  const { db } = await getBusinessDb(ctx, businessId)
  const query: Record<string, unknown> = { isDeleted: { $ne: true } }
  if (filter?.barcode) query.barcode = filter.barcode
  const [products, stocks] = await Promise.all([
    db.collection<any>('products').find(query).sort({ name: 1 }).toArray(),
    db.collection<any>('stock_levels').find().toArray(),
  ])
  const stockMap = new Map(stocks.map(s => [String(s.productId), Number(s.quantityMilli ?? 0)]))
  return {
    ok: true,
    products: products.map(p => {
      const stockMilli = stockMap.get(String(p.id)) ?? 0
      const purchasePricePaisa = Number(p.purchasePricePaisa ?? p.cost_price_paisa ?? 0)
      const sellingPricePaisa = Number(p.sellingPricePaisa ?? p.selling_price_paisa ?? 0)
      const mrpPaisa = Number(p.mrpPaisa ?? p.mrp_paisa ?? sellingPricePaisa)
      const minimumStockMilli = Number(p.minimumStockMilli ?? p.low_stock_milli ?? 0)
      const isActive = p.isDeleted !== true && p.is_active !== false
      return {
        ...p,
        purchasePricePaisa,
        sellingPricePaisa,
        mrpPaisa,
        minimumStockMilli,
        stockMilli,
        cost_price_paisa: purchasePricePaisa,
        purchase_price_paisa: purchasePricePaisa,
        selling_price_paisa: sellingPricePaisa,
        mrp_paisa: mrpPaisa,
        low_stock_milli: minimumStockMilli,
        minimum_stock_milli: minimumStockMilli,
        quantity_milli: stockMilli,
        is_active: isActive,
        created_at: p.createdAt || p.created_at || new Date().toISOString(),
        updated_at: p.updatedAt || p.updated_at || new Date().toISOString(),
      }
    }),
  }
}

export async function upsertRemoteProduct(ctx: MongoCloudContext, _principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, _principal.businessId)
  const id = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const isDeleted = Boolean(input.isDeleted || input.isActive === false)
  const purchasePricePaisa = Number(input.purchasePricePaisa ?? input.costPricePaisa ?? 0)
  const sellingPricePaisa = Number(input.sellingPricePaisa ?? 0)
  const mrpPaisa = Number(input.mrpPaisa ?? sellingPricePaisa)
  const minimumStockMilli = Number(input.minimumStockMilli ?? input.lowStockMilli ?? 0)
  const stockValue = input.stockMilli ?? input.openingStockMilli
  const doc = {
    id,
    sku: input.sku ?? null,
    barcode: input.barcode ?? null,
    name: String(input.name || 'Product'),
    category: String(input.category || 'General'),
    brand: input.brand ? String(input.brand) : null,
    unit: String(input.unit || 'Piece'),
    visualKind: String(input.visualKind || 'default'),
    purchasePricePaisa,
    sellingPricePaisa,
    mrpPaisa,
    minimumStockMilli,
    isDeleted,
    updatedAt: nowIso,
  }
  await db.collection('products').updateOne(
    { id },
    { $set: doc, $setOnInsert: { createdAt: nowIso } },
    { upsert: true },
  )
  if (stockValue !== undefined) {
    await db.collection('stock_levels').updateOne(
      { productId: id },
      { $set: { productId: id, quantityMilli: Number(stockValue), updatedAt: nowIso } },
      { upsert: true },
    )
  }
  await appendBusinessSyncEvent(db, 'product', id, isDeleted ? 'delete' : 'upsert', { ...doc, stockMilli: stockValue })
  return { ok: true, product: doc }
}

export async function adjustRemoteStock(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const productId = String(input.productId || '')
  const deltaMilli = Number(input.deltaMilli ?? input.quantityDeltaMilli ?? 0)
  if (!productId || !Number.isFinite(deltaMilli)) throw new AuthError(400, 'ValidationError', 'Valid productId and deltaMilli required.')
  const nowIso = new Date().toISOString()
  const updated = await db.collection<any>('stock_levels').findOneAndUpdate(
    { productId },
    { $inc: { quantityMilli: deltaMilli }, $set: { updatedAt: nowIso } },
    { upsert: true, returnDocument: 'after' },
  )
  const moveId = randomUUID()
  const movement = {
    id: moveId,
    productId,
    movementType: 'adjustment',
    quantityDeltaMilli: deltaMilli,
    reason: String(input.reason || 'Manual adjustment'),
    actorId: principal.userId,
    occurredAt: nowIso,
  }
  await db.collection('stock_movements').insertOne(movement)
  await appendBusinessSyncEvent(db, 'stock_movement', moveId, 'create', movement)
  return { ok: true, quantityMilli: Number(updated?.quantityMilli ?? deltaMilli) }
}

export async function listRemotePurchases(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const purchases = await db.collection('purchases').find().sort({ purchasedAt: -1 }).limit(200).toArray()
  return { purchases }
}

export async function createRemotePurchase(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const doc = { ...input, id, actorId: principal.userId, purchasedAt: String(input.purchasedAt || nowIso) }
  await db.collection('purchases').insertOne(doc)
  for (const item of (Array.isArray(input.items) ? input.items : [])) {
    const qty = Number(item.quantityMilli ?? 0)
    if (item.productId && qty > 0) {
      await db.collection('stock_levels').updateOne(
        { productId: String(item.productId) },
        { $inc: { quantityMilli: qty }, $set: { updatedAt: nowIso } },
        { upsert: true },
      )
    }
  }
  await appendBusinessSyncEvent(db, 'purchase', id, 'create', doc)
  return { ok: true, purchase: doc }
}

export async function listRemoteCustomers(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const customers = await db.collection('customers').find({ isDeleted: { $ne: true } }).sort({ name: 1 }).toArray()
  return { customers }
}

export async function upsertRemoteCustomer(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const doc = {
    id,
    name: String(input.name || 'Customer'),
    phone: input.phone ? String(input.phone) : null,
    isWalkIn: Boolean(input.isWalkIn),
    balancePaisa: Number(input.balancePaisa ?? 0),
    isDeleted: Boolean(input.isDeleted),
    updatedAt: nowIso,
  }
  await db.collection('customers').updateOne({ id }, { $set: doc, $setOnInsert: { createdAt: nowIso } }, { upsert: true })
  await appendBusinessSyncEvent(db, 'customer', id, doc.isDeleted ? 'delete' : 'upsert', doc)
  return { ok: true, customer: doc }
}

export async function collectRemoteCustomerReceipt(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const amountPaisa = Number(input.amountPaisa ?? 0)
  const customerId = String(input.customerId || '')
  const nowIso = new Date().toISOString()
  const receipt = { id, customerId, amountPaisa, method: String(input.method || 'Cash'), actorId: principal.userId, receivedAt: nowIso }
  await db.collection('customer_receipts').insertOne(receipt)
  if (customerId && amountPaisa > 0) {
    await db.collection('customers').updateOne({ id: customerId }, { $inc: { balancePaisa: -amountPaisa }, $set: { updatedAt: nowIso } })
  }
  await appendBusinessSyncEvent(db, 'customer_receipt', id, 'create', receipt)
  return { ok: true, receipt }
}

export async function getRemoteCustomerReceipt(ctx: MongoCloudContext, businessId: string, receiptId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const receipt = await db.collection('customer_receipts').findOne({ id: receiptId })
  if (!receipt) throw new AuthError(404, 'NotFound', 'Customer receipt not found.')
  return { receipt }
}

export async function listRemoteSuppliers(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const suppliers = await db.collection('suppliers').find({ isDeleted: { $ne: true } }).sort({ name: 1 }).toArray()
  return { suppliers }
}

export async function upsertRemoteSupplier(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const doc = {
    id,
    name: String(input.name || 'Supplier'),
    phone: input.phone ? String(input.phone) : null,
    balancePaisa: Number(input.balancePaisa ?? 0),
    isDeleted: Boolean(input.isDeleted),
    updatedAt: nowIso,
  }
  await db.collection('suppliers').updateOne({ id }, { $set: doc, $setOnInsert: { createdAt: nowIso } }, { upsert: true })
  await appendBusinessSyncEvent(db, 'supplier', id, doc.isDeleted ? 'delete' : 'upsert', doc)
  return { ok: true, supplier: doc }
}

export async function payRemoteSupplier(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const amountPaisa = Number(input.amountPaisa ?? 0)
  const supplierId = String(input.supplierId || '')
  const nowIso = new Date().toISOString()
  const payment = { id, supplierId, amountPaisa, method: String(input.method || 'Cash'), actorId: principal.userId, paidAt: nowIso }
  await db.collection('supplier_payments').insertOne(payment)
  if (supplierId && amountPaisa > 0) {
    await db.collection('suppliers').updateOne({ id: supplierId }, { $inc: { balancePaisa: -amountPaisa }, $set: { updatedAt: nowIso } })
  }
  await appendBusinessSyncEvent(db, 'supplier_payment', id, 'create', payment)
  return { ok: true, payment }
}

export async function listRemoteExpenses(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const expenses = await db.collection('expenses').find().sort({ expenseDate: -1 }).limit(200).toArray()
  return { expenses }
}

export async function createRemoteExpense(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const expense = { ...input, id, actorId: principal.userId, createdAt: nowIso }
  await db.collection('expenses').insertOne(expense)
  await appendBusinessSyncEvent(db, 'expense', id, 'create', expense)
  return { ok: true, expense }
}

export async function listRemoteShifts(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const shifts = await db.collection('cash_shifts').find().sort({ openedAt: -1 }).limit(100).toArray()
  return { shifts }
}

export async function openRemoteShift(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.id || randomUUID())
  const nowIso = new Date().toISOString()
  const shift = {
    id,
    cashierId: principal.userId,
    openingCashPaisa: Number(input.openingCashPaisa ?? 0),
    status: 'open',
    openedAt: nowIso,
    closedAt: null,
  }
  await db.collection('cash_shifts').insertOne(shift)
  await appendBusinessSyncEvent(db, 'cash_shift', id, 'open', shift)
  return { ok: true, shift }
}

export async function closeRemoteShift(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  const { db } = await getBusinessDb(ctx, principal.businessId)
  const id = String(input.shiftId || input.id || '')
  const nowIso = new Date().toISOString()
  const res = await db.collection('cash_shifts').findOneAndUpdate(
    { id },
    { $set: { status: 'closed', closingCashPaisa: Number(input.closingCashPaisa ?? 0), closedAt: nowIso, closedBy: principal.userId } },
    { returnDocument: 'after' },
  )
  if (!res) throw new AuthError(404, 'NotFound', 'Cash shift not found.')
  await appendBusinessSyncEvent(db, 'cash_shift', id, 'close', res)
  return { ok: true, shift: res }
}

export async function getRemoteDashboardAndReports(
  ctx: MongoCloudContext,
  principal: AuthenticatedPrincipal,
  _options: { dateFrom?: string; dateTo?: string; includeProfit?: boolean } = {},
) {
  const { db, business } = await getBusinessDb(ctx, principal.businessId)
  const [sales, expenses, productCount, customerCount] = await Promise.all([
    db.collection<any>('sales').find({ status: { $ne: 'void' } }).toArray(),
    db.collection<any>('expenses').find().toArray(),
    db.collection('products').countDocuments({ isDeleted: { $ne: true } }),
    db.collection('customers').countDocuments({ isDeleted: { $ne: true } }),
  ])
  const totalSalesPaisa = sales.reduce((acc, s) => acc + Number(s.totalPaisa ?? 0), 0)
  const totalCostPaisa = sales.reduce((acc, s) => acc + Number(s.costPaisa ?? 0), 0)
  const totalExpensesPaisa = expenses.reduce((acc, e) => acc + Number(e.amountPaisa ?? 0), 0)

  return {
    business: { id: business.id, name: business.name, city: business.city, dbName: business.dbName },
    summary: {
      totalSalesPaisa,
      salesCount: sales.length,
      totalCostPaisa,
      grossProfitPaisa: totalSalesPaisa - totalCostPaisa,
      totalExpensesPaisa,
      netProfitPaisa: totalSalesPaisa - totalCostPaisa - totalExpensesPaisa,
      productCount,
      customerCount,
    },
  }
}

export async function listRemoteStaff(ctx: MongoCloudContext, businessId: string) {
  const memberships = await ctx.registryDb.collection<any>('business_memberships').find({ businessId }).toArray()
  const staff = []
  for (const m of memberships) {
    const user = await ctx.registryDb.collection<any>('users').findOne({ id: m.userId })
    if (!user) continue
    staff.push({
      userId: user.id,
      username: m.username,
      fullName: user.fullName,
      role: m.roleCode,
      isActive: Boolean(m.isActive && user.isActive),
      allowedTabs: m.allowedTabs ?? null,
    })
  }
  return { staff }
}

export async function createRemoteStaffMember(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  if (principal.role !== 'OWNER' && !principal.permissions.includes('staff.manage')) {
    throw new AuthError(403, 'Forbidden', 'Not allowed to create staff members.')
  }
  const username = String(input.username || '').trim().toLowerCase()
  const fullName = String(input.fullName || input.name || username).trim()
  const roleCode = normalizeCloudRole(input.role)
  assertCanManageTargetRole(principal.role, 'CASHIER', roleCode)

  const existing = await ctx.registryDb.collection('business_memberships').findOne({ businessId: principal.businessId, username })
  if (existing) throw new AuthError(409, 'UsernameExists', 'Username already exists in this business.')

  const userId = randomUUID()
  const nowIso = new Date().toISOString()
  const passwordHash = await hashPassword(String(input.password || randomUUID()))
  await ctx.registryDb.collection('users').insertOne({
    id: userId,
    fullName,
    passwordHash,
    isActive: true,
    emailVerified: false,
    failedAttempts: 0,
    lockedUntil: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  })
  await ctx.registryDb.collection('business_memberships').insertOne({
    businessId: principal.businessId,
    userId,
    localUserId: input.localUserId ? String(input.localUserId) : null,
    username,
    roleCode,
    permissions: null,
    allowedTabs: Array.isArray(input.allowedTabs) ? input.allowedTabs.map(String) : null,
    isActive: true,
    mustChangePassword: Boolean(input.mustChangePassword),
    securityVersion: 1,
    credentialVersion: 1,
    updatedAt: nowIso,
  })
  return { ok: true, userId, username, role: roleCode }
}

export async function updateRemoteBusinessProfile(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, input: any) {
  if (principal.role !== 'OWNER' && !principal.permissions.includes('settings.manage')) {
    throw new AuthError(403, 'Forbidden', 'Not allowed to update business profile.')
  }
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() }
  if (typeof input.name === 'string' && input.name.trim()) updates.name = input.name.trim().slice(0, 120)
  if (typeof input.city === 'string') updates.city = input.city.trim().slice(0, 80)
  if (typeof input.phone === 'string') updates.phone = input.phone.trim().slice(0, 40)
  if (typeof input.allowNegativeStock === 'boolean') updates.allowNegativeStock = input.allowNegativeStock
  await ctx.registryDb.collection('businesses').updateOne({ id: principal.businessId }, { $set: updates })
  return { ok: true }
}

export async function listRemoteCounters(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const counters = await db.collection('counters').find().sort({ counterNumber: 1 }).toArray()
  return { counters }
}

export async function listRemoteConflicts(ctx: MongoCloudContext, businessId: string) {
  const { db } = await getBusinessDb(ctx, businessId)
  const conflicts = await db.collection('sync_conflicts').find().sort({ createdAt: -1 }).limit(100).toArray()
  return { conflicts }
}
