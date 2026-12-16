import { useEffect, useState } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import { Icon, type IconName } from '../../shared/ui/Icon'
import { PosProductVisual } from '../../shared/ui/ProductVisual'
import { PageShell, type PageProps } from '../../shared/layout/PageShell'
import type { DashboardChartPeriod, DashboardChartPoint, DashboardSnapshot } from '../../types/desktop-api'
import { useDashboardData } from './useDashboardData'

const money = (paisa: number) => `Rs ${(paisa / 100).toLocaleString('en-PK',{ maximumFractionDigits:0 })}`
const quantity = (milli: number) => (milli / 1000).toLocaleString('en-PK',{ maximumFractionDigits:3 })
const trend = (value: number | null) => value === null ? 'New' : `${value >= 0 ? '↑' : '↓'} ${Math.abs(value)}%`
const toneForActivity = (type: string) => ({ Sale:'green',Product:'blue',Expense:'amber',Purchase:'purple' }[type] ?? 'blue')
const iconForActivity = (type: string): IconName => ({ Sale:'sale',Product:'box',Expense:'expense',Purchase:'cart' }[type] as IconName | undefined) ?? 'report'

function CardHeading({ icon,title,color='blue',actionLabel,onAction }: { icon:IconName; title:string; color?:string; actionLabel?:string; onAction?:()=>void }) {
  return <div className="card-heading"><h2><Icon name={icon} className={`text-${color}`} size={22} />{title}</h2>{actionLabel && <button className="view-all" onClick={onAction}>{actionLabel} <span>→</span></button>}</div>
}

function Sparkline({ points,color='green' }: { points:DashboardChartPoint[]; color?:'green'|'blue' }) {
  const values = points.map(point => color === 'blue' ? point.profitPaisa : point.valuePaisa)
  const maximum = Math.max(...values,1)
  const line = values.map((value,index) => `${index ? 'L' : 'M'}${3 + index * (60 / Math.max(values.length - 1,1))} ${49 - value / maximum * 43}`).join(' ')
  const id = `dashboard-${color}-spark`
  return <svg className={`sparkline ${color}`} viewBox="0 0 66 54" aria-hidden="true"><defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop stopColor="currentColor" stopOpacity=".19" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></linearGradient></defs><path d={`${line}V53H3Z`} fill={`url(#${id})`} /><path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
}

function StatCards({ data,onNavigate }: { data:DashboardSnapshot; onNavigate:(page:string)=>void }) {
  const rangeSales = data.selectedRangeLabel === 'This Week' ? 'This Week Sales' : `${data.selectedRangeLabel}'s Sales`
  const rangeProfit = data.selectedRangeLabel === 'This Week' ? 'This Week Gross Profit' : `${data.selectedRangeLabel}'s Gross Profit`
  return <div className="stats-grid">
    <div className="card stat-card green"><span className="round-icon"><Icon name="money" size={24} /></span><p>{rangeSales}</p><strong>{money(data.salesPaisa)}</strong><Sparkline points={data.chart} /><div className="stat-foot"><b className={(data.salesChangePercent ?? 0) < 0 ? 'negative' : ''}>{trend(data.salesChangePercent)}</b><span>{data.comparisonLabel}</span></div></div>
    <div className="card stat-card blue"><span className="round-icon"><Icon name="chart" size={24} /></span><p>{rangeProfit}</p><strong>{money(data.profitPaisa)}</strong><Sparkline points={data.chart} color="blue" /><div className="stat-foot"><b className={(data.profitChangePercent ?? 0) < 0 ? 'negative' : ''}>{trend(data.profitChangePercent)}</b><span>{data.comparisonLabel}</span></div></div>
    <div className="card stat-card amber"><span className="round-icon"><Icon name="box" size={24} /></span><p>Low Stock</p><strong>{data.lowStockCount} Products</strong><Icon name="warning" className="stat-side-icon" /><button className="stat-link" onClick={() => onNavigate('Inventory')}>View Items <Icon name="arrow" size={14} /></button></div>
    <div className="card stat-card rose"><span className="round-icon"><Icon name="users" size={24} /></span><p>Customer Due</p><strong>{money(data.customerDuePaisa)}</strong><Icon name="supplier" className="stat-side-icon" /><button className="stat-link" onClick={() => onNavigate('Customers')}>View Dues <Icon name="arrow" size={14} /></button></div>
  </div>
}

