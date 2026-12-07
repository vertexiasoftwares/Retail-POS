import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { withPgTransaction } from '../db/pool.mjs'
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signAccessJwt,
  verifyAccessJwt,
  verifyPassword,
} from './crypto.mjs'
import { clearRateLimit, consumeRateLimit } from './rate-limit.mjs'

export type CloudRole = 'OWNER' | 'MANAGER' | 'CASHIER' | 'INVENTORY' | 'STAFF'
export type DeviceType = 'desktop_pos' | 'web_browser' | 'android_app'

const ACCESS_TTL_SECONDS = 15 * 60 // 15 minutes
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000 // 15 minutes
const MAX_LOGIN_FAILURES = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = code
  }
}

export interface AuthSessionResult {
  accessToken: string
  refreshToken: string
  expiresInSeconds: number
  sessionId: string
  user: {
    id: string
    email: string
    fullName: string
  }
  business: {
    id: string
    shopUuid: string
    name: string
    city: string
    currency: string
    timezone: string
  }
  membership: {
    role: CloudRole
    permissions: string[]
  }
  device: {
    id: string
    deviceType: DeviceType
    deviceName: string
  }
}

export interface AuthenticatedPrincipal {
  userId: string
  email: string
  fullName: string
  businessId: string
  shopUuid: string
  businessName: string
  sessionId: string
  deviceId: string
  role: CloudRole
  permissions: string[]
  credentialVersion: number
}

function normalizeEmail(raw: unknown): string {
  const email = String(raw || '').trim().toLowerCase()
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new AuthError(400, 'InvalidEmail', 'Enter a valid email address.')
  }
  return email
}

function validatePasswordInput(raw: unknown, isNew = false): string {
  const pwd = String(raw || '')
  if (isNew) {
    if (pwd.length < 8 || pwd.length > 128) {
      throw new AuthError(400, 'InvalidPassword', 'Password must be between 8 and 128 characters.')
    }
  } else if (!pwd || pwd.length > 128) {
    throw new AuthError(400, 'InvalidPassword', 'Password is required.')
  }
  return pwd
}

function validateText(raw: unknown, label: string, min = 1, max = 120): string {
  const val = String(raw || '').trim()
  if (val.length < min || val.length > max) {
    throw new AuthError(400, 'ValidationError', `${label} must be ${min}-${max} characters.`)
  }
  return val
}

function normalizeDeviceType(raw: unknown): DeviceType {
  const v = String(raw || 'web_browser').trim()
  if (v === 'desktop_pos' || v === 'web_browser' || v === 'android_app') return v
  return 'web_browser'
}

async function loadPermissionsForMembership(
  client: Pool | PoolClient,
  roleCode: string,
  customPermissions: unknown,
): Promise<string[]> {
  const res = await client.query<{ permission_code: string }>(
    'SELECT permission_code FROM role_permissions WHERE role_code = $1 ORDER BY permission_code',
    [roleCode],
  )
  const perms = new Set(res.rows.map(r => r.permission_code))
  if (Array.isArray(customPermissions)) {
    for (const p of customPermissions) {
      if (typeof p === 'string' && p.trim()) perms.add(p.trim())
    }
  }
  return [...perms]
}

async function writeAuditLog(
  client: Pool | PoolClient,
  params: {
    businessId: string
    actorUserId?: string | null
    deviceId?: string | null
    category: string
    action: string
    targetId?: string | null
    metadata?: Record<string, unknown>
  },
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      params.businessId,
      params.actorUserId ?? null,
      params.deviceId ?? null,
      params.category,
      params.action,
      params.targetId ?? null,
      JSON.stringify(params.metadata ?? {}),
    ],
  )
}

