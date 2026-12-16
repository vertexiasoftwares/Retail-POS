import { useEffect,useRef,useState } from 'react'
import { Icon } from '../../shared/ui/Icon'
import { PageShell,type PageProps } from '../../shared/layout/PageShell'
import { PosDialogs,ReceiptDialog,type PosDialogName } from './PosDialogs'
import { PosHeader } from './PosHeader'
import { PosWorkspace } from './PosWorkspace'
import { BarcodeScannerModal } from './BarcodeScannerModal'
import { ShimmerLoading } from '../../shared/ui/ShimmerLoading'
import { usePos } from './usePos'

export default function PosPage(props:PageProps) {
  const pos=usePos()
  const [search,setSearch]=useState('')
  const [dialog,setDialog]=useState<PosDialogName>(null)
  const [showScanner,setShowScanner]=useState(false)
  const searchRef=useRef<HTMLInputElement>(null)

  const [selectedCartIndex, setSelectedCartIndex] = useState(0)

  useEffect(() => {
    if (pos.cart.length > 0) {
      setSelectedCartIndex(pos.cart.length - 1)
    } else {
      setSelectedCartIndex(0)
    }
  }, [pos.cart.length])

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.key === 'F2') {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }
      if (event.key === 'Escape') {
        if (showScanner) { setShowScanner(false); return }
        if (dialog) { setDialog(null); return }
        if (pos.billPreview) { pos.closeBillPreview(); return }
        if (search) { setSearch(''); return }
        return
      }
      if (event.key === 'F3' || (event.shiftKey && event.key === 'Delete')) {
        if (pos.cart.length && window.confirm('Clear the current sale?')) {
          event.preventDefault()
          pos.clearCart()
          pos.clearCustomer()
        }
        return
      }
      if (event.key === 'F4') {
        event.preventDefault()
        window.dispatchEvent(new Event('vertexia:pos-focus-customer'))
        return
      }
      if (event.key === 'F5' || event.key === 'F10' || (event.ctrlKey && event.key === 'Enter')) {
        event.preventDefault()
        if (pos.billPreview) {
          void pos.confirmCompleteSale()
        } else {
          pos.openBillPreview()
        }
        return
      }
      if (event.key === 'F6') {
        event.preventDefault()
        setDialog('held')
        return
      }
      if (event.key === 'F7') {
        event.preventDefault()
        if (pos.cart.length) void pos.holdSale()
        return
      }
      if (event.key === 'F8') {
        event.preventDefault()
        if (pos.cart.length) setDialog('discount')
        return
      }
      if (event.key === 'F9') {
        event.preventDefault()
        window.dispatchEvent(new Event('vertexia:pos-focus-cash'))
        return
      }
      if (event.altKey && ['1', '2', '3', '4', '5'].includes(event.key)) {
        event.preventDefault()
        const methods = ['Cash', 'Card', 'JazzCash', 'Easypaisa', 'Udhaar'] as const
        pos.setPaymentMethod(methods[Number(event.key) - 1])
        return
      }
      if (event.altKey && pos.cart.length > 0) {
        const idx = Math.min(Math.max(0, selectedCartIndex), pos.cart.length - 1)
        const line = pos.cart[idx]
        if (!line) return
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          setSelectedCartIndex(Math.max(0, idx - 1))
        } else if (event.key === 'ArrowDown') {
          event.preventDefault()
          setSelectedCartIndex(Math.min(pos.cart.length - 1, idx + 1))
        } else if (event.key === '+' || event.key === '=') {
          event.preventDefault()
          pos.setQuantity(line.id, line.quantityInCartMilli + 1000)
        } else if (event.key === '-') {
          event.preventDefault()
          if (line.quantityInCartMilli <= 1000) pos.removeLine(line.id)
          else pos.setQuantity(line.id, line.quantityInCartMilli - 1000)
        } else if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault()
          pos.removeLine(line.id)
        }
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [pos, dialog, showScanner, search, selectedCartIndex])

  const addSearchMatch = () => {
    const query = search.trim().toLowerCase()
    if (!query) {
      window.dispatchEvent(new Event('vertexia:pos-add-selected'))
      return
    }
    const matches = (pos.data?.products ?? []).filter(
      product =>
        product.barcode?.toLowerCase() === query ||
        product.sku.toLowerCase() === query ||
        product.name.toLowerCase() === query
    )
    const fallback = (pos.data?.products ?? []).filter(product =>
      `${product.name} ${product.sku} ${product.barcode ?? ''}`.toLowerCase().includes(query)
    )
    const product = matches[0] ?? (fallback.length === 1 ? fallback[0] : undefined)
    if (!product) {
      window.dispatchEvent(new Event('vertexia:pos-add-selected'))
      return
    }
    pos.addProduct(product)
    setSearch('')
  }

  const header=(onMenu:()=>void) => <PosHeader ref={searchRef} onMenu={onMenu} data={pos.data} search={search} onSearch={setSearch} onSearchEnter={addSearchMatch} onScan={() => setShowScanner(true)} onOpenHeld={() => setDialog('held')} onNavigate={props.onNavigate} />
  let content
  if(pos.loading && !pos.data) content=<ShimmerLoading fullScreen={false} title="Vertexia Retail POS" subtitle="Loading products, customers & shift records…" />
  else if(pos.error && !pos.data) content=<main className="pos-runtime-state error"><Icon name="warning" size={30}/><h1>POS unavailable</h1><p>{pos.error}</p><button onClick={() => void pos.refresh()}>Retry</button></main>
  else content=<PosWorkspace pos={pos} search={search} selectedCartIndex={selectedCartIndex} onSelectCartIndex={setSelectedCartIndex} onCustom={() => setDialog('product')} onHeld={() => setDialog('held')} onDiscount={() => setDialog('discount')} onOpenShift={() => setDialog('shift')} />

  return <PageShell {...props} activePage="POS" className="pos-app" header={header}>{content}{pos.error && pos.data && <div className="pos-toast error" role="alert"><Icon name="warning" size={17}/>{pos.error}<button onClick={() => pos.setError('')}>×</button></div>}{pos.notice && <div className="pos-toast success" role="status"><Icon name="check" size={17}/>{pos.notice}</div>}<PosDialogs dialog={dialog} pos={pos} onClose={() => setDialog(null)}/><ReceiptDialog pos={pos}/>{showScanner && <BarcodeScannerModal products={pos.data?.products ?? []} onAddProduct={product => pos.addProduct(product)} onClose={() => setShowScanner(false)} />}</PageShell>
}
