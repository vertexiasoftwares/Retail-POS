import { getPosSettings, type PosSettings } from '../settings/posSettings'

export type ThermalReceiptItem = {
  name: string
  quantity: number
  unitPriceRupees: number
  discountRupees?: number
  lineTotalRupees: number
}

export type ThermalReceiptData = {
  storeName?: string
  branchName?: string
  storeAddress?: string
  storePhone?: string
  taxNumber?: string
  invoiceNumber?: string
  returnNumber?: string
  date?: string
  cashierName?: string
  customerName?: string
  customerPhone?: string
  items: ThermalReceiptItem[]
  subtotalRupees: number
  discountRupees?: number
  taxRupees?: number
  totalRupees: number
  cashReceivedRupees?: number
  changeRupees?: number
  paymentMethod?: string
  reason?: string
}

const normalizeText = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim()

const pad = (value: unknown, width: number, align: 'left' | 'right' = 'left') => {
  const text = normalizeText(value)
  const safeText = text.length > width ? text.slice(0, width) : text
  return align === 'right' ? safeText.padStart(width, ' ') : safeText.padEnd(width, ' ')
}

const centerText = (value: unknown, width: number) => {
  const text = normalizeText(value)
  if (text.length >= width) return text.slice(0, width)
  const padding = Math.max(0, Math.floor((width - text.length) / 2))
  return ' '.repeat(padding) + text
}

const formatMoney = (value: number) => `Rs ${(Number(value) || 0).toFixed(2)}`