export async function registerBusinessOwner(
  pool: Pool,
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
  const rl = await consumeRateLimit(pool, ipKey, 10, 15 * 60 * 1000)
  if (!rl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many registration attempts. Retry in ${rl.retryAfterSeconds}s.`)
  }

  const passwordHash = await hashPassword(password)
  const refreshToken = generateOpaqueToken('vtx_rt')
  const refreshHash = sha256Hex(refreshToken)
  const tokenFamilyId = randomUUID()
  const shopUuid = randomUUID()
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS)

  return withPgTransaction(async client => {
    const existing = await client.query('SELECT 1 FROM users WHERE email = $1 LIMIT 1', [email])
    if ((existing.rowCount ?? 0) > 0) {
      throw new AuthError(409, 'EmailAlreadyRegistered', 'An account with this email already exists.')
    }

    const bizRes = await client.query<{ id: string; shop_uuid: string; name: string; city: string; currency: string; timezone: string }>(
      `INSERT INTO businesses (shop_uuid, name, city, phone, currency, timezone)
       VALUES ($1, $2, $3, $4, 'PKR', 'Asia/Karachi')
       RETURNING id, shop_uuid, name, city, currency, timezone`,
      [shopUuid, businessName, city, phone],
    )
    const biz = bizRes.rows[0]

    await client.query(
      `INSERT INTO counters (business_id, id, counter_number, name, status)
       VALUES ($1, 'counter-1', 1, 'Main Counter', 'active')`,
      [biz.id],
    )

    const userRes = await client.query<{ id: string; email: string; full_name: string }>(
      `INSERT INTO users (email, full_name, password_hash, is_active, email_verified)
       VALUES ($1, $2, $3, TRUE, FALSE)
       RETURNING id, email, full_name`,
      [email, fullName, passwordHash],
    )
    const user = userRes.rows[0]

    await client.query(
      `INSERT INTO business_memberships (business_id, user_id, role_code, credential_version)
       VALUES ($1, $2, 'OWNER', 1)`,
      [biz.id, user.id],
    )

    const deviceRes = await client.query<{ id: string }>(
      `INSERT INTO devices (business_id, user_id, device_type, device_name, platform, app_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [biz.id, user.id, deviceType, deviceName, String(input.platform || '').slice(0, 60), String(input.appVersion || '').slice(0, 30)],
    )
    const deviceId = deviceRes.rows[0].id

    const sessionRes = await client.query<{ id: string }>(
      `INSERT INTO sessions (user_id, business_id, device_id, refresh_token_hash, token_family_id, credential_version, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [user.id, biz.id, deviceId, refreshHash, tokenFamilyId, 1, input.ipAddress ?? null, input.userAgent ?? null, expiresAt.toISOString()],
    )
    const sessionId = sessionRes.rows[0].id

    const permissions = await loadPermissionsForMembership(client, 'OWNER', [])

    await writeAuditLog(client, {
      businessId: biz.id,
      actorUserId: user.id,
      deviceId,
      category: 'Security',
      action: 'auth.register_business_owner',
      targetId: user.id,
      metadata: { deviceType, deviceName },
    })

    const accessToken = signAccessJwt(
      {
        sub: user.id,
        bid: biz.id,
        sid: sessionId,
        did: deviceId,
        role: 'OWNER',
        cv: 1,
      },
      ACCESS_TTL_SECONDS,
    )

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: ACCESS_TTL_SECONDS,
      sessionId,
      user: { id: user.id, email: user.email, fullName: user.full_name },
      business: {
        id: biz.id,
        shopUuid: biz.shop_uuid,
        name: biz.name,
        city: biz.city,
        currency: biz.currency,
        timezone: biz.timezone,
      },
      membership: { role: 'OWNER', permissions },
      device: { id: deviceId, deviceType, deviceName },
    }
  }, pool)
}

export async function loginWithEmailPassword(
  pool: Pool,
  input: {
    email?: unknown
    password?: unknown
    deviceId?: unknown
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

  const ipRl = await consumeRateLimit(pool, `login:ip:${input.ipAddress || 'unknown'}`, 30, 5 * 60 * 1000)
  if (!ipRl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many login attempts. Try again in ${ipRl.retryAfterSeconds}s.`)
  }
  const emailRl = await consumeRateLimit(pool, `login:email:${email}`, 12, 5 * 60 * 1000)
  if (!emailRl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many login attempts for this account. Try again in ${emailRl.retryAfterSeconds}s.`)
  }

  const userRes = await pool.query<{
    user_id: string
    email: string
    full_name: string
    password_hash: string
    user_active: boolean
    failed_login_attempts: number
    locked_until: Date | null
    business_id: string
    shop_uuid: string
    business_name: string
    business_city: string
    business_currency: string
    business_timezone: string
    business_active: boolean
    role_code: CloudRole
    custom_permissions: unknown
    membership_active: boolean
    credential_version: number
  }>(
    `SELECT
       u.id AS user_id, u.email, u.full_name, u.password_hash, u.is_active AS user_active,
       u.failed_login_attempts, u.locked_until,
       b.id AS business_id, b.shop_uuid, b.name AS business_name, b.city AS business_city,
       b.currency AS business_currency, b.timezone AS business_timezone, b.is_active AS business_active,
       m.role_code, m.custom_permissions, m.is_active AS membership_active, m.credential_version
     FROM users u
     LEFT JOIN business_memberships m ON m.user_id = u.id AND m.is_active = TRUE
     LEFT JOIN businesses b ON b.id = m.business_id
     WHERE u.email = $1
     ORDER BY m.created_at ASC
     LIMIT 1`,
    [email],
  )

  const row = userRes.rows[0]
  if (row?.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
    await verifyPassword(password, row.password_hash)
    throw new AuthError(423, 'AccountLocked', 'Account temporarily locked due to failed attempts. Try again later.')
  }

  const passwordValid = await verifyPassword(password, row?.password_hash || '')
  if (!row || !passwordValid) {
    if (row) {
      const nextCount = Number(row.failed_login_attempts) + 1
      const lockedUntil = nextCount >= MAX_LOGIN_FAILURES ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString() : null
      await pool.query(
        'UPDATE users SET failed_login_attempts = $1, locked_until = $2, updated_at = NOW() WHERE id = $3',
        [nextCount >= MAX_LOGIN_FAILURES ? 0 : nextCount, lockedUntil, row.user_id],
      )
    }
    throw new AuthError(401, 'InvalidCredentials', 'Invalid email or password.')
  }

  if (!row.user_active || !row.membership_active || !row.business_id || !row.business_active) {
    throw new AuthError(403, 'AccountDisabled', 'Your account or business access is currently disabled.')
  }

  await clearRateLimit(pool, `login:email:${email}`)

  const deviceType = normalizeDeviceType(input.deviceType)
  const deviceName = String(input.deviceName || 'Web Browser').trim().slice(0, 100) || 'Web Browser'
  const refreshToken = generateOpaqueToken('vtx_rt')
  const refreshHash = sha256Hex(refreshToken)
  const tokenFamilyId = randomUUID()
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS)

  return withPgTransaction(async client => {
    await client.query(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $1',
      [row.user_id],
    )

    let deviceId = ''
    if (typeof input.deviceId === 'string' && input.deviceId.trim()) {
      const existingDev = await client.query<{ id: string; is_revoked: boolean }>(
        'SELECT id, is_revoked FROM devices WHERE id = $1 AND user_id = $2 AND business_id = $3',
        [input.deviceId.trim(), row.user_id, row.business_id],
      )
      if (existingDev.rows[0] && !existingDev.rows[0].is_revoked) {
        deviceId = existingDev.rows[0].id
        await client.query(
          'UPDATE devices SET last_seen_at = NOW(), device_name = $1, app_version = $2 WHERE id = $3',
          [deviceName, String(input.appVersion || '').slice(0, 30), deviceId],
        )
      }
    }

    if (!deviceId) {
      const devRes = await client.query<{ id: string }>(
        `INSERT INTO devices (business_id, user_id, device_type, device_name, platform, app_version)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [row.business_id, row.user_id, deviceType, deviceName, String(input.platform || '').slice(0, 60), String(input.appVersion || '').slice(0, 30)],
      )
      deviceId = devRes.rows[0].id
    }

    const sessRes = await client.query<{ id: string }>(
      `INSERT INTO sessions (user_id, business_id, device_id, refresh_token_hash, token_family_id, credential_version, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        row.user_id,
        row.business_id,
        deviceId,
        refreshHash,
        tokenFamilyId,
        row.credential_version,
        input.ipAddress ?? null,
        input.userAgent ?? null,
        expiresAt.toISOString(),
      ],
    )
    const sessionId = sessRes.rows[0].id
    const permissions = await loadPermissionsForMembership(client, row.role_code, row.custom_permissions)

    await writeAuditLog(client, {
      businessId: row.business_id,
      actorUserId: row.user_id,
      deviceId,
      category: 'Security',
      action: 'auth.login',
      targetId: sessionId,
      metadata: { deviceType, deviceName, ipAddress: input.ipAddress ?? null },
    })

    const accessToken = signAccessJwt(
      {
        sub: row.user_id,
        bid: row.business_id,
        sid: sessionId,
        did: deviceId,
        role: row.role_code,
        cv: Number(row.credential_version),
      },
      ACCESS_TTL_SECONDS,
    )

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: ACCESS_TTL_SECONDS,
      sessionId,
      user: { id: row.user_id, email: row.email, fullName: row.full_name },
      business: {
        id: row.business_id,
        shopUuid: row.shop_uuid,
        name: row.business_name,
        city: row.business_city,
        currency: row.business_currency,
        timezone: row.business_timezone,
      },
      membership: { role: row.role_code, permissions },
      device: { id: deviceId, deviceType, deviceName },
    }
  }, pool)
}

export async function refreshSession(
  pool: Pool,
  rawRefreshToken: string,
  meta: { ipAddress?: string | null; userAgent?: string | null } = {},
): Promise<AuthSessionResult> {
  if (!rawRefreshToken || typeof rawRefreshToken !== 'string') {
    throw new AuthError(401, 'MissingRefreshToken', 'Refresh token is required.')
  }

  const tokenHash = sha256Hex(rawRefreshToken)

  // First check if token exists and whether reuse occurred (commit family revocation outside failing tx)
  const lookup = await pool.query<{
    id: string
    user_id: string
    business_id: string
    device_id: string
    token_family_id: string
    credential_version: number
    expires_at: Date
    revoked_at: Date | null
    replaced_by_session_id: string | null
    email: string
    full_name: string
    user_active: boolean
    shop_uuid: string
    business_name: string
    business_city: string
    business_currency: string
    business_timezone: string
    business_active: boolean
    device_type: DeviceType
    device_name: string
    device_revoked: boolean
    role_code: CloudRole
    custom_permissions: unknown
    membership_active: boolean
    current_cv: number
  }>(
    `SELECT
       s.id, s.user_id, s.business_id, s.device_id, s.token_family_id, s.credential_version,
       s.expires_at, s.revoked_at, s.replaced_by_session_id,
       u.email, u.full_name, u.is_active AS user_active,
       b.shop_uuid, b.name AS business_name, b.city AS business_city,
       b.currency AS business_currency, b.timezone AS business_timezone, b.is_active AS business_active,
       d.device_type, d.device_name, d.is_revoked AS device_revoked,
       m.role_code, m.custom_permissions, m.is_active AS membership_active, m.credential_version AS current_cv
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN businesses b ON b.id = s.business_id
     JOIN devices d ON d.id = s.device_id
     JOIN business_memberships m ON m.user_id = s.user_id AND m.business_id = s.business_id
     WHERE s.refresh_token_hash = $1
     LIMIT 1`,
    [tokenHash],
  )

  const row = lookup.rows[0]
  if (!row) {
    throw new AuthError(401, 'InvalidRefreshToken', 'Session is invalid or expired.')
  }

  // Reuse detection: if already revoked or already rotated, revoke the entire token family!
  if (row.revoked_at || row.replaced_by_session_id) {
    await withPgTransaction(async client => {
      await client.query(
        'UPDATE sessions SET revoked_at = NOW() WHERE token_family_id = $1 AND revoked_at IS NULL',
        [row.token_family_id],
      )
      await writeAuditLog(client, {
        businessId: row.business_id,
        actorUserId: row.user_id,
        deviceId: row.device_id,
        category: 'Security',
        action: 'auth.refresh_token_reuse_detected',
        targetId: row.token_family_id,
        metadata: { replayedSessionId: row.id, ipAddress: meta.ipAddress ?? null },
      })
    }, pool)
    throw new AuthError(401, 'RefreshTokenReused', 'Refresh token reuse detected. Session family revoked.')
  }

  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [row.id])
    throw new AuthError(401, 'RefreshTokenExpired', 'Refresh token has expired. Sign in again.')
  }

  if (
    row.device_revoked ||
    !row.user_active ||
    !row.membership_active ||
    !row.business_active ||
    Number(row.credential_version) !== Number(row.current_cv)
  ) {
    await pool.query('UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [row.id])
    throw new AuthError(401, 'SessionRevoked', 'Device or account access has been revoked.')
  }

  const nextRefreshToken = generateOpaqueToken('vtx_rt')
  const nextRefreshHash = sha256Hex(nextRefreshToken)
  const nextExpiresAt = new Date(Date.now() + REFRESH_TTL_MS)

  return withPgTransaction(async client => {
    const newSessRes = await client.query<{ id: string }>(
      `INSERT INTO sessions (user_id, business_id, device_id, refresh_token_hash, token_family_id, credential_version, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        row.user_id,
        row.business_id,
        row.device_id,
        nextRefreshHash,
        row.token_family_id,
        row.current_cv,
        meta.ipAddress ?? null,
        meta.userAgent ?? null,
        nextExpiresAt.toISOString(),
      ],
    )
    const newSessionId = newSessRes.rows[0].id

    await client.query(
      'UPDATE sessions SET revoked_at = NOW(), replaced_by_session_id = $1, last_refreshed_at = NOW() WHERE id = $2',
      [newSessionId, row.id],
    )
    await client.query('UPDATE devices SET last_seen_at = NOW() WHERE id = $1', [row.device_id])

    const permissions = await loadPermissionsForMembership(client, row.role_code, row.custom_permissions)
    const accessToken = signAccessJwt(
      {
        sub: row.user_id,
        bid: row.business_id,
        sid: newSessionId,
        did: row.device_id,
        role: row.role_code,
        cv: Number(row.current_cv),
      },
      ACCESS_TTL_SECONDS,
    )

    return {
      accessToken,
      refreshToken: nextRefreshToken,
      expiresInSeconds: ACCESS_TTL_SECONDS,
      sessionId: newSessionId,
      user: { id: row.user_id, email: row.email, fullName: row.full_name },
      business: {
        id: row.business_id,
        shopUuid: row.shop_uuid,
        name: row.business_name,
        city: row.business_city,
        currency: row.business_currency,
        timezone: row.business_timezone,
      },
      membership: { role: row.role_code, permissions },
      device: { id: row.device_id, deviceType: row.device_type, deviceName: row.device_name },
    }
  }, pool)
}

