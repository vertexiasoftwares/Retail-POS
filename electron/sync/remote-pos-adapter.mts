import os from 'node:os'
import { randomUUID } from 'node:crypto'
import type { AuthSession, AuthStatus, Permission, StaffCreateInput, StaffUpdateInput, StaffUser, UserRole } from '../../src/types/auth.js'
import { DEFAULT_CLOUD_API_URL } from './engine.mjs'

type RemoteSessionState = {
  cloudUrl: string
  accessToken: string
  refreshToken: string
  shopUuid: string
  businessId: string
  licenseBusinessId: string | null
  session: AuthSession
}

function mapCloudRole(raw: string): UserRole {
  const up = String(raw || '').trim().toUpperCase()
  if (up === 'OWNER') return 'Owner'
  if (up === 'MANAGER') return 'Manager'
  if (up === 'INVENTORY') return 'Inventory'
  return 'Cashier'
}

function toCloudRole(role: UserRole): string {
  return role.toUpperCase()
}

function mapCloudPermissions(role: UserRole, rawPerms: unknown): Permission[] {
  const set = new Set<string>(Array.isArray(rawPerms) ? rawPerms.map(String) : [])
  if (set.has('products.read') || set.has('purchases.receive') || role === 'Owner' || role === 'Manager' || role === 'Inventory') {
    set.add('retail.read')
  }
  if (role === 'Owner') {
    for (const p of [
      'branches.manage', 'reports.read', 'dashboard.read', 'pos.sell', 'pos.discount',
      'customers.create', 'customers.read', 'customers.manage', 'customers.collect',
      'expenses.read', 'expenses.manage', 'shifts.open', 'shifts.read', 'shifts.close',
      'cash.manage', 'products.read', 'products.manage', 'retail.read', 'stock.adjust',
      'purchases.receive', 'suppliers.pay', 'sales.read', 'sales.return', 'data.export',
      'users.manage', 'settings.manage',
    ]) {
      set.add(p)
    }
  }
  return [...set] as Permission[]
}

const REMOTE_CHANNEL_PERMISSIONS: Record<string, Permission> = {
  'branches:list': 'branches.manage',
  'transfers:list': 'transfers.read',
  'reports:snapshot': 'reports.read',
  'reports:valuation': 'retail.read',
  'customers:list': 'customers.read',
  'customers:detail': 'customers.read',
  'customers:receipt': 'customers.read',
  'customers:create': 'customers.create',
  'customers:update': 'customers.manage',
  'customers:collect': 'customers.collect',
  'expenses:list': 'expenses.read',
  'expenses:post': 'expenses.manage',
  'cash:get-snapshot': 'shifts.read',
  'cash:close-shift': 'shifts.close',
  'backup:get-status': 'backup.manage',
  'retail:get-snapshot': 'retail.read',
  'retail:adjust-stock': 'stock.adjust',
  'retail:receive-purchase': 'purchases.receive',
  'retail:pay-supplier': 'suppliers.pay',
  'retail:create-supplier': 'suppliers.pay',
  'dashboard:get-snapshot': 'dashboard.read',
  'dashboard:search': 'dashboard.read',
  'pos:get-bootstrap': 'pos.sell',
  'pos:complete-sale': 'pos.sell',
  'pos:hold-sale': 'pos.sell',
  'pos:resume-held-sale': 'pos.sell',
  'pos:delete-held-sale': 'pos.sell',
  'pos:open-shift': 'shifts.open',
  'pos:create-product': 'products.manage',
  'pos:create-customer': 'customers.create',
  'products:list': 'products.read',
  'products:save': 'products.manage',
  'products:toggle-status': 'products.manage',
  'products:delete': 'products.manage',
  'sales:get-snapshot': 'sales.read',
  'sales:get-detail': 'sales.read',
  'sales:find-by-invoice': 'sales.read',
  'sales:create-return': 'sales.return',
  'sales:list-returns': 'sales.read',
  'auth:list-users': 'users.manage',
  'auth:create-user': 'users.manage',
  'auth:update-user': 'users.manage',
  'auth:delete-user': 'users.manage',
  'auth:reset-password': 'users.manage',
  'auth:verify-password': 'settings.manage',
  'auth:update-business': 'settings.manage',
  'sync:get-status': 'settings.manage',
}

export class CloudRemoteSessionManager {
  private state: RemoteSessionState | null = null
  private cloudUrl: string
  private fetchImpl: typeof fetch
  private appVersion: string
  private heldSales: Array<{ id: string; branchId: string; customerId: string; customerName: string; totalPaisa: number; heldAt: string; lines: any[] }> = []

  constructor(options: { cloudUrl?: string; fetchImpl?: typeof fetch; appVersion?: string } = {}) {
    this.cloudUrl = (options.cloudUrl || DEFAULT_CLOUD_API_URL).trim().replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.appVersion = options.appVersion || '1.0.0'
  }

  isActive(): boolean {
    return this.state !== null
  }

  currentSession(): AuthSession | null {
    return this.state?.session ?? null
  }

  getAccessToken(): string | null {
    return this.state?.accessToken ?? null
  }

