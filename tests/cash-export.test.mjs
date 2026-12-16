import test from 'node:test'
import assert from 'node:assert/strict'
import { cashExportPayload } from '../src/features/cash-shifts/cashExport.ts'
import { buildXlsxBytes, exportToPdf } from '../src/shared/utils/exportUtils.ts'

test('filtered cash exports keep every row, exact paisa amounts, directions and separate shift records', async t => {
  const movements = Array.from({ length: 330 }, (_, i) => ({
    id: `m-${i}`, shiftId: 'old-shift', type: 'cash_in', direction: i === 329 ? 'out' : 'in',
    amountPaisa: 12345, reference: `ref-${i}`, note: 'Cash adjustment', occurredAt: '2026-01-01T18:59:00Z',
  }))
  const snapshot = {
    activeShift: { id: 'current-shift' }, movements: [], shifts: [], movementCount: 0,
    history: { dateFrom: '2026-01-01', dateTo: '2026-01-01', movements, shifts: [{
      id: 'old-shift', cashierName: 'Ali', counterId: 'Counter 2', status: 'closed',
      openedAt: '2026-01-01T10:00:00Z', closedAt: '2026-01-01T18:00:00Z',
      openingCashPaisa: 12345, expectedCashPaisa: 12345, countedCashPaisa: 12340,
      variancePaisa: -5, closingNote: 'Five paisa shortage', closedByName: 'Owner',
    }] },
  }
  const payload = cashExportPayload(snapshot, 'transactions', 'Test Mart', '1 January 2026')
  assert.equal(payload.rows.length, 330)
  assert.equal(payload.rows[0][4], 123.45)
  assert.equal(payload.rows[329][4], -123.45)
  assert.match(payload.subtitle, /1 January 2026/)
  assert.match(payload.filename, /2026-01-01/)
  const xlsx = Buffer.from(buildXlsxBytes(payload))
  assert.equal(xlsx.subarray(0, 2).toString(), 'PK')
  assert.ok(xlsx.includes(Buffer.from('xl/worksheets/sheet1.xml')))
  assert.ok(xlsx.includes(Buffer.from('ref-329')))
  assert.ok(xlsx.includes(Buffer.from('<v>-123.45</v>')))
  const shifts = cashExportPayload(snapshot, 'history', 'Test Mart', '1 January 2026')
  assert.equal(shifts.rows.length, 1)
  assert.equal(shifts.rows[0][6], 123.45)
  assert.equal(shifts.rows[0][9], -0.05)
  assert.equal(shifts.rows[0][11], 'Five paisa shortage')
  assert.equal(cashExportPayload(snapshot, 'active', 'Test Mart', '').rows.length, 0)

  let downloaded
  let filename
  const originalDocument = globalThis.document
  const originalCreateUrl = URL.createObjectURL
  const originalRevokeUrl = URL.revokeObjectURL
  globalThis.document = {
    createElement: () => ({ style: {}, set download(value) { filename = value }, click() {} }),
    body: { appendChild() {}, removeChild() {} },
  }
  URL.createObjectURL = blob => { downloaded = blob; return 'blob:test' }
  URL.revokeObjectURL = () => {}
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
    URL.createObjectURL = originalCreateUrl
    URL.revokeObjectURL = originalRevokeUrl
  })
  exportToPdf(payload)
  assert.equal(downloaded.type, 'application/pdf')
  assert.match(filename, /\.pdf$/)
  const pdf = await downloaded.text()
  assert.match(pdf, /^%PDF-1\.4/)
  assert.match(pdf, /Total Records: 330/)
  assert.ok((pdf.match(/\/Type \/Page\b/g) || []).length > 1, 'All records span multiple PDF pages')
})