export async function authenticateAccessToken(
  pool: Pool,
  accessToken: string,
  requiredPermission?: string,
  requestedBusinessId?: string,
  allowMustChangePassword = false,
): Promise<AuthenticatedPrincipal> {
  let claims
  try {
    claims = verifyAccessJwt(accessToken)
  } catch (err: unknown) {
    throw new AuthError(401, 'InvalidAccessToken', err instanceof Error ? err.message : 'Invalid access token.')
  }

  if (requestedBusinessId && requestedBusinessId !== claims.bid) {
    throw new AuthError(403, 'CrossTenantForbidden', 'Access denied to external business tenant.')
  }

  const res = await pool.query<{
    user_id: string
    email: string
    full_name: string
    user_active: boolean
    business_id: string
    shop_uuid: string
    business_name: string
    business_active: boolean
    session_id: string
    session_revoked: Date | null
    session_expires: Date
    device_id: string
    device_revoked: boolean
    role_code: CloudRole
    custom_permissions: unknown
    membership_active: boolean
    credential_version: number
    must_change_password?: boolean
  }>(
    `SELECT
       u.id AS user_id, u.email, u.full_name, u.is_active AS user_active,
       b.id AS business_id, b.shop_uuid, b.name AS business_name, b.is_active AS business_active,
       s.id AS session_id, s.revoked_at AS session_revoked, s.expires_at AS session_expires,
       d.id AS device_id, d.is_revoked AS device_revoked,
       m.role_code, m.custom_permissions, m.is_active AS membership_active, m.credential_version,
       COALESCE(m.must_change_password, FALSE) AS must_change_password
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN businesses b ON b.id = s.business_id
     JOIN devices d ON d.id = s.device_id
     JOIN business_memberships m ON m.user_id = s.user_id AND m.business_id = s.business_id
     WHERE s.id = $1 AND s.user_id = $2 AND s.business_id = $3
     LIMIT 1`,
    [claims.sid, claims.sub, claims.bid],
  )

  const row = res.rows[0]
  if (!row) {
    throw new AuthError(401, 'SessionNotFound', 'Session no longer exists.')
  }
  if (row.session_revoked || new Date(row.session_expires).getTime() <= Date.now()) {
    throw new AuthError(401, 'SessionExpired', 'Session has been revoked or expired.')
  }
  if (row.device_revoked || !row.user_active || !row.membership_active || !row.business_active) {
    throw new AuthError(401, 'AccountRevoked', 'Device or account access has been revoked.')
  }
  if (Number(row.credential_version) !== Number(claims.cv)) {
    throw new AuthError(401, 'SessionInvalidated', 'Credentials changed. Sign in again.')
  }
  if (Boolean(row.must_change_password) && !allowMustChangePassword) {
    throw new AuthError(403, 'MustChangePassword', 'Temporary password must be changed before accessing this resource.')
  }

  const permissions = await loadPermissionsForMembership(pool, row.role_code, row.custom_permissions)
  if (requiredPermission && !permissions.includes(requiredPermission)) {
    throw new AuthError(403, 'Forbidden', `Missing required permission: ${requiredPermission}`)
  }

  return {
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    businessId: row.business_id,
    shopUuid: row.shop_uuid,
    businessName: row.business_name,
    sessionId: row.session_id,
    deviceId: row.device_id,
    role: row.role_code,
    permissions,
    credentialVersion: Number(row.credential_version),
  }
}

