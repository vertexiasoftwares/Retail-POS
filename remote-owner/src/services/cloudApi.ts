export interface CloudOwnerSession {
  userId: string
  shopUuid: string
  branchId: string
  shopName?: string
  username: string
  name: string
  role: string
  permissions: string[]
  allowedTabs?: string[]
  mustChangePassword?: boolean
  credentialVersion?: number
}

export interface DashboardPayload {
  shopUuid: string
  businessName: string
  branchName: string
  city: string
  mainPcLastSyncAt: string | null
  todayBusinessDate: string
  summary: {
    grossSalesPaisa: number
    returnsPaisa: number
    netSalesPaisa: number
    grossProfitPaisa: number
    invoiceCount: number
    lowStockCount: number
    todaySalesPaisa: number
    todaySalesCount: number
    todayProfitPaisa: number
    totalExpensesPaisa: number
    todayExpensesPaisa: number
    openShiftsCount: number
    remoteOwnerEventsCount: number
  }
  counters: Array<{
    counterId: string
    counterNumber: number
    name: string
    status: string
    lastSeenAt: string | null
    invoiceCount: number
    salesPaisa: number
  }>
  recentSales: Array<{
    id: string
    invoiceNumber: string
    counterId: string
    customerName: string
    totalPaisa: number
    status: string
    completedAt: string
  }>
  recentExpenses: Array<{
    id: string
    expenseNumber: string
    businessDate: string
    category: string
    description: string
    method: string
    amountPaisa: number
    occurredAt: string
  }>
  lowStockProducts: Array<{
    id: string
    sku: string
    name: string
    unit: string
    quantityMilli: number
    minimumStockMilli: number
  }>
}

export interface SaleRecord {
  id: string
  invoice_number: string
  business_date: string
  counter_id: string
  counter_name?: string | null
  cashier_id: string
  cashier_name?: string | null
  customer_id: string | null
  customer_name?: string | null
  status: string
  payment_method: string
  subtotal_paisa: number
  discount_paisa: number
  tax_paisa: number
  total_paisa: number
  cost_paisa: number
  paid_paisa: number
  completed_at: string
  note?: string | null
}

export interface SaleDetailResponse {
  sale: SaleRecord & { customer_phone?: string | null }
  items: Array<{
    id: string
    product_id: string
    product_name_snapshot: string
    sku_snapshot: string
    unit_snapshot: string
    quantity_milli: number
    unit_price_paisa: number
    cost_price_paisa: number
    tax_rate_bps: number
    line_total_paisa: number
  }>
  payments: Array<{
    id: string
    method: string
    amount_paisa: number
    reference: string
    occurred_at: string
  }>
  returns: Array<{
    id: string
    return_number: string
    refund_method: string
    total_paisa: number
    note: string
    occurred_at: string
  }>
}

export interface ProductRecord {
  id: string
  sku: string
  barcode: string | null
  name: string
  category: string
  unit: string
  cost_price_paisa: number
  sale_price_paisa: number
  low_stock_milli: number
  quantity_milli: number
  is_active: boolean
  sync_version: number
  updated_at: string
}

export interface CustomerRecord {
  id: string
  name: string
  phone: string
  is_active: boolean
  balance_paisa: number
  updated_at: string
}

export interface SupplierRecord {
  id: string
  name: string
  phone: string
  is_active: boolean
  balance_paisa: number
  updated_at: string
}

export interface PurchaseRecord {
  id: string
  supplier_id: string
  supplier_name_snapshot: string
  purchase_number: string
  business_date: string
  total_paisa: number
  paid_paisa: number
  note: string
  created_by_name?: string | null
  occurred_at: string
}

export interface ExpenseRecord {
  id: string
  expense_number: string
  business_date: string
  category: string
  description: string
  method: string
  amount_paisa: number
  note: string
  occurred_at: string
}

