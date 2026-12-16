import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from '../server-dist/server/server.mjs'
import { VertexiaDatabase } from '../server-dist/electron/database/database.mjs'

test('web cash history shows branch records for Owner and only own records for Cashier, with date validation', async t => {
  const db = new VertexiaDatabase(':memory:')
  const server = await createServer({ database: db, host: '127.0.0.1', port: 0, logger: false })
  await server.start()
  t.after(async () => { await server.stop(); db.close() })
  const auth = server.auth
  const owner = await auth.setup({ businessName: 'History Mart', branchName: 'Main', city: 'Karachi', ownerName: 'Owner', username: 'owner', password: 'Owner password 2026' })
  await auth.createUser({ name: 'Cashier', username: 'cashier', password: 'Cashier password 2026', role: 'Cashier', branchIds: ['branch-main'] })
  const cashier = auth.listUsers().find(u => u.username === 'cashier')
  db.connection.prepare('UPDATE user_credentials SET must_change_password=0 WHERE user_id=?').run(cashier.id)
  const insert = db.connection.prepare("INSERT INTO cash_shifts (id,branch_id,cashier_id,opening_cash_paisa,status,opened_at,closed_at) VALUES (?,'branch-main',?,0,'closed','2026-01-02T10:00:00Z','2026-01-02T18:00:00Z')")
  insert.run('owner-shift', owner.userId)
  insert.run('cashier-shift', cashier.id)
  const movement = db.connection.prepare("INSERT INTO cash_transactions VALUES (?,?,'branch-main','2026-01-02','cash_in','in',100,'Cash',?,'2026-01-02T11:00:00Z')")
  movement.run('owner-cash', 'owner-shift', 'Owner cash')
  movement.run('cashier-cash', 'cashier-shift', 'Cashier cash')
  const login = async (username, password) => {
    const res = await server.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
    assert.equal(res.statusCode, 200)
    return { cookie: res.headers['set-cookie'].split(';')[0] }
  }
  const ownerHeaders = await login('owner', 'Owner password 2026')
  const query = '/api/cash/snapshot?branchId=branch-main&dateFrom=2026-01-02&dateTo=2026-01-02'
  const ownerView = await server.app.inject({ url: query, headers: ownerHeaders })
  assert.equal(ownerView.statusCode, 200)
  assert.equal(ownerView.json().history.shifts.length, 2)
  assert.equal(ownerView.json().history.movements.length, 2)
  const cashierHeaders = await login('cashier', 'Cashier password 2026')
  const cashierView = await server.app.inject({ url: query, headers: cashierHeaders })
  assert.equal(cashierView.statusCode, 200)
  assert.deepEqual(cashierView.json().history.shifts.map(s => s.id), ['cashier-shift'])
  assert.deepEqual(cashierView.json().history.movements.map(m => m.id), ['cashier-cash'])
  const invalid = await server.app.inject({ url: '/api/cash/snapshot?branchId=branch-main&dateFrom=2026-02-30&dateTo=2026-03-01', headers: ownerHeaders })
  assert.equal(invalid.statusCode, 400)
  const missing = await server.app.inject({ url: '/api/cash/snapshot?branchId=branch-main&dateFrom=2026-01-02', headers: ownerHeaders })
  assert.equal(missing.statusCode, 400)
})