export async function logoutSession(
  pool: Pool,
  principal: Pick<AuthenticatedPrincipal, 'sessionId' | 'userId' | 'businessId' | 'deviceId'>,
): Promise<void> {
  await withPgTransaction(async client => {
    await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND business_id = $3 AND revoked_at IS NULL',
      [principal.sessionId, principal.userId, principal.businessId],
    )
    await writeAuditLog(client, {
      businessId: principal.businessId,
      actorUserId: principal.userId,
      deviceId: principal.deviceId,
      category: 'Security',
      action: 'auth.logout',
      targetId: principal.sessionId,
    })
  }, pool)
}

export async function logoutAllSessions(
  pool: Pool,
  principal: Pick<AuthenticatedPrincipal, 'userId' | 'businessId' | 'deviceId'>,
): Promise<{ revokedCount: number }> {
  return withPgTransaction(async client => {
    await client.query(
      'UPDATE business_memberships SET credential_version = credential_version + 1, updated_at = NOW() WHERE user_id = $1 AND business_id = $2',
      [principal.userId, principal.businessId],
    )
    const res = await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL',
      [principal.userId, principal.businessId],
    )
    await writeAuditLog(client, {
      businessId: principal.businessId,
      actorUserId: principal.userId,
      deviceId: principal.deviceId,
      category: 'Security',
      action: 'auth.logout_all',
      targetId: principal.userId,
    })
    return { revokedCount: res.rowCount ?? 0 }
  }, pool)
}

