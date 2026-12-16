import { useAuth } from '../../app/auth/useAuth'
import { useRetailData } from '../../app/data/useRetailData'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { motion } from 'framer-motion'
import { CustomSelect } from '../../shared/ui/CustomSelect'
import { Icon } from '../../shared/ui/Icon'
import { PosProductVisual } from '../../shared/ui/ProductVisual'
import type { PosPaymentMethod, PosProduct } from '../../types/desktop-api'
import { lineTotal, type PosController } from './usePos'
import { formatPosMoney as money } from './pos-format'
import { PaymentMethodIcon } from './PaymentMethodIcons'

const stock = (milli: number) => (milli / 1000).toLocaleString('en-PK', { maximumFractionDigits: 3 })

function Categories({
  categories,
  selected,
  onSelect,
}: {
  categories: string[]
  selected: string
  onSelect: (category: string) => void
}) {
  const items = ['All', ...categories]
  return (
    <div className="pos-categories">
      {items.map((label, index) => (
        <button key={label} className={selected === label ? 'active' : ''} onClick={() => onSelect(label)}>
          <span>{index === 0 ? '✣' : label.slice(0, 1).toUpperCase()}</span>
          <small>{label}</small>
        </button>
      ))}
    </div>
  )
}

function Catalog({
  products,
  selectedIndex,
  onAdd,
}: {
  products: PosProduct[]
  selectedIndex: number
  onAdd: (product: PosProduct) => void
}) {
  useEffect(() => {
    if (selectedIndex < 0) return
    const el = document.querySelector('[data-selected-product="true"]')
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [selectedIndex])

  return (
    <div className="pos-catalog">
      <div className="product-grid">
        {products.map((product, idx) => {
          const out = product.quantityMilli <= 0
          const low = product.quantityMilli <= product.minimumStockMilli
          const isKeyboardSelected = idx === selectedIndex
          return (
            <article
              className={`pos-product-card ${out ? 'out-of-stock' : ''} ${isKeyboardSelected ? 'keyboard-selected' : ''}`}
              data-selected-product={isKeyboardSelected ? 'true' : undefined}
              key={product.id}
              role="button"
              tabIndex={out ? -1 : 0}
              aria-disabled={out}
              onClick={() => { if (!out) onAdd(product) }}
              onKeyDown={e => {
                if (!out && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault()
                  onAdd(product)
                }
              }}
            >
              {isKeyboardSelected && !out && (
                <span className="pos-kbd-badge">Enter ↵</span>
              )}
              <div className="pos-product-picture">
                <PosProductVisual kind={product.kind} category={product.category} name={product.name} imageUrl={product.imageDataUrl} size={56} />
              </div>
              <h3>{product.name}</h3>
              <strong>{money(product.sellingPricePaisa)}</strong>
              <div className={`product-stock ${low ? 'low' : ''}`}>
                <span />
                {out ? 'Out of stock' : `Stock: ${stock(product.quantityMilli)} ${product.unit}`}
              </div>
              <button
                type="button"
                disabled={out}
                className="add-product"
                aria-label={`Add ${product.name}`}
                onClick={e => {
                  e.stopPropagation()
                  onAdd(product)
                }}
              >
                <Icon name="plus" size={18} />
              </button>
            </article>
          )
        })}
      </div>
      {!products.length && (
        <div className="pos-empty">
          <Icon name="box" size={35} />
          <h3>No products found</h3>
          <p>Add a custom product or change your search.</p>
        </div>
      )}
    </div>
  )
}

function BottomActions({
  pos,
  onCustom,
  onHeld,
  onDiscount,
  onClear,
}: {
  pos: PosController
  onCustom: () => void
  onHeld: () => void
  onDiscount: () => void
  onClear: () => void
}) {
  const clear = () => {
    if (pos.cart.length) onClear()
  }
  const { can } = useAuth()
  return (
    <div className="pos-bottom-actions">
      <button disabled={!can('products.manage')} onClick={onCustom}>
        <span>▦</span>
        <div>
          <strong>+ Add Custom Product</strong>
          <small>For non-barcoded items</small>
        </div>
      </button>
      <button onClick={pos.cart.length ? () => void pos.holdSale() : onHeld}>
        <span>Ⅱ</span>
        <div>
          <strong>{pos.cart.length ? 'Hold Sale' : 'Held Sales'}</strong>
          <small>{pos.cart.length ? 'Save current sale' : `${pos.data?.heldSales.length ?? 0} saved sales`}</small>
        </div>
      </button>
      <button className="red" onClick={clear}>
        <span>×</span>
        <div>
          <strong>Clear Cart</strong>
          <small>Remove all items</small>
        </div>
      </button>
      <button disabled={!pos.canDiscount} onClick={onDiscount}>
        <span>%</span>
        <div>
          <strong>Quick Discount</strong>
          <small>Apply cart discount</small>
        </div>
      </button>
    </div>
  )
}

function SalePanel({
  pos,
  selectedCartIndex = -1,
  onSelectCartIndex,
  onHeld: _onHeld,
  onClear,
  onOpenShift,
}: {
  pos: PosController
  selectedCartIndex?: number
  onSelectCartIndex?: (idx: number) => void
  onHeld: () => void
  onClear: () => void
  onOpenShift: () => void
}) {
  const cashInputRef = useRef<HTMLInputElement>(null)
  const customerNameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (
      pos.paymentMethod === 'Cash' &&
      (pos.error.includes('Cash Received') || pos.error.includes('Cash received'))
    ) {
      cashInputRef.current?.focus()
    }
  }, [pos.error, pos.paymentMethod])

  useEffect(() => {
    const focusCash = () => {
      pos.setPaymentMethod('Cash')
      window.setTimeout(() => {
        cashInputRef.current?.focus()
        cashInputRef.current?.select()
      }, 20)
    }
    const focusCustomer = () => {
      customerNameRef.current?.focus()
      customerNameRef.current?.select()
    }
    window.addEventListener('vertexia:pos-focus-cash', focusCash)
    window.addEventListener('vertexia:pos-focus-customer', focusCustomer)
    return () => {
      window.removeEventListener('vertexia:pos-focus-cash', focusCash)
      window.removeEventListener('vertexia:pos-focus-customer', focusCustomer)
    }
  }, [pos])

  const savedCustomers = useMemo(
    () => (pos.data?.customers ?? []).filter(c => !c.isWalkIn),
    [pos.data?.customers]
  )
  const paymentMethods: PosPaymentMethod[] = ['Cash', 'Card', 'JazzCash', 'Easypaisa', 'Udhaar']
  const cashMissing = pos.paymentMethod === 'Cash' && pos.cart.length > 0 && !pos.cashReceived.trim()
  const cashInsufficient =
    pos.paymentMethod === 'Cash' &&
    pos.cart.length > 0 &&
    pos.cashReceived.trim() !== '' &&
    pos.cashReceivedPaisa < pos.totalPaisa

  return (
    <aside className="sale-panel">
      <div className="sale-panel-title">
        <div>
          <h2>Current Sale</h2>
          <span>Items: {pos.cart.length}</span>
        </div>
        <button
          type="button"
          className="sale-clear-btn"
          onClick={() => {
            if (pos.cart.length) onClear()
          }}
        >
          <span>×</span> Clear
        </button>
      </div>

      {!pos.data?.activeShiftId && (
        <button className="pos-shift-warning" onClick={onOpenShift}>
          <Icon name="warning" size={17} />
          <span>
            <strong>Cash shift is closed</strong>
            <small>Open a shift before billing.</small>
          </span>
          Open Shift
        </button>
      )}

      <div className="sale-table-wrap">
        <table className="sale-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Product</th>
              <th>Qty</th>
              <th>Price</th>
              <th>Discount</th>
              <th>Total</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {pos.cart.map((row, index) => (
              <tr
                key={row.id}
                className={index === selectedCartIndex ? 'cart-row-selected' : undefined}
                onClick={() => onSelectCartIndex?.(index)}
                style={{ cursor: 'pointer' }}
              >
                <td>{index + 1}.</td>
                <td>
                  <div className="sale-product">
                    <PosProductVisual kind={row.kind} category={row.category} name={row.name} imageUrl={row.imageDataUrl} size={34} />
                    <span>
                      <strong>{row.name}</strong>
                      <small>{row.barcode ? `Barcode: ${row.barcode}` : `SKU: ${row.sku}`}</small>
                    </span>
                  </div>
                </td>
                <td>
                  <div className="quantity">
                    <button
                      aria-label={`Decrease ${row.name}`}
                      onClick={() =>
                        row.quantityInCartMilli <= 1000
                          ? pos.removeLine(row.id)
                          : pos.setQuantity(row.id, row.quantityInCartMilli - 1000)
                      }
                    >
                      −
                    </button>
                    <input
                      aria-label={`${row.name} quantity`}
                      type="number"
                      min="0.001"
                      max={row.quantityMilli / 1000}
                      step="0.001"
                      value={row.quantityInCartMilli / 1000}
                      onChange={event => pos.setQuantity(row.id, Math.round(Number(event.target.value) * 1000))}
                    />
                    <button
                      aria-label={`Increase ${row.name}`}
                      onClick={() => pos.setQuantity(row.id, row.quantityInCartMilli + 1000)}
                    >
                      +
                    </button>
                  </div>
                </td>
                <td>{money(row.sellingPricePaisa).replace('Rs ', '')}</td>
                <td>
                  <CustomSelect
                    size="xs"
                    disabled={!pos.canDiscount}
                    ariaLabel={`${row.name} discount`}
                    value={String(row.discountBasisPoints)}
                    onChange={val => pos.setDiscount(row.id, Number(val))}
                    options={[0, 500, 1000, 1500, 2000].map(value => ({
                      value: String(value),
                      label: `${value / 100}%`,
                    }))}
                  />
                </td>
                <td>
                  <b>{money(lineTotal(row)).replace('Rs ', '')}</b>
                </td>
                <td>
                  <button
                    className="more-button remove-line"
                    onClick={() => pos.removeLine(row.id)}
                    aria-label={`Remove ${row.name}`}
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!pos.cart.length && (
          <div className="empty-cart">
            <Icon name="cart" size={38} />
            <h3>Cart is empty</h3>
            <p>Scan a barcode or select a product.</p>
          </div>
        )}
      </div>

      <div className="sale-summary">
        <div>
          <span>Subtotal</span>
          <b>{money(pos.subtotalPaisa)}</b>
        </div>
        <div>
          <span>Discount</span>
          <b>{money(pos.discountPaisa)}</b>
        </div>
        <div className="sale-total">
          <span>TOTAL</span>
          <b>{money(pos.totalPaisa)}</b>
        </div>
      </div>

      {/* Direct Customer Details (Always available, no Walk-in Customer clutter) */}
      <div className="pos-sale-customer-strip">
        <div className="pos-sale-customer-row">
          <span className="pos-sale-customer-info">
            <Icon name="user" size={14} />
            <strong>Customer Details</strong>
          </span>
          <div className="pos-sale-customer-controls">
            {savedCustomers.length > 0 && (
              <CustomSelect
                size="sm"
                align="right"
                ariaLabel="Saved customer"
                value={pos.selectedSavedCustomer ? pos.customerId : ''}
                onChange={val => pos.setCustomerId(val || 'customer-walk-in')}
                options={[
                  { value: '', label: 'Saved Customer (Optional)' },
                  ...savedCustomers.map(c => ({
                    value: c.id,
                    label: c.name,
                    badge: c.balancePaisa > 0 ? `Due Rs ${(c.balancePaisa / 100).toLocaleString('en-PK')}` : undefined,
                  })),
                ]}
              />
            )}
            {(pos.draftCustomerName || pos.draftCustomerPhone || pos.selectedSavedCustomer) && (
              <button type="button" className="pos-cust-clear-btn" onClick={() => pos.clearCustomer()}>
                Clear
              </button>
            )}
          </div>
        </div>
        <div className="pos-quick-cust-form pos-quick-cust-two">
          <input
            ref={customerNameRef}
            type="text"
            placeholder="Customer Name (F4)"
            value={pos.draftCustomerName}
            maxLength={100}
            onChange={e => pos.updateCustomerName(e.target.value)}
            aria-label="Customer Name"
          />
          <input
            type="text"
            placeholder="Phone (optional)"
            value={pos.draftCustomerPhone}
            maxLength={25}
            onChange={e => pos.updateCustomerPhone(e.target.value)}
            aria-label="Customer Phone"
          />
        </div>
      </div>

      <div className="payment-area">
        <h3>Payment Method</h3>
        <div className="payment-methods">
          {paymentMethods.map(name => (
            <button
              type="button"
              key={name}
              className={pos.paymentMethod === name ? 'selected' : ''}
              onClick={() => pos.setPaymentMethod(name)}
            >
              <PaymentMethodIcon method={name} selected={pos.paymentMethod === name} />
              <span>{name}</span>
            </button>
          ))}
        </div>
        {pos.paymentMethod === 'Cash' ? (
          <div className="cash-fields">
            <label>
              <span className="pos-cash-label-row">
                <span>
                  Cash Received <em style={{ color: '#e11d48', fontStyle: 'normal' }}>*</em>
                </span>
                {pos.totalPaisa > 0 && (
                  <button
                    type="button"
                    className="pos-exact-cash-btn"
                    onClick={() => {
                      pos.setCashReceived((pos.totalPaisa / 100).toFixed(2).replace(/\.00$/, ''))
                      pos.setError('')
                    }}
                  >
                    Exact
                  </button>
                )}
              </span>
              <div className={`money-input ${cashMissing || cashInsufficient ? 'is-required' : ''}`}>
                <span>Rs</span>
                <input
                  ref={cashInputRef}
                  inputMode="decimal"
                  type="number"
                  min="0"
                  step="0.01"
                  value={pos.cashReceived}
                  onChange={event => pos.setCashReceived(event.target.value)}
                  placeholder="Enter amount"
                />
              </div>
              {cashMissing && (
                <small className="pos-cash-hint">Enter cash amount received before billing</small>
              )}
              {cashInsufficient && (
                <small className="pos-cash-hint">Amount is less than total ({money(pos.totalPaisa)})</small>
              )}
            </label>
            <label>
              <span>Change</span>
              <output>{money(pos.changePaisa)}</output>
            </label>
          </div>
        ) : pos.paymentMethod === 'Udhaar' ? (
          <div className={`pos-payment-note ${!pos.hasNamedCustomer ? 'error' : ''}`}>
            {!pos.hasNamedCustomer
              ? 'Enter customer name above before using Udhaar.'
              : `${pos.effectiveCustomerName} will be charged ${money(pos.totalPaisa)} as Udhaar.`}
          </div>
        ) : (
          <div className="pos-payment-note">Full amount will be recorded as {pos.paymentMethod} payment.</div>
        )}
      </div>

      <button
        disabled={pos.busy || !pos.cart.length || !pos.data?.activeShiftId}
        className="complete-sale"
        onClick={() => pos.openBillPreview()}
      >
        <span>▣</span>
        <b>{pos.busy ? 'Processing…' : 'Review & Generate Bill'}</b>
        <kbd>F5</kbd>
      </button>
    </aside>
  )
}

export function PosWorkspace({
  pos,
  search,
  selectedCartIndex = -1,
  onSelectCartIndex,
  onCustom,
  onHeld,
  onDiscount,
  onClear,
  onOpenShift,
}: {
  pos: PosController
  search: string
  selectedCartIndex?: number
  onSelectCartIndex?: (idx: number) => void
  onCustom: () => void
  onHeld: () => void
  onDiscount: () => void
  onClear: () => void
  onOpenShift: () => void
}) {
  const { products: retailProducts } = useRetailData()
  const imageById = useMemo(() => {
    const map = new Map<string, string>()
    for (const rp of retailProducts) {
      if (rp.imageDataUrl) map.set(rp.id, rp.imageDataUrl)
    }
    return map
  }, [retailProducts])

  const [category, setCategory] = useState('All')
  const [selectedProductIndex, setSelectedProductIndex] = useState(-1)
  const products = useMemo(
    () =>
      (pos.data?.products ?? [])
        .filter(
          product =>
            (category === 'All' || product.category === category) &&
            (!search.trim() ||
              `${product.name} ${product.sku} ${product.barcode ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()))
        )
        .map(product => ({
          ...product,
          imageDataUrl: product.imageDataUrl ?? imageById.get(product.id) ?? null,
        })),
    [pos.data, category, search, imageById]
  )

  useEffect(() => {
    setSelectedProductIndex(products.length > 0 && search.trim() ? 0 : -1)
  }, [products.length, search, category])

  useEffect(() => {
    const onGridKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || pos.billPreview) return
      const active = document.activeElement as HTMLElement | null
      const tag = active?.tagName?.toLowerCase()
      const isSearchInput = active?.getAttribute('aria-label') === 'Scan barcode or search product'
      if ((tag === 'input' || tag === 'textarea' || tag === 'select') && !isSearchInput) return
      if (!products.length) return

      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault()
        setSelectedProductIndex(prev => (prev < 0 ? 0 : Math.min(products.length - 1, prev + 1)))
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        setSelectedProductIndex(prev => (prev <= 0 ? 0 : prev - 1))
      } else if (event.key === 'Enter' && !isSearchInput && selectedProductIndex >= 0) {
        const picked = products[selectedProductIndex]
        if (picked && picked.quantityMilli > 0) {
          event.preventDefault()
          pos.addProduct(picked)
        }
      }
    }
    window.addEventListener('keydown', onGridKey)
    return () => window.removeEventListener('keydown', onGridKey)
  }, [products, selectedProductIndex, pos])

  useEffect(() => {
    const onAddSelected = () => {
      const idx = selectedProductIndex >= 0 ? selectedProductIndex : 0
      const picked = products[idx]
      if (picked && picked.quantityMilli > 0) {
        pos.addProduct(picked)
      }
    }
    window.addEventListener('vertexia:pos-add-selected', onAddSelected)
    return () => window.removeEventListener('vertexia:pos-add-selected', onAddSelected)
  }, [products, selectedProductIndex, pos])

  const columns = Math.min(9, Math.max(1, (pos.data?.categories.length ?? 0) + 1))
  return (
    <motion.main className="pos-screen" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.15 }}>
      <section className="pos-products">
        <div style={{ '--pos-category-count': columns } as CSSProperties}>
          <Categories categories={pos.data?.categories ?? []} selected={category} onSelect={setCategory} />
        </div>
        <Catalog products={products} selectedIndex={selectedProductIndex} onAdd={pos.addProduct} />
        <BottomActions pos={pos} onCustom={onCustom} onHeld={onHeld} onDiscount={onDiscount} onClear={onClear} />
        <div
          style={{
            padding: '6px 12px',
            fontSize: '11px',
            color: '#64748b',
            display: 'flex',
            flexWrap: 'wrap',
            gap: '10px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
          }}
        >
          <span><strong>F2</strong> Search</span>
          <span><strong>Arrows+Enter</strong> Add</span>
          <span><strong>F4</strong> Customer</span>
          <span><strong>F5/F10</strong> Bill</span>
          <span><strong>F6</strong> Held</span>
          <span><strong>F7</strong> Hold</span>
          <span><strong>F8</strong> Discount</span>
          <span><strong>F9</strong> Cash</span>
          <span><strong>Alt+1..5</strong> Payment</span>
          <span><strong>Alt+±</strong> Qty</span>
          <span><strong>F3</strong> Clear</span>
        </div>
      </section>
      <SalePanel pos={pos} selectedCartIndex={selectedCartIndex} onSelectCartIndex={onSelectCartIndex} onHeld={onHeld} onClear={onClear} onOpenShift={onOpenShift} />
    </motion.main>
  )
}