export interface CashShiftRecord {
  id: string
  counter_id: string
  counter_name?: string | null
  cashier_id: string
  cashier_name?: string | null
  status: string
  opening_cash_paisa: number
  expected_cash_paisa: number | null
  counted_cash_paisa: number | null
  variance_paisa: number | null
  note: string | null
  opened_at: string
  closed_at: string | null
  movements: Array<{
    id: string
    movement_type: string
    amount_paisa: number
    reason: string
    created_by_name?: string | null
    occurred_at: string
  }>
}

export interface StaffRecord {
  id: string
  name: string
  username: string | null
  role: string
  isActive: boolean
  mustChangePassword: boolean
  credentialVersion: number | null
  syncVersion: number
  updatedAt: string
}

export interface CounterRecord {
  id: string
  counter_number: number
  name: string
  status: string
  is_primary: boolean
  app_version: string | null
  last_ip: string | null
  last_seen_at: string | null
  revoked_at: string | null
}

export interface ReportsPayload {
  dateFrom: string
  dateTo: string
  salesTrend: Array<{
    date: string
    invoices: number
    salesPaisa: number
    grossProfitPaisa: number
  }>
  byCounter: Array<{
    counterId: string
    counterNumber: number
    name: string
    invoiceCount: number
    salesPaisa: number
  }>
  expensesByCategory: Array<{
    category: string
    netPaisa: number
  }>
}

export interface SyncStatusPayload {
  shopUuid: string
  installations: Array<{
    nodeId: string
    nodeType: string
    deviceName: string
    appVersion: string
    status: string
    lastSyncAt: string | null
    registeredAt: string
  }>
  processedEventsCount: number
  lastProcessedAt: string | null
  cloudOwnerEventsCount: number
  latestCloudSeq: number
  conflictsCount: number
}

export interface ConflictRecord {
  id: string
  entity_type: string
  entity_id: string
  counter_id: string
  cloud_seq: number | null
  conflict_type: string
  local_summary: string
  cloud_summary: string
  resolution: string
  resolved_at: string
}

export interface BackupRecord {
  fileName: string
  sizeBytes: number
  checksum: string
  createdAt: string
}

const URL_STORAGE_KEY = 'vertexia_remote_cloud_url'
const TOKEN_STORAGE_KEY = 'vertexia_remote_session_token'
const SESSION_STORAGE_KEY = 'vertexia_remote_session_meta'
const DEFAULT_CLOUD_URL = String(import.meta.env.VITE_CLOUD_API_URL || 'https://vertexia-retail-pos-cloud.vercel.app').trim().replace(/\/+$/, '')

export class CloudApiError extends Error {
  statusCode: number
  code: string
  constructor(message: string, statusCode: number, code = 'CloudApiError') {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

export function getSavedCloudUrl(): string {
  try {
    const saved = localStorage.getItem(URL_STORAGE_KEY)?.trim()
    if (saved) return saved.replace(/\/+$/, '')
  } catch {}
  return DEFAULT_CLOUD_URL
}

export function saveCloudUrl(url: string): string {
  const clean = url.trim().replace(/\/+$/, '')
  try {
    if (clean) localStorage.setItem(URL_STORAGE_KEY, clean)
    else localStorage.removeItem(URL_STORAGE_KEY)
  } catch {}
  return clean
}

export function getSessionToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

export function getSavedSessionMeta(): CloudOwnerSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as CloudOwnerSession) : null
  } catch {
    return null
  }
}

export function storeSession(token: string, session: CloudOwnerSession): void {
  try {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, token)
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session))
  } catch {}
}

export function clearStoredSession(): void {
  try {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY)
    sessionStorage.removeItem(SESSION_STORAGE_KEY)
  } catch {}
}

let unauthorizedHandler: (() => void) | null = null
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn
}

