import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const RETAIL_LICENSE_PRODUCT = 'retail-pos' as const
export const MEDKIT_SERVER_URL = 'https://iaqevipmygglullkzzsf.supabase.co/functions/v1/medkit-api'
export const MEDKIT_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAko1NXv+rCcEV5i+tiDXiB/wm8HI3hS6nkgGNe5aiLdQ=
-----END PUBLIC KEY-----
`

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function deviceIdFor(publicKey: string, machineId: string): string {
  return hash(`${publicKey}\n${machineId}`)
}

export function decodeSignedReceipt(
  token: string,
  publicKeyPem: string = MEDKIT_PUBLIC_KEY,
  expectedProduct: string = RETAIL_LICENSE_PRODUCT,
): any {
  const parts = String(token || '').split('.')
  if (parts.length !== 2 || parts[0].length > 20000) {
    throw new Error('Invalid license token structure')
  }
  const key = crypto.createPublicKey(publicKeyPem)
  const verified = crypto.verify(null, Buffer.from(parts[0]), key, Buffer.from(parts[1], 'base64url'))
  if (!verified) {
    throw new Error('Invalid license signature')
  }
  const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  if (payload.version !== 1 || payload.product !== expectedProduct) {
    throw new Error(`Invalid license product (${String(payload.product || 'unknown')})`)
  }
  return payload
}

function createProof(action: string, payload: any, identity: { publicKey: string; privateKey: string; machineId: string }, now = Date.now()) {
  const body = {
    action,
    payload,
    publicKey: identity.publicKey,
    machineId: identity.machineId,
    timestamp: now,
    nonce: crypto.randomBytes(24).toString('hex'),
  }
  const key = crypto.createPrivateKey(identity.privateKey)
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(body)), key).toString('base64url')
  return { ...body, signature }
}

export function getMachineFingerprint(): string {
  if (process.platform === 'win32') {
    try {
      const result = execFileSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      })
      const match = result.match(/MachineGuid\s+REG_SZ\s+(\S+)/)
      if (match?.[1]) {
        return hash(match[1].trim().toLowerCase())
      }
    } catch {}
  }
  return hash(`${process.platform}:${os.hostname()}`)
}

export type CloudRegistration = {
  businessId: string
  businessName: string
  ownerName: string
  phone: string
  email?: string
  city: string
  businessType?: string
}

export type CloudLicenseStatus = {
  status: 'ACTIVE' | 'ACTIVATION_REQUIRED' | 'EXPIRED' | 'SUSPENDED' | 'DEVICE_RELEASED' | 'BACKEND_UNAVAILABLE' | 'CLOCK_ERROR'
  accessAllowed: boolean
  businessId?: string
  license_id?: string
  license_type?: 'PERMANENT' | 'DATED'
  expires_at?: string | null
  offline_until?: string | null
  last_verified_at?: string | null
  message: string
  contact?: {
    companyName?: string
    phone?: string
    whatsapp?: string
    email?: string
    instructions?: string
  }
  deviceId: string
  registration?: CloudRegistration | null
}

export type CloudLicenseClientOptions = {
  serverUrl?: string
  publicKey?: string
  transport?: typeof fetch
}

const AUTO_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6 hours
const AUTO_REFRESH_RETRY_BACKOFF_MS = 15 * 60 * 1000 // 15 minutes

function toIsoOrNull(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export class CloudLicenseClient {
  private identity: { publicKey: string; privateKey: string; machineId: string }
  public readonly deviceId: string
  public readonly installationId: string
  public readonly serverUrl: string
  public readonly publicKey: string
  private readonly transport: typeof fetch
  private cachePath: string
  private registrationPath: string
  private cache: any = null
  private registration: CloudRegistration | null = null
  private refreshing = false
  private lastAutoAttemptAt = 0
  public contact = {
    companyName: 'Vertexia',
    phone: '03172981931',
    whatsapp: '923172981931',
    email: 'support@vertexiaagency.com',
    instructions: 'Contact Vertexia on WhatsApp with your Registration ID to purchase or renew your Retail POS license.',
  }

  constructor(private readonly dataDir: string, options: CloudLicenseClientOptions = {}) {
    this.serverUrl = (options.serverUrl || process.env.VERTEXIA_LICENSE_SERVER_URL || MEDKIT_SERVER_URL).replace(/\/+$/, '')
    this.publicKey = options.publicKey || process.env.VERTEXIA_LICENSE_PUBLIC_KEY || MEDKIT_PUBLIC_KEY
    this.transport = options.transport || fetch
    fs.mkdirSync(dataDir, { recursive: true })
    this.cachePath = path.join(dataDir, 'cloud-license-cache.json')
    this.registrationPath = path.join(dataDir, 'cloud-registration.json')

    const identityPath = path.join(dataDir, 'cloud-device.json')
    const machineId = getMachineFingerprint()
    let id: any = null
    try {
      if (fs.existsSync(identityPath)) {
        id = JSON.parse(fs.readFileSync(identityPath, 'utf8'))
      }
    } catch {}

    if (!id || !id.publicKey || !id.privateKey) {
      const keys = crypto.generateKeyPairSync('ed25519')
      id = {
        publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }
      fs.writeFileSync(identityPath, JSON.stringify(id, null, 2), { mode: 0o600 })
    }

    this.identity = { ...id, machineId }
    this.deviceId = deviceIdFor(id.publicKey, machineId)
    this.installationId = `inst_${this.deviceId.slice(0, 40)}`

    try {
      if (fs.existsSync(this.cachePath)) {
        this.cache = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'))
      }
    } catch {}

    try {
      if (fs.existsSync(this.registrationPath)) {
        this.registration = JSON.parse(fs.readFileSync(this.registrationPath, 'utf8'))
      }
    } catch {}
  }

  public getRegistration(): CloudRegistration | null {
    return this.registration
  }

  public saveRegistration(reg: CloudRegistration) {
    this.registration = reg
    try {
      fs.writeFileSync(this.registrationPath, JSON.stringify(reg, null, 2), 'utf8')
    } catch {}
  }

  private async request(action: string, payload: any) {
    const proof = createProof(action, payload, this.identity)
    const url = `${this.serverUrl}/license-api/${action}`
    const response = await this.transport(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proof),
      signal: AbortSignal.timeout(10000),
    })

    const data: any = await response.json().catch(() => ({}))
    if (!response.ok) {
      const err = new Error(data.message || 'Licensing server rejected the request.')
      ;(err as any).code = data.code
      ;(err as any).status = response.status
      throw err
    }
    return data
  }

  public getSignedReceipt(): string | null {
    return this.cache?.receipt ? String(this.cache.receipt) : null
  }

  public clearReceiptCache(): void {
    this.cache = null
    try {
      if (fs.existsSync(this.cachePath)) {
        fs.unlinkSync(this.cachePath)
      }
    } catch {}
  }

  public inspect(): CloudLicenseStatus {
    const base: CloudLicenseStatus = {
      status: 'ACTIVATION_REQUIRED',
      accessAllowed: false,
      businessId: this.registration?.businessId,
      deviceId: this.deviceId,
      message: 'Enter the license key supplied by Vertexia.',
      contact: this.contact,
      registration: this.registration,
    }

    if (!this.cache?.receipt) {
      return base
    }

    try {
      const license = decodeSignedReceipt(this.cache.receipt, this.publicKey, RETAIL_LICENSE_PRODUCT)
      if (!license || typeof license !== 'object') {
        throw new Error('Invalid license payload')
      }

      const permanent = license.permanent === true && license.expiresAt === null
      const now = Date.now()

      if (this.registration?.businessId && license.businessId !== this.registration.businessId) {
        throw new Error('License belongs to another business registration')
      }

      if (license.deviceId !== this.deviceId) {
        throw new Error('License belongs to another computer')
      }

      if (license.status !== 'ACTIVE') {
        return {
          ...base,
          status: license.status,
          businessId: license.businessId,
          message: license.status === 'SUSPENDED'
            ? 'Your Retail POS license is suspended. Contact Vertexia.'
            : license.status === 'DEVICE_RELEASED'
            ? "This computer's activation was removed. Contact Vertexia to restore."
            : 'License is not active. Contact Vertexia.',
        }
      }

      if (!permanent && typeof license.expiresAt === 'number' && Number.isFinite(license.expiresAt) && now >= license.expiresAt) {
        return {
          ...base,
          status: 'EXPIRED',
          businessId: license.businessId,
          message: 'Your Retail POS license has expired. Contact Vertexia for renewal.',
        }
      }

      if (!permanent && typeof license.offlineUntil === 'number' && Number.isFinite(license.offlineUntil) && license.offlineUntil > 0 && now >= license.offlineUntil) {
        return {
          ...base,
          status: 'ACTIVATION_REQUIRED',
          businessId: license.businessId,
          message: 'Connect to the internet to verify your license.',
        }
      }

      return {
        ...base,
        status: 'ACTIVE',
        accessAllowed: true,
        businessId: license.businessId,
        license_id: license.licenseId,
        license_type: permanent ? 'PERMANENT' : 'DATED',
        expires_at: permanent ? null : toIsoOrNull(license.expiresAt),
        offline_until: permanent ? null : toIsoOrNull(license.offlineUntil),
        last_verified_at: toIsoOrNull(license.issuedAt),
        message: 'License verified and active.',
      }
    } catch {
      return {
        ...base,
        status: 'ACTIVATION_REQUIRED',
        message: 'License requires activation or online verification.',
      }
    }
  }

  public async register(reg: CloudRegistration): Promise<any> {
    this.saveRegistration(reg)
    const result = await this.request('register', {
      businessId: reg.businessId,
      businessName: reg.businessName,
      ownerName: reg.ownerName,
      phone: reg.phone,
      email: reg.email || '',
      city: reg.city,
      businessType: reg.businessType || 'Retail Mart / POS',
      product: RETAIL_LICENSE_PRODUCT,
    })
    return result
  }

  public async activate(key: string, businessId?: string): Promise<CloudLicenseStatus> {
    const reg = this.registration
    const targetBusinessId = businessId || reg?.businessId
    if (!targetBusinessId) {
      throw new Error('Please complete store registration first.')
    }

    const normalizedKey = key.trim().toUpperCase()
    if (/^MK-[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(normalizedKey)) {
      throw new Error('Pharmacy license keys (MK-...) cannot activate Vertexia Retail POS. Use a Retail POS (VR-...) key.')
    }
    if (!/^VR-[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(normalizedKey)) {
      throw new Error('Invalid key format. Expected VR-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX')
    }

    // Ensure business is registered first
    if (reg) {
      try {
        await this.register(reg)
      } catch {}
    }

    const data = await this.request('activate', {
      businessId: targetBusinessId,
      key: normalizedKey,
      product: RETAIL_LICENSE_PRODUCT,
      deviceName: os.hostname() || 'Retail POS Terminal',
    })

    if (!data.receipt) {
      throw new Error('Licensing server did not return a valid receipt.')
    }

    // Verify receipt immediately (must be cryptographically signed for retail-pos)
    const decoded = decodeSignedReceipt(data.receipt, this.publicKey, RETAIL_LICENSE_PRODUCT)
    if (decoded.deviceId !== this.deviceId) {
      throw new Error('License receipt does not match this computer.')
    }
    if (targetBusinessId && decoded.businessId !== targetBusinessId) {
      throw new Error('License receipt does not match this business registration.')
    }

    this.cache = { receipt: data.receipt, lastSeen: Date.now() }
    fs.writeFileSync(this.cachePath, JSON.stringify(this.cache, null, 2), 'utf8')

    return this.inspect()
  }

  public async activateAutomatic(
    cloudUrl: string,
    accessToken: string,
    expectedBusinessId?: string,
  ): Promise<CloudLicenseStatus> {
    if (!cloudUrl || !accessToken) {
      throw new Error('Owner cloud session is required for automatic activation.')
    }
    const deviceName = os.hostname() || 'Retail POS Terminal'
    const deviceProof = createProof('activate-auto', { product: RETAIL_LICENSE_PRODUCT, deviceName }, this.identity)
    const url = `${cloudUrl.replace(/\/$/, '')}/api/v1/auth/activate-device`
    let response: Response
    try {
      response = await this.transport(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ deviceProof, deviceName }),
        signal: AbortSignal.timeout(12000),
      })
    } catch {
      throw Object.assign(new Error('Cannot reach the cloud server for automatic activation. Check your internet connection and retry.'), {
        code: 'NETWORK_ERROR',
        status: 503,
      })
    }

    const data: any = await response.json().catch(() => ({}))
    if (!response.ok || !data?.receipt) {
      const err = new Error(data?.message || 'Automatic license activation failed.')
      ;(err as any).code = data?.code || 'ACTIVATION_FAILED'
      ;(err as any).status = response.status
      throw err
    }

    const decoded = decodeSignedReceipt(data.receipt, this.publicKey, RETAIL_LICENSE_PRODUCT)
    if (decoded.deviceId !== this.deviceId) {
      throw new Error('License receipt does not match this computer.')
    }
    const targetBusinessId = expectedBusinessId || this.registration?.businessId || data.businessId
    if (targetBusinessId && decoded.businessId !== targetBusinessId) {
      throw new Error('License receipt does not match this business registration.')
    }
    if (data.contact && typeof data.contact === 'object') {
      this.contact = data.contact
    }

    this.cache = { receipt: data.receipt, lastSeen: Date.now() }
    fs.writeFileSync(this.cachePath, JSON.stringify(this.cache, null, 2), 'utf8')
    return this.inspect()
  }

  public async refresh(): Promise<CloudLicenseStatus> {
    const reg = this.registration
    if (!reg?.businessId) {
      return this.inspect()
    }

    const data = await this.request('refresh', {
      businessId: reg.businessId,
      product: RETAIL_LICENSE_PRODUCT,
    })

    if (data.receipt) {
      const decoded = decodeSignedReceipt(data.receipt, this.publicKey, RETAIL_LICENSE_PRODUCT)
      if (decoded.deviceId !== this.deviceId) {
        throw new Error('Refreshed license receipt does not match this computer.')
      }
      if (decoded.businessId !== reg.businessId) {
        throw new Error('Refreshed license receipt does not match this business registration.')
      }
      this.cache = { receipt: data.receipt, lastSeen: Date.now() }
      fs.writeFileSync(this.cachePath, JSON.stringify(this.cache, null, 2), 'utf8')
    }

    return this.inspect()
  }

  public async automaticRefresh(now = Date.now()): Promise<CloudLicenseStatus | null> {
    if (this.refreshing || !this.cache?.receipt || !this.registration?.businessId) {
      return null
    }
    if (this.lastAutoAttemptAt > 0 && now - this.lastAutoAttemptAt < AUTO_REFRESH_RETRY_BACKOFF_MS) {
      return null
    }
    const lastSeen = typeof this.cache.lastSeen === 'number' && Number.isFinite(this.cache.lastSeen) ? this.cache.lastSeen : 0
    if (lastSeen > 0 && now - lastSeen < AUTO_REFRESH_INTERVAL_MS) {
      return null
    }

    this.refreshing = true
    this.lastAutoAttemptAt = now
    try {
      return await this.refresh()
    } catch {
      // Network or transient server errors must never crash or invalidate a valid cached receipt.
      return null
    } finally {
      this.refreshing = false
    }
  }
}
