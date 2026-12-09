import { getMongoContext, type MongoCloudContext } from '../../../cloud-mongo/db/client.mjs'
import {
  adjustRemoteStock,
  closeRemoteShift,
  collectRemoteCustomerReceipt,
  createRemoteExpense,
  createRemotePurchase,
  createRemoteSale,
  createRemoteSaleReturn,
  createRemoteStaffMember,
  getRemoteCustomerReceipt,
  getRemoteDashboardAndReports,
  getRemoteSaleDetail,
  listRemoteConflicts,
  listRemoteCounters,
  listRemoteCustomers,
  listRemoteExpenses,
  listRemoteProducts,
  listRemotePurchases,
  listRemoteReturns,
  listRemoteSales,
  listRemoteShifts,
  listRemoteStaff,
  listRemoteSuppliers,
  openRemoteShift,
  payRemoteSupplier,
  updateRemoteBusinessProfile,
  upsertRemoteCustomer,
  upsertRemoteProduct,
  upsertRemoteSupplier,
} from '../../../cloud-mongo/pos/service.mjs'
import { requireCloudAuth } from '../_lib/auth-middleware.js'
import {
  applySecurityAndCors,
  handleApiError,
  readJsonBody,
  sendJson,
  type ApiRequest,
  type ApiResponse,
} from '../_lib/http.js'

function resolveAction(req: ApiRequest): string {
  const qAction = req.query?.action
  if (typeof qAction === 'string' && qAction.trim()) return qAction.trim()
  if (Array.isArray(qAction) && qAction[0]) return qAction[0].trim()
  const rawUrl = String(req.url || '').split('?')[0]
  const parts = rawUrl.split('/').filter(Boolean)
  return parts[parts.length - 1] || ''
}

function getQueryParam(req: ApiRequest, key: string): string {
  const val = req.query?.[key]
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val) && val[0]) return String(val[0]).trim()
  const url = new URL(String(req.url || '/'), 'http://localhost')
  return url.searchParams.get(key)?.trim() ?? ''
}

export async function handlePosAction(
  req: ApiRequest,
  res: ApiResponse,
  ctxOverride?: MongoCloudContext,
): Promise<void> {
  if (!applySecurityAndCors(req, res)) return

  const action = resolveAction(req)
  const method = String(req.method || 'GET').toUpperCase()
  const pool = ctxOverride ?? (await getMongoContext())

  try {
    if (action === 'dashboard' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'dashboard.read', pool })
      sendJson(res, 200, await getRemoteDashboardAndReports(pool, principal, { includeProfit: true }))
      return
    }

    if (action === 'reports' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'reports.read', pool })
      sendJson(res, 200, await getRemoteDashboardAndReports(pool, principal, {
        dateFrom: getQueryParam(req, 'dateFrom') || undefined,
        dateTo: getQueryParam(req, 'dateTo') || undefined,
        includeProfit: true,
      }))
      return
    }

    if (action === 'sales' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'sales.read', pool })
      sendJson(res, 200, await listRemoteSales(pool, principal.businessId))
      return
    }

    if (action === 'sales' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'pos.sell', pool })
      const body = await readJsonBody<any>(req)
      const idempotencyKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : undefined
      sendJson(res, 201, await createRemoteSale(pool, principal, { ...body, eventId: body.eventId || idempotencyKey }))
      return
    }

    if (action === 'sale-detail' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'sales.read', pool })
      sendJson(res, 200, await getRemoteSaleDetail(pool, principal.businessId, getQueryParam(req, 'id')))
      return
    }

    if (action === 'counters' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'counters.read', pool })
      sendJson(res, 200, await listRemoteCounters(pool, principal.businessId))
      return
    }

    if (action === 'conflicts' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'sync.read', pool })
      sendJson(res, 200, await listRemoteConflicts(pool, principal.businessId))
      return
    }

    if (action === 'returns' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'sales.read', pool })
      sendJson(res, 200, await listRemoteReturns(pool, principal.businessId))
      return
    }

    if (action === 'returns' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'sales.return', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await createRemoteSaleReturn(pool, principal, body))
      return
    }

    if (action === 'products' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'products.read', pool })
      sendJson(res, 200, await listRemoteProducts(pool, principal.businessId, { barcode: getQueryParam(req, 'barcode') || undefined }))
      return
    }

    if (action === 'products' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'products.manage', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 200, await upsertRemoteProduct(pool, principal, body))
      return
    }

    if (action === 'inventory' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'products.read', pool })
      sendJson(res, 200, await listRemoteProducts(pool, principal.businessId))
      return
    }

    if (action === 'adjust-stock' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'stock.adjust', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 200, await adjustRemoteStock(pool, principal, body))
      return
    }

    if (action === 'purchases' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'purchases.receive', pool })
      sendJson(res, 200, await listRemotePurchases(pool, principal.businessId))
      return
    }

    if (action === 'purchases' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'purchases.receive', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await createRemotePurchase(pool, principal, body))
      return
    }

    if (action === 'customers' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'customers.read', pool })
      sendJson(res, 200, await listRemoteCustomers(pool, principal.businessId))
      return
    }

    if (action === 'customers' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'customers.create', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 200, await upsertRemoteCustomer(pool, principal, body))
      return
    }

    if (action === 'customer-collect' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'customers.collect', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await collectRemoteCustomerReceipt(pool, principal, body))
      return
    }

    if (action === 'customer-receipt' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'customers.read', pool })
      sendJson(res, 200, await getRemoteCustomerReceipt(pool, principal.businessId, getQueryParam(req, 'id')))
      return
    }

    if (action === 'suppliers' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'purchases.receive', pool })
      sendJson(res, 200, await listRemoteSuppliers(pool, principal.businessId))
      return
    }

    if (action === 'suppliers' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'purchases.receive', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 200, await upsertRemoteSupplier(pool, principal, body))
      return
    }

    if (action === 'supplier-pay' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'suppliers.pay', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await payRemoteSupplier(pool, principal, body))
      return
    }

    if (action === 'expenses' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'expenses.read', pool })
      sendJson(res, 200, await listRemoteExpenses(pool, principal.businessId))
      return
    }

    if (action === 'expenses' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'expenses.manage', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await createRemoteExpense(pool, principal, body))
      return
    }

    if (action === 'shifts' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'shifts.read', pool })
      sendJson(res, 200, await listRemoteShifts(pool, principal.businessId))
      return
    }

    if (action === 'shift-open' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'shifts.open', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await openRemoteShift(pool, principal, body))
      return
    }

    if (action === 'shift-close' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'shifts.close', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 200, await closeRemoteShift(pool, principal, body))
      return
    }

    if (action === 'staff' && method === 'GET') {
      const principal = await requireCloudAuth(req, { permission: 'users.manage', pool })
      sendJson(res, 200, await listRemoteStaff(pool, principal.businessId))
      return
    }

    if (action === 'staff' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'users.manage', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 201, await createRemoteStaffMember(pool, principal, body))
      return
    }

    if (action === 'business' && method === 'POST') {
      const principal = await requireCloudAuth(req, { permission: 'settings.manage', pool })
      const body = await readJsonBody<any>(req)
      sendJson(res, 200, await updateRemoteBusinessProfile(pool, principal, body))
      return
    }

    sendJson(res, 404, { error: 'NotFound', message: 'Unknown POS endpoint.', statusCode: 404 })
  } catch (err) {
    handleApiError(res, err)
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  await handlePosAction(req, res)
}