export async function listUserSessions(pool: Pool, principal: AuthenticatedPrincipal) {
  const res = await pool.query(
    `SELECT
       s.id, s.device_id, s.ip_address, s.user_agent, s.created_at, s.last_refreshed_at, s.expires_at,
       d.device_type, d.device_name, d.platform, d.is_revoked AS device_revoked
     FROM sessions s
     JOIN devices d ON d.id = s.device_id
     WHERE s.user_id = $1 AND s.business_id = $2 AND s.revoked_at IS NULL AND s.expires_at > NOW()
     ORDER BY s.created_at DESC`,
    [principal.userId, principal.businessId],
  )
  return res.rows.map(r => ({
    id: r.id,
    deviceId: r.device_id,
    deviceType: r.device_type,
    deviceName: r.device_name,
    platform: r.platform,
    ipAddress: r.ip_address,
    createdAt: r.created_at,
    lastRefreshedAt: r.last_refreshed_at,
    expiresAt: r.expires_at,
    isCurrent: r.id === principal.sessionId,
  }))
}

export async function revokeUserSession(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  targetSessionId: string,
): Promise<void> {
  const id = validateText(targetSessionId, 'Session ID', 10, 100)
  const whereClause =
    principal.role === 'OWNER'
      ? 'id = $1 AND business_id = $2 AND revoked_at IS NULL'
      : 'id = $1 AND business_id = $2 AND user_id = $3 AND revoked_at IS NULL'
  const params = principal.role === 'OWNER' ? [id, principal.businessId] : [id, principal.businessId, principal.userId]
  const res = await pool.query(`UPDATE sessions SET revoked_at = NOW() WHERE ${whereClause}`, params)
  if ((res.rowCount ?? 0) === 0) {
    throw new AuthError(404, 'SessionNotFound', 'Active session not found.')
  }
}

