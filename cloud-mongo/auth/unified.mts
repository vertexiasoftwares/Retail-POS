import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { getBusinessDb, type BusinessRegistryRecord, type MongoCloudContext } from '../db/client.mjs'
import {
  AuthError,
  ROLE_PERMISSIONS,
  assertCanManageTargetRole,
  normalizeCloudRole,
  type AuthenticatedPrincipal,
} from './errors.mjs'
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signAccessJwt,
  verifyPassword,
} from './crypto.mjs'
import { clearRateLimit, consumeRateLimit } from './rate-limit.mjs'
import { normalizeDeviceType, type AuthSessionResult } from './service.mjs'

const ACCESS_TTL_SECONDS = 15 * 60
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_LOGIN_FAILURES = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000
const TEMP_PASSWORD_TTL_MS = 24 * 60 * 60 * 1000
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/

function normalizeUsername(raw: unknown): string {
  const val = String(raw || '').trim().toLowerCase()
  if (!USERNAME_RE.test(val)) {
    throw new AuthError(400, 'InvalidUsername', 'Username must be 3-64 characters (letters, numbers, dots, underscores, dashes).')
  }
  return val
}

function validatePassword(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length < 4 || raw.length > 128) {
    throw new AuthError(400, 'InvalidPassword', 'Password must be between 4 and 128 characters.')
  }
  return raw
}

async function emitStaffSyncEvent(
  ctx: MongoCloudContext,
  params: { businessId: string; userId: string; operation: string; payload: Record<string, unknown> },
): Promise<void> {
  const { db } = await getBusinessDb(ctx, params.businessId)
  const mem = await ctx.registryDb
    .collection<any>('business_memberships')
    .findOne({ businessId: params.businessId, userId: params.userId })
  if (!mem) return

  const counter = await db.collection<any>('sync_counters').findOneAndUpdate(
    { _id: 'staff_seq' as any },
    { $inc: { lastSeq: 1 }, $set: { updatedAt: new Date().toISOString() } },
    { upsert: true, returnDocument: 'after' },
  )
  const seq = Number(counter?.lastSeq ?? 1)
  await db.collection('staff_sync_events').insertOne({
    seq,
    businessId: params.businessId,
    userId: params.userId,
    localUserId: mem.localUserId ?? null,
    username: mem.username ?? null,
    roleCode: mem.roleCode,
    isActive: Boolean(mem.isActive),
    allowedTabs: mem.allowedTabs ?? null,
    securityVersion: Number(mem.securityVersion ?? mem.credentialVersion ?? 1),
    operation: params.operation,
    payload: params.payload,
    createdAt: new Date().toISOString(),
  })
}

