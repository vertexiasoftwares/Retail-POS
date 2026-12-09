import { randomUUID } from 'node:crypto'
import type { MongoCloudContext, BusinessRegistryRecord } from '../db/client.mjs'
import { provisionBusinessDatabase, resolveBusinessDbName } from '../db/client.mjs'
import {
  AuthError,
  ROLE_PERMISSIONS,
  normalizeCloudRole,
  type AuthenticatedPrincipal,
  type CloudRole,
  type DeviceType,
} from './errors.mjs'
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signAccessJwt,
  verifyAccessJwt,
  verifyPassword,
} from './crypto.mjs'
import { clearRateLimit, consumeRateLimit } from './rate-limit.mjs'

export { AuthError, ROLE_PERMISSIONS, normalizeCloudRole }
export type { AuthenticatedPrincipal, CloudRole, DeviceType }

const ACCESS_TTL_SECONDS = 15 * 60
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_LOGIN_FAILURES = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000

export interface AuthSessionResult {
  accessToken: string
  refreshToken: string
  expiresInSeconds: number
  sessionId: string
  user: {
    id: string
    email: string
    fullName: string
    username?: string
  }
  business: {
    id: string
    shopUuid: string
    shopCode: string | null
    name: string
    city: string
    currency: string
    timezone: string
    licenseBusinessId: string | null
  }
  membership: {
    role: CloudRole
    permissions: string[]
    allowedTabs?: string[]
    mustChangePassword?: boolean
    securityVersion?: number
  }
  device: {
    id: string
    deviceType: DeviceType
    deviceName: string
  }
}

export function normalizeEmail(raw: unknown): string {
  const email = String(raw || '').trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    throw new AuthError(400, 'InvalidEmail', 'Enter a valid email address.')
  }
  return email
}

export function validatePasswordInput(raw: unknown, isNew = false): string {
  if (typeof raw !== 'string') {
    throw new AuthError(400, 'InvalidPassword', 'Password must be a string.')
  }
  if (isNew && (raw.length < 8 || raw.length > 128)) {
    throw new AuthError(400, 'WeakPassword', 'Password must be between 8 and 128 characters.')
  }
  if (!isNew && (raw.length < 1 || raw.length > 128)) {
    throw new AuthError(400, 'InvalidPassword', 'Password is required.')
  }
  return raw
}

export function validateText(raw: unknown, label: string, min = 2, max = 120): string {
  const val = String(raw || '').trim()
  if (val.length < min || val.length > max) {
    throw new AuthError(400, 'ValidationError', `${label} must be between ${min} and ${max} characters.`)
  }
  return val
}

export function normalizeDeviceType(raw: unknown): DeviceType {
  const val = String(raw || 'desktop').trim().toLowerCase()
  if (val === 'desktop' || val === 'web' || val === 'mobile' || val === 'sync_node') return val
  return 'desktop'
}

