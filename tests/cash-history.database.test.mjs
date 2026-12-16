import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { VertexiaDatabase } from '../electron-dist/electron/database/database.mjs'

test('cash history includes PKT date boundaries and overnight transactions while keeping the active drawer live', t => {
  let now = new Date('2026-12-14T18:59:00Z')
  const db = new VertexiaDatabase(':memory:', () => now)
  t.after(() => db.close())
  const shiftId = db.openPosShift('branch-main', 100000)
  const move = () => db.cash.move({ branchId: 'branch-main', shiftId, operationId: randomUUID(), direction: 'in', amountPaisa: 12345, reason: 'Extra float' })
  move()
  now = new Date('2026-12-14T19:01:00Z') // 15 December in Pakistan, still 14 December UTC.
  const overnight = move()
  db.cash.close({ branchId: 'branch-main', shiftId, operationId: randomUUID(), countedCashPaisa: 124690, note: '' })
  now = new Date('2026-12-16T08:00:00Z')
  const activeId = db.openPosShift('branch-main', 50000)
  const history = db.cash.snapshot('branch-main', undefined, { dateFrom: '2026-12-15', dateTo: '2026-12-15' })
  assert.equal(history.activeShift.id, activeId)
  assert.equal(history.activeShift.expectedCashPaisa, 50000)
  assert.equal(history.movements.length, 1)
  assert.equal(history.history.shifts.length, 0, 'Shift opened the previous business day')
  assert.deepEqual(history.history.movements.map(m => m.id), [overnight.transactionId])
  const previous = db.cash.snapshot('branch-main', undefined, { dateFrom: '2026-12-14', dateTo: '2026-12-14' })
  assert.equal(previous.history.shifts[0].id, shiftId)
  assert.equal(previous.history.movements.length, 2)
  const empty = db.cash.snapshot('branch-main', undefined, { dateFrom: '2020-01-01', dateTo: '2020-01-31' })
  assert.equal(empty.history.shifts.length, 0)
  assert.equal(empty.history.movements.length, 0)
  assert.equal(empty.activeShift.id, activeId)
})

test('history and exports can retrieve more than 100 shifts and 300 movements without truncation', t => {
  const db = new VertexiaDatabase(':memory:', () => new Date('2026-12-15T10:00:00Z'))
  t.after(() => db.close())
  const owner = db.connection.prepare("SELECT id FROM users WHERE role='Owner' LIMIT 1").get().id
  db.connection.exec('BEGIN')
  const shift = db.connection.prepare("INSERT INTO cash_shifts (id,branch_id,cashier_id,opening_cash_paisa,status,opened_at,closed_at) VALUES (?,'branch-main',?,0,'closed','2026-01-01T10:00:00Z','2026-01-01T18:00:00Z')")
  const movement = db.connection.prepare("INSERT INTO cash_transactions VALUES (?,?,'branch-main','2026-01-01','cash_in','in',125,'Cash',?,'2026-01-01T11:00:00Z')")
  for (let i = 0; i < 110; i++) {
    const id = `historical-shift-${i}`
    shift.run(id, owner)
    for (let j = 0; j < 3; j++) movement.run(`${id}-cash-${j}`, id, `ref-${i}-${j}`)
  }
  db.connection.exec('COMMIT')
  const snapshot = db.cash.snapshot('branch-main', undefined, { dateFrom: '2026-01-01', dateTo: '2026-01-01' })
  assert.equal(snapshot.history.shifts.length, 110)
  assert.equal(snapshot.history.movements.length, 330)
  assert.equal(snapshot.history.movements.reduce((sum, m) => sum + m.amountPaisa, 0), 41250)
})

test('cash history validates actual calendar dates and date order', t => {
  const db = new VertexiaDatabase(':memory:')
  t.after(() => db.close())
  for (const range of [
    { dateFrom: '2026-02-30', dateTo: '2026-03-01' },
    { dateFrom: '', dateTo: '2026-03-01' },
    { dateFrom: '2026-03-02', dateTo: '2026-03-01' },
  ]) assert.throws(() => db.cash.snapshot('branch-main', undefined, range), /date/i)
})