export async function loginWithShopUsername(
  ctx: MongoCloudContext,
  input: {
    username?: unknown
    password?: unknown
    shopCode?: unknown
    shopUuid?: unknown
    deviceName?: unknown
    deviceType?: unknown
    platform?: unknown
    appVersion?: unknown
    ipAddress?: string | null
    userAgent?: string | null
  },
): Promise<AuthSessionResult> {
  const username = normalizeUsername(input.username)
  const password = typeof input.password === 'string' ? input.password : ''
  if (!password || password.length > 128) {
    throw new AuthError(400, 'InvalidPassword', 'Password is required.')
  }

  const shopCode = String(input.shopCode || '').trim().toUpperCase()
  const shopUuid = String(input.shopUuid || '').trim().toLowerCase()
  const deviceType = normalizeDeviceType(input.deviceType)
  const deviceName = String(input.deviceName || 'Remote Terminal').trim().slice(0, 100) || 'Remote Terminal'

  const rlKey = `login:user:${shopCode || shopUuid || 'global'}:${username}:${input.ipAddress || 'unknown'}`
  const rl = await consumeRateLimit(ctx.registryDb, rlKey, 20, 10 * 60 * 1000)
  if (!rl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many login attempts. Retry in ${rl.retryAfterSeconds}s.`)
  }

  const memCursor = ctx.registryDb.collection<any>('business_memberships').find({ username })
  const memList = await memCursor.toArray()
  const candidates: Array<{ mem: any; user: any; biz: BusinessRegistryRecord }> = []

  for (const mem of memList) {
    const [user, biz] = await Promise.all([
      ctx.registryDb.collection<any>('users').findOne({ id: mem.userId }),
      ctx.registryDb.collection<BusinessRegistryRecord>('businesses').findOne({ id: mem.businessId }),
    ])
    if (!user || !biz) continue
    if (shopUuid && biz.shopUuid.toLowerCase() !== shopUuid) continue
    if (shopCode && String(biz.shopCode || '').toUpperCase() !== shopCode) continue
    candidates.push({ mem, user, biz })
  }

  if (candidates.length === 0) {
    await verifyPassword(password, 'scrypt-v1$' + '00'.repeat(16) + '$' + '00'.repeat(64))
    throw new AuthError(401, 'InvalidCredentials', 'Invalid shop username or password.')
  }

  if (candidates.length > 1 && !shopCode && !shopUuid) {
    throw new AuthError(409, 'ShopSelectionRequired', 'Multiple shops match this username. Enter your Shop Code.')
  }

  const { mem, user, biz } = candidates[0]
  if (!user.isActive || !mem.isActive) {
    throw new AuthError(403, 'AccountDisabled', 'This staff account is deactivated. Contact the shop Owner.')
  }
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
    throw new AuthError(423, 'AccountLocked', 'Account is temporarily locked due to failed login attempts.')
  }

  const nowMs = Date.now()
  let verified = false
  let usingTempPassword = false

  if (mem.tempPasswordHash) {
    const tempExpired = !mem.tempPasswordExpiresAt || Date.parse(mem.tempPasswordExpiresAt) <= nowMs
    if (!tempExpired && (await verifyPassword(password, String(mem.tempPasswordHash)))) {
      verified = true
      usingTempPassword = true
    }
  }
  if (!verified && user.passwordHash) {
    verified = await verifyPassword(password, String(user.passwordHash))
  }

  if (!verified) {
    const attempts = Number(user.failedAttempts || 0) + 1
    const lockUntil = attempts >= MAX_LOGIN_FAILURES ? new Date(nowMs + LOCKOUT_DURATION_MS).toISOString() : null
    await ctx.registryDb.collection('users').updateOne(
      { id: user.id },
      { $set: { failedAttempts: attempts, lockedUntil: lockUntil, updatedAt: new Date().toISOString() } },
    )
    throw new AuthError(401, 'InvalidCredentials', 'Invalid shop username or password.')
  }

  await ctx.registryDb.collection('users').updateOne(
    { id: user.id },
    { $set: { failedAttempts: 0, lockedUntil: null, updatedAt: new Date().toISOString() } },
  )
  await clearRateLimit(ctx.registryDb, rlKey)

  const role = normalizeCloudRole(mem.roleCode)
  const permissions = Array.isArray(mem.permissions) && mem.permissions.length ? mem.permissions.map(String) : ROLE_PERMISSIONS[role]
  const effectiveVer = Number(mem.securityVersion ?? mem.credentialVersion ?? 1)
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
    credentialVersion: effectiveVer,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    revokedAt: null,
    expiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
    createdAt: nowIso,
  })

  await ctx.registryDb.collection('audit_logs').insertOne({
    id: randomUUID(),
    businessId: biz.id,
    actorUserId: user.id,
    deviceId,
    category: 'Security',
    action: 'auth.login_username',
    targetId: sessionId,
    metadata: { deviceType, deviceName, dbName: biz.dbName },
    createdAt: nowIso,
  })

  const accessToken = signAccessJwt(
    { sub: user.id, bid: biz.id, sid: sessionId, did: deviceId, role, cv: effectiveVer },
    ACCESS_TTL_SECONDS,
  )

  return {
    accessToken,
    refreshToken,
    expiresInSeconds: ACCESS_TTL_SECONDS,
    sessionId,
    user: { id: user.id, email: user.email || '', fullName: user.fullName, username },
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
      mustChangePassword: Boolean(mem.mustChangePassword) || usingTempPassword,
      securityVersion: effectiveVer,
    },
    device: { id: deviceId, deviceType, deviceName },
  }
}

export async function changeOwnPassword(
  ctx: MongoCloudContext,
  principal: AuthenticatedPrincipal,
  input: { currentPassword?: unknown; newPassword?: unknown },
): Promise<{ ok: true; securityVersion: number }> {
  const currentPw = typeof input.currentPassword === 'string' ? input.currentPassword : ''
  const newPw = validatePassword(input.newPassword)
  if (!currentPw) {
    throw new AuthError(400, 'InvalidPassword', 'Current password is required.')
  }

  const [user, mem] = await Promise.all([
    ctx.registryDb.collection<any>('users').findOne({ id: principal.userId }),
    ctx.registryDb.collection<any>('business_memberships').findOne({ businessId: principal.businessId, userId: principal.userId }),
  ])
  if (!user || !mem || !mem.isActive) {
    throw new AuthError(404, 'AccountNotFound', 'Account membership not found.')
  }

  let currentOk = await verifyPassword(currentPw, String(user.passwordHash || ''))
  if (!currentOk && mem.tempPasswordHash && mem.tempPasswordExpiresAt && Date.parse(mem.tempPasswordExpiresAt) > Date.now()) {
    currentOk = await verifyPassword(currentPw, String(mem.tempPasswordHash))
  }
  if (!currentOk) {
    throw new AuthError(401, 'InvalidPassword', 'Current password is incorrect.')
  }

  const newHash = await hashPassword(newPw)
  const nextVer = Number(mem.securityVersion ?? mem.credentialVersion ?? 1) + 1
  const nowIso = new Date().toISOString()

  await ctx.registryDb.collection('users').updateOne(
    { id: principal.userId },
    { $set: { passwordHash: newHash, updatedAt: nowIso } },
  )
  await ctx.registryDb.collection('business_memberships').updateOne(
    { businessId: principal.businessId, userId: principal.userId },
    {
      $set: {
        tempPasswordHash: null,
        tempPasswordExpiresAt: null,
        mustChangePassword: false,
        securityVersion: nextVer,
        credentialVersion: nextVer,
        updatedAt: nowIso,
      },
    },
  )
  await ctx.registryDb.collection('sessions').updateMany(
    { userId: principal.userId, businessId: principal.businessId, id: { $ne: principal.sessionId }, revokedAt: null },
    { $set: { revokedAt: nowIso } },
  )
  await emitStaffSyncEvent(ctx, {
    businessId: principal.businessId,
    userId: principal.userId,
    operation: 'password_changed',
    payload: { securityVersion: nextVer },
  })
  return { ok: true, securityVersion: nextVer }
}

export async function resetStaffTempPassword(
  ctx: MongoCloudContext,
  principal: AuthenticatedPrincipal,
  targetUserId: string,
  input: { tempPassword?: unknown },
): Promise<{ ok: true; tempPassword?: string; securityVersion: number }> {
  if (principal.role !== 'OWNER' && !principal.permissions.includes('staff.manage')) {
    throw new AuthError(403, 'Forbidden', 'Only Owners or Managers can reset staff passwords.')
  }
  const target = await ctx.registryDb
    .collection<any>('business_memberships')
    .findOne({ businessId: principal.businessId, userId: targetUserId })
  if (!target) {
    throw new AuthError(404, 'StaffNotFound', 'Staff member not found in this business.')
  }
  assertCanManageTargetRole(principal.role, target.roleCode)

  const provided = typeof input.tempPassword === 'string' && input.tempPassword.trim() ? input.tempPassword.trim() : null
  const tempPw = provided ?? randomBytes(6).toString('base64url').slice(0, 8)
  const tempHash = await hashPassword(validatePassword(tempPw))
  const nextVer = Number(target.securityVersion ?? target.credentialVersion ?? 1) + 1
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS).toISOString()
  const nowIso = new Date().toISOString()

  await ctx.registryDb.collection('business_memberships').updateOne(
    { businessId: principal.businessId, userId: targetUserId },
    {
      $set: {
        tempPasswordHash: tempHash,
        tempPasswordExpiresAt: expiresAt,
        mustChangePassword: true,
        securityVersion: nextVer,
        credentialVersion: nextVer,
        updatedAt: nowIso,
      },
    },
  )
  await ctx.registryDb.collection('sessions').updateMany(
    { userId: targetUserId, businessId: principal.businessId, revokedAt: null },
    { $set: { revokedAt: nowIso } },
  )
  await emitStaffSyncEvent(ctx, {
    businessId: principal.businessId,
    userId: targetUserId,
    operation: 'temp_password_reset',
    payload: { securityVersion: nextVer },
  })
  return { ok: true, ...(provided ? {} : { tempPassword: tempPw }), securityVersion: nextVer }
}

export async function updateStaffMembership(
  ctx: MongoCloudContext,
  principal: AuthenticatedPrincipal,
  targetUserId: string,
  input: { role?: unknown; isActive?: unknown; allowedTabs?: unknown; expectedSecurityVersion?: unknown },
): Promise<{ ok: true; securityVersion: number }> {
  if (principal.role !== 'OWNER' && !principal.permissions.includes('staff.manage')) {
    throw new AuthError(403, 'Forbidden', 'Not allowed to update staff membership.')
  }
  const target = await ctx.registryDb
    .collection<any>('business_memberships')
    .findOne({ businessId: principal.businessId, userId: targetUserId })
  if (!target) {
    throw new AuthError(404, 'StaffNotFound', 'Staff member not found in this business.')
  }
  const nextRole = input.role !== undefined ? normalizeCloudRole(input.role) : undefined
  const nextActive = typeof input.isActive === 'boolean' ? input.isActive : undefined
  const nextTabs = Array.isArray(input.allowedTabs) ? input.allowedTabs.map(String) : undefined
  assertCanManageTargetRole(principal.role, target.roleCode, nextRole)

  if (target.roleCode === 'OWNER' && nextActive === false) {
    const ownerCount = await ctx.registryDb
      .collection('business_memberships')
      .countDocuments({ businessId: principal.businessId, roleCode: 'OWNER', isActive: true })
    if (ownerCount <= 1) {
      throw new AuthError(403, 'LastOwnerProtected', 'Cannot deactivate the last active Owner.')
    }
  }

  const nextVer = Number(target.securityVersion ?? target.credentialVersion ?? 1) + 1
  const nowIso = new Date().toISOString()
  await ctx.registryDb.collection('business_memberships').updateOne(
    { businessId: principal.businessId, userId: targetUserId },
    {
      $set: {
        ...(nextRole !== undefined ? { roleCode: nextRole } : {}),
        ...(nextActive !== undefined ? { isActive: nextActive } : {}),
        ...(nextTabs !== undefined ? { allowedTabs: nextTabs } : {}),
        securityVersion: nextVer,
        credentialVersion: nextVer,
        updatedAt: nowIso,
      },
    },
  )
  await ctx.registryDb.collection('sessions').updateMany(
    { userId: targetUserId, businessId: principal.businessId, revokedAt: null },
    { $set: { revokedAt: nowIso } },
  )
  await emitStaffSyncEvent(ctx, {
    businessId: principal.businessId,
    userId: targetUserId,
    operation: 'upsert',
    payload: { securityVersion: nextVer },
  })
  return { ok: true, securityVersion: nextVer }
}

export async function activateShopDevice(
  ctx: MongoCloudContext,
  principal: AuthenticatedPrincipal,
  body: { deviceProof?: unknown; deviceName?: unknown },
  options: { autoActivateSecret?: string; medkitUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ receipt: string; contact: unknown; businessId: string }> {
  if (String(principal.role || '').toUpperCase() !== 'OWNER') {
    throw new AuthError(403, 'OwnerRequired', 'Only the shop Owner can automatically activate a device.')
  }

  const proof = body?.deviceProof as Record<string, unknown> | undefined
  if (
    !proof ||
    typeof proof !== 'object' ||
    proof.action !== 'activate-auto' ||
    typeof proof.publicKey !== 'string' ||
    typeof proof.machineId !== 'string' ||
    typeof proof.signature !== 'string'
  ) {
    throw new AuthError(400, 'InvalidDeviceProof', 'Valid device proof is required for automatic activation.')
  }

  const secret = String(options.autoActivateSecret ?? process.env.MEDKIT_AUTO_ACTIVATE_SECRET ?? '').trim()
  if (!secret) {
    throw new AuthError(500, 'ServerMisconfigured', 'Automatic device activation secret is not configured.')
  }

  const biz = await ctx.registryDb
    .collection<BusinessRegistryRecord>('businesses')
    .findOne({ id: principal.businessId })
  const licenseBusinessId = biz?.licenseBusinessId ? String(biz.licenseBusinessId).trim() : ''
  if (!licenseBusinessId) {
    throw new AuthError(
      409,
      'LicenseIdentityMissing',
      'Shop licensing identity is not yet linked. Open the Main PC online first.',
    )
  }

  const medkitUrl = String(
    options.medkitUrl ?? process.env.MEDKIT_LICENSE_URL ?? 'https://iaqevipmygglullkzzsf.supabase.co/functions/v1/medkit-api',
  ).replace(/\/$/, '')
  const payload = {
    businessId: licenseBusinessId,
    product: 'retail-pos',
    deviceProof: proof,
    deviceName: String(body?.deviceName || 'Retail POS Terminal').slice(0, 80),
    actor: principal.userId,
  }
  const ts = String(Date.now())
  const serialized = JSON.stringify(payload)
  const signature = createHmac('sha256', secret).update(`${ts}.${serialized}`).digest('hex')

  const fetchImpl = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(`${medkitUrl}/license-api/activate-auto`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-vertexia-server-timestamp': ts,
        'x-vertexia-server-signature': signature,
      },
      body: serialized,
      signal: AbortSignal.timeout(12000),
    })
  } catch {
    throw new AuthError(503, 'LicensingUnavailable', 'Cannot reach the licensing server. Check your internet connection and retry.')
  }

  const data: any = await response.json().catch(() => ({}))
  if (!response.ok || !data?.receipt) {
    await ctx.registryDb.collection('audit_logs').insertOne({
      id: randomUUID(),
      businessId: principal.businessId,
      actorUserId: principal.userId,
      deviceId: principal.deviceId,
      category: 'Security',
      action: 'license.auto_activate_rejected',
      targetId: licenseBusinessId,
      metadata: { code: data?.code || 'ACTIVATION_FAILED', status: response.status },
      createdAt: new Date().toISOString(),
    }).catch(() => {})
    throw new AuthError(
      response.status >= 400 && response.status < 500 ? response.status : 502,
      String(data?.code || 'ActivationFailed'),
      String(data?.message || 'Automatic license activation failed.'),
    )
  }

  await ctx.registryDb.collection('audit_logs').insertOne({
    id: randomUUID(),
    businessId: principal.businessId,
    actorUserId: principal.userId,
    deviceId: principal.deviceId,
    category: 'Security',
    action: 'license.auto_activate',
    targetId: licenseBusinessId,
    metadata: { deviceName: payload.deviceName, product: 'retail-pos' },
    createdAt: new Date().toISOString(),
  }).catch(() => {})

  return {
    receipt: String(data.receipt),
    contact: data.contact ?? null,
    businessId: licenseBusinessId,
  }
}
