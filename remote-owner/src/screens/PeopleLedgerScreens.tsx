import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  cloudApi,
  type CustomerRecord,
  type ExpenseRecord,
  type ProductRecord,
  type PurchaseRecord,
  type SupplierRecord,
} from '../services/cloudApi'
import { formatDateTime, formatPkr } from '../utils/format'
import { EmptyState, ErrorBanner, KpiCard, PageHeader, StatusBadge } from '../components/UiPrimitives'

export function CustomersScreen({ refreshTick }: { refreshTick: number }) {
  const [customers, setCustomers] = useState<CustomerRecord[]>([])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newPhone, setNewPhone] = useState('')
  const [collectId, setCollectId] = useState('')
  const [collectRs, setCollectRs] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await cloudApi.getCustomers()
      setCustomers(res.customers)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load customers.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshTick])

  const filtered = customers.filter(
    c => !search.trim() || c.name.toLowerCase().includes(search.trim().toLowerCase()) || c.phone.includes(search.trim()),
  )
  const totalReceivable = filtered.reduce((acc, c) => acc + Math.max(0, c.balance_paisa), 0)

  return (
    <div>
      <PageHeader title="Customers & Udhaar Ledger" subtitle={`${customers.length} synced named customer(s)`} />
      <ErrorBanner message={error} onRetry={load} />
      <div className="mb-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
        <form
          onSubmit={async (e: FormEvent) => {
            e.preventDefault()
            if (!newName.trim()) return
            setError(null)
            try {
              await cloudApi.v1UpsertCustomer({ name: newName.trim(), phone: newPhone.trim() })
              setNewName(''); setNewPhone('')
              await load()
            } catch (err) { setError(err instanceof Error ? err.message : 'Failed to save customer.') }
          }}
          className="flex flex-wrap gap-2 rounded-2xl border border-[#dce6f4] bg-white p-3.5"
        >
          <input value={newName} onChange={e => setNewName(e.target.value)} placeholder="New customer name" className="flex-1 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
          <input value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="Phone" className="w-32 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
          <button type="submit" className="rounded-xl bg-[#6d4aff] px-3 py-1.5 text-xs font-semibold text-white">Add Customer</button>
        </form>
        <form
          onSubmit={async (e: FormEvent) => {
            e.preventDefault()
            const amt = Math.round((Number(collectRs) || 0) * 100)
            if (!collectId || amt <= 0) return
            setError(null)
            try {
              await cloudApi.v1CollectCustomer({ customerId: collectId, amountPaisa: amt, method: 'cash' })
              setCollectRs('')
              await load()
            } catch (err) { setError(err instanceof Error ? err.message : 'Collection failed.') }
          }}
          className="flex flex-wrap gap-2 rounded-2xl border border-[#dce6f4] bg-white p-3.5"
        >
          <select value={collectId} onChange={e => setCollectId(e.target.value)} className="flex-1 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs">
            <option value="">Select customer to collect...</option>
            {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <input type="number" min={1} value={collectRs} onChange={e => setCollectRs(e.target.value)} placeholder="Rs" className="w-24 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
          <button type="submit" className="rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Collect</button>
        </form>
      </div>
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <KpiCard label="Filtered Customers" value={String(filtered.length)} />
        <KpiCard label="Total Udhaar Receivable" value={formatPkr(totalReceivable)} tone="accent" />
      </div>
      <div className="mb-4 rounded-2xl border border-[#dce6f4] bg-white p-3.5">
        <input
          type="search"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Filter by customer name or phone..."
          className="w-full rounded-xl border border-[#dce6f4] px-3.5 py-2 text-sm outline-none focus:border-[#6d4aff]"
        />
      </div>

      {!loading && filtered.length === 0 ? (
        <EmptyState title="No customers found" description="Named shop customers appear automatically as sales and receipts sync." />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-[#dce6f4] bg-white shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#dce6f4] bg-[#f8fbff] text-xs font-semibold uppercase text-[#55667d]">
                <tr>
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3">Phone</th>
                  <th className="px-4 py-3 text-right">Ledger Balance</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#edf2fa]">
                {filtered.map(c => (
                  <tr key={c.id}>
                    <td className="px-4 py-3 font-semibold text-[#10243f]">{c.name}</td>
                    <td className="px-4 py-3 text-xs text-[#55667d]">{c.phone || '—'}</td>
                    <td className="px-4 py-3 text-right font-semibold">
                      <span className={c.balance_paisa > 0 ? 'text-amber-700' : 'text-emerald-700'}>
                        {formatPkr(c.balance_paisa)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge variant={c.is_active ? 'success' : 'danger'} label={c.is_active ? 'Active' : 'Inactive'} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

export function SuppliersScreen({ refreshTick }: { refreshTick: number }) {
  const [suppliers, setSuppliers] = useState<SupplierRecord[]>([])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [supName, setSupName] = useState('')
  const [supPhone, setSupPhone] = useState('')
  const [paySupId, setPaySupId] = useState('')
  const [payRs, setPayRs] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await cloudApi.getSuppliers()
      setSuppliers(res.suppliers)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load suppliers.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshTick])

  const filtered = suppliers.filter(
    s => !search.trim() || s.name.toLowerCase().includes(search.trim().toLowerCase()) || s.phone.includes(search.trim()),
  )
  const totalPayable = filtered.reduce((acc, s) => acc + Math.max(0, s.balance_paisa), 0)

  return (
    <div>
      <PageHeader title="Suppliers & Payables" subtitle={`${suppliers.length} synced supplier account(s)`} />
      <ErrorBanner message={error} onRetry={load} />
      <div className="mb-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
        <form
          onSubmit={async (e: FormEvent) => {
            e.preventDefault()
            if (!supName.trim()) return
            setError(null)
            try {
              await cloudApi.v1UpsertSupplier({ name: supName.trim(), phone: supPhone.trim() })
              setSupName(''); setSupPhone('')
              await load()
            } catch (err) { setError(err instanceof Error ? err.message : 'Failed to save supplier.') }
          }}
          className="flex flex-wrap gap-2 rounded-2xl border border-[#dce6f4] bg-white p-3.5"
        >
          <input value={supName} onChange={e => setSupName(e.target.value)} placeholder="New supplier name" className="flex-1 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
          <input value={supPhone} onChange={e => setSupPhone(e.target.value)} placeholder="Phone" className="w-32 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
          <button type="submit" className="rounded-xl bg-[#6d4aff] px-3 py-1.5 text-xs font-semibold text-white">Add Supplier</button>
        </form>
        <form
          onSubmit={async (e: FormEvent) => {
            e.preventDefault()
            const amt = Math.round((Number(payRs) || 0) * 100)
            if (!paySupId || amt <= 0) return
            setError(null)
            try {
              await cloudApi.v1PaySupplier({ supplierId: paySupId, amountPaisa: amt, method: 'cash' })
              setPayRs('')
              await load()
            } catch (err) { setError(err instanceof Error ? err.message : 'Supplier payment failed.') }
          }}
          className="flex flex-wrap gap-2 rounded-2xl border border-[#dce6f4] bg-white p-3.5"
        >
          <select value={paySupId} onChange={e => setPaySupId(e.target.value)} className="flex-1 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs">
            <option value="">Select supplier to pay...</option>
            {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <input type="number" min={1} value={payRs} onChange={e => setPayRs(e.target.value)} placeholder="Rs" className="w-24 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
          <button type="submit" className="rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white">Pay Supplier</button>
        </form>
      </div>
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <KpiCard label="Suppliers" value={String(filtered.length)} />
        <KpiCard label="Outstanding Supplier Payables" value={formatPkr(totalPayable)} tone="warning" />
      </div>
      <div className="mb-4 rounded-2xl border border-[#dce6f4] bg-white p-3.5">
        <input
          type="search"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Filter by supplier name or phone..."
          className="w-full rounded-xl border border-[#dce6f4] px-3.5 py-2 text-sm outline-none focus:border-[#6d4aff]"
        />
      </div>

      {!loading && filtered.length === 0 ? (
        <EmptyState title="No suppliers found" description="Supplier accounts sync from the Main PC purchasing module." />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-[#dce6f4] bg-white shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#dce6f4] bg-[#f8fbff] text-xs font-semibold uppercase text-[#55667d]">
                <tr>
                  <th className="px-4 py-3">Supplier</th>
                  <th className="px-4 py-3">Phone</th>
                  <th className="px-4 py-3 text-right">Net Payable</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#edf2fa]">
                {filtered.map(s => (
                  <tr key={s.id}>
                    <td className="px-4 py-3 font-semibold text-[#10243f]">{s.name}</td>
                    <td className="px-4 py-3 text-xs text-[#55667d]">{s.phone || '—'}</td>
                    <td className="px-4 py-3 text-right font-semibold text-[#10243f]">{formatPkr(s.balance_paisa)}</td>
                    <td className="px-4 py-3">
                      <StatusBadge variant={s.is_active ? 'success' : 'danger'} label={s.is_active ? 'Active' : 'Inactive'} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

export function PurchasesScreen({ refreshTick }: { refreshTick: number }) {
  const [purchases, setPurchases] = useState<PurchaseRecord[]>([])
  const [products, setProducts] = useState<ProductRecord[]>([])
  const [suppliers, setSuppliers] = useState<SupplierRecord[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [purSupplierId, setPurSupplierId] = useState('')
  const [purProductId, setPurProductId] = useState('')
  const [purQty, setPurQty] = useState('1')
  const [purCostRs, setPurCostRs] = useState('0')
  const [purPaidRs, setPurPaidRs] = useState('0')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [res, pRes, sRes] = await Promise.all([
        cloudApi.getPurchases({ page, search }),
        cloudApi.getProducts(),
        cloudApi.getSuppliers(),
      ])
      setPurchases(res.purchases)
      setTotal(res.total)
      setProducts(pRes.products)
      setSuppliers(sRes.suppliers)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load purchases.')
    } finally {
      setLoading(false)
    }
  }, [page, search])

  useEffect(() => {
    void load()
  }, [load, refreshTick])

  const totalPages = Math.max(1, Math.ceil(total / 50))

  return (
    <div>
      <PageHeader title="Purchases & Stock Intake" subtitle={`${total} synced purchase invoice(s)`} />
      <ErrorBanner message={error} onRetry={load} />
      <form
        onSubmit={async (e: FormEvent) => {
          e.preventDefault()
          const qty = Math.max(1, Number(purQty) || 1)
          const unitCostPaisa = Math.max(0, Math.round((Number(purCostRs) || 0) * 100))
          const paidPaisa = Math.max(0, Math.round((Number(purPaidRs) || 0) * 100))
          if (!purProductId) return
          setError(null)
          try {
            const sup = suppliers.find(s => s.id === purSupplierId)
            await cloudApi.v1CreatePurchase({
              supplierId: purSupplierId || null,
              supplierName: sup?.name || '',
              paidPaisa,
              items: [{ productId: purProductId, quantityMilli: qty * 1000, unitCostPaisa }],
            })
            setPurQty('1'); setPurCostRs('0'); setPurPaidRs('0')
            await load()
          } catch (err) { setError(err instanceof Error ? err.message : 'Failed to receive purchase.') }
        }}
        className="mb-4 grid grid-cols-1 gap-2 rounded-2xl border border-[#dce6f4] bg-white p-3.5 sm:grid-cols-6"
      >
        <select value={purSupplierId} onChange={e => setPurSupplierId(e.target.value)} className="rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs">
          <option value="">Supplier (optional)</option>
          {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select value={purProductId} onChange={e => setPurProductId(e.target.value)} className="rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs">
          <option value="">Select product...</option>
          {products.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <input type="number" min={1} value={purQty} onChange={e => setPurQty(e.target.value)} placeholder="Qty" className="rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
        <input type="number" min={0} value={purCostRs} onChange={e => setPurCostRs(e.target.value)} placeholder="Unit Cost (Rs)" className="rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
        <input type="number" min={0} value={purPaidRs} onChange={e => setPurPaidRs(e.target.value)} placeholder="Paid (Rs)" className="rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
        <button type="submit" className="rounded-xl bg-[#6d4aff] px-3 py-1.5 text-xs font-semibold text-white">Receive Purchase</button>
      </form>
      <div className="mb-4 rounded-2xl border border-[#dce6f4] bg-white p-3.5">
        <input
          type="search"
          value={search}
          onChange={e => {
            setPage(1)
            setSearch(e.target.value)
          }}
          placeholder="Search purchase number or supplier..."
          className="w-full rounded-xl border border-[#dce6f4] px-3.5 py-2 text-sm outline-none focus:border-[#6d4aff]"
        />
      </div>

      {!loading && purchases.length === 0 ? (
        <EmptyState title="No purchase records synced" description="Purchases recorded on Main PC sync here automatically." />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-[#dce6f4] bg-white shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#dce6f4] bg-[#f8fbff] text-xs font-semibold uppercase text-[#55667d]">
                <tr>
                  <th className="px-4 py-3">Purchase #</th>
                  <th className="px-4 py-3">Supplier</th>
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3 text-right">Total</th>
                  <th className="px-4 py-3 text-right">Paid</th>
                  <th className="px-4 py-3">Recorded By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#edf2fa]">
                {purchases.map(p => (
                  <tr key={p.id}>
                    <td className="px-4 py-3 font-semibold text-[#6d4aff]">{p.purchase_number}</td>
                    <td className="px-4 py-3 font-medium text-[#10243f]">{p.supplier_name_snapshot || p.supplier_id}</td>
                    <td className="px-4 py-3 text-xs text-[#55667d]">{formatDateTime(p.occurred_at)}</td>
                    <td className="px-4 py-3 text-right font-semibold">{formatPkr(p.total_paisa)}</td>
                    <td className="px-4 py-3 text-right text-xs text-emerald-700">{formatPkr(p.paid_paisa)}</td>
                    <td className="px-4 py-3 text-xs text-[#55667d]">{p.created_by_name || 'Main PC'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-[#dce6f4] px-4 py-3 text-xs text-[#55667d]">
              <span>
                Page {page} of {totalPages}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  className="rounded-lg border border-[#dce6f4] px-3 py-1 font-semibold disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                  className="rounded-lg border border-[#dce6f4] px-3 py-1 font-semibold disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function ExpensesScreen({ refreshTick }: { refreshTick: number }) {
  const [expenses, setExpenses] = useState<ExpenseRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [expCategory, setExpCategory] = useState('Utilities')
  const [expDesc, setExpDesc] = useState('')
  const [expRs, setExpRs] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await cloudApi.getExpenses()
      setExpenses(res.expenses)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load expenses.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshTick])

  const totalAmount = expenses.reduce((sum, e) => sum + e.amount_paisa, 0)

  return (
    <div>
      <PageHeader title="Shop Expenses" subtitle={`${expenses.length} synced expense entry/entries`} />
      <ErrorBanner message={error} onRetry={load} />
      <form
        onSubmit={async (e: FormEvent) => {
          e.preventDefault()
          const amt = Math.round((Number(expRs) || 0) * 100)
          if (!expCategory.trim() || amt <= 0) return
          setError(null)
          try {
            await cloudApi.v1CreateExpense({ category: expCategory.trim(), description: expDesc.trim(), method: 'cash', amountPaisa: amt })
            setExpDesc(''); setExpRs('')
            await load()
          } catch (err) { setError(err instanceof Error ? err.message : 'Failed to post expense.') }
        }}
        className="mb-4 flex flex-wrap gap-2 rounded-2xl border border-[#dce6f4] bg-white p-3.5"
      >
        <input value={expCategory} onChange={e => setExpCategory(e.target.value)} placeholder="Category" className="w-36 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
        <input value={expDesc} onChange={e => setExpDesc(e.target.value)} placeholder="Description" className="flex-1 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
        <input type="number" min={1} value={expRs} onChange={e => setExpRs(e.target.value)} placeholder="Amount (Rs)" className="w-28 rounded-xl border border-[#dce6f4] px-3 py-1.5 text-xs" />
        <button type="submit" className="rounded-xl bg-[#6d4aff] px-3.5 py-1.5 text-xs font-semibold text-white">Post Expense</button>
      </form>
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <KpiCard label="Recorded Entries" value={String(expenses.length)} />
        <KpiCard label="Cumulative Synced Expenses" value={formatPkr(totalAmount)} tone="warning" />
      </div>

      {!loading && expenses.length === 0 ? (
        <EmptyState title="No expenses recorded yet" description="Shop expenses created on Main PC will sync to this ledger." />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-[#dce6f4] bg-white shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#dce6f4] bg-[#f8fbff] text-xs font-semibold uppercase text-[#55667d]">
                <tr>
                  <th className="px-4 py-3">Voucher #</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Description</th>
                  <th className="px-4 py-3">Method</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#edf2fa]">
                {expenses.map(e => (
                  <tr key={e.id}>
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-[#6d4aff]">{e.expense_number}</td>
                    <td className="px-4 py-3 font-semibold text-[#10243f]">{e.category}</td>
                    <td className="px-4 py-3 text-xs text-[#55667d]">{e.description || e.note || '—'}</td>
                    <td className="px-4 py-3 text-xs">{e.method}</td>
                    <td className="px-4 py-3 text-right font-semibold text-[#10243f]">{formatPkr(e.amount_paisa)}</td>
                    <td className="px-4 py-3 text-xs text-[#55667d]">{e.business_date}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