export async function listDevices(pool: Pool, principal: AuthenticatedPrincipal) {
  const isOwner = principal.role === 'OWNER' && principal.permissions.includes('devices.manage')
  const res = await pool.query(
    `SELECT d.id, d.user_id, u.email, u.full_name, d.device_type, d.device_name, d.platform, d.app_version, d.is_revoked, d.last_seen_at, d.created_at
     FROM devices d
     JOIN users u ON u.id = d.user_id
     WHERE d.business_id = $1 ${isOwner ? '' : 'AND d.user_id = $2'}
     ORDER BY d.last_seen_at DESC`,
    isOwner ? [principal.businessId] : [principal.businessId, principal.userId],
  )
  return res.rows.map(r => ({
    id: r.id,
    userId: r.user_id,
    userEmail: r.email,
    userName: r.full_name,
    deviceType: r.device_type,
    deviceName: r.device_name,
    platform: r.platform,
    appVersion: r.app_version,
    isRevoked: r.is_revoked,
    isCurrent: r.id === principal.deviceId,
    lastSeenAt: r.last_seen_at,
    createdAt: r.created_at,
  }))
}

export async function revokeDevice(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  targetDeviceId: string,
): Promise<void> {
  const id = validateText(targetDeviceId, 'Device ID', 10, 100)
  const canManageAny = principal.role === 'OWNER' && principal.permissions.includes('devices.manage')

  await withPgTransaction(async client => {
    const res = await client.query(
      `UPDATE devices SET is_revoked = TRUE
       WHERE id = $1 AND business_id = $2 ${canManageAny ? '' : 'AND user_id = $3'}
       RETURNING id`,
      canManageAny ? [id, principal.businessId] : [id, principal.businessId, principal.userId],
    )
    if ((res.rowCount ?? 0) === 0) {
      throw new AuthError(404, 'DeviceNotFound', 'Device not found in this business.')
    }
    await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE device_id = $1 AND business_id = $2 AND revoked_at IS NULL',
      [id, principal.businessId],
    )
    await writeAuditLog(client, {
      businessId: principal.businessId,
      actorUserId: principal.userId,
      deviceId: principal.deviceId,
      category: 'Security',
      action: 'auth.device_revoked',
      targetId: id,
    })
  }, pool)
}