  getCloudUrl(): string {
    return this.state?.cloudUrl || this.cloudUrl
  }

  getLicenseRegistration(): {
    businessId: string
    businessName: string
    ownerName: string
    phone: string
    email: string
    city: string
    businessType: string
  } | null {
    const s = this.state
    if (!s?.licenseBusinessId) return null
    return {
      businessId: s.licenseBusinessId,
      businessName: s.session.businessName,
      ownerName: s.session.name,
      phone: '',
      email: '',
      city: s.session.branches[0]?.city || '',
      businessType: 'Retail Mart / POS',
    }
  }

  getAuthStatus(): AuthStatus {
    return {
      needsSetup: false,
      businessName: this.state?.session.businessName || 'Vertexia Retail POS',
      session: this.state?.session ?? null,
    }
  }

  setCloudUrl(url: string): void {
    const clean = url.trim().replace(/\/+$/, '')
    if (clean) this.cloudUrl = clean
    if (this.state) this.state.cloudUrl = this.cloudUrl
  }

  async login(username: string, password: string): Promise<AuthSession> {
    if (this.state) {
      throw new Error('Sign out before switching accounts.')
    }
    const cleanUser = String(username || '').trim().toLowerCase()
    if (!cleanUser || !password) {
      throw new Error('Username and password are required.')
    }
    const res = await this.fetchImpl(`${this.cloudUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: cleanUser,
        password,
        clientType: 'mobile',
        deviceType: 'desktop_pos',
        deviceName: os.hostname(),
        platform: process.platform,
        appVersion: this.appVersion,
      }),
    })
    const json = (await res.json().catch(() => ({}))) as any
    if (!res.ok) {
      throw new Error(json?.message || `Cloud sign in failed (HTTP ${res.status}).`)
    }

    const role = mapCloudRole(json.membership?.role)
    const branchId = 'branch-main'
    const session: AuthSession = {
      userId: String(json.user.id),
      name: String(json.user.fullName || cleanUser),
      username: String(json.user.username || cleanUser),
      role,
      businessId: String(json.business.id),
      businessName: String(json.business.name || 'Vertexia Shop'),
      branches: [
        {
          id: branchId,
          name: 'Main Branch',
          code: 'MAIN',
          city: String(json.business.city || ''),
        },
      ],
      branchId,
      permissions: mapCloudPermissions(role, json.membership?.permissions),
      mustChangePassword: Boolean(json.membership?.mustChangePassword),
      allowedTabs: Array.isArray(json.membership?.allowedTabs) ? json.membership.allowedTabs.map(String) : undefined,
      sessionToken: String(json.accessToken),
    }

    this.state = {
      cloudUrl: this.cloudUrl,
      accessToken: String(json.accessToken),
      refreshToken: String(json.refreshToken || ''),
      shopUuid: String(json.business.shopUuid || ''),
      businessId: String(json.business.id),
      licenseBusinessId: json.business.licenseBusinessId ? String(json.business.licenseBusinessId) : null,
      session,
    }
    return session
  }

  async logout(): Promise<void> {
    const current = this.state
    this.state = null
    this.heldSales = []
    if (!current) return
    try {
      await this.fetchImpl(`${current.cloudUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${current.accessToken}`,
        },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
      })
    } catch {
      // Local remote session is already cleared even if network fails on logout
    }
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<AuthSession> {
    const s = this.requireActiveState()
    await this.requestJson('/api/v1/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    })
    s.session = { ...s.session, mustChangePassword: false }
    return s.session
  }

  authorize(channel: string): void {
    const s = this.requireActiveState()
    if (channel === 'auth:change-password' || channel === 'auth:select-branch' || channel === 'licensing:status' || channel === 'system:get-support-info' || channel === 'system:open-external') {
      return
    }
    if (s.session.mustChangePassword) {
      throw new Error('Change your temporary password before continuing.')
    }
    const perm = REMOTE_CHANNEL_PERMISSIONS[channel]
    if (!perm) {
      throw new Error('This operation is only available on the Shop Main PC.')
    }
    if (!s.session.permissions.includes(perm)) {
      throw new Error('You do not have permission for this action.')
    }
  }

  private requireActiveState(): RemoteSessionState {
    if (!this.state) throw new Error('Sign in to continue.')
    return this.state
  }

  private async requestJson<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
    const s = this.requireActiveState()
    const headers: Record<string, string> = {
      authorization: `Bearer ${s.accessToken}`,
      ...(init.headers as Record<string, string> | undefined),
    }
    if (init.body && !headers['content-type']) headers['content-type'] = 'application/json'

    const res = await this.fetchImpl(`${s.cloudUrl}${path}`, { ...init, headers })
    if (res.status === 401 && !retried && s.refreshToken) {
      const ref = await this.fetchImpl(`${s.cloudUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: s.refreshToken, clientType: 'mobile' }),
      })
      if (ref.ok) {
        const refJson = (await ref.json()) as { accessToken: string; refreshToken?: string }
        s.accessToken = refJson.accessToken
        if (refJson.refreshToken) s.refreshToken = refJson.refreshToken
        s.session.sessionToken = refJson.accessToken
        return this.requestJson<T>(path, init, true)
      }
    }
    const json = (await res.json().catch(() => ({}))) as any
    if (!res.ok) {
      throw new Error(json?.message || `Cloud request failed (HTTP ${res.status}).`)
    }
    return json as T
  }

  async handleChannel(channel: string, args: unknown[]): Promise<unknown> {
    const s = this.requireActiveState()
    const branchId = s.session.branchId

    switch (channel) {
      case 'licensing:status':
        return { state: 'active', accessAllowed: true, cloudRemoteMode: true }

      case 'system:get-support-info':
        return {
          appVersion: this.appVersion,
          os: `${os.type()} ${os.release()} (${process.platform} ${process.arch})`,
          databaseSizeBytes: null,
          licenseId: 'CLOUD-REMOTE',
          licenseStatus: 'active',
          licenseExpiryDate: null,
          deviceId: os.hostname(),
          shopName: s.session.businessName,
          lanUrl: '',
          lanPort: 0,
        }

      case 'auth:select-branch':
        return s.session

      case 'auth:list-users': {
        const data = await this.requestJson<{ staff: any[] }>('/api/v1/pos/staff')
        return (data.staff || []).map((u): StaffUser => ({
          id: String(u.userId || u.user_id || u.id),
          name: String(u.fullName || u.full_name || u.name || ''),
          username: u.username ? String(u.username) : null,
          role: mapCloudRole(String(u.role || u.role_code || 'CASHIER')),
          isActive: Boolean(u.isActive ?? u.is_active ?? true),
          hasLogin: Boolean(u.username),
          branchIds: [branchId],
          mustChangePassword: Boolean(u.mustChangePassword ?? u.must_change_password),
          allowedTabs: Array.isArray(u.allowedTabs ?? u.allowed_tabs) ? (u.allowedTabs ?? u.allowed_tabs).map(String) : undefined,
        }))
      }

      case 'auth:create-user': {
        const input = args[0] as StaffCreateInput
        const created = await this.requestJson<{ user: any }>('/api/v1/pos/staff', {
          method: 'POST',
          body: JSON.stringify({
            fullName: input.name,
            username: input.username,
            password: input.password,
            role: toCloudRole(input.role),
            allowedTabs: input.allowedTabs,
          }),
        })
        return {
          id: String(created.user?.userId || created.user?.id || randomUUID()),
          name: input.name,
          username: input.username.trim().toLowerCase(),
          role: input.role,
          isActive: true,
          hasLogin: true,
          branchIds: [branchId],
          mustChangePassword: true,
          allowedTabs: input.allowedTabs,
        }
      }

      case 'auth:update-user': {
        const input = args[0] as StaffUpdateInput
        await this.requestJson('/api/v1/auth/staff-update', {
          method: 'POST',
          body: JSON.stringify({
            targetUserId: input.userId,
            role: toCloudRole(input.role),
            isActive: input.isActive,
            allowedTabs: input.allowedTabs,
          }),
        })
        return { ok: true }
      }

      case 'auth:reset-password': {
        const userId = String(args[0] || '')
        const out = await this.requestJson<{ ok: boolean; temporaryPassword?: string; expiresAt?: string }>(
          '/api/v1/auth/staff-reset-password',
          {
            method: 'POST',
            body: JSON.stringify({ targetUserId: userId }),
          },
        )
        return { ok: true, temporaryPassword: out.temporaryPassword, expiresAt: out.expiresAt }
      }

      case 'auth:delete-user': {
        const userId = String(args[0] || '')
        await this.requestJson('/api/v1/auth/staff-update', {
          method: 'POST',
          body: JSON.stringify({
            targetUserId: userId,
            isActive: false,
          }),
        })
        return { ok: true }
      }

      case 'auth:verify-password': {
        const password = String(args[0] ?? '')
        await this.requestJson('/api/v1/auth/verify-password', {
          method: 'POST',
          body: JSON.stringify({ password }),
        })
        return { ok: true }
      }

      case 'auth:update-business': {
        const input = (args[0] ?? {}) as { businessName?: string; branchAddress?: string; branchPhone?: string; allowNegativeStock?: boolean }
        const out = await this.requestJson<{ ok: boolean; businessName?: string }>(
          '/api/v1/pos/business',
          {
            method: 'POST',
            body: JSON.stringify({
              businessName: input.businessName,
              branchAddress: input.branchAddress,
              branchPhone: input.branchPhone,
              allowNegativeStock: input.allowNegativeStock,
            }),
          },
        )
        if (out.businessName) {
          s.session = { ...s.session, businessName: out.businessName }
        }
        return s.session
      }

      case 'branches:list':
        return s.session.branches.map(b => ({ ...b, isMain: true, isActive: true }))

      case 'transfers:list':
        return { transfers: [] }

      case 'backup:get-status':
        return { records: [], lastBackupAt: null, cloudRemoteMode: true }

      case 'sync:get-status':
        return {
          shopUuid: s.shopUuid,
          pendingCount: 0,
          failedCount: 0,
          engine: {
            enabled: true,
            linked: true,
            registered: true,
            cloudUrl: s.cloudUrl,
            defaultCloudUrl: DEFAULT_CLOUD_API_URL,
            mode: 'cloud_remote',
          },
        }

      case 'dashboard:get-snapshot': {
        const d = await this.requestJson<any>('/api/v1/pos/dashboard')
        return {
          generatedAt: new Date().toISOString(),
          businessDate: d.todayBusinessDate || new Date().toISOString().slice(0, 10),
          selectedRangeLabel: 'Today',
          comparisonLabel: 'Cloud Remote',
          branches: s.session.branches.map(b => ({ ...b, salesPaisa: Number(d.summary?.todaySalesPaisa ?? 0) })),
          activeBranchId: branchId,
          userName: s.session.name,
          userRole: s.session.role,
          businessName: d.businessName || s.session.businessName,
          salesPaisa: Number(d.salesTotalPaisa ?? d.summary?.todaySalesPaisa ?? d.summary?.netSalesPaisa ?? 0),
          salesChangePercent: null,
          profitPaisa: Number(d.netProfitPaisa ?? d.grossProfitPaisa ?? d.summary?.todayProfitPaisa ?? d.summary?.grossProfitPaisa ?? 0),
          profitChangePercent: null,
          lowStockCount: Number(d.lowStockCount ?? d.summary?.lowStockCount ?? 0),
          customerDuePaisa: 0,
          supplierDuePaisa: 0,
          expensesPaisa: Number(d.expensesTotalPaisa ?? d.summary?.todayExpensesPaisa ?? d.summary?.totalExpensesPaisa ?? 0),
          cashInDrawerPaisa: 0,
          chart: [],
          topProducts: [],
          lowProducts: (d.lowStockProducts || []).map((p: any) => ({
            id: p.id,
            name: p.name,
            sku: p.sku,
            stockMilli: Number(p.quantityMilli ?? 0),
            minimumStockMilli: Number(p.minimumStockMilli ?? 0),
          })),
          recentSales: (d.recentSales || []).map((r: any) => ({
            id: r.id,
            invoiceNumber: r.invoiceNumber,
            customerName: r.customerName || 'Walk-in Customer',
            totalPaisa: Number(r.totalPaisa ?? 0),
            status: r.status || 'completed',
            completedAt: r.completedAt,
          })),
          recentActivity: [],
          unreadNotifications: 0,
        }
      }

      case 'dashboard:search': {
        const term = String(args[0] || '').trim().toLowerCase()
        if (!term) return []
        const [prods, custs] = await Promise.all([
          this.requestJson<{ products: any[] }>('/api/v1/pos/products'),
          this.requestJson<{ customers: any[] }>('/api/v1/pos/customers'),
        ])
        const out: any[] = []
        for (const p of prods.products || []) {
          if (String(p.name || '').toLowerCase().includes(term) || String(p.sku || '').toLowerCase().includes(term)) {
            out.push({ id: p.id, type: 'Product', title: p.name, subtitle: p.sku || '', targetPage: 'Products' })
          }
        }
        for (const c of custs.customers || []) {
          if (String(c.name || '').toLowerCase().includes(term) || String(c.phone || '').includes(term)) {
            out.push({ id: c.id, type: 'Customer', title: c.name, subtitle: c.phone || '', targetPage: 'Customers' })
          }
        }
        return out.slice(0, 20)
      }

      case 'retail:get-snapshot': {
        const [prods, purchases, suppliers] = await Promise.all([
          this.requestJson<{ products: any[] }>('/api/v1/pos/products'),
          this.requestJson<{ purchases: any[] }>('/api/v1/pos/purchases').catch(() => ({ purchases: [] })),
          this.requestJson<{ suppliers: any[] }>('/api/v1/pos/suppliers').catch(() => ({ suppliers: [] })),
        ])
        return {
          branchId,
          businessDate: new Date().toISOString().slice(0, 10),
          products: (prods.products || []).map(p => ({
            id: p.id,
            kind: 'product',
            name: p.name,
            barcode: p.barcode || '',
            sku: p.sku || '',
            category: p.category || 'General',
            subcategory: p.subcategory || '',
            brand: p.brand || '',
            unit: p.unit || 'pcs',
            purchasePricePaisa: Number(p.cost_price_paisa ?? 0),
            sellingPricePaisa: Number(p.selling_price_paisa ?? 0),
            mrpPaisa: Number(p.mrp_paisa ?? p.selling_price_paisa ?? 0),
            minimumStockMilli: Number(p.low_stock_milli ?? 0),
            stockMilli: Number(p.quantity_milli ?? 0),
            status: p.is_active === false ? 'inactive' : 'active',
            imageDataUrl: p.imageDataUrl ?? p.image_data_url ?? null,
            createdAt: p.created_at || new Date().toISOString(),
            updatedAt: p.updated_at || new Date().toISOString(),
          })),
          movements: [],
          purchases: (purchases.purchases || []).map(pu => ({
            id: pu.id,
            supplierId: pu.supplier_id || '',
            purchaseNumber: pu.purchase_number || pu.id,
            supplierName: pu.supplier_name || '',
            supplierInvoiceNumber: pu.supplier_invoice_number || '',
            businessDate: pu.business_date || '',
            totalPaisa: Number(pu.total_paisa ?? 0),
            paidPaisa: Number(pu.paid_paisa ?? 0),
            duePaisa: Math.max(0, Number(pu.total_paisa ?? 0) - Number(pu.paid_paisa ?? 0)),
            createdAt: pu.created_at || '',
            lines: Array.isArray(pu.items) ? pu.items : [],
          })),
          suppliers: (suppliers.suppliers || []).map(sp => ({
            id: sp.id,
            name: sp.name,
            phone: sp.phone || '',
            isActive: sp.is_active !== false,
            totalPurchasesPaisa: 0,
            totalPaidPaisa: 0,
            outstandingPaisa: Number(sp.balance_paisa ?? 0),
            lastPurchaseDate: null,
          })),
          payments: [],
          supplierLedger: [],
        }
      }

      case 'retail:adjust-stock': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/adjust-stock', {
          method: 'POST',
          body: JSON.stringify({
            productId: req.productId,
            deltaMilli: req.quantityDeltaMilli,
            reason: req.reason,
            eventId: req.operationId,
          }),
        })
      }

      case 'retail:receive-purchase': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/purchases', {
          method: 'POST',
          body: JSON.stringify({
            eventId: req.operationId,
            supplierName: req.supplierName,
            supplierInvoiceNumber: req.supplierInvoiceNumber,
            paidAmountPaisa: req.paidAmountPaisa,
            paymentMethod: req.paymentMethod,
            items: req.lines,
          }),
        })
      }

      case 'retail:pay-supplier': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/supplier-pay', {
          method: 'POST',
          body: JSON.stringify({
            eventId: req.operationId,
            supplierId: req.supplierId,
            amountPaisa: req.amountPaisa,
            method: req.method,
            reference: req.reference,
          }),
        })
      }

      case 'retail:create-supplier': {
        const req = args[0] as any
        const name = typeof req === 'object' ? req.name : String(req || '')
        const phone = typeof req === 'object' ? req.phone : String(args[1] || '')
        return this.requestJson('/api/v1/pos/suppliers', {
          method: 'POST',
          body: JSON.stringify({ name, phone }),
        })
      }

      case 'products:list': {
        const q = (args[0] || {}) as any
        const data = await this.requestJson<{ products?: any[] }>('/api/v1/pos/products')
        const rawList = Array.isArray(data?.products) ? data.products : []
        const allRows = rawList.map(p => ({
          id: String(p.id || ''),
          kind: 'product' as const,
          name: String(p.name || ''),
          barcode: String(p.barcode || ''),
          sku: String(p.sku || ''),
          category: String(p.category || 'General'),
          subcategory: String(p.subcategory || ''),
          brand: String(p.brand || ''),
          unit: String(p.unit || 'pcs'),
          purchasePricePaisa: Number(p.cost_price_paisa ?? p.purchase_price_paisa ?? p.purchasePricePaisa ?? 0),
          sellingPricePaisa: Number(p.selling_price_paisa ?? p.sellingPricePaisa ?? 0),
          mrpPaisa: Number(p.mrp_paisa ?? p.mrpPaisa ?? p.selling_price_paisa ?? p.sellingPricePaisa ?? 0),
          minimumStockMilli: Number(p.low_stock_milli ?? p.minimum_stock_milli ?? p.minimumStockMilli ?? 0),
          stockMilli: Number(p.quantity_milli ?? p.stockMilli ?? 0),
          status: (p.is_active === false || p.isDeleted === true ? 'inactive' : 'active') as 'active' | 'inactive',
          imageDataUrl: p.imageDataUrl ?? null,
          createdAt: String(p.created_at || p.createdAt || new Date().toISOString()),
          updatedAt: String(p.updated_at || p.updatedAt || new Date().toISOString()),
        }))
        const categories = [...new Set(allRows.map(p => p.category).filter(Boolean))].sort()
        const brands = [...new Set(allRows.map(p => p.brand).filter(Boolean))].sort()
        const search = String(q.search || '').trim().toLowerCase()
        const catFilter = q.category && q.category !== 'all' ? String(q.category) : ''
        const brandFilter = q.brand && q.brand !== 'all' ? String(q.brand) : ''
        const statusFilter = q.status && q.status !== 'all' ? String(q.status) : ''
        const filtered = allRows.filter(p => {
          if (search && !p.name.toLowerCase().includes(search) && !p.sku.toLowerCase().includes(search) && !p.barcode.toLowerCase().includes(search)) return false
          if (catFilter && p.category !== catFilter) return false
          if (brandFilter && p.brand !== brandFilter) return false
          if (statusFilter === 'active' && p.status !== 'active') return false
          if (statusFilter === 'inactive' && p.status !== 'inactive') return false
          if (statusFilter === 'low_stock' && !(p.stockMilli > 0 && p.stockMilli <= p.minimumStockMilli)) return false
          if (statusFilter === 'out_of_stock' && p.stockMilli > 0) return false
          return true
        })
        const pageSize = Math.max(1, Number(q.pageSize || 12))
        const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
        const page = Math.min(pageCount, Math.max(1, Number(q.page || 1)))
        const paged = filtered.slice((page - 1) * pageSize, page * pageSize)
        return { products: paged, total: filtered.length, page, pageSize, pageCount, categories, brands }
      }

      case 'products:save': {
        const input = args[1] as any
        return this.requestJson('/api/v1/pos/products', {
          method: 'POST',
          body: JSON.stringify({
            id: input.id,
            sku: input.sku,
            barcode: input.barcode,
            name: input.name,
            category: input.category,
            unit: input.unit,
            costPricePaisa: input.purchasePricePaisa,
            sellingPricePaisa: input.sellingPricePaisa,
            mrpPaisa: input.mrpPaisa,
            lowStockMilli: input.minimumStockMilli,
            openingStockMilli: input.openingStockMilli,
            isActive: input.status !== 'inactive',
            imageDataUrl: input.imageDataUrl ?? null,
          }),
        })
      }

      case 'products:toggle-status':
      case 'products:delete': {
        const id = String(args[1] || '')
        const prods = await this.requestJson<{ products: any[] }>('/api/v1/pos/products')
        const found = (prods.products || []).find(p => p.id === id)
        if (!found) throw new Error('Product not found.')
        return this.requestJson('/api/v1/pos/products', {
          method: 'POST',
          body: JSON.stringify({
            id: found.id,
            sku: found.sku,
            name: found.name,
            sellingPricePaisa: found.selling_price_paisa,
            isActive: channel === 'products:delete' ? false : !found.is_active,
          }),
        })
      }

      case 'pos:get-bootstrap': {
        const [prods, custs, shifts] = await Promise.all([
          this.requestJson<{ products: any[] }>('/api/v1/pos/products'),
          this.requestJson<{ customers: any[] }>('/api/v1/pos/customers'),
          this.requestJson<{ shifts: any[] }>('/api/v1/pos/shifts').catch(() => ({ shifts: [] })),
        ])
        const openShift = (shifts.shifts || []).find(sh => sh.status === 'open')
        const products = (prods.products || []).filter(p => p.is_active !== false && p.isDeleted !== true).map(p => ({
          id: p.id,
          name: p.name,
          sku: p.sku || '',
          barcode: p.barcode || '',
          category: p.category || 'General',
          unit: p.unit || 'pcs',
          sellingPricePaisa: Number(p.selling_price_paisa ?? p.sellingPricePaisa ?? 0),
          mrpPaisa: Number(p.mrp_paisa ?? p.mrpPaisa ?? p.selling_price_paisa ?? p.sellingPricePaisa ?? 0),
          stockMilli: Number(p.quantity_milli ?? p.stockMilli ?? 0),
          minimumStockMilli: Number(p.low_stock_milli ?? p.minimum_stock_milli ?? p.minimumStockMilli ?? 0),
          imageDataUrl: p.imageDataUrl ?? p.image_data_url ?? null,
        }))
        return {
          branchId,
          businessName: s.session.businessName,
          branchName: 'Main Branch',
          userName: s.session.name,
          userRole: s.session.role,
          activeShiftId: openShift ? String(openShift.id) : null,
          lowStockCount: products.filter(p => p.stockMilli <= p.minimumStockMilli).length,
          products,
          customers: (custs.customers || []).map(c => ({
            id: c.id,
            name: c.name,
            phone: c.phone || '',
            balancePaisa: Number(c.balance_paisa ?? 0),
          })),
          categories: [...new Set(products.map(p => p.category))],
          heldSales: this.heldSales,
        }
      }

      case 'pos:complete-sale': {
        const req = args[0] as any
        const out = await this.requestJson<any>('/api/v1/pos/sales', {
          method: 'POST',
          body: JSON.stringify({
            eventId: req.operationId,
            customerId: req.customerId,
            customerName: req.customerName,
            paymentMethod: req.paymentMethod || (Array.isArray(req.payments) ? req.payments.map((p: any) => p.method).join(', ') : 'Cash'),
            discountPaisa: req.discountPaisa ?? 0,
            items: (req.lines || req.items || []).map((l: any) => ({
              productId: l.productId,
              productName: l.productName || l.name,
              quantityMilli: l.quantityMilli,
              unitPricePaisa: l.unitPricePaisa,
              costPricePaisa: l.costPricePaisa ?? 0,
            })),
          }),
        })
        return {
          id: out.sale?.id || randomUUID(),
          invoiceNumber: out.sale?.invoiceNumber || 'RMT-SALE',
          totalPaisa: out.sale?.totalPaisa ?? 0,
          completedAt: new Date().toISOString(),
        }
      }

      case 'pos:open-shift': {
        const openingFloatPaisa = Number(args[1] ?? 0)
        const operationId = args[2] ? String(args[2]) : undefined
        const out = await this.requestJson<any>('/api/v1/pos/shift-open', {
          method: 'POST',
          body: JSON.stringify({ openingFloatPaisa, eventId: operationId }),
        })
        return out.shift ?? { id: out.shiftId }
      }

      case 'pos:create-product': {
        const input = args[1] as any
        return this.requestJson('/api/v1/pos/products', {
          method: 'POST',
          body: JSON.stringify({
            sku: input.sku || `SKU-${Date.now()}`,
            barcode: input.barcode,
            name: input.name,
            category: input.category,
            unit: input.unit,
            sellingPricePaisa: input.sellingPricePaisa,
            costPricePaisa: input.purchasePricePaisa ?? 0,
            openingStockMilli: input.openingStockMilli ?? 0,
          }),
        })
      }

      case 'pos:create-customer': {
        const input = args[0] as any
        return this.requestJson('/api/v1/pos/customers', {
          method: 'POST',
          body: JSON.stringify({ name: input.name, phone: input.phone }),
        })
      }

      case 'pos:hold-sale': {
        const held = {
          id: randomUUID(),
          branchId: String(args[0] || branchId),
          customerId: String(args[1] || ''),
          customerName: 'Held Sale',
          totalPaisa: 0,
          heldAt: new Date().toISOString(),
          lines: Array.isArray(args[2]) ? args[2] : [],
        }
        this.heldSales.push(held)
        return held
      }

      case 'pos:resume-held-sale':
      case 'pos:delete-held-sale': {
        const id = String(args[0] || '')
        const idx = this.heldSales.findIndex(h => h.id === id)
        if (idx === -1) throw new Error('Held sale not found.')
        const [item] = this.heldSales.splice(idx, 1)
        return item
      }

      case 'sales:get-snapshot': {
        const data = await this.requestJson<{ sales: any[] }>('/api/v1/pos/sales')
        const rows = (data.sales || []).map(r => ({
          id: r.id,
          invoiceNumber: r.invoice_number || r.id,
          completedAt: r.completed_at,
          customerName: r.customer_name || 'Walk-in Customer',
          cashierName: r.cashier_name || '',
          itemCount: Array.isArray(r.items) ? r.items.length : 1,
          totalPaisa: Number(r.total_paisa ?? 0),
          returnedPaisa: 0,
          netPaisa: Number(r.total_paisa ?? 0),
          paymentMethod: r.payment_method || 'Cash',
          status: r.status || 'completed',
        }))
        const totalSalesPaisa = rows.reduce((a, b) => a + b.totalPaisa, 0)
        return {
          businessDate: new Date().toISOString().slice(0, 10),
          rangeLabel: 'Cloud Remote',
          comparisonLabel: '',
          totalSalesPaisa,
          salesChangePercent: null,
          transactionCount: rows.length,
          transactionChangePercent: null,
          averageOrderPaisa: rows.length ? Math.round(totalSalesPaisa / rows.length) : 0,
          averageChangePercent: null,
          returnsPaisa: 0,
          returnsChangePercent: null,
          chart: [],
          payments: [],
          sales: rows,
          total: rows.length,
          page: 1,
          pageSize: rows.length || 50,
          pageCount: 1,
        }
      }

      case 'sales:get-detail': {
        const saleId = String(args[1] || '')
        const d = await this.requestJson<{ sale: any }>(`/api/v1/pos/sale-detail?id=${encodeURIComponent(saleId)}`)
        const r = d.sale
        return {
          id: r.id,
          invoiceNumber: r.invoice_number,
          completedAt: r.completed_at,
          customerName: r.customer_name || 'Walk-in Customer',
          cashierName: r.cashier_name || '',
          itemCount: Array.isArray(r.items) ? r.items.length : 0,
          totalPaisa: Number(r.total_paisa ?? 0),
          returnedPaisa: 0,
          netPaisa: Number(r.total_paisa ?? 0),
          paymentMethod: r.payment_method || 'Cash',
          status: r.status || 'completed',
          costPaisa: s.session.permissions.includes('dashboard.read') ? Number(r.cost_paisa ?? 0) : 0,
          lines: Array.isArray(r.items) ? r.items : [],
          returns: [],
        }
      }

      case 'sales:find-by-invoice': {
        const inv = String(args[1] || '').trim().toLowerCase()
        const data = await this.requestJson<{ sales: any[] }>('/api/v1/pos/sales')
        const r = (data.sales || []).find(x => String(x.invoice_number || '').toLowerCase() === inv)
        if (!r) return null
        return {
          id: r.id,
          invoiceNumber: r.invoice_number,
          completedAt: r.completed_at,
          customerName: r.customer_name || 'Walk-in Customer',
          cashierName: r.cashier_name || '',
          itemCount: Array.isArray(r.items) ? r.items.length : 0,
          totalPaisa: Number(r.total_paisa ?? 0),
          returnedPaisa: 0,
          netPaisa: Number(r.total_paisa ?? 0),
          paymentMethod: r.payment_method || 'Cash',
          status: r.status || 'completed',
          costPaisa: 0,
          lines: Array.isArray(r.items) ? r.items : [],
          returns: [],
        }
      }

      case 'sales:create-return': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/returns', {
          method: 'POST',
          body: JSON.stringify({
            saleId: req.saleId,
            refundMethod: req.refundMethod,
            reason: req.reason,
            items: req.lines || req.items || [],
          }),
        })
      }

      case 'sales:list-returns': {
        const data = await this.requestJson<{ returns: any[] }>('/api/v1/pos/returns')
        return { returns: data.returns || [], total: (data.returns || []).length, page: 1, pageCount: 1 }
      }

      case 'customers:list': {
        const data = await this.requestJson<{ customers: any[] }>('/api/v1/pos/customers')
        return { customers: data.customers || [], total: (data.customers || []).length }
      }

      case 'customers:detail': {
        const custId = String(args[1] || '')
        const data = await this.requestJson<{ customers: any[] }>('/api/v1/pos/customers')
        const c = (data.customers || []).find(x => x.id === custId)
        if (!c) throw new Error('Customer not found.')
        return { customer: c, ledger: [], receipts: [] }
      }

      case 'customers:receipt': {
        const receiptId = String(args[1] || '')
        const data = await this.requestJson<{ receipt: any }>(`/api/v1/pos/customer-receipt?id=${encodeURIComponent(receiptId)}`)
        const r = data.receipt
        return {
          id: String(r.id),
          number: String(r.receipt_number || r.id),
          businessName: String(r.business_name || s.session.businessName),
          branchName: 'Main Branch',
          customerId: String(r.customer_id),
          customerName: String(r.customer_name || ''),
          customerPhone: String(r.customer_phone || ''),
          amountPaisa: Number(r.amount_paisa ?? 0),
          balanceAfterPaisa: Number(r.balance_paisa ?? 0),
          method: String(r.method || 'Cash'),
          reference: String(r.note || ''),
          receivedBy: s.session.name,
          occurredAt: String(r.occurred_at || new Date().toISOString()),
        }
      }

      case 'customers:create':
      case 'customers:update': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/customers', {
          method: 'POST',
          body: JSON.stringify(req),
        })
      }

      case 'customers:collect': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/customer-collect', {
          method: 'POST',
          body: JSON.stringify({
            eventId: req.operationId,
            customerId: req.customerId,
            amountPaisa: req.amountPaisa,
            method: req.method,
            note: req.note,
          }),
        })
      }

      case 'expenses:list': {
        const data = await this.requestJson<{ expenses: any[] }>('/api/v1/pos/expenses')
        return { expenses: data.expenses || [], total: (data.expenses || []).length }
      }

      case 'expenses:post': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/expenses', {
          method: 'POST',
          body: JSON.stringify({
            eventId: req.operationId,
            category: req.category,
            description: req.description,
            amountPaisa: req.amountPaisa,
            method: req.method,
          }),
        })
      }

      case 'cash:get-snapshot': {
        const data = await this.requestJson<{ shifts: any[] }>('/api/v1/pos/shifts')
        const shifts = data.shifts || []
        const open = shifts.find(sh => sh.status === 'open') ?? null
        return { activeShift: open, shifts, movements: [] }
      }

      case 'cash:close-shift': {
        const req = args[0] as any
        return this.requestJson('/api/v1/pos/shift-close', {
          method: 'POST',
          body: JSON.stringify({
            shiftId: req.shiftId,
            closingCashPaisa: req.closingCashPaisa,
            eventId: req.operationId,
          }),
        })
      }

      case 'reports:snapshot': {
        const r = await this.requestJson<any>('/api/v1/pos/reports')
        return {
          businessDate: r.dateTo || r.todayBusinessDate || new Date().toISOString().slice(0, 10),
          salesCount: Number(r.salesCount ?? 0),
          salesTotalPaisa: Number(r.salesTotalPaisa ?? 0),
          expensesTotalPaisa: Number(r.expensesTotalPaisa ?? 0),
          lowStockCount: Number(r.lowStockCount ?? 0),
          summary: r.summary || {
            todaySalesCount: Number(r.salesCount ?? 0),
            todaySalesPaisa: Number(r.salesTotalPaisa ?? 0),
            todayExpensesPaisa: Number(r.expensesTotalPaisa ?? 0),
            lowStockCount: Number(r.lowStockCount ?? 0),
          },
          sales: r.recentSales || [],
          expenses: r.recentExpenses || [],
          lowStockProducts: r.lowStockProducts || [],
        }
      }

      case 'reports:valuation': {
        const prods = await this.requestJson<{ products: any[] }>('/api/v1/pos/products')
        const items = prods.products || []
        const totalCostPaisa = items.reduce((sum, p) => sum + Math.round((Number(p.quantity_milli ?? 0) * Number(p.cost_price_paisa ?? 0)) / 1000), 0)
        const totalRetailPaisa = items.reduce((sum, p) => sum + Math.round((Number(p.quantity_milli ?? 0) * Number(p.selling_price_paisa ?? 0)) / 1000), 0)
        return { totalCostPaisa, totalRetailPaisa, itemCount: items.length, items: [] }
      }

      default:
        throw new Error('This operation is only available on the Shop Main PC.')
    }
  }
}
