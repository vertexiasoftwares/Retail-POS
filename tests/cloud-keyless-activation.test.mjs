import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { activateShopDevice } from '../cloud-pg-dist/cloud-pg/auth/unified.mjs'
import { CloudLicenseClient, decodeSignedReceipt } from '../electron-dist/electron/licensing/cloudClient.mjs'

function signReceipt(payload, privateKey) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.sign(null, Buffer.from(body), privateKey).toString('base64url')
  return `${body}.${sig}`
}

test('activateShopDevice verifies Owner role, reads DB license_business_id, signs HMAC request, and returns signed receipt', async () => {
  const keys = crypto.generateKeyPairSync('ed25519')
  const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const devKeys = crypto.generateKeyPairSync('ed25519')
  const devPubPem = devKeys.publicKey.export({ type: 'spki', format: 'pem' })
  const machineId = 'b'.repeat(64)
  const deviceId = crypto.createHash('sha256').update(`${devPubPem}\n${machineId}`).digest('hex')

  const proofBody = {
    action: 'activate-auto',
    payload: { product: 'retail-pos', deviceName: 'Second-PC' },
    publicKey: devPubPem,
    machineId,
    timestamp: Date.now(),
    nonce: 'c'.repeat(48),
  }
  const deviceProof = {
    ...proofBody,
    signature: crypto.sign(null, Buffer.from(JSON.stringify(proofBody)), devKeys.privateKey).toString('base64url'),
  }

  const secret = 'shared-hmac-secret-0123456789'
  const audited = []
  const fakePool = {
    async query(sql, params) {
      if (sql.includes('SELECT license_business_id FROM businesses')) {
        return { rows: [{ license_business_id: 'biz_retail_1796654152499_dcbx4uths9a' }] }
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        audited.push({ sql, params })
        return { rows: [] }
      }
      return { rows: [] }
    },
  }

  // Non-owner rejected.
  await assert.rejects(
    activateShopDevice(
      fakePool,
      { userId: 'u-cashier', businessId: 'pg-biz-1', deviceId: 'd-1', role: 'CASHIER' },
      { deviceProof, deviceName: 'Second-PC' },
      { autoActivateSecret: secret },
    ),
    { statusCode: 403, code: 'OwnerRequired' },
  )

  // Missing license_business_id rejected.
  await assert.rejects(
    activateShopDevice(
      { async query() { return { rows: [{ license_business_id: null }] } } },
      { userId: 'u-owner', businessId: 'pg-biz-1', deviceId: 'd-1', role: 'OWNER' },
      { deviceProof, deviceName: 'Second-PC' },
      { autoActivateSecret: secret },
    ),
    { statusCode: 409, code: 'LicenseIdentityMissing' },
  )

  // Valid Owner call verifies HMAC signature and returns signed receipt without key.
  const receipt = signReceipt({
    version: 1,
    product: 'retail-pos',
    businessId: 'biz_retail_1796654152499_dcbx4uths9a',
    deviceId,
    licenseId: '24633f23-d2e8-4b77-ac3e-b8b1eb23343d',
    status: 'ACTIVE',
    permanent: true,
    expiresAt: null,
    issuedAt: Date.now(),
  }, privPem)

  let seenHmac = null
  const result = await activateShopDevice(
    fakePool,
    { userId: 'u-owner', businessId: 'pg-biz-1', deviceId: 'd-1', role: 'OWNER' },
    { deviceProof, deviceName: 'Second-PC' },
    {
      autoActivateSecret: secret,
      medkitUrl: 'https://medkit.example.test',
      fetchImpl: async (_url, init) => {
        const ts = init.headers['x-vertexia-server-timestamp']
        const sig = init.headers['x-vertexia-server-signature']
        const expected = crypto.createHmac('sha256', secret).update(`${ts}.${init.body}`).digest('hex')
        seenHmac = sig === expected
        return new Response(JSON.stringify({ receipt, contact: { companyName: 'Vertexia' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    },
  )

  assert.equal(seenHmac, true)
  assert.equal(result.businessId, 'biz_retail_1796654152499_dcbx4uths9a')
  assert.equal(decodeSignedReceipt(result.receipt, pubPem, 'retail-pos').deviceId, deviceId)
  assert.equal(audited.length, 1)
})

test('CloudLicenseClient.activateAutomatic activates fresh PCs without a VR key and handles offline retry', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'retail-keyless-test-'))
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }) })

  const keys = crypto.generateKeyPairSync('ed25519')
  const pubPem = keys.publicKey.export({ type: 'spki', format: 'pem' })
  const privPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' })

  let offline = true
  const client = new CloudLicenseClient(dir, {
    publicKey: pubPem,
    transport: async (_url, init) => {
      if (offline) throw new Error('Network offline')
      const body = JSON.parse(init.body)
      const pub = body.deviceProof.publicKey
      const mid = body.deviceProof.machineId
      const devId = crypto.createHash('sha256').update(`${pub}\n${mid}`).digest('hex')
      const receipt = signReceipt({
        version: 1,
        product: 'retail-pos',
        businessId: 'biz_retail_1796654152499_dcbx4uths9a',
        deviceId: devId,
        licenseId: '24633f23-d2e8-4b77-ac3e-b8b1eb23343d',
        status: 'ACTIVE',
        permanent: false,
        expiresAt: Date.now() + 86400000 * 30,
        offlineUntil: Date.now() + 86400000 * 7,
        issuedAt: Date.now(),
      }, privPem)
      return new Response(JSON.stringify({ receipt, businessId: 'biz_retail_1796654152499_dcbx4uths9a', contact: { companyName: 'Vertexia' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })

  client.saveRegistration({
    businessId: 'biz_retail_1796654152499_dcbx4uths9a',
    businessName: 'Demo Shop',
    ownerName: 'demo',
    phone: '',
    city: 'Karachi',
    businessType: 'Retail Mart / POS',
  })

  // Offline fails cleanly without corrupting state.
  await assert.rejects(client.activateAutomatic('https://cloud.example.test', 'owner-jwt'), { code: 'NETWORK_ERROR' })
  assert.equal(client.inspect().accessAllowed, false)

  // Once online, automatic activation succeeds without a VR key.
  offline = false
  const status = await client.activateAutomatic('https://cloud.example.test', 'owner-jwt')
  assert.equal(status.accessAllowed, true)
  assert.equal(status.status, 'ACTIVE')
  assert.equal(status.businessId, 'biz_retail_1796654152499_dcbx4uths9a')
})
