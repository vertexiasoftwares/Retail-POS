import test from 'node:test'
import assert from 'node:assert/strict'
import { registerRetailBusiness, getRegistrationSyncError, getStoredRegistration } from '../src/services/cloudLicensing.ts'

test('browser keeps a failed registration for retry without falling back to a different device identity', async t => {
  const saved = new Map()
  const events = new EventTarget()
  let offline = true
  let directRequests = 0
  let deliveries = 0
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  } })
  globalThis.window = events
  window.vertexia = { cloudLicense: { register: async input => {
    deliveries++
    if (offline) throw new Error('Company server is offline.')
    return { businessId: input.businessId, product: 'retail-pos' }
  } } }
  globalThis.fetch = async () => { directRequests++; throw new Error('Unexpected browser fallback') }
  t.after(() => {
    globalThis.fetch = originalFetch
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
    else delete globalThis.localStorage
  })
  const input = { businessId: 'biz_retail_retry', businessName: 'Retry Mart' }
  await assert.rejects(registerRetailBusiness(input), /Company server is offline/)
  assert.deepEqual(getStoredRegistration(), input)
  assert.match(getRegistrationSyncError(), /company registration failed/)
  assert.equal(directRequests, 0)
  offline = false
  const result = await registerRetailBusiness(getStoredRegistration())
  assert.equal(result.businessId, input.businessId)
  assert.equal(deliveries, 2)
  assert.equal(getRegistrationSyncError(), '')
})
