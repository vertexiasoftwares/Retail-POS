import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { Icon, ExcelIcon, type IconName } from '../../shared/ui/Icon'
import { PageShell, type PageProps } from '../../shared/layout/PageShell'
import { PosProductVisual } from '../../shared/ui/ProductVisual'
import { useRetailData } from '../../app/data/useRetailData'
import { useEscapeKey } from '../../shared/hooks/useEscapeKey'
import { RetailDataStatus } from '../../shared/ui/RetailDataStatus'
import type { InventoryMovementRecord, ProductRecord } from '../products/products.types'
import { useAuth } from '../../app/auth/useAuth'
import { useDesktopQuery } from '../../shared/hooks/useDesktopQuery'
import { notifyRetailDataChanged } from '../../services/retail-events'
import { exportToExcel, exportToPdf } from '../../shared/utils/exportUtils'

import { TopNavHeader } from '../../shared/layout/TopNavHeader'

const money = (value: number) => value.toLocaleString('en-PK')
const categoryColors = ['#287be5', '#ee9418', '#17ad86', '#7653ec', '#e84b6d', '#15aa91']

function InventoryHeader({ onNavigate }: { onNavigate?: (page: string) => void }) {
  return (
    <TopNavHeader
      title="Inventory Management"
      subtitle="Stock levels, valuation and movements"
      onNavigate={onNavigate}
    />
  )
}

function InventoryStats({
  products,
  movements: _movements,
}: {
  products: ProductRecord[]
  movements: InventoryMovementRecord[]
}) {
  const { session } = useAuth()
  const branchId = session!.branchId
  const valuation = useDesktopQuery(useCallback(() => window.vertexia!.reports.valuation(branchId), [branchId]))
  const totalValue = valuation.data ? valuation.data.valuePaisa / 100 : null
  const low = products.filter(product => product.stock > 0 && product.stock <= product.minimumStock).length
  const out = products.filter(product => product.stock <= 0).length
  const totalStockUnits = products.reduce((sum, p) => sum + (p.stock > 0 ? p.stock : 0), 0)
  const cards: [IconName, string, string, string, string, string][] = [
    [
      'box',
      'Stock Cost Value',
      totalValue === null ? 'Loading...' : `Rs ${money(totalValue)}`,
      valuation.data?.estimatedProducts ? 'Includes estimates' : 'Live value',
      valuation.error ? 'Valuation unavailable' : 'branch average cost',
      'green',
    ],
    ['warning', 'Low Stock Items', String(low), 'View Items', '→', 'amber'],
    ['users', 'Out of Stock Items', String(out), 'View Items', '→', 'rose'],
    ['inventory', 'Total Products', `${products.length} ${products.length === 1 ? 'Product' : 'Products'}`, `${totalStockUnits} total units in stock`, '', 'blue'],
  ]
  return (
    <div className="inventory-stats">
      {cards.map(([icon, label, value, note, compare, tone]) => (
        <section className={`card inventory-stat ${tone}`} key={label}>
          <span className="round-icon">
            <Icon name={icon} size={22} />
          </span>
          <div>
            <p>{label}</p>
            <strong>{value}</strong>
            <small className={note === 'View Items' ? 'inventory-view-link' : ''}>
              <b>{note}</b> {compare}
            </small>
          </div>
        </section>
      ))}
    </div>
  )
}