function resolveApiUrl(path: string, overrideBase?: string): string {
  const base = (overrideBase ?? getSavedCloudUrl()).replace(/\/+$/, '')
  if (!base) {
    throw new CloudApiError('Set your Vertexia Cloud API URL first.', 0, 'MissingGatewayUrl')
  }
  return `${base}${path}`
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  options: { skipAuthRedirect?: boolean; baseUrl?: string } = {},
): Promise<T> {
  const url = resolveApiUrl(path, options.baseUrl)
  const token = getSessionToken()
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }

  let res: Response
  try {
    res = await fetch(url, { ...init, headers })
  } catch {
    throw new CloudApiError('Cannot reach Vertexia Cloud API. Check your internet connection or Cloud API URL.', 0, 'NetworkError')
  }

  let body: Record<string, unknown> = {}
  const text = await res.text().catch(() => '')
  if (text) {
    try {
      body = JSON.parse(text) as Record<string, unknown>
    } catch {
      body = { message: text }
    }
  }

  if (!res.ok) {
    if (res.status === 401 && !options.skipAuthRedirect) {
      clearStoredSession()
      unauthorizedHandler?.()
    }
    throw new CloudApiError(
      String(body.message || body.error || `Request failed with HTTP ${res.status}`),
      res.status,
      String(body.error || 'HttpError'),
    )
  }

  return body as T
}

export function buildWebSocketUrl(_token: string, _baseUrl = getSavedCloudUrl()): string | null {
  return null
}

