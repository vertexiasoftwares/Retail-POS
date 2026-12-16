import { useAuth } from '../../app/auth/useAuth'
import { useState } from 'react'
import { motion } from 'framer-motion'
import { Icon, ExcelIcon, type IconName } from '../../shared/ui/Icon'
import { PageShell, type PageProps } from '../../shared/layout/PageShell'
import { useSales, type SalesController } from './useSales'
import type { SalesPeriod } from '../../types/desktop-api'
import './sales-functional.css'

import { TopNavHeader } from '../../shared/layout/TopNavHeader'
import { printThermalReceipt } from '../../shared/utils/thermalPrinter'
import { CustomSelect } from '../../shared/ui/CustomSelect'
import { DateRangeFilter } from '../../shared/ui/DateRangeFilter'
import { exportToExcel } from '../../shared/utils/exportUtils'

const money = (paisa: number) => 'Rs ' + (paisa / 100).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const dateTime = (value: string) => new Date(value).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })
const statusLabel = (value: string) => value.replaceAll('_', ' ')
const periods: Array<[SalesPeriod, string]> = [['today', 'Today'], ['this_week', 'This Week'], ['this_month', 'This Month']]

function SalesHeader({ onNavigate }: { onNavigate?: (page: string) => void }) {
  return (
    <TopNavHeader
      title="Sales & Invoices"
      subtitle="Track store sales, receipts and returns"
      onNavigate={onNavigate}
    />
  )
}

function SalesRevenueChart({ controller }: { controller: SalesController }) {
  const { data } = controller
  const maximum = Math.max(1, ...data.chart.map(point => point.valuePaisa))
  const points = data.chart.map((point, index) => ({ x: 50 + index * 650 / Math.max(1, data.chart.length - 1), y: 195 - 165 * point.valuePaisa / maximum, label: point.label }))
  const line = points.map((point, index) => (index ? 'L' : 'M') + point.x + ' ' + point.y).join(' ')
  return <section className="card sales-revenue-card"><div className="sales-section-heading"><div><h2>Sales Overview</h2><p>Net sales after returns</p></div><div className="sales-range-tabs">{periods.map(([value, label]) => <button key={value} className={controller.period === value ? 'active' : ''} onClick={() => controller.changePeriod(value)}>{label}</button>)}</div></div><div className="sales-chart-value"><strong>{money(data.totalSalesPaisa)}</strong><span>{data.salesChangePercent === null ? 'No previous sales' : data.salesChangePercent.toFixed(1) + '%'} <small>{data.comparisonLabel}</small></span></div><div className="revenue-chart"><svg viewBox="0 0 750 245" role="img" aria-label="Sales revenue chart"><defs><linearGradient id="sales-area" x1="0" y1="0" x2="0" y2="1"><stop stopColor="#5E0CF3" stopOpacity=".22" /><stop offset="1" stopColor="#5E0CF3" stopOpacity=".02" /></linearGradient></defs>{[0,1,2,3,4].map(index => <g key={index}><line x1="49" x2="715" y1={30 + index * 41} y2={30 + index * 41} /><text x="38" y={34 + index * 41} textAnchor="end">{Math.round(maximum * (1-index/4) / 100)}</text></g>)}{points.length > 0 && <><path d={line + ' L' + points.at(-1)!.x + ' 200 L50 200 Z'} fill="url(#sales-area)" /><path d={line} fill="none" stroke="#5E0CF3" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></>}{points.map((point,index) => <g key={index}><circle cx={point.x} cy={point.y} r="3" fill="#fff" stroke="#5E0CF3" strokeWidth="2" />{index % Math.max(1,Math.ceil(points.length/8)) === 0 && <text x={point.x} y="229" textAnchor="middle">{point.label}</text>}</g>)}</svg></div></section>
}