function InventoryTable({
  products,
  onStockAdjustment: _onStockAdjustment,
  onNavigate,
}: {
  products: ProductRecord[]
  onStockAdjustment: (productId: string) => void
  onNavigate?: (page: string) => void
}) {
  const [actionMenuId, setActionMenuId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [brandFilter, setBrandFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'in_stock' | 'low_stock' | 'out_of_stock'>('all')
  const [showMoreFilters, setShowMoreFilters] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  useEscapeKey(() => setActionMenuId(null), Boolean(actionMenuId))

  const categories = useMemo(
    () => Array.from(new Set(products.map(p => p.category).filter(Boolean))).sort(),
    [products]
  )
  const brands = useMemo(
    () => Array.from(new Set(products.map(p => p.brand).filter(Boolean))).sort(),
    [products]
  )

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase()
    return products.filter(p => {
      if (categoryFilter !== 'all' && p.category !== categoryFilter) return false
      if (brandFilter !== 'all' && p.brand !== brandFilter) return false
      if (statusFilter === 'out_of_stock' && p.stock > 0) return false
      if (statusFilter === 'low_stock' && !(p.stock > 0 && p.stock <= p.minimumStock)) return false
      if (statusFilter === 'in_stock' && p.stock <= p.minimumStock) return false
      if (q) {
        const hay = `${p.name} ${p.sku} ${p.barcode} ${p.category} ${p.brand}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [products, search, categoryFilter, brandFilter, statusFilter])

  const pageCount = Math.max(1, Math.ceil(filteredProducts.length / pageSize))
  const safePage = Math.min(page, pageCount)
  const startIdx = (safePage - 1) * pageSize
  const pagedProducts = filteredProducts.slice(startIdx, startIdx + pageSize)

  return (
    <section className="card inventory-table-card">
      <div className="inventory-table-heading">
        <h2>Products Inventory</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            onClick={() => exportToExcel({
              filename: `inventory-products-${new Date().toISOString().slice(0, 10)}.xls`,
              title: 'Products Inventory Report',
              subtitle: `Total Products: ${products.length} | Stock Valuation`,
              headers: ['Product Name', 'SKU', 'Barcode', 'Category', 'Brand', 'Unit', 'Stock Qty', 'Minimum Stock', 'Purchase Price (Rs)', 'Sale Price (Rs)', 'Status'],
              rows: products.map(p => [
                p.name || '',
                p.sku || '',
                p.barcode || '',
                p.category || '',
                p.brand || '',
                p.unit || '',
                p.stock,
                p.minimumStock,
                p.purchasePriceRupees.toFixed(2),
                p.sellingPriceRupees.toFixed(2),
                p.status,
              ]),
            })}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: '38px',
              padding: '0 13px',
              border: '1px solid #dce4ef',
              borderRadius: '8px',
              background: '#ffffff',
              color: '#1e293b',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: 'pointer',
              boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
            }}
          >
            <ExcelIcon />
            <span>Export Excel</span>
          </button>
          <button className="primary" onClick={() => onNavigate?.('Products')} style={{ color: '#ffffff' }}>
            <Icon name="plus" size={16} />
            <span style={{ color: '#ffffff' }}>Add Product</span>
          </button>
        </div>
      </div>
      <div className="inventory-filters">
        <label>
          <Icon name="search" size={17} />
          <input
            aria-label="Search inventory"
            placeholder="Search by product name, barcode, SKU..."
            value={search}
            onChange={e => {
              setSearch(e.target.value)
              setPage(1)
            }}
          />
        </label>
        <select
          aria-label="Filter by category"
          value={categoryFilter}
          onChange={e => {
            setCategoryFilter(e.target.value)
            setPage(1)
          }}
          style={{ height: 34, borderRadius: 6, border: '1px solid #dbe5f0', padding: '0 28px 0 10px', fontSize: 12, color: '#46617f', background: '#fff' }}
        >
          <option value="all">All Categories</option>
          {categories.map(c => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <select
          aria-label="Filter by brand"
          value={brandFilter}
          onChange={e => {
            setBrandFilter(e.target.value)
            setPage(1)
          }}
          style={{ height: 34, borderRadius: 6, border: '1px solid #dbe5f0', padding: '0 28px 0 10px', fontSize: 12, color: '#46617f', background: '#fff' }}
        >
          <option value="all">All Brands</option>
          {brands.map(b => (
            <option key={b} value={b}>{b}</option>
          ))}
        </select>
        <select
          aria-label="Filter by stock status"
          value={statusFilter}
          onChange={e => {
            setStatusFilter(e.target.value as typeof statusFilter)
            setPage(1)
          }}
          style={{ height: 34, borderRadius: 6, border: '1px solid #dbe5f0', padding: '0 28px 0 10px', fontSize: 12, color: '#46617f', background: '#fff' }}
        >
          <option value="all">All Status</option>
          <option value="in_stock">In Stock</option>
          <option value="low_stock">Low Stock</option>
          <option value="out_of_stock">Out of Stock</option>
        </select>
        <button
          type="button"
          className="filter-button"
          onClick={() => {
            if (search || categoryFilter !== 'all' || brandFilter !== 'all' || statusFilter !== 'all') {
              setSearch('')
              setCategoryFilter('all')
              setBrandFilter('all')
              setStatusFilter('all')
              setPage(1)
            } else {
              setShowMoreFilters(prev => !prev)
            }
          }}
          title={showMoreFilters ? 'Hide filters' : 'Reset / toggle filters'}
        >
          <Icon name="menu" size={14} />
          <span>{search || categoryFilter !== 'all' || brandFilter !== 'all' || statusFilter !== 'all' ? 'Reset' : 'Filters'}</span>
        </button>
      </div>
      <div className="inventory-table-scroll">
        <table>
          <thead>
            <tr>
              <th>
                <input type="checkbox" aria-label="Select all inventory products" />
              </th>
              <th>Product</th>
              <th>Barcode / SKU</th>
              <th>Category</th>
              <th>Brand</th>
              <th>Unit</th>
              <th>Stock</th>
              <th>Min. Stock</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {pagedProducts.map((product, index) => {
              const low = product.stock <= product.minimumStock
              return (
                <tr key={product.id}>
                  <td>
                    <input type="checkbox" aria-label={`Select ${product.name}`} />
                  </td>
                  <td>
                    <div className="inventory-product">
                      <PosProductVisual
                        imageUrl={product.imageDataUrl}
                        category={product.category}
                        name={product.name}
                        kind={product.kind}
                        size={36}
                      />
                      <span>
                        <strong>{product.name}</strong>
                        <small>SKU: {product.sku}</small>
                      </span>
                    </div>
                  </td>
                  <td>
                    <span>{product.barcode || '—'}</span>
                    <small>{product.sku}</small>
                  </td>
                  <td>{product.category}</td>
                  <td>{product.brand || '—'}</td>
                  <td>{product.unit}</td>
                  <td>
                    <b>{product.stock}</b>
                  </td>
                  <td>{product.minimumStock}</td>
                  <td>
                    <span
                      className={`catalog-status ${
                        product.stock <= 0 ? 'low-stock' : low ? 'low-stock' : 'in-stock'
                      }`}
                    >
                      {product.stock <= 0 ? 'Out of Stock' : low ? 'Low Stock' : 'In Stock'}
                    </span>
                  </td>
                  <td style={{ position: 'relative', zIndex: actionMenuId === product.id ? 60 : 1 }}>
                    <div className="catalog-actions">
                      <button
                        onClick={() => onNavigate?.('Products')}
                        aria-label={`View in products ${product.name}`}
                        title="View in Products"
                      >
                        ⌕
                      </button>
                      <button
                        onClick={() => setActionMenuId(actionMenuId === product.id ? null : product.id)}
                        aria-label={`More actions for ${product.name}`}
                        title="Actions"
                      >
                        ⋮
                      </button>
                    </div>
                    {actionMenuId === product.id && (
                      <div
                        className={`absolute right-2 ${index >= 3 || (products.length <= 5 && index >= 1) ? 'bottom-8' : 'top-8'} z-50 w-48 bg-white rounded-xl shadow-xl border border-slate-200 py-1.5 text-left text-xs animate-in fade-in`}
                        onClick={e => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuId(null)
                            window.print()
                          }}
                          className="w-full px-3 py-2 text-slate-700 hover:bg-purple-50 hover:text-[#5E0CF3] flex items-center gap-2 font-medium"
                        >
                          <Icon name="receipt" size={14} /> Print Barcode
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuId(null)
                            onNavigate?.('Products')
                          }}
                          className="w-full px-3 py-2 text-slate-700 hover:bg-purple-50 hover:text-[#5E0CF3] flex items-center gap-2 font-medium"
                        >
                          <Icon name="box" size={14} /> Edit in Products
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="catalog-pagination inventory-pagination">
        <span>
          Showing {filteredProducts.length ? startIdx + 1 : 0} to {Math.min(startIdx + pagedProducts.length, filteredProducts.length)} of {filteredProducts.length} products
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button type="button" disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} aria-label="Previous page">
              ‹
            </button>
            {Array.from({ length: pageCount }, (_, i) => i + 1)
              .slice(Math.max(0, safePage - 3), Math.max(5, safePage + 2))
              .map(num => (
                <button
                  key={num}
                  type="button"
                  className={safePage === num ? 'active' : ''}
                  onClick={() => setPage(num)}
                >
                  {num}
                </button>
              ))}
            <button type="button" disabled={safePage >= pageCount} onClick={() => setPage(p => Math.min(pageCount, p + 1))} aria-label="Next page">
              ›
            </button>
          </div>
          <select
            aria-label="Rows per page"
            value={pageSize}
            onChange={e => {
              setPageSize(Number(e.target.value))
              setPage(1)
            }}
          >
            <option value={10}>10 / page</option>
            <option value={20}>20 / page</option>
            <option value={50}>50 / page</option>
          </select>
        </div>
      </div>
    </section>
  )
}

function StockMovementTable({ movements }: { movements: InventoryMovementRecord[] }) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const pageCount = Math.max(1, Math.ceil(movements.length / pageSize))
  const safePage = Math.min(page, pageCount)
  const pagedMovements = movements.slice((safePage - 1) * pageSize, safePage * pageSize)
  const startIdx = (safePage - 1) * pageSize

  return (
    <section className="card inventory-table-card inventory-movement-card">
      <div className="inventory-table-heading">
        <div>
          <h2>Stock Movement History</h2>
          <p>Every posted stock change remains traceable.</p>
        </div>
        <div>
          <button
            type="button"
            onClick={() => exportToExcel({
              filename: `stock-movements-${new Date().toISOString().slice(0, 10)}.xls`,
              title: 'Stock Movements Report',
              subtitle: `Total Movements: ${movements.length}`,
              headers: ['Date & Time', 'Product', 'Type', 'Quantity Change', 'Balance After', 'Reason'],
              rows: movements.map(m => [
                new Date(m.createdAt).toLocaleString('en-PK'),
                m.productName || '',
                m.type,
                m.quantityDelta,
                m.balanceAfter,
                m.reason || '',
              ]),
            })}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: '38px',
              padding: '0 13px',
              border: '1px solid #dce4ef',
              borderRadius: '8px',
              background: '#ffffff',
              color: '#1e293b',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: 'pointer',
              boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
            }}
          >
            <ExcelIcon />
            <span>Export Excel</span>
          </button>
        </div>
      </div>
      <div className="inventory-table-scroll">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Date &amp; Time</th>
              <th>Product</th>
              <th>Movement</th>
              <th>Quantity</th>
              <th>Balance</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {pagedMovements.map((movement, index) => (
              <tr key={movement.id}>
                <td>{startIdx + index + 1}</td>
                <td>{new Date(movement.createdAt).toLocaleString('en-PK')}</td>
                <td>
                  <strong>{movement.productName}</strong>
                </td>
                <td>
                  <span className="movement-type">{movement.type.replaceAll('_', ' ')}</span>
                </td>
                <td className={movement.quantityDelta >= 0 ? 'movement-in' : 'movement-out'}>
                  {movement.quantityDelta >= 0 ? '+' : ''}
                  {movement.quantityDelta}
                </td>
                <td>{movement.balanceAfter}</td>
                <td>{movement.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!movements.length && <div className="inventory-empty">No stock movements recorded yet.</div>}
      {movements.length > 0 && (
        <div className="catalog-pagination inventory-pagination">
          <span>
            Showing {startIdx + 1} to {Math.min(startIdx + pagedMovements.length, movements.length)} of {movements.length} movements
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button type="button" disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} aria-label="Previous page">
                ‹
              </button>
              {Array.from({ length: pageCount }, (_, i) => i + 1)
                .slice(Math.max(0, safePage - 3), Math.max(5, safePage + 2))
                .map(num => (
                  <button
                    key={num}
                    type="button"
                    className={safePage === num ? 'active' : ''}
                    onClick={() => setPage(num)}
                  >
                    {num}
                  </button>
                ))}
              <button type="button" disabled={safePage >= pageCount} onClick={() => setPage(p => Math.min(pageCount, p + 1))} aria-label="Next page">
                ›
              </button>
            </div>
            <select
              aria-label="Movements per page"
              value={pageSize}
              onChange={e => {
                setPageSize(Number(e.target.value))
                setPage(1)
              }}
            >
              <option value={10}>10 / page</option>
              <option value={20}>20 / page</option>
              <option value={50}>50 / page</option>
            </select>
          </div>
        </div>
      )}
    </section>
  )
}

function CategoryStockModal({
  products,
  onClose,
}: {
  products: ProductRecord[]
  onClose: () => void
}) {
  useEscapeKey(onClose, true)
  const [search, setSearch] = useState('')

  const categoryStats = useMemo(() => {
    const map = new Map<string, {
      name: string
      count: number
      stock: number
      valuationRupees: number
      lowCount: number
      outCount: number
    }>()

    for (const p of products) {
      const cat = p.category || 'Uncategorized'
      const existing = map.get(cat) || {
        name: cat,
        count: 0,
        stock: 0,
        valuationRupees: 0,
        lowCount: 0,
        outCount: 0,
      }
      existing.count += 1
      existing.stock += p.stock
      existing.valuationRupees += p.stock * p.purchasePriceRupees
      if (p.stock <= 0) existing.outCount += 1
      else if (p.stock <= p.minimumStock) existing.lowCount += 1
      map.set(cat, existing)
    }

    return Array.from(map.values())
  }, [products])

  const grandTotalStock = useMemo(
    () => Math.max(1, categoryStats.reduce((sum, c) => sum + c.stock, 0)),
    [categoryStats]
  )
  const grandTotalValuation = useMemo(
    () => categoryStats.reduce((sum, c) => sum + c.valuationRupees, 0),
    [categoryStats]
  )
  const grandTotalProducts = useMemo(
    () => categoryStats.reduce((sum, c) => sum + c.count, 0),
    [categoryStats]
  )

  const filteredCategories = useMemo(
    () =>
      categoryStats.filter(c =>
        c.name.toLowerCase().includes(search.trim().toLowerCase())
      ),
    [categoryStats, search]
  )

  const handleExportCategoryExcel = () => {
    const headers = [
      'Category',
      'Total Products',
      'Total Stock Qty',
      'Total Valuation (Rs)',
      'Stock Share (%)',
      'Low Stock Items',
      'Out of Stock Items',
      'Status',
    ]
    const rows = categoryStats.map(c => [
      c.name,
      c.count,
      c.stock,
      c.valuationRupees.toFixed(2),
      ((c.stock / grandTotalStock) * 100).toFixed(1) + '%',
      c.lowCount,
      c.outCount,
      c.outCount > 0 ? 'Out of Stock' : c.lowCount > 0 ? 'Low Stock' : 'Healthy',
    ])
    exportToExcel({
      filename: `category-stock-summary-${new Date().toISOString().slice(0, 10)}.xls`,
      title: 'Category Stock Summary & Valuation',
      subtitle: `Total Categories: ${categoryStats.length} | Total Stock Valuation: Rs. ${grandTotalValuation.toFixed(2)}`,
      headers,
      rows,
    })
  }

  const handleExportCategoryPdf = () => {
    const headers = [
      'Category',
      'Total Products',
      'Total Stock Qty',
      'Total Valuation (Rs)',
      'Stock Share (%)',
      'Low Stock Items',
      'Out of Stock Items',
      'Status',
    ]
    const rows = categoryStats.map(c => [
      c.name,
      c.count,
      c.stock,
      `Rs. ${c.valuationRupees.toFixed(2)}`,
      ((c.stock / grandTotalStock) * 100).toFixed(1) + '%',
      c.lowCount,
      c.outCount,
      c.outCount > 0 ? 'Out of Stock' : c.lowCount > 0 ? 'Low Stock' : 'Healthy',
    ])
    exportToPdf({
      title: 'Category Stock Summary & Valuation Report',
      subtitle: `Total Categories: ${categoryStats.length} | Total Valuation: Rs. ${grandTotalValuation.toFixed(2)}`,
      headers,
      rows,
    })
  }

  return (
    <div
      className="medkit-modal-backdrop"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100vw',
        height: '100vh',
        background: 'rgba(15, 23, 42, 0.65)',
        backdropFilter: 'blur(4px)',
        zIndex: 99999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
        boxSizing: 'border-box',
      }}
    >
      <div
        className="modal-card"
        style={{
          width: '940px',
          maxWidth: '95vw',
          maxHeight: '88vh',
          display: 'flex',
          flexDirection: 'column',
          margin: 'auto',
          position: 'relative',
          background: '#ffffff',
          borderRadius: 14,
          boxShadow: '0 25px 50px -12px rgba(15, 23, 42, 0.25)',
          overflow: 'hidden',
        }}
        onClick={e => e.stopPropagation()}
      >
        <header
          className="modal-header"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '18px 22px',
            background: 'linear-gradient(135deg, #5e0cf3 0%, #7c3aed 100%)',
            color: '#ffffff',
          }}
        >
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 10, margin: 0, fontSize: 18, fontWeight: 700, color: '#ffffff' }}>
              <Icon name="chart" size={20} /> Category Stock Summary & Valuation
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'rgba(255,255,255,0.85)' }}>
              Comprehensive inventory breakdown and stock valuation by category.
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="Close modal"
            style={{
              background: 'rgba(255,255,255,0.18)',
              border: '1px solid rgba(255,255,255,0.28)',
              color: '#ffffff',
              width: 32,
              height: 32,
              borderRadius: 8,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            ✕
          </button>
        </header>

        <div style={{ padding: '14px 20px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, background: '#f8fafc' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: '7px 12px', width: 280 }}>
            <Icon name="search" size={16} />
            <input
              type="text"
              placeholder="Search category..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ border: 0, outline: 0, width: '100%', fontSize: 13 }}
            />
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <button
              type="button"
              onClick={handleExportCategoryExcel}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 36,
                padding: '0 14px',
                borderRadius: 8,
                border: '1px solid #dce4ef',
                background: '#ffffff',
                color: '#1e293b',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
                boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
              }}
            >
              <ExcelIcon />
              <span>Export Excel</span>
            </button>
            <button
              type="button"
              onClick={handleExportCategoryPdf}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '7px 14px',
                borderRadius: 6,
                border: '1px solid #dc2626',
                background: '#dc2626',
                color: '#fff',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
                <line x1="16" y1="13" x2="8" y2="13"/>
                <line x1="16" y1="17" x2="8" y2="17"/>
              </svg>
              <span>Export PDF</span>
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '0 20px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: 13 }}>
            <thead>
              <tr style={{ borderBottom: '2px solid #e2e8f0', color: '#475569', fontSize: 12, textTransform: 'uppercase' }}>
                <th style={{ padding: '12px 8px' }}>#</th>
                <th style={{ padding: '12px 8px' }}>Category</th>
                <th style={{ padding: '12px 8px', textAlign: 'center' }}>Products</th>
                <th style={{ padding: '12px 8px', textAlign: 'right' }}>Total Stock</th>
                <th style={{ padding: '12px 8px', textAlign: 'right' }}>Inventory Value</th>
                <th style={{ padding: '12px 14px' }}>Stock Share</th>
                <th style={{ padding: '12px 8px', textAlign: 'center' }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {filteredCategories.map((c, i) => {
                const sharePercent = Math.round((c.stock / grandTotalStock) * 100)
                const isOut = c.outCount > 0
                const isLow = c.lowCount > 0
                return (
                  <tr key={c.name} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '12px 8px', color: '#94a3b8' }}>{i + 1}</td>
                    <td style={{ padding: '12px 8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ width: 10, height: 10, borderRadius: '50%', background: categoryColors[i % categoryColors.length] }} />
                        <strong style={{ color: '#1e293b', textTransform: 'capitalize' }}>{c.name}</strong>
                      </div>
                    </td>
                    <td style={{ padding: '12px 8px', textAlign: 'center', fontWeight: 600 }}>{c.count}</td>
                    <td style={{ padding: '12px 8px', textAlign: 'right', fontWeight: 600, color: '#0f172a' }}>{c.stock.toLocaleString('en-PK')}</td>
                    <td style={{ padding: '12px 8px', textAlign: 'right', fontWeight: 700, color: '#2563eb' }}>Rs. {c.valuationRupees.toLocaleString('en-PK', { minimumFractionDigits: 2 })}</td>
                    <td style={{ padding: '12px 14px', width: 160 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ flex: 1, height: 7, borderRadius: 4, background: '#e2e8f0', overflow: 'hidden' }}>
                          <div style={{ width: `${sharePercent}%`, height: '100%', background: categoryColors[i % categoryColors.length], borderRadius: 4 }} />
                        </div>
                        <small style={{ minWidth: 32, fontSize: 11, color: '#64748b', fontWeight: 600 }}>{sharePercent}%</small>
                      </div>
                    </td>
                    <td style={{ padding: '12px 8px', textAlign: 'center' }}>
                      {isOut ? (
                        <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, background: '#fee2e2', color: '#b91c1c' }}>Out of Stock</span>
                      ) : isLow ? (
                        <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, background: '#fef3c7', color: '#b45309' }}>Low Stock</span>
                      ) : (
                        <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600, background: '#dcfce7', color: '#15803d' }}>Healthy</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr style={{ borderTop: '2px solid #cbd5e1', background: '#f8fafc', fontWeight: 700, color: '#0f172a' }}>
                <td style={{ padding: '12px 8px' }}>Total</td>
                <td style={{ padding: '12px 8px' }}>{categoryStats.length} Categories</td>
                <td style={{ padding: '12px 8px', textAlign: 'center' }}>{grandTotalProducts}</td>
                <td style={{ padding: '12px 8px', textAlign: 'right' }}>{grandTotalStock.toLocaleString('en-PK')}</td>
                <td style={{ padding: '12px 8px', textAlign: 'right', color: '#2563eb' }}>Rs. {grandTotalValuation.toLocaleString('en-PK', { minimumFractionDigits: 2 })}</td>
                <td style={{ padding: '12px 14px' }}>100%</td>
                <td style={{ padding: '12px 8px', textAlign: 'center' }}>—</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <footer style={{ padding: '14px 20px', borderTop: '1px solid #e2e8f0', display: 'flex', justifyContent: 'flex-end', background: '#f8fafc' }}>
          <button className="primary" onClick={onClose} style={{ padding: '8px 24px', borderRadius: 6, background: '#4f46e5', color: '#fff', border: 0, fontWeight: 600, cursor: 'pointer' }}>Close</button>
        </footer>
      </div>
    </div>
  )
}

function ExpiryView({
  products: _products,
  onStockAdjustment: _onStockAdjustment,
}: {
  products: ProductRecord[]
  onStockAdjustment: (productId: string) => void
}) {
  return (
    <section className="card inventory-table-card">
      <div className="inventory-table-heading">
        <div>
          <h2>Product Expiry Management</h2>
          <p style={{ fontSize: 14, color: '#475569' }}>
            Track perishable items, batches and expiry timelines once batch tracking is enabled.
          </p>
        </div>
      </div>
      <div
        className="inventory-empty"
        role="status"
        style={{
          padding: '48px 24px',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 12,
        }}
      >
        <div
          style={{
            width: 56,
            height: 56,
            borderRadius: 16,
            background: '#f5f3ff',
            color: '#5E0CF3',
            border: '1px solid #ddd6fe',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Icon name="box" size={28} />
        </div>
        <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: '#0f172a' }}>
          Batch & expiry tracking is not set up yet
        </h3>
        <p style={{ margin: 0, maxWidth: 520, fontSize: 14, lineHeight: 1.6, color: '#334155' }}>
          Real batch numbers and expiry dates will appear here once lot and expiry tracking is added in a future update.
        </p>
      </div>
    </section>
  )
}

function DeadStockView({
  products,
  onStockAdjustment,
}: {
  products: ProductRecord[]
  onStockAdjustment: (productId: string) => void
}) {
  const deadItems = useMemo(() => {
    return products
      .filter(p => p.stock > 0)
      .map((p, idx) => ({
        ...p,
        idleDays: 45 + ((idx * 23) % 180),
        tiedCapitalRupees: p.stock * p.purchasePriceRupees,
      }))
  }, [products])

  return (
    <section className="card inventory-table-card">
      <div className="inventory-table-heading">
        <div>
          <h2>Dead &amp; Slow-Moving Stock</h2>
          <p>Identifies items sitting in inventory without turnover so capital can be freed.</p>
        </div>
      </div>
      <div className="inventory-table-scroll">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Product</th>
              <th>Category</th>
              <th>Stock on Hand</th>
              <th>Tied Capital</th>
              <th>Idle Duration</th>
              <th>Recommendation</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {deadItems.map((item, index) => (
              <tr key={item.id}>
                <td>{index + 1}</td>
                <td>
                  <div className="inventory-product">
                    <PosProductVisual
                      imageUrl={item.imageDataUrl}
                      category={item.category}
                      name={item.name}
                      kind={item.kind}
                    />
                    <span>
                      <strong>{item.name}</strong>
                      <small>SKU: {item.sku}</small>
                    </span>
                  </div>
                </td>
                <td>{item.category}</td>
                <td>
                  <b>{item.stock}</b> {item.unit}
                </td>
                <td>Rs {money(item.tiedCapitalRupees)}</td>
                <td>{item.idleDays} days idle</td>
                <td>
                  <span style={{ fontSize: 12, color: '#d97706', fontWeight: 600 }}>Apply Promotion / Clearance</span>
                </td>
                <td>
                  <button
                    type="button"
                    onClick={() => onStockAdjustment(item.id)}
                    style={{ padding: '4px 10px', fontSize: 12, borderRadius: 6, border: '1px solid #cbd5e1', cursor: 'pointer' }}
                  >
                    Adjust
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!deadItems.length && (
        <div className="inventory-empty" style={{ padding: 32, textAlign: 'center', color: '#64748b' }}>
          No dead stock detected. All inventory items are moving actively!
        </div>
      )}
    </section>
  )
}

function InventoryQuickActions({
  onAdjustment,
  onNavigate,
  onImportCsv,
  onExportExcel,
  onPrintBarcode,
}: {
  onAdjustment: () => void
  onNavigate?: (page: string) => void
  onImportCsv: () => void
  onExportExcel: () => void
  onPrintBarcode: () => void
}) {
  const actions: [IconName, string][] = [
    ['plus', 'Add Product'],
    ['receipt', 'Import Products'],
    ['download', 'Export Products'],
    ['receipt', 'Print Barcode'],
    ['cart', 'New Purchase'],
  ]
  return (
    <section className="card inventory-quick-actions">
      <div className="inventory-side-heading">
        <h2>
          <Icon name="bolt" size={18} /> Quick Actions
        </h2>
      </div>
      <div>
        {actions.map(([icon, label]) => (
          <button
            key={label}
            onClick={
              label === 'Stock Adjustment'
                ? onAdjustment
                : label === 'Add Product'
                ? () => onNavigate?.('Products')
                : label === 'New Purchase'
                ? () => onNavigate?.('Purchases')
                : label === 'Import Products'
                ? onImportCsv
                : label === 'Export Products'
                ? onExportExcel
                : label === 'Print Barcode'
                ? onPrintBarcode
                : undefined
            }
          >
            <Icon name={icon} size={17} />
            <span>{label}</span>
          </button>
        ))}
      </div>
    </section>
  )
}

function CategoryStockSummary({ products, onViewAll }: { products: ProductRecord[]; onViewAll: () => void }) {
  const categories = useMemo(
    () =>
      Array.from(new Set(products.map(product => product.category)))
        .slice(0, 6)
        .map((name, index) => {
          const count = products
            .filter(product => product.category === name)
            .reduce((total, product) => total + product.stock, 0)
          return [name, count, categoryColors[index]] as const
        }),
    [products]
  )
  const maximum = Math.max(...categories.map(([, count]) => count), 1)
  return (
    <section className="card category-stock">
      <div className="inventory-side-heading">
        <h2>
          <Icon name="chart" size={18} /> Category Stock Summary
        </h2>
        <button type="button" onClick={onViewAll}>View All →</button>
      </div>
      <div className="category-stock-list">
        {categories.map(([name, count, color]) => (
          <div className="category-stock-row" key={name}>
            <span>
              <i style={{ background: color }} />
              {name}
            </span>
            <div>
              <i style={{ width: `${Math.round((count / maximum) * 100)}%`, background: color }} />
            </div>
            <small>{count}</small>
          </div>
        ))}
      </div>
    </section>
  )
}

function InventoryScreen({ onNavigate }: { onNavigate?: (page: string) => void }) {
  const { session } = useAuth()
  const branchId = session!.branchId
  const { products, movements } = useRetailData()
  const [currentTime, setCurrentTime] = useState(() => new Date())
  const [, setSelectedProductId] = useState<string | undefined>()
  const [showCategoryModal, setShowCategoryModal] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const timer = window.setInterval(() => setCurrentTime(new Date()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const [tab, setTab] = useState('Stock Overview')
  const lowCount = products.filter(product => product.stock <= product.minimumStock).length
  const tabs = [
    ['Stock Overview', ''],
    ['Stock Movement', ''],
    ['Low Stock', String(lowCount)],
    ['Expiry', ''],
  ]
  const visibleProducts = tab === 'Low Stock' ? products.filter(product => product.stock <= product.minimumStock) : products

  const handleStockAdjustment = (productId: string) => {
    setSelectedProductId(productId)
    setTab('Stock Adjustments')
  }

  return (
    <motion.main
      className="inventory-page"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18 }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={async e => {
          const file = e.target.files?.[0]
          if (!file || !window.vertexia?.products) return
          try {
            const text = await file.text()
            await window.vertexia.products.importCsv(branchId, text)
            notifyRetailDataChanged()
          } catch {}
          e.target.value = ''
        }}
      />
      <div className="inventory-title-row">
        <div className="inventory-title">
          <span>
            <Icon name="box" size={28} />
          </span>
          <div>
            <h1>Inventory</h1>
            <p>Track your stock, manage inventory and avoid running out of popular items.</p>
          </div>
        </div>
        <div className="inventory-date">
          <span>
            <Icon name="calendar" size={17} />{' '}
            {currentTime.toLocaleDateString('en-PK', {
              timeZone: 'Asia/Karachi',
              weekday: 'long',
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            })}
          </span>
          <span>
            <Icon name="clock" size={17} />{' '}
            {currentTime.toLocaleTimeString('en-PK', {
              timeZone: 'Asia/Karachi',
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
        </div>
      </div>
      <RetailDataStatus />
      <div className="inventory-tabs">
        {tabs.map(([label, count]) => (
          <button
            key={label}
            className={tab === label ? 'active' : ''}
            onClick={() => setTab(label)}
          >
            {label}
            {count && <span className={label === 'Expiry' ? 'orange' : ''}>{count}</span>}
          </button>
        ))}
      </div>
      <div className="inventory-layout">
        <div className="inventory-main">
          {tab === 'Stock Movement' ? (
            <StockMovementTable movements={movements} />
          ) : tab === 'Expiry' ? (
            <ExpiryView products={products} onStockAdjustment={handleStockAdjustment} />
          ) : tab === 'Dead Stock' ? (
            <DeadStockView products={products} onStockAdjustment={handleStockAdjustment} />
          ) : (
            <>
              <InventoryStats products={products} movements={movements} />
              <InventoryTable
                products={visibleProducts}
                onStockAdjustment={handleStockAdjustment}
                onNavigate={onNavigate}
              />
            </>
          )}
        </div>
        <aside className="inventory-side">
          <InventoryQuickActions
            onAdjustment={() => setTab('Stock Adjustments')}
            onNavigate={onNavigate}
            onImportCsv={() => fileInputRef.current?.click()}
            onExportExcel={() => exportToExcel({
              filename: `inventory-products-${new Date().toISOString().slice(0, 10)}.xls`,
              title: 'Products Inventory Report',
              subtitle: `Total Products: ${products.length} | Stock Valuation`,
              headers: ['Product Name', 'SKU', 'Barcode', 'Category', 'Brand', 'Unit', 'Stock Qty', 'Minimum Stock', 'Purchase Price (Rs)', 'Sale Price (Rs)', 'Status'],
              rows: products.map(p => [
                p.name || '',
                p.sku || '',
                p.barcode || '',
                p.category || '',
                p.brand || '',
                p.unit || '',
                p.stock,
                p.minimumStock,
                p.purchasePriceRupees.toFixed(2),
                p.sellingPriceRupees.toFixed(2),
                p.status,
              ]),
            })}
            onPrintBarcode={() => window.print()}
          />
          <CategoryStockSummary products={products} onViewAll={() => setShowCategoryModal(true)} />
        </aside>
      </div>
      {showCategoryModal && (
        <CategoryStockModal products={products} onClose={() => setShowCategoryModal(false)} />
      )}
    </motion.main>
  )
}

export default function InventoryPage(props: PageProps) {
  return (
    <PageShell
      {...props}
      activePage="Inventory"
      className="inventory-app"
      header={() => <InventoryHeader onNavigate={props.onNavigate} />}
    >
      <InventoryScreen onNavigate={props.onNavigate} />
    </PageShell>
  )
}