export const cloudApi = {
  async checkHealth(baseUrl: string): Promise<{ status: string; timestamp: string }> {
    return requestJson('/api/v1/health', { method: 'GET' }, { skipAuthRedirect: true, baseUrl })
  },

  async login(params: {
    baseUrl: string
    username: string
    password: string
    shopUuid?: string
    shopCode?: string
  }): Promise<{ ok: boolean; token: string; session: CloudOwnerSession }> {
    const cleanUser = params.username.trim()
    const isEmail = cleanUser.includes('@')
    const rawShop = (params.shopUuid || params.shopCode || '').trim()
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawShop)
    const deviceType = /android|mobile/i.test(navigator.userAgent) ? 'android_app' : 'web_browser'
    const v1Res = await requestJson<{
      accessToken: string
      user: { id: string; email?: string; fullName: string; username?: string }
      business: { id: string; shopUuid: string; name: string }
      membership: { role: string; permissions: string[]; allowedTabs?: string[]; mustChangePassword?: boolean; securityVersion?: number }
    }>(
      '/api/v1/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({
          ...(isEmail ? { email: cleanUser } : { username: cleanUser }),
          ...(rawShop ? (isUuid ? { shopUuid: rawShop } : { shopCode: rawShop }) : {}),
          password: params.password,
          clientType: 'mobile',
          deviceType,
          deviceName: 'Remote Owner Web',
        }),
      },
      { skipAuthRedirect: true, baseUrl: params.baseUrl },
    )
    const session: CloudOwnerSession = {
      userId: v1Res.user.id,
      shopUuid: v1Res.business.shopUuid,
      branchId: 'branch-main',
      shopName: v1Res.business.name,
      username: v1Res.user.username || cleanUser,
      name: v1Res.user.fullName,
      role: v1Res.membership.role,
      permissions: v1Res.membership.permissions,
      allowedTabs: v1Res.membership.allowedTabs,
      mustChangePassword: v1Res.membership.mustChangePassword,
      credentialVersion: v1Res.membership.securityVersion,
    }
    saveCloudUrl(params.baseUrl)
    storeSession(v1Res.accessToken, session)
    return { ok: true, token: v1Res.accessToken, session }
  },

  // V1 Remote POS Operations (work when Main PC is switched off)
  v1Dashboard: () => requestJson<Record<string, unknown>>('/api/v1/pos/dashboard'),
  v1Reports: (dateFrom?: string, dateTo?: string) => {
    const qs = new URLSearchParams()
    if (dateFrom) qs.set('dateFrom', dateFrom)
    if (dateTo) qs.set('dateTo', dateTo)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return requestJson<Record<string, unknown>>(`/api/v1/pos/reports${suffix}`)
  },
  v1Sales: () => requestJson<{ ok: boolean; sales: SaleRecord[] }>('/api/v1/pos/sales'),
  v1CreateSale: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/sales', { method: 'POST', body: JSON.stringify(payload) }),
  v1Returns: () => requestJson<Record<string, unknown>>('/api/v1/pos/returns'),
  v1CreateReturn: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/returns', { method: 'POST', body: JSON.stringify(payload) }),
  v1Products: (barcode?: string) => requestJson<Record<string, unknown>>(barcode ? `/api/v1/pos/products?barcode=${encodeURIComponent(barcode)}` : '/api/v1/pos/products'),
  v1UpsertProduct: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/products', { method: 'POST', body: JSON.stringify(payload) }),
  v1AdjustStock: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/adjust-stock', { method: 'POST', body: JSON.stringify(payload) }),
  v1Purchases: () => requestJson<Record<string, unknown>>('/api/v1/pos/purchases'),
  v1CreatePurchase: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/purchases', { method: 'POST', body: JSON.stringify(payload) }),
  v1Customers: () => requestJson<Record<string, unknown>>('/api/v1/pos/customers'),
  v1UpsertCustomer: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/customers', { method: 'POST', body: JSON.stringify(payload) }),
  v1CollectCustomer: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/customer-collect', { method: 'POST', body: JSON.stringify(payload) }),
  v1Suppliers: () => requestJson<Record<string, unknown>>('/api/v1/pos/suppliers'),
  v1UpsertSupplier: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/suppliers', { method: 'POST', body: JSON.stringify(payload) }),
  v1PaySupplier: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/supplier-pay', { method: 'POST', body: JSON.stringify(payload) }),
  v1Expenses: () => requestJson<Record<string, unknown>>('/api/v1/pos/expenses'),
  v1CreateExpense: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/expenses', { method: 'POST', body: JSON.stringify(payload) }),
  v1Shifts: () => requestJson<Record<string, unknown>>('/api/v1/pos/shifts'),
  v1OpenShift: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/shift-open', { method: 'POST', body: JSON.stringify(payload) }),
  v1CloseShift: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/shift-close', { method: 'POST', body: JSON.stringify(payload) }),
  v1Staff: () => requestJson<Record<string, unknown>>('/api/v1/pos/staff'),
  v1CreateStaff: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/pos/staff', { method: 'POST', body: JSON.stringify(payload) }),
  v1ResetStaffPassword: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/auth/staff-reset-password', { method: 'POST', body: JSON.stringify(payload) }),
  v1UpdateStaff: (payload: Record<string, unknown>) => requestJson<Record<string, unknown>>('/api/v1/auth/staff-update', { method: 'POST', body: JSON.stringify(payload) }),

  async me(): Promise<{ session: CloudOwnerSession }> {
    return requestJson('/api/v1/auth/me')
  },

  async logout(): Promise<void> {
    try {
      await requestJson('/api/v1/auth/logout', { method: 'POST' }, { skipAuthRedirect: true })
    } catch {
      // ignore network failure during sign-out cleanup
    } finally {
      clearStoredSession()
    }
  },

  async changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean; securityVersion?: number; credentialVersion?: number }> {
    return requestJson('/api/v1/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    })
  },

  async getDashboard(): Promise<DashboardPayload> {
    const sess = getSavedSessionMeta()
    const [dash, salesRes, expRes] = await Promise.all([
      requestJson<{
        dateFrom: string
        salesCount: number
        salesTotalPaisa: number
        expensesTotalPaisa: number
        lowStockCount: number
        conflictsCount: number
        grossProfitPaisa?: number
      }>('/api/v1/pos/dashboard'),
      requestJson<{ sales: Array<Record<string, unknown>> }>('/api/v1/pos/sales').catch(() => ({ sales: [] })),
      requestJson<{ expenses: Array<Record<string, unknown>> }>('/api/v1/pos/expenses').catch(() => ({ expenses: [] })),
    ])
    return {
      shopUuid: sess?.shopUuid || '',
      businessName: sess?.shopName || 'Vertexia Retail POS',
      branchName: 'Main Branch',
      city: '',
      mainPcLastSyncAt: null,
      todayBusinessDate: dash.dateFrom,
      summary: {
        grossSalesPaisa: dash.salesTotalPaisa,
        returnsPaisa: 0,
        netSalesPaisa: dash.salesTotalPaisa,
        grossProfitPaisa: dash.grossProfitPaisa ?? 0,
        invoiceCount: dash.salesCount,
        lowStockCount: dash.lowStockCount,
        todaySalesPaisa: dash.salesTotalPaisa,
        todaySalesCount: dash.salesCount,
        todayProfitPaisa: dash.grossProfitPaisa ?? 0,
        totalExpensesPaisa: dash.expensesTotalPaisa,
        todayExpensesPaisa: dash.expensesTotalPaisa,
        openShiftsCount: 0,
        remoteOwnerEventsCount: dash.conflictsCount,
      },
      counters: [],
      recentSales: salesRes.sales.slice(0, 10).map(s => ({
        id: String(s.id),
        invoiceNumber: String(s.invoice_number || s.invoiceNumber || ''),
        counterId: String(s.counter_id || 'remote'),
        customerName: String(s.customer_name || 'Walk-in Customer'),
        totalPaisa: Number(s.total_paisa ?? 0),
        status: String(s.status || 'completed'),
        completedAt: String(s.completed_at || ''),
      })),
      recentExpenses: expRes.expenses.slice(0, 10).map(e => ({
        id: String(e.id),
        expenseNumber: String(e.expense_number || ''),
        businessDate: String(e.business_date || ''),
        category: String(e.category || ''),
        description: String(e.description || ''),
        method: String(e.method || 'cash'),
        amountPaisa: Number(e.amount_paisa ?? 0),
        occurredAt: String(e.occurred_at || ''),
      })),
      lowStockProducts: [],
    }
  },

  async getSales(params: {
    page?: number
    pageSize?: number
    counterId?: string
    dateFrom?: string
    dateTo?: string
    search?: string
  }): Promise<{ total: number; page: number; pageSize: number; sales: SaleRecord[] }> {
    const res = await requestJson<{ sales: SaleRecord[] }>('/api/v1/pos/sales')
    let filtered = res.sales
    if (params.counterId) filtered = filtered.filter(s => s.counter_id === params.counterId)
    if (params.dateFrom) filtered = filtered.filter(s => s.business_date >= params.dateFrom!)
    if (params.dateTo) filtered = filtered.filter(s => s.business_date <= params.dateTo!)
    if (params.search?.trim()) {
      const term = params.search.trim().toLowerCase()
      filtered = filtered.filter(s =>
        s.invoice_number.toLowerCase().includes(term) ||
        (s.customer_name || '').toLowerCase().includes(term),
      )
    }
    return { total: filtered.length, page: params.page || 1, pageSize: params.pageSize || 50, sales: filtered }
  },

  async getSaleDetail(id: string): Promise<SaleDetailResponse> {
    return requestJson(`/api/v1/pos/sale-detail?id=${encodeURIComponent(id)}`)
  },

  async getProducts(search?: string): Promise<{ products: ProductRecord[] }> {
    const res = await requestJson<{ products: Array<Record<string, unknown>> }>('/api/v1/pos/products')
    const mapped: ProductRecord[] = res.products.map(p => ({
      id: String(p.id),
      sku: String(p.sku),
      barcode: String(p.barcode || ''),
      name: String(p.name),
      category: String(p.category || ''),
      brand: String(p.brand || ''),
      unit: String(p.unit || 'Piece'),
      cost_price_paisa: Number(p.purchase_price_paisa ?? 0),
      sale_price_paisa: Number(p.selling_price_paisa ?? 0),
      minimum_stock_milli: Number(p.low_stock_milli ?? 0),
      low_stock_milli: Number(p.low_stock_milli ?? 0),
      quantity_milli: Number(p.quantity_milli ?? 0),
      is_active: p.is_active !== false,
      sync_version: Number(p.sync_version ?? 1),
      updated_at: String(p.updated_at || ''),
    }))
    if (search?.trim()) {
      const term = search.trim().toLowerCase()
      return {
        products: mapped.filter(
          p => p.name.toLowerCase().includes(term) || p.sku.toLowerCase().includes(term) || (p.barcode || '').toLowerCase().includes(term),
        ),
      }
    }
    return { products: mapped }
  },

  async createProduct(input: {
    name: string
    sku?: string
    barcode?: string
    category?: string
    unit?: string
    costPricePaisa: number
    salePricePaisa: number
    minimumStockMilli?: number
    openingStockMilli?: number
  }): Promise<{ ok: boolean; id?: string; sku?: string; cloudSeq?: number; product?: { id: string; sku: string } }> {
    return requestJson('/api/v1/pos/products', {
      method: 'POST',
      body: JSON.stringify({
        sku: input.sku || `SKU-${Date.now().toString(36).toUpperCase()}`,
        barcode: input.barcode || '',
        name: input.name,
        category: input.category || '',
        unit: input.unit || 'Piece',
        purchasePricePaisa: input.costPricePaisa,
        sellingPricePaisa: input.salePricePaisa,
        lowStockMilli: input.minimumStockMilli ?? 0,
        openingStockMilli: input.openingStockMilli ?? 0,
        isActive: true,
      }),
    })
  },

  async updateProduct(
    id: string,
    input: {
      name?: string
      sku?: string
      salePricePaisa?: number
      costPricePaisa?: number
      minimumStockMilli?: number
      isActive?: boolean
    },
  ): Promise<{ ok: boolean; cloudSeq?: number }> {
    return requestJson('/api/v1/pos/products', {
      method: 'POST',
      body: JSON.stringify({
        id,
        sku: input.sku || id,
        name: input.name || 'Product',
        purchasePricePaisa: input.costPricePaisa,
        sellingPricePaisa: input.salePricePaisa,
        lowStockMilli: input.minimumStockMilli,
        isActive: input.isActive,
      }),
    })
  },

  async adjustInventory(input: {
    productId: string
    quantityDeltaMilli: number
    reason?: string
  }): Promise<{ ok: boolean; movementId: string; balanceAfterMilli?: number; newQtyMilli?: number }> {
    return requestJson('/api/v1/pos/adjust-stock', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  async getCustomers(): Promise<{ customers: CustomerRecord[] }> {
    return requestJson('/api/v1/pos/customers')
  },

  async getSuppliers(): Promise<{ suppliers: SupplierRecord[] }> {
    return requestJson('/api/v1/pos/suppliers')
  },

  async getPurchases(_params: { page?: number; search?: string; dateFrom?: string; dateTo?: string } = {}): Promise<{
    total: number
    page: number
    pageSize: number
    purchases: PurchaseRecord[]
  }> {
    const res = await requestJson<{ purchases: PurchaseRecord[] }>('/api/v1/pos/purchases')
    return { total: res.purchases.length, page: 1, pageSize: 100, purchases: res.purchases }
  },

  async getExpenses(): Promise<{ expenses: ExpenseRecord[] }> {
    return requestJson('/api/v1/pos/expenses')
  },

  async getCashShifts(): Promise<{
    shifts: CashShiftRecord[]
    recentMovements: CashShiftRecord['movements']
  }> {
    const res = await requestJson<{ shifts: CashShiftRecord[] }>('/api/v1/pos/shifts')
    return { shifts: res.shifts, recentMovements: [] }
  },

  async getStaff(): Promise<{ staff: StaffRecord[] }> {
    const res = await requestJson<{ staff: Array<Record<string, unknown>> }>('/api/v1/pos/staff')
    return {
      staff: res.staff.map(s => ({
        id: String(s.user_id),
        name: String(s.full_name),
        username: String(s.username || s.email || ''),
        role: String(s.role_code),
        isActive: s.is_active !== false,
        mustChangePassword: Boolean(s.must_change_password),
        credentialVersion: Number(s.security_version ?? 1),
        syncVersion: Number(s.security_version ?? 1),
        updatedAt: '',
      })),
    }
  },

  async getCounters(): Promise<{ counters: CounterRecord[] }> {
    return requestJson('/api/v1/pos/counters')
  },

  async revokeCounter(_id: string): Promise<{ ok: boolean; cloudSeq?: number }> {
    throw new CloudApiError('Counter revocation is managed from the Shop Main PC.', 400, 'NotSupportedRemotely')
  },

  async getReports(dateFrom?: string, dateTo?: string): Promise<ReportsPayload> {
    const q = new URLSearchParams()
    if (dateFrom) q.set('dateFrom', dateFrom)
    if (dateTo) q.set('dateTo', dateTo)
    const r = await requestJson<{
      dateFrom: string
      dateTo: string
      salesCount: number
      salesTotalPaisa: number
      expensesTotalPaisa: number
      grossProfitPaisa?: number
      netProfitPaisa?: number
    }>(`/api/v1/pos/reports?${q.toString()}`)
    return {
      dateFrom: r.dateFrom,
      dateTo: r.dateTo,
      salesTrend: [
        {
          date: r.dateTo,
          invoices: r.salesCount,
          salesPaisa: r.salesTotalPaisa,
          grossProfitPaisa: r.grossProfitPaisa ?? 0,
        },
      ],
      byCounter: [],
      expensesByCategory: r.expensesTotalPaisa > 0 ? [{ category: 'Total Expenses', netPaisa: r.expensesTotalPaisa }] : [],
    }
  },

  async getSyncStatus(): Promise<SyncStatusPayload> {
    const sess = getSavedSessionMeta()
    const s = await requestJson<{
      latestBusinessSeq: number
      lastSyncAt: string | null
      checkpoints: Array<{ nodeId: string; lastPushedSeq: number; lastPulledSeq: number; lastSyncAt: string | null; status: string; lastError: string | null }>
      recentConflictsCount: number
      counts?: { events_count?: number }
    }>('/api/v1/sync/status')
    return {
      shopUuid: sess?.shopUuid || '',
      installations: s.checkpoints.map(cp => ({
        nodeId: cp.nodeId,
        nodeType: 'desktop_pos',
        deviceName: cp.nodeId,
        appVersion: '1.0.0',
        status: cp.status,
        lastSyncAt: cp.lastSyncAt,
        registeredAt: cp.lastSyncAt || '',
      })),
      processedEventsCount: Number(s.counts?.events_count ?? 0),
      lastProcessedAt: s.lastSyncAt,
      cloudOwnerEventsCount: 0,
      latestCloudSeq: s.latestBusinessSeq,
      conflictsCount: s.recentConflictsCount,
    }
  },

  async getConflicts(): Promise<{ conflicts: ConflictRecord[] }> {
    return requestJson('/api/v1/pos/conflicts')
  },

  async listBackups(): Promise<{ records: BackupRecord[] }> {
    return { records: [] }
  },

  async createBackup(): Promise<{ ok: boolean; fileName: string; checksum: string; sizeBytes: number; createdAt: string }> {
    throw new CloudApiError('Database backups are created locally on the Shop Main PC.', 400, 'NotSupportedRemotely')
  },

  async verifyBackup(_fileName: string): Promise<{ valid: boolean; checksum: string; expectedChecksum: string }> {
    throw new CloudApiError('Database backups are verified locally on the Shop Main PC.', 400, 'NotSupportedRemotely')
  },

  async downloadBackup(_fileName: string): Promise<void> {
    throw new CloudApiError('Database backups are stored locally on the Shop Main PC.', 400, 'NotSupportedRemotely')
  },
}
