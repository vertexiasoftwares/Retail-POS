import type { CashSnapshot } from '../../types/recovery'
import type { ExportPayload } from '../../shared/utils/exportUtils'

const dateTime = (value: string | null) => value ? new Date(value).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' }) : ''

export function cashExportPayload(data: CashSnapshot, tab: 'active' | 'history' | 'transactions', businessName: string, rangeLabel: string): ExportPayload {
  const period = tab === 'active' ? 'Active Shift' : rangeLabel
  const title = tab === 'history' ? 'Shift History' : 'Cash Transactions'
  const filename = `cash-${tab}-${tab === 'active' ? data.activeShift?.id || 'no-shift' : `${data.history?.dateFrom}-${data.history?.dateTo}`}`
  if (tab === 'history') {
    return {
      filename, title,
      subtitle: `${businessName} | ${period} | Shifts opened in this period | Currency: PKR`,
      headers: ['Shift ID', 'Opened (PKT)', 'Closed (PKT)', 'Cashier', 'Counter', 'Status', 'Opening (Rs)', 'Expected (Rs)', 'Counted (Rs)', 'Difference (Rs)', 'Closed By', 'Note'],
      rows: (data.history?.shifts || []).map(s => [
        s.id, dateTime(s.openedAt), dateTime(s.closedAt), s.cashierName, s.counterId || 'Counter 1', s.status,
        s.openingCashPaisa / 100, s.expectedCashPaisa / 100,
        s.countedCashPaisa === null ? '' : s.countedCashPaisa / 100,
        s.variancePaisa === null ? '' : s.variancePaisa / 100,
        s.closedByName || '', s.closingNote || s.closeReason || s.note || '',
      ]),
    }
  }
  const movements = tab === 'active' ? (data.activeShift ? data.movements : []) : data.history?.movements || []
  return {
    filename, title,
    subtitle: `${businessName} | ${period} | Currency: PKR`,
    headers: ['Date & Time (PKT)', 'Shift ID', 'Type', 'Direction', 'Amount (Rs)', 'Payment Method', 'Added By', 'Description', 'Reference'],
    rows: movements.map(m => [
      dateTime(m.occurredAt), m.shiftId, m.type.replaceAll('_', ' '), m.direction,
      (m.direction === 'in' ? m.amountPaisa : -m.amountPaisa) / 100,
      m.paymentMethod || 'Cash', m.actorName || '', m.description || m.note || '', m.reference,
    ]),
  }
}
