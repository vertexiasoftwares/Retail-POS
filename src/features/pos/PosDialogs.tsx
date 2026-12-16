import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useEscapeKey } from '../../shared/hooks/useEscapeKey'
import { Icon } from '../../shared/ui/Icon'
import { getPosSettings, savePosSettings, usePosSettings, useSystemLogo, type ReceiptPaperWidth } from '../../shared/settings/posSettings'
import { printThermalReceipt } from '../../shared/utils/thermalPrinter'
import type { PosController } from './usePos'
import { formatPosMoney as money } from './pos-format'

export type PosDialogName = 'product' | 'customer' | 'held' | 'discount' | 'shift' | 'clear' | null

function Modal({
  title,
  onClose,
  children,
  className = '',
}: {
  title: string
  onClose: () => void
  children: ReactNode
  className?: string
}) {
  useEscapeKey(onClose, true)
  return (
    <div
      className="pos-modal-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section className={`pos-modal ${className}`} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <button onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        {children}
      </section>
    </div>
  )
}

function ShiftDialog({ pos, onClose }: { pos: PosController; onClose: () => void }) {
  const [cash, setCash] = useState(() => String(getPosSettings().defaultOpeningCashRupees || 0))
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (await pos.openShift(Math.round((Number(cash) || 0) * 100))) onClose()
  }
  return (
    <Modal title="Open Cash Shift" onClose={onClose}>
      <form className="pos-form" onSubmit={submit}>
        <p className="pos-form-intro">Enter the physical cash currently available in the drawer.</p>
        <label>
          Opening Cash (Rs)
          <input
            autoFocus
            type="number"
            min="0"
            step="0.01"
            value={cash}
            onChange={event => setCash(event.target.value)}
            required
          />
        </label>
        <footer>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={pos.busy}>
            {pos.busy ? 'Opening…' : 'Open Shift'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function ProductDialog({ pos, onClose }: { pos: PosController; onClose: () => void }) {
  const [form, setForm] = useState({
    name: '',
    barcode: '',
    category: 'General',
    unit: 'Piece',
    purchase: '',
    selling: '',
    stock: '0',
  })
  const update = (key: keyof typeof form, value: string) => setForm(current => ({ ...current, [key]: value }))
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const created = await pos.createProduct({
      name: form.name,
      barcode: form.barcode,
      category: form.category,
      unit: form.unit,
      purchasePricePaisa: Math.round(Number(form.purchase) * 100),
      sellingPricePaisa: Math.round(Number(form.selling) * 100),
      openingStockMilli: Math.round(Number(form.stock) * 1000),
    })
    if (created) onClose()
  }
  return (
    <Modal title="Add Custom Product" onClose={onClose} className="pos-modal-wide">
      <form className="pos-form pos-form-grid" onSubmit={submit}>
        <label className="full">
          Product Name
          <input autoFocus value={form.name} onChange={event => update('name', event.target.value)} maxLength={120} required />
        </label>
        <label>
          Barcode
          <input value={form.barcode} onChange={event => update('barcode', event.target.value)} placeholder="Optional" />
        </label>
        <label>
          Category
          <input value={form.category} onChange={event => update('category', event.target.value)} required />
        </label>
        <label>
          Unit
          <select value={form.unit} onChange={event => update('unit', event.target.value)}>
            <option>Piece</option>
            <option>Kg</option>
            <option>Liter</option>
            <option>Pack</option>
            <option>Tray</option>
          </select>
        </label>
        <label>
          Opening Stock
          <input
            type="number"
            min="0"
            step="0.001"
            value={form.stock}
            onChange={event => update('stock', event.target.value)}
            required
          />
        </label>
        <label>
          Purchase Price (Rs)
          <input
            type="number"
            min="0"
            step="0.01"
            value={form.purchase}
            onChange={event => update('purchase', event.target.value)}
            required
          />
        </label>
        <label>
          Sale Price (Rs)
          <input
            type="number"
            min="0.01"
            step="0.01"
            value={form.selling}
            onChange={event => update('selling', event.target.value)}
            required
          />
        </label>
        <footer className="full">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={pos.busy}>
            {pos.busy ? 'Saving…' : 'Save Product'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function CustomerDialog({ pos, onClose }: { pos: PosController; onClose: () => void }) {
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (await pos.createCustomer({ name, phone })) onClose()
  }
  return (
    <Modal title="Add Customer" onClose={onClose}>
      <form className="pos-form" onSubmit={submit}>
        <label>
          Customer Name
          <input
            autoFocus
            value={name}
            onChange={event => setName(event.target.value)}
            placeholder="e.g. Ahmed Khan"
            maxLength={100}
            required
          />
        </label>
        <label>
          Phone Number (optional)
          <input
            value={phone}
            onChange={event => setPhone(event.target.value)}
            placeholder="03XX XXXXXXX"
            maxLength={25}
          />
        </label>
        <footer>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={pos.busy}>
            {pos.busy ? 'Saving…' : 'Add Customer'}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

function HeldDialog({ pos, onClose }: { pos: PosController; onClose: () => void }) {
  return (
    <Modal title="Held Sales" onClose={onClose} className="pos-modal-wide">
      <div className="held-sales-list">
        {pos.data?.heldSales.map(sale => {
          const customer = pos.data?.customers.find(item => item.id === sale.customerId)
          return (
            <article key={sale.id}>
              <div>
                <strong>{customer && !customer.isWalkIn ? customer.name : 'Cash Sale'}</strong>
                <span>
                  {sale.itemCount} items · {money(sale.totalPaisa)}
                </span>
                <small>{new Date(sale.heldAt).toLocaleString('en-PK')}</small>
              </div>
              <button
                onClick={() => {
                  void pos.deleteHeldSale(sale.id)
                }}
                className="danger"
              >
                Delete
              </button>
              <button
                onClick={() => {
                  if (pos.cart.length && !window.confirm('Replace the current cart with this held sale?')) return
                  void pos.resumeSale(sale.id)
                  onClose()
                }}
                className="primary"
              >
                Resume
              </button>
            </article>
          )
        })}
        {!pos.data?.heldSales.length && (
          <div className="pos-empty">
            <Icon name="clock" size={32} />
            <h3>No held sales</h3>
            <p>Held carts will appear here.</p>
          </div>
        )}
      </div>
    </Modal>
  )
}

function DiscountDialog({ pos, onClose }: { pos: PosController; onClose: () => void }) {
  const [percent, setPercent] = useState('5')
  const apply = () => {
    const basisPoints = Math.round(Math.min(100, Math.max(0, Number(percent) || 0)) * 100)
    for (const line of pos.cart) pos.setDiscount(line.id, basisPoints)
    onClose()
  }
  return (
    <Modal title="Quick Discount" onClose={onClose}>
      <div className="pos-form">
        <p className="pos-form-intro">Apply the same percentage discount to every item in the cart.</p>
        <label>
          Discount Percentage
          <input
            autoFocus
            type="number"
            min="0"
            max="100"
            step="0.01"
            value={percent}
            onChange={event => setPercent(event.target.value)}
          />
        </label>
        <div className="discount-presets">
          {[5, 10, 15, 20].map(value => (
            <button key={value} onClick={() => setPercent(String(value))}>
              {value}%
            </button>
          ))}
        </div>
        <footer>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={apply} disabled={!pos.cart.length}>
            Apply Discount
          </button>
        </footer>
      </div>
    </Modal>
  )
}

function ClearSaleDialog({ pos, onClose }: { pos: PosController; onClose: () => void }) {
  const confirm = () => {
    pos.clearCart()
    pos.clearCustomer()
    onClose()
  }
  return (
    <Modal title="Clear Current Sale?" onClose={onClose}>
      <div className="pos-modal-form" style={{ gap: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '12px 14px',
            borderRadius: 10,
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            fontSize: 13.5,
          }}
        >
          <Icon name="warning" size={20} />
          <div>
            <strong style={{ display: 'block', color: '#7f1d1d' }}>
              Remove all {pos.cart.length} item{pos.cart.length === 1 ? '' : 's'} from cart?
            </strong>
            <span style={{ fontSize: 12, color: '#b91c1c' }}>
              Current bill total ({money(pos.totalPaisa)}) and customer selection will be cleared.
            </span>
          </div>
        </div>
        <footer>
          <button type="button" onClick={onClose}>
            Cancel (Esc)
          </button>
          <button
            type="button"
            autoFocus
            onClick={confirm}
            style={{
              background: '#dc2626',
              borderColor: '#dc2626',
              color: '#ffffff',
              fontWeight: 700,
            }}
          >
            Yes, Clear Cart
          </button>
        </footer>
      </div>
    </Modal>
  )
}

export function PosDialogs({ dialog, pos, onClose }: { dialog: PosDialogName; pos: PosController; onClose: () => void }) {
  return (
    <>
      {dialog === 'shift' && <ShiftDialog pos={pos} onClose={onClose} />}
      {dialog === 'product' && <ProductDialog pos={pos} onClose={onClose} />}
      {dialog === 'customer' && <CustomerDialog pos={pos} onClose={onClose} />}
      {dialog === 'held' && <HeldDialog pos={pos} onClose={onClose} />}
      {dialog === 'discount' && <DiscountDialog pos={pos} onClose={onClose} />}
      {dialog === 'clear' && <ClearSaleDialog pos={pos} onClose={onClose} />}
    </>
  )
}

/**
 * Displays the Bill Preview modal BEFORE persisting any bill to SQLite.
 * Nothing is stored or deducted from stock until the user explicitly clicks "Complete Bill".
 */
export function ReceiptDialog({ pos }: { pos: PosController }) {
  const settings = usePosSettings()
  const systemLogo = useSystemLogo()
  const preview = pos.billPreview
  useEscapeKey(() => pos.closeBillPreview(), Boolean(preview))

  const handlePrintPreview = () => {
    if (!preview) return
    void printThermalReceipt({
      type: 'Sale',
      manual: true,
      receipt: {
        storeName: pos.data?.businessName,
        branchName: pos.data?.branchName,
        invoiceNumber: 'PREVIEW',
        date: new Date(preview.createdAt).toLocaleString('en-PK'),
        cashierName: pos.data?.userName,
        customerName: preview.customerName || 'Walk-in Customer',
        customerPhone: preview.customerPhone || undefined,
        items: preview.lines.map(line => ({
          name: line.name,
          quantity: line.quantityMilli / 1000,
          unitPriceRupees: line.unitPricePaisa / 100,
          discountRupees: line.discountPaisa / 100,
          lineTotalRupees: line.lineTotalPaisa / 100,
        })),
        subtotalRupees: preview.subtotalPaisa / 100,
        discountRupees: preview.discountPaisa / 100,
        totalRupees: preview.totalPaisa / 100,
        cashReceivedRupees: preview.cashReceivedPaisa / 100,
        changeRupees: preview.changePaisa / 100,
        paymentMethod: preview.paymentMethod,
      },
    })
  }

  useEffect(() => {
    if (!preview) return
    const onPrintKey = (event: KeyboardEvent) => {
      if (event.key === 'F12') {
        event.preventDefault()
        handlePrintPreview()
      }
    }
    window.addEventListener('keydown', onPrintKey)
    return () => window.removeEventListener('keydown', onPrintKey)
  })

  if (!preview) return null

  const addressLine = [settings.businessAddress, settings.businessCity].filter(Boolean).join(', ')
  const paperWidth: ReceiptPaperWidth = settings.receiptPaperWidth === '58mm' ? '58mm' : '80mm'

  return (
    <div
      className="pos-modal-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) pos.closeBillPreview()
      }}
    >
      <style>{`@media print { @page { size: ${paperWidth} auto; margin: 0; } }`}</style>
      <section className="pos-modal receipt-modal" role="dialog" aria-modal="true" aria-label="Bill Preview">
        <header>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2>Bill Preview</h2>
            <span className="receipt-draft-pill">Not Saved Yet</span>
          </div>
          <button onClick={() => pos.closeBillPreview()} disabled={pos.busy} aria-label="Close bill preview">
            ×
          </button>
        </header>

        <div className="receipt-print" data-paper-width={paperWidth}>
          <div className="receipt-brand">
            {settings.showLogoOnReceipt && (
              <img
                src={systemLogo}
                alt={pos.data?.businessName || 'Store logo'}
                style={{ height: 34, width: 'auto', objectFit: 'contain', margin: '0 auto 6px', display: 'block' }}
              />
            )}
            <strong>{pos.data?.businessName}</strong>
            <span>{pos.data?.branchName}</span>
            {settings.showBusinessDetailsOnReceipt && (
              <>
                {addressLine && <small style={{ display: 'block', color: '#475569' }}>{addressLine}</small>}
                {settings.businessPhone && <small style={{ display: 'block', color: '#475569' }}>Tel: {settings.businessPhone}</small>}
                {settings.taxNumber && <small style={{ display: 'block', color: '#475569' }}>NTN: {settings.taxNumber}</small>}
              </>
            )}
            {settings.receiptHeader && (
              <small style={{ display: 'block', marginTop: 4, color: '#334155', fontWeight: 600, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{settings.receiptHeader}</small>
            )}
          </div>

          <div className="receipt-meta">
            <span>Status</span>
            <b>Pending Confirmation</b>
            <span>Date</span>
            <b>{new Date(preview.createdAt).toLocaleString('en-PK')}</b>
            {settings.showCashierOnReceipt && pos.data?.userName && (
              <>
                <span>Cashier</span>
                <b>{pos.data.userName}</b>
              </>
            )}
            {preview.customerName && (
              <>
                <span>Customer</span>
                <b>{preview.customerName}</b>
              </>
            )}
            {preview.customerPhone && (
              <>
                <span>Phone</span>
                <b>{preview.customerPhone}</b>
              </>
            )}
          </div>

          <table>
            <thead>
              <tr>
                <th>Item</th>
                <th>Qty</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {preview.lines.map((line, index) => (
                <tr key={`${line.name}-${index}`}>
                  <td>
                    {line.name}
                    {line.discountPaisa > 0 && <small>Discount {money(line.discountPaisa)}</small>}
                  </td>
                  <td>{line.quantityMilli / 1000}</td>
                  <td>{money(line.lineTotalPaisa)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="receipt-totals">
            <span>Subtotal</span>
            <b>{money(preview.subtotalPaisa)}</b>
            <span>Discount</span>
            <b>{money(preview.discountPaisa)}</b>
            <strong>Total</strong>
            <strong>{money(preview.totalPaisa)}</strong>
            <span>{preview.paymentMethod}</span>
            <b>{money(preview.cashReceivedPaisa)}</b>
            {preview.changePaisa > 0 && (
              <>
                <span>Change</span>
                <b>{money(preview.changePaisa)}</b>
              </>
            )}
          </div>
          <p>{settings.receiptFooter || 'Thank you for shopping with us.'}</p>
        </div>

        <div className="receipt-confirm-hint">
          Bill will only be saved to Sales &amp; Stock when you click <strong>Complete Bill</strong>.
        </div>

        <div className="receipt-paper-bar">
          <span>Thermal Paper Width</span>
          <div className="receipt-paper-toggle" role="group" aria-label="Thermal paper width">
            {(['58mm', '80mm'] as const).map(width => (
              <button
                key={width}
                type="button"
                className={paperWidth === width ? 'active' : undefined}
                disabled={pos.busy}
                onClick={() => savePosSettings({ receiptPaperWidth: width })}
              >
                {width}
              </button>
            ))}
          </div>
        </div>

        <footer className="receipt-actions">
          <button type="button" disabled={pos.busy} onClick={() => pos.closeBillPreview()}>
            Close
          </button>
          <button
            type="button"
            disabled={pos.busy}
            onClick={() => {
              void printThermalReceipt({
                type: 'Sale',
                manual: true,
                receipt: {
                  storeName: pos.data?.businessName,
                  branchName: pos.data?.branchName,
                  invoiceNumber: 'PREVIEW',
                  date: new Date(preview.createdAt).toLocaleString('en-PK'),
                  cashierName: pos.data?.userName,
                  customerName: preview.customerName || 'Walk-in Customer',
                  customerPhone: preview.customerPhone || undefined,
                  items: preview.lines.map(line => ({
                    name: line.name,
                    quantity: line.quantityMilli / 1000,
                    unitPriceRupees: line.unitPricePaisa / 100,
                    discountRupees: line.discountPaisa / 100,
                    lineTotalRupees: line.lineTotalPaisa / 100,
                  })),
                  subtotalRupees: preview.subtotalPaisa / 100,
                  discountRupees: preview.discountPaisa / 100,
                  totalRupees: preview.totalPaisa / 100,
                  cashReceivedRupees: preview.cashReceivedPaisa / 100,
                  changeRupees: preview.changePaisa / 100,
                  paymentMethod: preview.paymentMethod,
                },
              })
            }}
            className="receipt-print-btn"
          >
            <Icon name="receipt" size={16} /> Print (F12)
          </button>
          <button
            type="button"
            disabled={pos.busy}
            className="primary complete-confirm"
            onClick={() => void pos.confirmCompleteSale()}
          >
            <Icon name="check" size={16} /> {pos.busy ? 'Saving…' : 'Complete Bill (F10)'}
          </button>
        </footer>
      </section>
    </div>
  )
}