function buildSmoothDashboardLine(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return ''
  if (pts.length === 1) return `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]
    const p1 = pts[i + 1]
    const cx = ((p0.x + p1.x) / 2).toFixed(2)
    d += ` C ${cx} ${p0.y.toFixed(2)}, ${cx} ${p1.y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`
  }
  return d
}

function SalesChart({ data,period,onPeriod }: { data:DashboardSnapshot; period:DashboardChartPeriod; onPeriod:(period:DashboardChartPeriod)=>void }) {
  const reducedMotion = useReducedMotion()
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const maximum = Math.max(...data.chart.map(point => point.valuePaisa),1)
  const ceiling = Math.max(100_000,Math.ceil(maximum / 500_000) * 500_000)
  const x = (index: number) => data.chart.length === 1 ? 286 : 44 + index * (486 / Math.max(data.chart.length - 1,1))
  const y = (value: number) => 14 + (1 - value / ceiling) * 176
  const coords = data.chart.map((point, index) => ({ x: x(index), y: y(point.valuePaisa), label: point.label, valuePaisa: point.valuePaisa }))
  const line = buildSmoothDashboardLine(coords)
  const total = data.chart.reduce((sum,point) => sum + point.valuePaisa,0)
  const visibleLabel = (index: number) => data.chart.length <= 7 || index === 0 || index === data.chart.length - 1 || index % 5 === 0
  const tabs: [string,DashboardChartPeriod][] = [['Today','today'],['7 Days','7_days'],['30 Days','30_days']]
  const activePoint = hoveredIdx !== null ? coords[hoveredIdx] ?? null : null

  return (
    <section className="card sales-overview" style={{ position: 'relative' }}>
      <div className="card-heading">
        <h2><Icon name="chart" className="text-blue" size={23} />Sales Overview</h2>
        <div className="period-tabs">
          {tabs.map(([label,value]) => <button key={value} className={period === value ? 'selected' : ''} onClick={() => onPeriod(value)}>{label}</button>)}
        </div>
      </div>
      <div className="chart-total">{money(total)}</div>
      <div className="stat-foot">
        <span>{activePoint ? `${activePoint.label}: ${money(activePoint.valuePaisa)}` : 'Completed sales for selected chart period'}</span>
      </div>
      <div className="sales-chart">
        <svg viewBox="0 0 550 226" role="img" aria-label={`Sales overview with ${data.chart.length} data points`} onMouseLeave={() => setHoveredIdx(null)}>
          <defs>
            <linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#5E0CF3" stopOpacity=".13" />
              <stop offset="100%" stopColor="#5E0CF3" stopOpacity=".01" />
            </linearGradient>
          </defs>
          {[0,1,2,3,4,5].map(index => {
            const value = ceiling * (5-index) / 5
            const rowY = 14 + index * 35.2
            return (
              <g key={index}>
                <text x="34" y={rowY+4} textAnchor="end">{value === 0 ? '0' : `${Math.round(value/100000)}K`}</text>
                <line x1="44" x2="532" y1={rowY} y2={rowY} strokeDasharray={index === 5 ? undefined : '4 4'} />
              </g>
            )
          })}
          {coords.map((point,index) => (
            <g key={`${point.label}-${index}`}>
              {visibleLabel(index) && (
                <>
                  <line x1={point.x} x2={point.x} y1="14" y2="190" strokeDasharray="3 3" />
                  <text x={point.x} y="216" textAnchor="middle">{point.label}</text>
                </>
              )}
            </g>
          ))}
          {coords.length === 1 ? (
            <rect x={coords[0].x - 24} y={coords[0].y} width="48" height={Math.max(4, 190 - coords[0].y)} rx="6" fill="url(#chart-fill)" stroke="#5E0CF3" strokeWidth="2" />
          ) : (
            <>
              <path d={`${line} V190 H44 Z`} fill="url(#chart-fill)" />
              <motion.path key={period} d={line} fill="none" stroke="#5E0CF3" strokeWidth="2.6" strokeLinecap="round" initial={{ pathLength: reducedMotion ? 1 : 0 }} animate={{ pathLength: 1 }} transition={{ duration: reducedMotion ? 0 : .7, ease: 'easeInOut' }} />
            </>
          )}
          {activePoint && <line x1={activePoint.x} x2={activePoint.x} y1="14" y2="190" stroke="#7c3aed" strokeWidth="1.2" strokeDasharray="3 3" />}
          {coords.map((point,index) => {
            const isHovered = hoveredIdx === index
            return (
              <g key={`${point.label}-point`} onMouseEnter={() => setHoveredIdx(index)} style={{ cursor: 'pointer' }}>
                <circle cx={point.x} cy={point.y} r="12" fill="transparent" />
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={isHovered ? 5 : (coords.length > 10 ? 2.2 : 3.2)}
                  fill={isHovered ? '#ffffff' : '#5E0CF3'}
                  stroke="#5E0CF3"
                  strokeWidth={isHovered ? 2.5 : 1.5}
                >
                  <title>{point.label}: {money(point.valuePaisa)}</title>
                </circle>
              </g>
            )
          })}
        </svg>
      </div>
    </section>
  )
}

const quickActions: [IconName,string,string,string,string][] = [
  ['plus','New Sale','Make a new sale','green','POS'],['plus','Add Product','Add a new product','blue','Products'],['cart','New Purchase','Record a purchase','purple','Purchases'],['users','Add Customer','Add a customer','amber','Customers'],['warning','Add Expense','Record an expense','rose','Expenses'],
]
function QuickActions({ onNavigate }: { onNavigate:(page:string)=>void }) {
  return <section className="card quick-actions"><CardHeading icon="bolt" title="Quick Actions" /><div className="action-list">{quickActions.map(([icon,title,sub,color,page]) => <button key={title} className={`quick-action ${color}`} onClick={() => onNavigate(page)}><span className="round-icon"><Icon name={icon} size={21} /></span><span><strong>{title}</strong><small>{sub}</small></span><Icon name="chevron" size={17} className="right-chevron" /></button>)}</div></section>
}

function MoneyOverview({ data,onNavigate }: { data:DashboardSnapshot; onNavigate:(page:string)=>void }) {
  const rows: [IconName,string,number,string,string][] = [['supplier','Customer Due',data.customerDuePaisa,'rose','Customers'],['supplier','Supplier Due',data.supplierDuePaisa,'amber','Suppliers'],['expense',`${data.selectedRangeLabel}'s Expenses`,data.expensesPaisa,'purple','Expenses'],['cash','Cash in Drawer',data.cashInDrawerPaisa,'green','Cash & Shifts']]
  return <section className="card money-overview"><CardHeading icon="wallet" title="Money Overview" /><div className="money-list">{rows.map(([icon,title,value,color,page]) => <button className={`money-item ${color}`} key={title} onClick={() => onNavigate(page)}><span className="money-icon"><Icon name={icon} size={17} /></span><div><p>{title}</p><strong>{money(value)}</strong></div></button>)}</div></section>
}

function ProductTables({ data,onNavigate }: { data:DashboardSnapshot; onNavigate:(page:string)=>void }) {
  return <><section className="card table-card"><CardHeading icon="crown" title="Top Selling Products" color="amber" actionLabel="View All" onAction={() => onNavigate('Reports')} /><div className="table-wrap"><table className="top-table"><thead><tr><th>#</th><th>Product</th><th>Sold</th></tr></thead><tbody>{data.topProducts.map((product,index) => <tr key={product.id}><td>{index+1}</td><td><div className="product-cell"><span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#f6f1fe] text-[#5e0cf3] overflow-hidden"><PosProductVisual kind={product.kind} name={product.name} /></span><span>{product.name}</span></div></td><td className="sold">{quantity(product.quantityMilli)}</td></tr>)}</tbody></table>{!data.topProducts.length && <div className="dashboard-empty">No completed sales in this period.</div>}</div></section><section className="card table-card"><CardHeading icon="warning" title="Low Stock Products" color="rose" actionLabel="View All" onAction={() => onNavigate('Inventory')} /><div className="table-wrap"><table className="stock-table"><thead><tr><th>Product</th><th>Stock</th><th>Action</th></tr></thead><tbody>{data.lowProducts.map(product => <tr key={product.id}><td><div className="product-cell"><span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#f6f1fe] text-[#5e0cf3] overflow-hidden"><PosProductVisual kind={product.kind} name={product.name} /></span><span>{product.name}</span></div></td><td className="stock-count">{quantity(product.quantityMilli)}</td><td><button className="restock" onClick={() => onNavigate('Purchases')}>Restock</button></td></tr>)}</tbody></table>{!data.lowProducts.length && <div className="dashboard-empty">All products are sufficiently stocked.</div>}</div></section></>
}

function RecentSales({ data,onNavigate }: { data:DashboardSnapshot; onNavigate:(page:string)=>void }) {
  return <section className="card table-card recent-sales"><CardHeading icon="receipt" title="Recent Sales" actionLabel="View All" onAction={() => onNavigate('Sales')} /><div className="table-wrap"><table><thead><tr><th>Invoice</th><th>Customer</th><th>Amount</th><th>Payment</th></tr></thead><tbody>{data.recentSales.map(sale => <tr key={sale.id}><td>{sale.invoiceNumber}</td><td>{sale.customerName}</td><td className="amount"><b>{money(sale.totalPaisa)}</b></td><td><span className={`payment ${sale.paymentMethod.toLowerCase()}`}>{sale.paymentMethod}</span></td></tr>)}</tbody></table>{!data.recentSales.length && <div className="dashboard-empty">No recent sales in this period.</div>}</div></section>
}

function RecentActivity({ data,onNavigate }: { data:DashboardSnapshot; onNavigate:(page:string)=>void }) {
  return <section className="card recent-activity"><CardHeading icon="clock" title="Recent Activity" actionLabel="View All" onAction={() => onNavigate('Reports')} /><div className="activity-list">{data.recentActivity.map(activity => { const color=toneForActivity(activity.type); return <div className="activity-row" key={activity.id}><span className={`activity-dot ${color}`} /><time>{new Date(activity.occurredAt).toLocaleTimeString('en-PK',{ hour:'2-digit',minute:'2-digit' })}</time><span className={`activity-badge ${color}`}>{activity.type}</span><span className="activity-detail">{activity.description}</span><span className="activity-ref">{activity.reference}</span><Icon name={iconForActivity(activity.type)} size={12} /></div> })}{!data.recentActivity.length && <div className="dashboard-empty">Your latest store activity will appear here.</div>}</div></section>
}

function StoreIllustration() {
  return <svg className="store-illustration" viewBox="0 0 140 120" aria-hidden="true"><defs><linearGradient id="store-wall" x2="1" y2="1"><stop stopColor="#e3f2ff" /><stop offset="1" stopColor="#82b8f5" /></linearGradient><linearGradient id="store-roof" x2="0" y2="1"><stop stopColor="#729ef9" /><stop offset="1" stopColor="#2859ca" /></linearGradient></defs><ellipse cx="71" cy="109" rx="62" ry="5" fill="#ccddf2" /><path d="M34 51h74v57H34z" fill="url(#store-wall)" stroke="#74a8e3" strokeWidth="2" /><path d="M48 75h21v33H48z" fill="#5b9aee" /><path d="M51 79h15v27H51z" fill="#b9ddfa" /><path d="M77 73h23v18H77z" fill="#4a90eb" /><path d="M80 76h17v12H80z" fill="#c7e9ff" /><rect x="38" y="27" width="67" height="15" rx="4" fill="url(#store-roof)" /><text x="71" y="37" fill="#d4e5ff" textAnchor="middle" fontSize="7" fontWeight="bold">STORE</text><path d="M17 109V83M120 109V83" stroke="#a87949" strokeWidth="4" /><ellipse cx="18" cy="81" rx="11" ry="17" fill="#8dce6b" /><ellipse cx="120" cy="81" rx="10" ry="17" fill="#8ace71" /><path d="M9 110h124" stroke="#375a7e" strokeWidth="3" strokeLinecap="round" /></svg>
}

function GrowthCard({ onNavigate }: { onNavigate:(page:string)=>void }) {
  return <section className="growth-card"><div><h2>Grow Your Business</h2><p>Manage your store efficiently with<br />Vertexia Retail POS</p><div className="benefits">{['Better Stock Control','Track Sales & Profit','Manage Customers','Multi-Store Support'].map(item => <span key={item}><Icon name="check" size={14} />{item}</span>)}</div><button className="reports-button" onClick={() => onNavigate('Reports')}>Explore Reports <Icon name="arrow" size={14} /></button></div><StoreIllustration /></section>
}

import { DateRangeFilter, type DateRange } from '../../shared/ui/DateRangeFilter'
import { TopNavHeader } from '../../shared/layout/TopNavHeader'
import { ShimmerLoading } from '../../shared/ui/ShimmerLoading'

function DashboardHeader({ onNavigate }: { onNavigate?: (page: string) => void }) {
  return (
    <TopNavHeader
      title="Store Dashboard"
      subtitle="Real-time sales, inventory status and profit tracking"
      onNavigate={onNavigate}
    />
  )
}

function DashboardScreen({ data,onDateRangeChange,chartPeriod,onChartPeriod,onNavigate }: { data:DashboardSnapshot; onDateRangeChange:(range:DateRange)=>void; chartPeriod:DashboardChartPeriod; onChartPeriod:(period:DashboardChartPeriod)=>void; onNavigate:(page:string)=>void }) {
  const [now,setNow] = useState(() => new Date())
  const reducedMotion = useReducedMotion()
  const greeting = now.getHours() < 12 ? 'Good Morning' : now.getHours() < 17 ? 'Good Afternoon' : 'Good Evening'
  useEffect(() => { const timer=window.setInterval(() => setNow(new Date()),30_000);return () => window.clearInterval(timer) },[])
  return (
    <motion.main className="dashboard dashboard-soft" initial={{ opacity: 0, y: reducedMotion ? 0 : 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: reducedMotion ? 0 : .3 }}>
      <div className="welcome-row">
        <div>
          <h1>{greeting}, {data.userName.split(' ')[0]} <span className="wave">👋</span></h1>
          <p>Here's what's happening in your store today.</p>
        </div>
        <div className="date-controls">
          <span className="date"><Icon name="calendar" size={17} />{now.toLocaleDateString('en-PK', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</span>
          <span className="time"><Icon name="clock" size={16} />{now.toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit' })}</span>
          <DateRangeFilter onChange={onDateRangeChange} />
        </div>
      </div>
      <StatCards data={data} onNavigate={onNavigate} />
      <div className="overview-grid">
        <SalesChart data={data} period={chartPeriod} onPeriod={onChartPeriod} />
        <QuickActions onNavigate={onNavigate} />
        <MoneyOverview data={data} onNavigate={onNavigate} />
      </div>
      <div className="tables-grid">
        <ProductTables data={data} onNavigate={onNavigate} />
        <RecentSales data={data} onNavigate={onNavigate} />
      </div>
      <div className="bottom-grid">
        <RecentActivity data={data} onNavigate={onNavigate} />
        <GrowthCard onNavigate={onNavigate} />
      </div>
    </motion.main>
  )
}

export default function DashboardPage(props: PageProps) {
  const dashboard = useDashboardData()
  const header = () => <DashboardHeader onNavigate={props.onNavigate} />
  return <PageShell {...props} activePage="Dashboard" header={header}>{dashboard.loading && !dashboard.snapshot ? <ShimmerLoading fullScreen={false} title="Vertexia Retail POS" subtitle="Loading store dashboard & verified figures…" /> : dashboard.error || !dashboard.snapshot ? <main className="dashboard dashboard-state"><section className="card error"><Icon name="warning" size={28} /><h1>Dashboard unavailable</h1><p>{dashboard.error}</p><button onClick={() => void dashboard.refresh()}>Retry</button></section></main> : <DashboardScreen data={dashboard.snapshot} onDateRangeChange={dashboard.setSelectedRange} chartPeriod={dashboard.chartPeriod} onChartPeriod={dashboard.setChartPeriod} onNavigate={props.onNavigate} />}</PageShell>
}