function PaymentBreakdown({ controller }: { controller: SalesController }) {
  const total = controller.data.payments.reduce((sum, item) => sum + item.amountPaisa, 0)
  const colors = ['#0aa47b', '#5E0CF3', '#9a56f7', '#ee9a17', '#e54563']
  const segments = controller.data.payments.map((item, index) => {
    const start = total ? controller.data.payments.slice(0,index).reduce((sum,previous) => sum+previous.amountPaisa,0) / total * 100 : 0
    const end = start + (total ? item.amountPaisa / total * 100 : 0)
    return colors[index % colors.length] + ' ' + start + '% ' + end + '%'
  })
  return <section className="card payment-breakdown"><div className="sales-section-heading"><div><h2>Payment Methods</h2><p>Net sales by payment type</p></div></div><div className="donut-wrap"><div className="payment-donut" style={{ background: segments.length ? 'conic-gradient(' + segments.join(',') + ')' : '#edf0f5' }}><div><strong>{money(total)}</strong><small>Total Sales</small></div></div></div><div className="payment-legend">{controller.data.payments.map((item,index) => <div key={item.method}><i style={{ background: colors[index % colors.length] }} /><span>{item.method}</span><strong>{money(item.amountPaisa)}</strong><small>{total ? Math.round(item.amountPaisa / total * 100) : 0}%</small></div>)}{!controller.data.payments.length && <p>No payments in this period.</p>}</div></section>
}

function SalesTransactions({ controller, onNew }: { controller: SalesController; onNew: () => void }) {
  const { data } = controller
  const { can } = useAuth()
  return <section className="card sales-transactions"><div className="sales-section-heading"><div><h2>Sales Transactions</h2><p>Open an invoice to view, reprint or return items.</p></div><div className="sales-table-actions"><button type="button" disabled={controller.busy || controller.loading || !can('data.export')} onClick={() => exportToExcel({ filename: `sales-transactions-${new Date().toISOString().slice(0, 10)}.xls`, title: 'Sales Transactions Report', subtitle: `${data.rangeLabel || 'Sales Period'} | Total Net Sales: ${money(data.totalSalesPaisa)}`, headers: ['Invoice #', 'Date & Time', 'Customer', 'Items Count', 'Net Amount (Rs)', 'Payment Method', 'Status'], rows: data.sales.map(s => [s.invoiceNumber, dateTime(s.completedAt), s.customerName, s.itemCount, (s.netPaisa / 100).toFixed(2), s.paymentMethod, statusLabel(s.status)]) })} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: '38px', padding: '0 13px', border: '1px solid #dce4ef', borderRadius: '8px', background: '#ffffff', color: '#1e293b', fontSize: '12.5px', fontWeight: 600, cursor: controller.busy || controller.loading ? 'not-allowed' : 'pointer', boxShadow: '0 1px 2px rgba(0,0,0,0.02)' }}><ExcelIcon /><span>Export Excel</span></button><button className="primary" onClick={onNew}><Icon name="plus" size={15} /> New Sale</button></div></div><div className="sales-live-filters"><label><span>Payment</span><CustomSelect ariaLabel="Filter by payment method" value={controller.paymentMethod} onChange={val => controller.setPaymentMethod(val)} options={['all','Cash','Card','JazzCash','Easypaisa','Udhaar'].map(method => ({ value: method, label: method === 'all' ? 'All payments' : method }))} minWidth={145} /></label><label><span>Status</span><CustomSelect ariaLabel="Filter by sale status" value={controller.status} onChange={val => controller.setStatus(val as typeof controller.status)} options={['all','completed','partially_returned','returned','voided'].map(status => ({ value: status, label: status === 'all' ? 'All statuses' : statusLabel(status) }))} minWidth={160} /></label></div><div className="sales-table-scroll"><table><thead><tr><th>Invoice</th><th>Date &amp; Time</th><th>Customer</th><th>Items</th><th>Net Amount</th><th>Payment</th><th>Status</th><th>Actions</th></tr></thead><tbody>{data.sales.map(sale => <tr key={sale.id}><td><b>{sale.invoiceNumber}</b></td><td>{dateTime(sale.completedAt)}</td><td>{sale.customerName === 'Walk-in Customer' ? '—' : sale.customerName}</td><td>{sale.itemCount}</td><td><strong>{money(sale.netPaisa)}</strong></td><td><span className={'sales-payment ' + sale.paymentMethod.toLowerCase()}>{sale.paymentMethod}</span></td><td><span className={'sales-status ' + sale.status}>{statusLabel(sale.status)}</span></td><td><button disabled={controller.busy} onClick={() => void controller.openDetail(sale.id)} aria-label={'View ' + sale.invoiceNumber}>View</button></td></tr>)}</tbody></table></div>{!data.sales.length && !controller.loading && <p className="sales-live-empty">No sales match the selected period and filters.</p>}<div className="sales-pagination"><span>Showing {data.sales.length ? (data.page-1)*data.pageSize+1 : 0} to {data.sales.length ? (data.page-1)*data.pageSize+data.sales.length : 0} of {data.total} sales</span><div><button disabled={controller.page <= 1} onClick={() => controller.setPage(controller.page-1)}>Previous</button><button className="active">{data.page}</button><button disabled={controller.page >= data.pageCount} onClick={() => controller.setPage(controller.page+1)}>Next</button></div></div></section>
}

