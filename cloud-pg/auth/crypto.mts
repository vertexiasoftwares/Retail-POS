import {
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto'

const SCRYPT_OPTIONS = { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }
const DUMMY_SCRYPT_HASH = `scrypt-v1$${'00'.repeat(16)}$${'00'.repeat(64)}`
const MAX_SCRYPT_CONCURRENCY = 2

let activeScrypt = 0
const scryptQueue: Array<() => void> = []

async function boundedScrypt(secret: string, saltHex: string): Promise<Buffer> {
  if (activeScrypt >= MAX_SCRYPT_CONCURRENCY) {
    await new Promise<void>(resolve => scryptQueue.push(resolve))
  }
  activeScrypt += 1
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(secret, Buffer.from(saltHex, 'hex'), 64, SCRYPT_OPTIONS, (err, key) => {
        if (err) reject(err)
        else resolve(key)
      })
    })
  } finally {
    activeScrypt -= 1
    const next = scryptQueue.shift()
    if (next) next()
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex')
  const derived = await boundedScrypt(password, salt)
  return `scrypt-v1$${salt}$${derived.toString('hex')}`
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const validFormat = /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(storedHash)
  const [, salt, expectedHex] = (validFormat ? storedHash : DUMMY_SCRYPT_HASH).split('$')
  const actual = await boundedScrypt(password, salt)
  return timingSafeEqual(actual, Buffer.from(expectedHex, 'hex')) && validFormat
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function generateOpaqueToken(prefix = 'vtx'): string {
  return `${prefix}_${randomBytes(36).toString('base64url')}`
}

export interface AccessTokenClaims {
  sub: string
  bid: string
  sid: string
  did: string
  role: string
  cv: number
  iat: number
  exp: number
  jti: string
}

function getJwtSecret(): string {
  const secret = String(process.env.CLOUD_JWT_SECRET || '').trim()
  if (secret.length >= 32) return secret
  if (process.env.NODE_ENV === 'test') {
    return 'test-only-cloud-jwt-secret-minimum-32-chars-2026'
  }
  throw new Error('CLOUD_JWT_SECRET must be configured with at least 32 characters.')
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url')
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8')
}

export function signAccessJwt(
  payload: Omit<AccessTokenClaims, 'iat' | 'exp' | 'jti'>,
  ttlSeconds = 900,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const secret = getJwtSecret()
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const claims: AccessTokenClaims = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
    jti: randomBytes(12).toString('hex'),
  }
  const body = base64UrlEncode(JSON.stringify(claims))
  const signingInput = `${header}.${body}`
  const sig = createHmac('sha256', secret).update(signingInput).digest('base64url')
  return `${signingInput}.${sig}`
}

export function verifyAccessJwt(token: string, nowSec = Math.floor(Date.now() / 1000)): AccessTokenClaims {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) {
    throw new Error('Invalid access token format.')
  }
  const [headerB64, bodyB64, sigB64] = parts
  const secret = getJwtSecret()
  const expectedSig = createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest()
  const actualSig = Buffer.from(sigB64, 'base64url')
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new Error('Invalid access token signature.')
  }

  let claims: AccessTokenClaims
  try {
    claims = JSON.parse(base64UrlDecode(bodyB64)) as AccessTokenClaims
  } catch {
    throw new Error('Invalid access token payload.')
  }

  if (!claims || typeof claims.sub !== 'string' || typeof claims.bid !== 'string' || typeof claims.sid !== 'string') {
    throw new Error('Incomplete access token claims.')
  }
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) {
    throw new Error('Access token expired.')
  }
  return claims
}
