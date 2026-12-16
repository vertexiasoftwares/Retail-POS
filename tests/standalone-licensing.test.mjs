import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicKey, verify } from 'node:crypto'
import { createStandaloneServer } from '../server-dist/server/standalone.mjs'
import { createServer } from '../server-dist/server/server.mjs'

const registration = {
  businessId: 'biz_retail_web_registration',
  businessName: 'Web Registration Mart',
  ownerName: 'Store Owner',
  phone: '03001234567',
  city: 'Karachi',
  businessType: 'Retail Mart / POS',
}

test('standalone web server sends signed Retail registration and persists it across restarts, separately per database', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vertexia-web-licensing-'))
  let server
  t.after(async () => {
    await server?.stop()
    await rm(dir, { recursive: true, force: true })
  })
  const customers = new Map()
  let unavailable = false
  let requests = 0
  const licensingOptions = {
    serverUrl: 'https://licensing.example.test',
    transport: async (url, init) => {
      requests++
      assert.equal(url, 'https://licensing.example.test/license-api/register')
      const { signature, ...proof } = JSON.parse(init.body)
      assert.equal(proof.action, 'register')
      assert.equal(proof.payload.product, 'retail-pos')
      assert.equal(verify(null, Buffer.from(JSON.stringify(proof)), createPublicKey(proof.publicKey), Buffer.from(signature, 'base64url')), true)
      if (unavailable) return Response.json({ message: 'Company service unavailable.' }, { status: 503 })
      customers.set(proof.payload.businessId, proof.payload)
      return Response.json({ businessId: proof.payload.businessId, product: 'retail-pos', status: 'ACTIVATION_REQUIRED' })
    },
  }
  const options = { databasePath: join(dir, 'shop.db'), host: '127.0.0.1', port: 0, logger: false }
  server = await createStandaloneServer(options, licensingOptions)
  await server.start()
  let response = await server.app.inject({ method: 'POST', url: '/api/cloud-license/register', payload: registration })
  assert.equal(response.statusCode, 200)
  assert.equal(requests, 1)
  assert.equal(customers.get(registration.businessId).businessName, registration.businessName)
  const original = (await server.app.inject('/api/cloud-license/status')).json()
  assert.deepEqual(original.registration, registration)
  assert.equal(original.accessAllowed, false)
  await server.stop()
  server = await createStandaloneServer(options, licensingOptions)
  await server.start()
  const restored = (await server.app.inject('/api/cloud-license/status')).json()
  assert.equal(restored.businessId, original.businessId)
  assert.equal(restored.deviceId, original.deviceId)
  assert.deepEqual(restored.registration, registration)
  // Retrying a failed delivery uses the same Registration ID and propagates errors.
  unavailable = true
  response = await server.app.inject({ method: 'POST', url: '/api/cloud-license/register', payload: registration })
  assert.equal(response.statusCode, 503)
  assert.match(response.json().message, /Company service unavailable/)
  unavailable = false
  response = await server.app.inject({ method: 'POST', url: '/api/cloud-license/register', payload: registration })
  assert.equal(response.statusCode, 200)
  assert.equal(customers.size, 1)
  await server.stop()
  server = await createStandaloneServer({ ...options, databasePath: join(dir, 'other-shop.db') }, licensingOptions)
  await server.start()
  const other = (await server.app.inject('/api/cloud-license/status')).json()
  assert.equal(other.registration, null)
  assert.notEqual(other.deviceId, original.deviceId)
})

test('server without a licensing client cannot report registration or activation success', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vertexia-missing-licensing-'))
  const server = await createServer({ databasePath: join(dir, 'shop.db'), port: 0, host: '127.0.0.1', logger: false })
  await server.start()
  t.after(async () => {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  })
  for (const prefix of ['/api/licensing', '/api/cloud-license']) {
    for (const action of ['register', 'activate']) {
      const response = await server.app.inject({ method: 'POST', url: `${prefix}/${action}`, payload: registration })
      assert.equal(response.statusCode, 503)
      assert.equal(response.json().error, 'LicensingUnavailable')
      assert.equal(response.json().success, undefined)
    }
  }
})