function InvoiceModal({ controller }: { controller: SalesController }) {
  const { can } = useAuth()
  const detail = controller.detail!
  const [quantities, setQuantities] = useState<Record<string,string>>({})
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const returnable = can('sales.return') && detail.lines.some(line => line.returnableQuantityMilli > 0) && detail.status !== 'voided'
  const submit = async () => {
    setError('')
    const lines = detail.lines.filter(line => Number(quantities[line.id]) > 0).map(line => ({ saleItemId: line.id, quantityMilli: Math.round(Number(quantities[line.id])*1000) }))
    if (!lines.length) { setError('Enter a quantity for at least one return item.'); return }
    for (const line of detail.lines) {
      const quantity = Number(quantities[line.id] || 0)
      if (!Number.isFinite(quantity) || quantity < 0 || Math.abs(quantity*1000-Math.round(quantity*1000)) > 0.000001 || Math.round(quantity*1000) > line.returnableQuantityMilli) { setError('Return quantity must be within the remaining quantity, with at most three decimal places.'); return }
    }
    if (await controller.createReturn(lines,reason)) { setQuantities({}); setReason('') }
  }
  return <div className="sales-invoice-backdrop"><section className="card sales-invoice-modal" role="dialog" aria-modal="true" aria-labelledby="sales-invoice-title"><header><div><h2 id="sales-invoice-title">{detail.invoiceNumber}</h2><p>{detail.businessName} · {detail.branchName}</p></div><button disabled={controller.busy} onClick={() => controller.setDetail(null)} aria-label="Close invoice">×</button></header><div className="sales-invoice-content"><p>{dateTime(detail.completedAt)} · Cashier: {detail.cashierName}</p><p>{detail.customerName === 'Walk-in Customer' ? `Payment: ${detail.paymentMethod}` : `Customer: ${detail.customerName} · Payment: ${detail.paymentMethod}`}</p><div className="sales-invoice-scroll"><table><thead><tr><th>Product</th><th>Sold</th><th>Returned</th><th>Price</th><th>Line Total</th></tr></thead><tbody>{detail.lines.map(line => <tr key={line.id}><td>{line.name}</td><td>{line.quantityMilli/1000}</td><td>{line.returnedQuantityMilli/1000}</td><td>{money(line.unitPricePaisa)}</td><td>{money(line.lineTotalPaisa)}</td></tr>)}</tbody></table></div><div className="sales-invoice-totals"><span>Original total<strong>{money(detail.totalPaisa)}</strong></span><span>Refunded<strong>{money(detail.returnedPaisa)}</strong></span><span>Net sale<strong>{money(detail.netPaisa)}</strong></span></div>{detail.returns.length > 0 && <section className="sales-invoice-returns"><h3>Return History</h3>{detail.returns.map(item => <p key={item.id}>{item.returnNumber} · {money(item.totalPaisa)} · {item.refundMethod}<br /><small>{item.reason}</small></p>)}</section>}{returnable && <section className="sales-return-form"><h3>Return Items</h3><p>Only saleable items are supported in this release. Damaged items need a separate stock adjustment. Refunds use the original payment method.</p><fieldset disabled={controller.busy}>{detail.lines.filter(line => line.returnableQuantityMilli > 0).map(line => <label key={line.id}>{line.name}<span>Remaining: {line.returnableQuantityMilli/1000}</span><input aria-label={'Return quantity for ' + line.name} type="number" min="0" step="0.001" max={line.returnableQuantityMilli/1000} value={quantities[line.id] ?? ''} onChange={event => setQuantities(current => ({ ...current,[line.id]:event.target.value }))} /></label>)}<label>Return Reason (Optional)<input aria-label="Return reason" maxLength={250} value={reason} onChange={event => setReason(event.target.value)} placeholder="Optional note (e.g. customer changed mind)..." /></label></fieldset>{(error || controller.error) && <p className="sales-return-error" role="alert">{error || controller.error}</p>}<button className="primary" disabled={controller.busy} onClick={() => void submit()}>{controller.busy ? 'Posting…' : 'Post Return'}</button></section>}</div><footer><button onClick={() => { void printThermalReceipt({ type: 'Reprint', manual: true, receipt: { storeName: detail.businessName, branchName: detail.branchName, invoiceNumber: detail.invoiceNumber, date: new Date(detail.completedAt).toLocaleString('en-PK'), cashierName: detail.cashierName, customerName: detail.customerName || 'Walk-in Customer', items: detail.lines.map(line => ({ name: line.name, quantity: line.quantityMilli / 1000, unitPriceRupees: line.unitPricePaisa / 100, lineTotalRupees: line.lineTotalPaisa / 100 })), subtotalRupees: detail.totalPaisa / 100, totalRupees: detail.netPaisa / 100, paymentMethod: detail.paymentMethod } }) }}>Print / Reprint</button><button disabled={controller.busy} onClick={() => controller.setDetail(null)}>Close</button></footer></section></div>
}