export async function requestPasswordReset(
  pool: Pool,
  rawEmail: unknown,
  ipAddress?: string | null,
  options: { returnTokenForTest?: boolean } = {},
): Promise<{ ok: true; message: string; debugResetToken?: string }> {
  const email = normalizeEmail(rawEmail)
  const rl = await consumeRateLimit(pool, `forgot:${ipAddress || 'unknown'}:${email}`, 5, 15 * 60 * 1000)
  if (!rl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many reset requests. Try again in ${rl.retryAfterSeconds}s.`)
  }

  const userRes = await pool.query<{ id: string; is_active: boolean }>(
    'SELECT id, is_active FROM users WHERE email = $1 LIMIT 1',
    [email],
  )
  const user = userRes.rows[0]
  const genericMsg = 'If an account exists for that email, a password reset link has been generated.'

  if (!user || !user.is_active) {
    return { ok: true, message: genericMsg }
  }

  const rawToken = generateOpaqueToken('vtx_rst')
  const tokenHash = sha256Hex(rawToken)
  const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS)

  await withPgTransaction(async client => {
    await client.query(
      'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
      [user.id],
    )
    await client.query(
      'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
      [user.id, tokenHash, expiresAt.toISOString()],
    )
  }, pool)

  if (options.returnTokenForTest && process.env.NODE_ENV === 'test') {
    return { ok: true, message: genericMsg, debugResetToken: rawToken }
  }
  return { ok: true, message: genericMsg }
}

export async function resetPasswordWithToken(
  pool: Pool,
  rawToken: unknown,
  rawNewPassword: unknown,
): Promise<{ ok: true; message: string }> {
  const token = validateText(rawToken, 'Reset token', 10, 256)
  const newPassword = validatePasswordInput(rawNewPassword, true)
  const tokenHash = sha256Hex(token)
  const nextHash = await hashPassword(newPassword)

  return withPgTransaction(async client => {
    const res = await client.query<{ id: string; user_id: string; expires_at: Date; used_at: Date | null }>(
      'SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = $1 LIMIT 1',
      [tokenHash],
    )
    const row = res.rows[0]
    if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new AuthError(400, 'InvalidResetToken', 'Password reset token is invalid or has expired.')
    }

    await client.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1', [row.id])
    await client.query(
      'UPDATE users SET password_hash = $1, failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $2',
      [nextHash, row.user_id],
    )
    await client.query(
      'UPDATE business_memberships SET credential_version = credential_version + 1, updated_at = NOW() WHERE user_id = $1',
      [row.user_id],
    )
    await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
      [row.user_id],
    )

    return { ok: true, message: 'Password updated. Sign in with your new password.' }
  }, pool)
}