export function buildThermalReceiptLines({
  receipt,
  settings,
  type = 'Sale',
}: {
  receipt: ThermalReceiptData
  settings?: Partial<PosSettings>
  type?: 'Sale' | 'Reprint' | 'Return'
}): string[] {
  const merged = { ...getPosSettings(), ...settings }
  const width = merged.receiptPaperWidth === '58mm' ? 32 : 42
  const divider = '-'.repeat(width)

  const addressParts = [merged.businessAddress, merged.businessCity].filter(Boolean).join(', ')
  const storeAddress = receipt.storeAddress || addressParts
  const storePhone = receipt.storePhone || merged.businessPhone
  const taxNumber = receipt.taxNumber || merged.taxNumber

  const header: string[] = [
    centerText(receipt.storeName || 'Vertexia Retail POS', width),
    receipt.branchName ? centerText(receipt.branchName, width) : '',
    merged.showBusinessDetailsOnReceipt && storeAddress ? centerText(storeAddress, width) : '',
    merged.showBusinessDetailsOnReceipt && storePhone ? centerText(`Tel: ${storePhone}`, width) : '',
    merged.showBusinessDetailsOnReceipt && taxNumber ? centerText(`NTN: ${taxNumber}`, width) : '',
    merged.receiptHeader ? centerText(merged.receiptHeader, width) : '',
    divider,
    `Date: ${normalizeText(receipt.date || new Date().toLocaleString('en-PK'))}`,
    type === 'Return'
      ? `Return: ${normalizeText(receipt.returnNumber || receipt.invoiceNumber || 'RET')}`
      : `${type === 'Reprint' ? 'Reprint ' : ''}Invoice: ${normalizeText(receipt.invoiceNumber || 'BILL')}`,
    type === 'Return' && receipt.invoiceNumber && receipt.returnNumber
      ? `Orig Invoice: ${normalizeText(receipt.invoiceNumber)}`
      : '',
    merged.showCashierOnReceipt && receipt.cashierName ? `Cashier: ${normalizeText(receipt.cashierName)}` : '',
    `Customer: ${normalizeText(receipt.customerName || 'Walk-in Customer')}`,
    receipt.customerPhone ? `Phone: ${normalizeText(receipt.customerPhone)}` : '',
    divider,
  ].filter(Boolean)

  const itemLines = (Array.isArray(receipt.items) ? receipt.items : []).flatMap(item => {
    const name = normalizeText(item.name || 'Item')
    const qty = Number(item.quantity ?? 0)
    const unitPrice = Number(item.unitPriceRupees ?? 0)
    const lineTotal = Number(item.lineTotalRupees ?? qty * unitPrice)
    const displayName = name.length > width ? `${name.slice(0, width - 3)}...` : name
    const leftPart = `${qty} x ${formatMoney(unitPrice)}`
    const rightPart = formatMoney(lineTotal)
    const rows = [
      displayName,
      `${pad(leftPart, width - 12, 'left')} ${pad(rightPart, 11, 'right')}`,
    ]
    if ((item.discountRupees ?? 0) > 0) {
      rows.push(`  Disc: -${formatMoney(item.discountRupees!)}`)
    }
    return rows
  })

  const subtotal = Math.abs(Number(receipt.subtotalRupees ?? 0))
  const discount = Math.abs(Number(receipt.discountRupees ?? 0))
  const tax = Math.abs(Number(receipt.taxRupees ?? 0))
  const total = Math.abs(Number(receipt.totalRupees ?? 0))

  const summary: string[] = [
    divider,
    `${pad('Subtotal', width - 12, 'left')}${pad(formatMoney(subtotal), 12, 'right')}`,
    discount > 0 ? `${pad('Discount', width - 12, 'left')}${pad(`-${formatMoney(discount)}`, 12, 'right')}` : '',
    tax > 0 ? `${pad('Tax', width - 12, 'left')}${pad(formatMoney(tax), 12, 'right')}` : '',
    `${pad(type === 'Return' ? 'Total Refund' : 'TOTAL', width - 12, 'left')}${pad(formatMoney(total), 12, 'right')}`,
    receipt.cashReceivedRupees != null && receipt.cashReceivedRupees > 0
      ? `${pad('Paid', width - 12, 'left')}${pad(formatMoney(receipt.cashReceivedRupees), 12, 'right')}`
      : '',
    receipt.changeRupees != null && receipt.changeRupees > 0
      ? `${pad('Change', width - 12, 'left')}${pad(formatMoney(receipt.changeRupees), 12, 'right')}`
      : '',
    `Payment: ${normalizeText(receipt.paymentMethod || 'Cash')}`,
    receipt.reason ? `Reason: ${normalizeText(receipt.reason)}` : '',
    divider,
    merged.receiptFooter ? centerText(merged.receiptFooter, width) : '',
  ].filter(Boolean)

  return [...header, ...itemLines, ...summary]
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function printHtmlViaIframe(content: string, paperSize: '58mm' | '80mm', logoDataUrl: string): Promise<void> {
  return new Promise(resolve => {
    const pageWidth = paperSize === '80mm' ? '80mm' : '58mm'
    const safeLogo = /^data:image\/(?:png|jpe?g|webp);base64,/i.test(logoDataUrl) ? logoDataUrl : ''
    const logoMarkup = safeLogo
      ? `<img class="receipt-logo" src="${safeLogo}" alt="Store logo" />`
      : ''
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Receipt</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #ffffff; color: #000000; }
    body { width: ${pageWidth}; padding: 10px; font-family: 'Courier New', Courier, monospace; font-size: ${paperSize === '58mm' ? '11.5px' : '12.5px'}; line-height: 1.45; }
    .receipt-logo { display: block; max-width: 100%; max-height: 64px; object-fit: contain; margin: 0 auto 8px; }
    pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: inherit; line-height: inherit; }
    @page { size: ${pageWidth} auto; margin: 0; }
  </style>
</head>
<body>
  ${logoMarkup}
  <pre>${escapeHtml(content)}</pre>
</body>
</html>`

    const iframe = document.createElement('iframe')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)

    const cleanup = () => {
      window.setTimeout(() => {
        iframe.remove()
      }, 1000)
      resolve()
    }

    const frameDoc = iframe.contentDocument || iframe.contentWindow?.document
    if (!frameDoc || !iframe.contentWindow) {
      cleanup()
      return
    }

    frameDoc.open()
    frameDoc.write(html)
    frameDoc.close()

    window.setTimeout(() => {
      try {
        iframe.contentWindow?.focus()
        iframe.contentWindow?.print()
      } finally {
        cleanup()
      }
    }, 120)
  })
}

export async function printThermalReceipt({
  receipt,
  settings,
  type = 'Sale',
  manual = true,
}: {
  receipt: ThermalReceiptData
  settings?: Partial<PosSettings>
  type?: 'Sale' | 'Reprint' | 'Return'
  manual?: boolean
}): Promise<{ status: 'printed' | 'demo' | 'skipped' | 'failed'; preview: string; reason?: string }> {
  const merged = { ...getPosSettings(), ...settings }
  const lines = buildThermalReceiptLines({ receipt, settings: merged, type })
  const content = lines.join('\n')

  if (merged.printerMode === 'demo') {
    return { status: 'demo', preview: content }
  }

  if (!manual && !merged.autoPrintAfterSale) {
    return { status: 'skipped', preview: content }
  }

  const logoDataUrl =
    merged.showLogoOnReceipt && merged.customLogoDataUrl && merged.customLogoDataUrl.startsWith('data:image/')
      ? merged.customLogoDataUrl
      : ''

  if (typeof window !== 'undefined' && window.vertexia?.printer?.printReceipt) {
    try {
      const result = await window.vertexia.printer.printReceipt({
        content,
        printerName: merged.printerName || '',
        paperSize: merged.receiptPaperWidth,
        autoPrint: true,
        logoDataUrl,
        showLogoOnReceipt: merged.showLogoOnReceipt,
        type,
      })
      if (result?.success) {
        return { status: 'printed', preview: content }
      }
      return {
        status: 'failed',
        preview: content,
        reason: result?.reason || 'Printer did not accept the receipt',
      }
    } catch (error) {
      return {
        status: 'failed',
        preview: content,
        reason: error instanceof Error ? error.message : 'Printer failed',
      }
    }
  }

  if (typeof document !== 'undefined') {
    await printHtmlViaIframe(content, merged.receiptPaperWidth, logoDataUrl)
    return { status: 'printed', preview: content }
  }

  return { status: 'demo', preview: content }
}