function SalesScreen({ controller, onNew }: { controller: SalesController; onNew: () => void }) {
  const { data } = controller
  const stats: Array<[IconName,string,string,number|null,string]> = [['money','Net Sales',money(data.totalSalesPaisa),data.salesChangePercent,'green'],['receipt','Transactions',String(data.transactionCount),data.transactionChangePercent,'blue'],['chart','Average Order',money(data.averageOrderPaisa),data.averageChangePercent,'purple'],['expense','Returns & Refunds',money(data.returnsPaisa),data.returnsChangePercent,'rose']]
  return <><motion.main className="sales-page" initial={{ opacity:0 }} animate={{ opacity:1 }} transition={{ duration:.25 }}><div className="sales-page-title"><div><h1>Sales</h1><p>Track and manage your store sales</p></div><div className="sales-page-actions"><DateRangeFilter onChange={range => { if (range.preset === 'today') controller.changePeriod('today'); else if (range.preset === 'yesterday') controller.changePeriod('yesterday'); else if (range.preset === 'week') controller.changePeriod('this_week'); else if (range.preset === 'month') controller.changePeriod('this_month'); else if (range.preset === 'last_month') controller.changePeriod('last_month'); else if (range.preset === 'custom') controller.changePeriod('custom', range.startDate, range.endDate); }} /><button className="sales-new" onClick={onNew}><Icon name="plus" size={17} /> New Sale</button></div></div>{controller.loading && <div className="sales-live-empty" role="status">Loading sales…</div>}{controller.error && <div className="sales-live-error" role="alert">{controller.error}<button onClick={() => void controller.refresh()}>Retry</button></div>}{controller.notice && <div className="sales-live-notice" role="status">{controller.notice}</div>}<div className="sales-kpis">{stats.map(([icon,label,value,change,color]) => <section className={'card sales-kpi ' + color} key={label}><span className="round-icon"><Icon name={icon} size={22} /></span><div><p>{label}</p><strong>{value}</strong><small><b>{change === null ? 'No comparison' : change.toFixed(1) + '%'}</b> {data.comparisonLabel}</small></div></section>)}</div><div className="sales-insights"><SalesRevenueChart controller={controller} /><PaymentBreakdown controller={controller} /></div><SalesTransactions controller={controller} onNew={onNew} /></motion.main>{controller.detail && <InvoiceModal key={controller.detail.id} controller={controller} />}</>
}

export default function SalesPage(props: PageProps) {
  const controller = useSales()
  return <PageShell {...props} activePage="Sales" className="sales-app" header={() => <SalesHeader onNavigate={props.onNavigate} />}><SalesScreen controller={controller} onNew={() => props.onNavigate('POS')} /></PageShell>
}