export async function registerBusinessOwner(
  ctx: MongoCloudContext,
  input: {
    businessName?: unknown
    fullName?: unknown
    email?: unknown
    password?: unknown
    city?: unknown
    phone?: unknown
    deviceName?: unknown
    deviceType?: unknown
    platform?: unknown
    appVersion?: unknown
    ipAddress?: string | null
    userAgent?: string | null
  },
): Promise<AuthSessionResult> {
  const businessName = validateText(input.businessName, 'Business name', 2, 120)
  const fullName = validateText(input.fullName, 'Owner name', 2, 100)
  const email = normalizeEmail(input.email)
  const password = validatePasswordInput(input.password, true)
  const city = String(input.city || '').trim().slice(0, 80)
  const phone = String(input.phone || '').trim().slice(0, 40)
  const deviceType = normalizeDeviceType(input.deviceType)
  const deviceName = String(input.deviceName || 'Owner Device').trim().slice(0, 100) || 'Owner Device'

  const ipKey = `register:ip:${input.ipAddress || 'unknown'}`
  const rl = await consumeRateLimit(ctx.registryDb, ipKey, 10, 15 * 60 * 1000)
  if (!rl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many registration attempts. Retry in ${rl.retryAfterSeconds}s.`)
  }

  const existing = await ctx.registryDb.collection('users').findOne({ email })
  if (existing) {
    throw new AuthError(409, 'EmailAlreadyRegistered', 'An account with this email already exists.')
  }

  const businessId = randomUUID()
  const shopUuid = randomUUID()
  const userId = randomUUID()
  const deviceId = randomUUID()
  const sessionId = randomUUID()
  const dbName = resolveBusinessDbName(businessId)
  const passwordHash = await hashPassword(password)
  const refreshToken = generateOpaqueToken('vtx_rt')
  const refreshHash = sha256Hex(refreshToken)
  const tokenFamilyId = randomUUID()
  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAt = new Date(now.getTime() + REFRESH_TTL_MS)

  await provisionBusinessDatabase(ctx.client, businessId, dbName)

  const bizDoc: BusinessRegistryRecord = {
    id: businessId,
    shopUuid,
    shopCode: null,
    licenseBusinessId: null,
    dbName,
    name: businessName,
    city,
    phone,
    currency: 'PKR',
    timezone: 'Asia/Karachi',
    allowNegativeStock: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  }
  await ctx.registryDb.collection('businesses').insertOne(bizDoc)

  await ctx.registryDb.collection('users').insertOne({
    id: userId,
    email,
    fullName,
    passwordHash,
    isActive: true,
    emailVerified: false,
    failedAttempts: 0,
    lockedUntil: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  })

  await ctx.registryDb.collection('business_memberships').insertOne({
    businessId,
    userId,
    localUserId: null,
    username: null,
    roleCode: 'OWNER',
    permissions: null,
    allowedTabs: null,
    isActive: true,
    mustChangePassword: false,
    securityVersion: 1,
    credentialVersion: 1,
    updatedAt: nowIso,
  })

  await ctx.registryDb.collection('devices').insertOne({
    id: deviceId,
    businessId,
    userId,
    deviceType,
    deviceName,
    platform: String(input.platform || '').slice(0, 60),
    appVersion: String(input.appVersion || '').slice(0, 30),
    isRevoked: false,
    lastSeenAt: nowIso,
    createdAt: nowIso,
  })

  await ctx.registryDb.collection('sessions').insertOne({
    id: sessionId,
    userId,
    businessId,
    deviceId,
    refreshTokenHash: refreshHash,
    tokenFamilyId,
    credentialVersion: 1,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    revokedAt: null,
    expiresAt,
    createdAt: nowIso,
  })

  await ctx.registryDb.collection('audit_logs').insertOne({
    id: randomUUID(),
    businessId,
    actorUserId: userId,
    deviceId,
    category: 'Security',
    action: 'auth.register_owner',
    targetId: businessId,
    metadata: { dbName, shopUuid, deviceType, deviceName },
    createdAt: nowIso,
  })

  const accessToken = signAccessJwt(
    { sub: userId, bid: businessId, sid: sessionId, did: deviceId, role: 'OWNER', cv: 1 },
    ACCESS_TTL_SECONDS,
  )

  return {
    accessToken,
    refreshToken,
    expiresInSeconds: ACCESS_TTL_SECONDS,
    sessionId,
    user: { id: userId, email, fullName },
    business: {
      id: businessId,
      shopUuid,
      shopCode: null,
      name: businessName,
      city,
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      licenseBusinessId: null,
    },
    membership: {
      role: 'OWNER',
      permissions: ROLE_PERMISSIONS.OWNER,
      securityVersion: 1,
    },
    device: { id: deviceId, deviceType, deviceName },
  }
}

export async function loginWithEmailPassword(
  ctx: MongoCloudContext,
  input: {
    email?: unknown
    password?: unknown
    deviceName?: unknown
    deviceType?: unknown
    platform?: unknown
    appVersion?: unknown
    ipAddress?: string | null
    userAgent?: string | null
  },
): Promise<AuthSessionResult> {
  const email = normalizeEmail(input.email)
  const password = validatePasswordInput(input.password, false)
  const deviceType = normalizeDeviceType(input.deviceType)
  const deviceName = String(input.deviceName || 'Desktop Client').trim().slice(0, 100) || 'Desktop Client'

  const ipKey = `login:ip:${input.ipAddress || 'unknown'}`
  const emailKey = `login:email:${email}`
  const rlIp = await consumeRateLimit(ctx.registryDb, ipKey, 30, 10 * 60 * 1000)
  const rlEmail = await consumeRateLimit(ctx.registryDb, emailKey, 15, 10 * 60 * 1000)
  if (!rlIp.allowed || !rlEmail.allowed) {
    throw new AuthError(429, 'RateLimited', 'Too many login attempts. Please wait and try again.')
  }

  const user = await ctx.registryDb.collection<any>('users').findOne({ email })
  if (!user) {
    await verifyPassword(password, 'scrypt-v1$' + '00'.repeat(16) + '$' + '00'.repeat(64))
    throw new AuthError(401, 'InvalidCredentials', 'Invalid email or password.')
  }
  if (!user.isActive) {
    throw new AuthError(403, 'AccountDisabled', 'Your account has been deactivated.')
  }
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
    throw new AuthError(423, 'AccountLocked', 'Account is temporarily locked due to failed logins.')
  }

  const ok = await verifyPassword(password, String(user.passwordHash || ''))
  if (!ok) {
    const attempts = Number(user.failedAttempts || 0) + 1
    const lockUntil = attempts >= MAX_LOGIN_FAILURES ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null
    await ctx.registryDb.collection('users').updateOne(
      { id: user.id },
      { $set: { failedAttempts: attempts, lockedUntil: lockUntil, updatedAt: new Date().toISOString() } },
    )
    throw new AuthError(401, 'InvalidCredentials', 'Invalid email or password.')
  }

  await ctx.registryDb.collection('users').updateOne(
    { id: user.id },
    { $set: { failedAttempts: 0, lockedUntil: null, updatedAt: new Date().toISOString() } },
  )
  await clearRateLimit(ctx.registryDb, emailKey)

  const mem = await ctx.registryDb.collection<any>('business_memberships').findOne({ userId: user.id, isActive: true })
  if (!mem) {
    throw new AuthError(403, 'MembershipInactive', 'No active business membership found for this account.')
  }
  const biz = await ctx.registryDb.collection<BusinessRegistryRecord>('businesses').findOne({ id: mem.businessId })
  if (!biz) {
    throw new AuthError(404, 'BusinessNotFound', 'Shop record not found.')
  }

  const role = normalizeCloudRole(mem.roleCode)
  const permissions = Array.isArray(mem.permissions) && mem.permissions.length ? mem.permissions.map(String) : ROLE_PERMISSIONS[role]
  const ver = Number(mem.securityVersion ?? mem.credentialVersion ?? 1)
  const deviceId = randomUUID()
  const sessionId = randomUUID()
  const refreshToken = generateOpaqueToken('vtx_rt')
  const now = new Date()
  const nowIso = now.toISOString()

  await ctx.registryDb.collection('devices').insertOne({
    id: deviceId,
    businessId: biz.id,
    userId: user.id,
    deviceType,
    deviceName,
    platform: String(input.platform || '').slice(0, 60),
    appVersion: String(input.appVersion || '').slice(0, 30),
    isRevoked: false,
    lastSeenAt: nowIso,
    createdAt: nowIso,
  })

  await ctx.registryDb.collection('sessions').insertOne({
    id: sessionId,
    userId: user.id,
    businessId: biz.id,
    deviceId,
    refreshTokenHash: sha256Hex(refreshToken),
    tokenFamilyId: randomUUID(),
    credentialVersion: ver,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    revokedAt: null,
    expiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
    createdAt: nowIso,
  })

  const accessToken = signAccessJwt(
    { sub: user.id, bid: biz.id, sid: sessionId, did: deviceId, role, cv: ver },
    ACCESS_TTL_SECONDS,
  )

  return {
    accessToken,
    refreshToken,
    expiresInSeconds: ACCESS_TTL_SECONDS,
    sessionId,
    user: { id: user.id, email: user.email || '', fullName: user.fullName, username: mem.username || undefined },
    business: {
      id: biz.id,
      shopUuid: biz.shopUuid,
      shopCode: biz.shopCode ?? null,
      name: biz.name,
      city: biz.city,
      currency: biz.currency,
      timezone: biz.timezone,
      licenseBusinessId: biz.licenseBusinessId ?? null,
    },
    membership: {
      role,
      permissions,
      allowedTabs: Array.isArray(mem.allowedTabs) ? mem.allowedTabs.map(String) : undefined,
      mustChangePassword: Boolean(mem.mustChangePassword),
      securityVersion: ver,
    },
    device: { id: deviceId, deviceType, deviceName },
  }
}

export async function refreshSession(
  ctx: MongoCloudContext,
  input: { refreshToken?: unknown; ipAddress?: string | null; userAgent?: string | null },
): Promise<AuthSessionResult> {
  const token = String(input.refreshToken || '').trim()
  if (!token) {
    throw new AuthError(401, 'InvalidRefreshToken', 'Refresh token is required.')
  }
  const tokenHash = sha256Hex(token)
  const session = await ctx.registryDb.collection<any>('sessions').findOne({ refreshTokenHash: tokenHash })
  if (!session) {
    throw new AuthError(401, 'InvalidRefreshToken', 'Session expired or invalid.')
  }
  if (session.revokedAt) {
    await ctx.registryDb.collection('sessions').updateMany(
      { tokenFamilyId: session.tokenFamilyId, revokedAt: null },
      { $set: { revokedAt: new Date().toISOString() } },
    )
    throw new AuthError(401, 'TokenReuseDetected', 'Refresh token was already used. Sign in again.')
  }
  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    throw new AuthError(401, 'SessionExpired', 'Session expired. Sign in again.')
  }

  const [user, mem, biz, device] = await Promise.all([
    ctx.registryDb.collection<any>('users').findOne({ id: session.userId }),
    ctx.registryDb.collection<any>('business_memberships').findOne({ businessId: session.businessId, userId: session.userId }),
    ctx.registryDb.collection<BusinessRegistryRecord>('businesses').findOne({ id: session.businessId }),
    ctx.registryDb.collection<any>('devices').findOne({ id: session.deviceId }),
  ])

  if (!user?.isActive || !mem?.isActive || !biz || device?.isRevoked) {
    throw new AuthError(401, 'SessionRevoked', 'Account or device access has been revoked.')
  }
  const currentVer = Number(mem.securityVersion ?? mem.credentialVersion ?? 1)
  if (currentVer !== Number(session.credentialVersion ?? 1)) {
    throw new AuthError(401, 'CredentialsChanged', 'Account credentials changed. Sign in again.')
  }

  const nextRefresh = generateOpaqueToken('vtx_rt')
  const nextSessionId = randomUUID()
  const now = new Date()
  const nowIso = now.toISOString()

  await ctx.registryDb.collection('sessions').updateOne(
    { id: session.id },
    { $set: { revokedAt: nowIso } },
  )
  await ctx.registryDb.collection('sessions').insertOne({
    id: nextSessionId,
    userId: user.id,
    businessId: biz.id,
    deviceId: device.id,
    refreshTokenHash: sha256Hex(nextRefresh),
    tokenFamilyId: session.tokenFamilyId,
    credentialVersion: currentVer,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    revokedAt: null,
    expiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
    createdAt: nowIso,
  })

  const role = normalizeCloudRole(mem.roleCode)
  const permissions = Array.isArray(mem.permissions) && mem.permissions.length ? mem.permissions.map(String) : ROLE_PERMISSIONS[role]
  const accessToken = signAccessJwt(
    { sub: user.id, bid: biz.id, sid: nextSessionId, did: device.id, role, cv: currentVer },
    ACCESS_TTL_SECONDS,
  )

  return {
    accessToken,
    refreshToken: nextRefresh,
    expiresInSeconds: ACCESS_TTL_SECONDS,
    sessionId: nextSessionId,
    user: { id: user.id, email: user.email || '', fullName: user.fullName, username: mem.username || undefined },
    business: {
      id: biz.id,
      shopUuid: biz.shopUuid,
      shopCode: biz.shopCode ?? null,
      name: biz.name,
      city: biz.city,
      currency: biz.currency,
      timezone: biz.timezone,
      licenseBusinessId: biz.licenseBusinessId ?? null,
    },
    membership: {
      role,
      permissions,
      allowedTabs: Array.isArray(mem.allowedTabs) ? mem.allowedTabs.map(String) : undefined,
      mustChangePassword: Boolean(mem.mustChangePassword),
      securityVersion: currentVer,
    },
    device: { id: device.id, deviceType: device.deviceType, deviceName: device.deviceName },
  }
}

export async function authenticateAccessToken(
  ctx: MongoCloudContext,
  token: string,
  options: { allowMustChangePassword?: boolean } = {},
): Promise<AuthenticatedPrincipal> {
  const claims = verifyAccessJwt(token)
  if (!claims) {
    throw new AuthError(401, 'InvalidToken', 'Access token is invalid or expired.')
  }

  const [user, mem, biz, session, device] = await Promise.all([
    ctx.registryDb.collection<any>('users').findOne({ id: claims.sub }),
    ctx.registryDb.collection<any>('business_memberships').findOne({ businessId: claims.bid, userId: claims.sub }),
    ctx.registryDb.collection<BusinessRegistryRecord>('businesses').findOne({ id: claims.bid }),
    ctx.registryDb.collection<any>('sessions').findOne({ id: claims.sid }),
    ctx.registryDb.collection<any>('devices').findOne({ id: claims.did }),
  ])

  if (!user?.isActive || !mem?.isActive || !biz || !session || session.revokedAt || device?.isRevoked) {
    throw new AuthError(401, 'SessionRevoked', 'Session is no longer active.')
  }
  const currentVer = Number(mem.securityVersion ?? mem.credentialVersion ?? 1)
  if (currentVer !== Number(claims.cv)) {
    throw new AuthError(401, 'CredentialsChanged', 'Account credentials changed. Sign in again.')
  }
  if (!options.allowMustChangePassword && mem.mustChangePassword) {
    throw new AuthError(403, 'PasswordChangeRequired', 'You must change your temporary password before continuing.')
  }

  const role = normalizeCloudRole(mem.roleCode)
  const permissions = Array.isArray(mem.permissions) && mem.permissions.length ? mem.permissions.map(String) : ROLE_PERMISSIONS[role]

  return {
    userId: user.id,
    businessId: biz.id,
    shopUuid: biz.shopUuid,
    businessName: biz.name,
    sessionId: session.id,
    deviceId: device.id,
    role,
    permissions,
    credentialVersion: currentVer,
    email: user.email || '',
    fullName: user.fullName,
  }
}

export async function logoutSession(ctx: MongoCloudContext, principal: AuthenticatedPrincipal): Promise<void> {
  await ctx.registryDb.collection('sessions').updateOne(
    { id: principal.sessionId, userId: principal.userId },
    { $set: { revokedAt: new Date().toISOString() } },
  )
}

export async function logoutAllSessions(ctx: MongoCloudContext, principal: AuthenticatedPrincipal): Promise<{ revokedCount: number }> {
  const res = await ctx.registryDb.collection('sessions').updateMany(
    { userId: principal.userId, businessId: principal.businessId, revokedAt: null },
    { $set: { revokedAt: new Date().toISOString() } },
  )
  return { revokedCount: res.modifiedCount }
}

export async function listUserSessions(ctx: MongoCloudContext, principal: AuthenticatedPrincipal) {
  return ctx.registryDb
    .collection('sessions')
    .find({ userId: principal.userId, businessId: principal.businessId, revokedAt: null })
    .sort({ createdAt: -1 })
    .toArray()
}

export async function revokeUserSession(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, sessionId: string): Promise<void> {
  await ctx.registryDb.collection('sessions').updateOne(
    { id: sessionId, userId: principal.userId, businessId: principal.businessId },
    { $set: { revokedAt: new Date().toISOString() } },
  )
}

export async function listDevices(ctx: MongoCloudContext, principal: AuthenticatedPrincipal) {
  return ctx.registryDb
    .collection('devices')
    .find({ businessId: principal.businessId })
    .sort({ createdAt: -1 })
    .toArray()
}

export async function revokeDevice(ctx: MongoCloudContext, principal: AuthenticatedPrincipal, deviceId: string): Promise<void> {
  if (principal.role !== 'OWNER' && !principal.permissions.includes('devices.manage')) {
    throw new AuthError(403, 'Forbidden', 'Not allowed to revoke devices.')
  }
  await ctx.registryDb.collection('devices').updateOne(
    { id: deviceId, businessId: principal.businessId },
    { $set: { isRevoked: true } },
  )
  await ctx.registryDb.collection('sessions').updateMany(
    { deviceId, businessId: principal.businessId, revokedAt: null },
    { $set: { revokedAt: new Date().toISOString() } },
  )
}

export async function requestPasswordReset(ctx: MongoCloudContext, emailInput: unknown, _ip: string | null) {
  const email = normalizeEmail(emailInput)
  const user = await ctx.registryDb.collection<any>('users').findOne({ email, isActive: true })
  if (user) {
    const token = generateOpaqueToken('vtx_rst')
    await ctx.registryDb.collection('password_resets').insertOne({
      tokenHash: sha256Hex(token),
      userId: user.id,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      usedAt: null,
      createdAt: new Date().toISOString(),
    })
  }
  return { ok: true, message: 'If that email exists, a password reset link has been prepared.' }
}

export async function resetPasswordWithToken(ctx: MongoCloudContext, tokenInput: unknown, newPasswordInput: unknown) {
  const token = String(tokenInput || '').trim()
  const nextPw = validatePasswordInput(newPasswordInput, true)
  if (!token) throw new AuthError(400, 'InvalidToken', 'Reset token is required.')
  const rec = await ctx.registryDb.collection<any>('password_resets').findOne({ tokenHash: sha256Hex(token) })
  if (!rec || rec.usedAt || Date.parse(rec.expiresAt) <= Date.now()) {
    throw new AuthError(400, 'InvalidToken', 'Reset token is invalid or expired.')
  }
  const passwordHash = await hashPassword(nextPw)
  const nowIso = new Date().toISOString()
  await ctx.registryDb.collection('users').updateOne({ id: rec.userId }, { $set: { passwordHash, updatedAt: nowIso } })
  await ctx.registryDb.collection('password_resets').updateOne({ tokenHash: rec.tokenHash }, { $set: { usedAt: nowIso } })
  await ctx.registryDb.collection('sessions').updateMany({ userId: rec.userId, revokedAt: null }, { $set: { revokedAt: nowIso } })
  return { ok: true }
}
