import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withPgTransaction } from '../db/pool.mjs'
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signAccessJwt,
  verifyPassword,
} from './crypto.mjs'
import { clearRateLimit, consumeRateLimit } from './rate-limit.mjs'
import { AuthError, type AuthenticatedPrincipal, type CloudRole, type DeviceType } from './service.mjs'

const ACCESS_TTL_SECONDS = 15 * 60
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_LOGIN_FAILURES = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000
const TEMP_PASSWORD_TTL_MS = 24 * 60 * 60 * 1000
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ROLE_HIERARCHY: Record<CloudRole, number> = {
  OWNER: 4,
  MANAGER: 3,
  INVENTORY: 2,
  CASHIER: 1,
  STAFF: 1,
}

function normalizeDeviceType(raw: unknown): DeviceType {
  const v = String(raw || 'web_browser').trim()
  if (v === 'desktop_pos' || v === 'web_browser' || v === 'android_app') return v
  return 'web_browser'
}

export function normalizeCloudRole(raw: unknown): CloudRole {
  const v = String(raw || '').trim().toUpperCase()
  if (v === 'OWNER' || v === 'MANAGER' || v === 'CASHIER' || v === 'INVENTORY' || v === 'STAFF') {
    return v
  }
  throw new AuthError(400, 'InvalidRole', `Unsupported role '${String(raw || '')}'.`)
}

export function assertCanManageTargetRole(actorRole: CloudRole, targetCurrentRole: CloudRole, targetNextRole?: CloudRole): void {
  if (actorRole === 'OWNER') {
    if (targetNextRole === 'OWNER' && targetCurrentRole !== 'OWNER') {
      throw new AuthError(403, 'OwnerElevationForbidden', 'Cannot promote a staff member to OWNER.')
    }
    return
  }
  if (actorRole === 'MANAGER') {
    if (ROLE_HIERARCHY[targetCurrentRole] >= ROLE_HIERARCHY.MANAGER) {
      throw new AuthError(403, 'InsufficientRoleHierarchy', 'Managers cannot modify Owner or other Manager accounts.')
    }
    if (targetNextRole && ROLE_HIERARCHY[targetNextRole] >= ROLE_HIERARCHY.MANAGER) {
      throw new AuthError(403, 'InsufficientRoleHierarchy', 'Managers can only assign Cashier or Inventory roles.')
    }
    return
  }
  throw new AuthError(403, 'Forbidden', 'Only Owner or Manager can manage staff accounts.')
}

async function loadPermissionsForRole(
  client: { query: Pool['query'] },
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

export async function loginWithShopUsername(
  pool: Pool,
  input: {
    shopUuid?: unknown
    shopCode?: unknown
    username?: unknown
    password?: unknown
    deviceId?: unknown
    deviceName?: unknown
    deviceType?: unknown
    platform?: unknown
    appVersion?: unknown
    ipAddress?: string | null
    userAgent?: string | null
  },
) {
  const rawShopUuid = String(input.shopUuid || '').trim().toLowerCase()
  const rawShopCode = String(input.shopCode || '').trim().toUpperCase()
  const username = String(input.username || '').trim().toLowerCase()
  const password = String(input.password || '')

  if (!username || !password || password.length > 128) {
    throw new AuthError(400, 'ValidationError', 'Username and password are required.')
  }
  if (rawShopUuid && !UUID_RE.test(rawShopUuid)) {
    await verifyPassword(password, '')
    throw new AuthError(401, 'InvalidCredentials', 'Invalid username or password.')
  }
  if (!USERNAME_RE.test(username)) {
    await verifyPassword(password, '')
    throw new AuthError(401, 'InvalidCredentials', 'Invalid username or password.')
  }

  const shopKey = rawShopUuid || rawShopCode
  const rlScope = shopKey ? `login:shop_user:${shopKey}:${username}` : `login:user:${username}`
  const ipRl = await consumeRateLimit(pool, `login:ip:${input.ipAddress || 'unknown'}`, 30, 5 * 60 * 1000)
  if (!ipRl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many login attempts. Try again in ${ipRl.retryAfterSeconds}s.`)
  }
  const userRl = await consumeRateLimit(pool, rlScope, 12, 5 * 60 * 1000)
  if (!userRl.allowed) {
    throw new AuthError(429, 'RateLimited', `Too many login attempts for this account. Try again in ${userRl.retryAfterSeconds}s.`)
  }

  type LoginCandidateRow = {
    user_id: string
    email: string | null
    full_name: string
    password_hash: string
    user_active: boolean
    business_id: string
    shop_uuid: string
    shop_code: string | null
    business_name: string
    business_city: string
    business_currency: string
    business_timezone: string
    business_active: boolean
    license_business_id?: string | null
    role_code: CloudRole
    custom_permissions: unknown
    allowed_tabs: unknown
    membership_active: boolean
    credential_version: number
    security_version: number
    must_change_password: boolean
    temp_password_expires_at: Date | null
    failed_login_attempts: number
    locked_until: Date | null
  }

  const selectCols = `SELECT
       u.id AS user_id, u.email, u.full_name, u.password_hash, u.is_active AS user_active,
       b.id AS business_id, b.shop_uuid, b.shop_code, b.name AS business_name, b.city AS business_city,
       b.currency AS business_currency, b.timezone AS business_timezone, b.is_active AS business_active,
       b.license_business_id,
       m.role_code, m.custom_permissions, m.allowed_tabs, m.is_active AS membership_active,
       m.credential_version, COALESCE(m.security_version, m.credential_version) AS security_version,
       COALESCE(m.must_change_password, FALSE) AS must_change_password,
       m.temp_password_expires_at,
       COALESCE(m.failed_login_attempts, 0) AS failed_login_attempts,
       m.locked_until
     FROM businesses b
     JOIN business_memberships m ON m.business_id = b.id
     JOIN users u ON u.id = m.user_id`

  const res = shopKey
    ? await pool.query<LoginCandidateRow>(
        `${selectCols}
         WHERE (${rawShopUuid ? 'b.shop_uuid = $1' : 'UPPER(b.shop_code) = $1'})
           AND LOWER(m.username) = $2
         LIMIT 1`,
        [shopKey, username],
      )
    : await pool.query<LoginCandidateRow>(
        `${selectCols}
         WHERE LOWER(m.username) = $1
         LIMIT 25`,
        [username],
      )

  let row: LoginCandidateRow | undefined
  if (res.rows.length <= 1) {
    row = res.rows[0]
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
          'UPDATE business_memberships SET failed_login_attempts = $1, locked_until = $2, updated_at = NOW() WHERE business_id = $3 AND user_id = $4',
          [nextCount >= MAX_LOGIN_FAILURES ? 0 : nextCount, lockedUntil, row.business_id, row.user_id],
        )
      }
      throw new AuthError(401, 'InvalidCredentials', 'Invalid username or password.')
    }
  } else {
    // Username exists in multiple shops: verify password against candidates without leaking shop identity
    const matched: LoginCandidateRow[] = []
    let anyLocked = false
    for (const candidate of res.rows) {
      if (candidate.locked_until && new Date(candidate.locked_until).getTime() > Date.now()) {
        anyLocked = true
        continue
      }
      if (await verifyPassword(password, candidate.password_hash)) {
        matched.push(candidate)
      }
    }
    if (matched.length === 0) {
      if (anyLocked) {
        throw new AuthError(423, 'AccountLocked', 'Account temporarily locked due to failed attempts. Try again later.')
      }
      throw new AuthError(401, 'InvalidCredentials', 'Invalid username or password.')
    }
    const activeMatched = matched.filter(c => c.user_active && c.membership_active && c.business_active)
    if (activeMatched.length === 1) {
      row = activeMatched[0]
    } else if (matched.length === 1) {
      row = matched[0]
    } else {
      throw new AuthError(
        409,
        'AmbiguousCredentials',
        'Multiple shops match these credentials. Change your password on one shop or contact support.',
      )
    }
  }

  if (!row.user_active || !row.membership_active || !row.business_active) {
    throw new AuthError(403, 'AccountDisabled', 'Your account or business access is currently disabled.')
  }

  if (row.must_change_password && row.temp_password_expires_at && new Date(row.temp_password_expires_at).getTime() <= Date.now()) {
    throw new AuthError(401, 'TempPasswordExpired', 'Temporary password has expired. Request a new reset from the Owner.')
  }

  await clearRateLimit(pool, rlScope)

  const deviceType = normalizeDeviceType(input.deviceType)
  const deviceName = String(input.deviceName || 'Web Browser').trim().slice(0, 100) || 'Web Browser'
  const refreshToken = generateOpaqueToken('vtx_rt')
  const refreshHash = sha256Hex(refreshToken)
  const tokenFamilyId = randomUUID()
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS)
  const effectiveVersion = Number(row.security_version ?? row.credential_version ?? 1)

  return withPgTransaction(async client => {
    await client.query(
      'UPDATE business_memberships SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE business_id = $1 AND user_id = $2',
      [row.business_id, row.user_id],
    )

    const devRes = await client.query<{ id: string }>(
      `INSERT INTO devices (business_id, user_id, device_type, device_name, platform, app_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [row.business_id, row.user_id, deviceType, deviceName, String(input.platform || '').slice(0, 60), String(input.appVersion || '').slice(0, 30)],
    )
    const deviceId = devRes.rows[0].id

    const sessRes = await client.query<{ id: string }>(
      `INSERT INTO sessions (user_id, business_id, device_id, refresh_token_hash, token_family_id, credential_version, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [row.user_id, row.business_id, deviceId, refreshHash, tokenFamilyId, effectiveVersion, input.ipAddress ?? null, input.userAgent ?? null, expiresAt.toISOString()],
    )
    const sessionId = sessRes.rows[0].id
    const permissions = await loadPermissionsForRole(client, row.role_code, row.custom_permissions)
    const allowedTabs = Array.isArray(row.allowed_tabs) ? row.allowed_tabs.map(String) : undefined

    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1, $2, $3, 'Security', 'auth.login_username', $4, $5::jsonb)`,
      [row.business_id, row.user_id, deviceId, sessionId, JSON.stringify({ deviceType, deviceName })],
    )

    const accessToken = signAccessJwt(
      {
        sub: row.user_id,
        bid: row.business_id,
        sid: sessionId,
        did: deviceId,
        role: row.role_code,
        cv: effectiveVersion,
      },
      ACCESS_TTL_SECONDS,
    )

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: ACCESS_TTL_SECONDS,
      sessionId,
      user: { id: row.user_id, email: row.email || '', fullName: row.full_name, username },
      business: {
        id: row.business_id,
        shopUuid: row.shop_uuid,
        shopCode: row.shop_code,
        name: row.business_name,
        city: row.business_city,
        currency: row.business_currency,
        timezone: row.business_timezone,
        licenseBusinessId: row.license_business_id ? String(row.license_business_id) : null,
      },
      membership: {
        role: row.role_code,
        permissions,
        allowedTabs,
        mustChangePassword: Boolean(row.must_change_password),
        securityVersion: effectiveVersion,
      },
      device: { id: deviceId, deviceType, deviceName },
    }
  }, pool)
}

async function emitCloudUserSyncEvent(
  client: { query: Pool['query'] },
  params: {
    businessId: string
    userId: string
    operation: string
    payload: Record<string, unknown>
  },
): Promise<void> {
  const memRes = await client.query<{
    local_user_id: string | null
    username: string | null
    role_code: string
    is_active: boolean
    allowed_tabs: unknown
    security_version: number
  }>(
    `SELECT local_user_id, username, role_code, is_active, allowed_tabs,
            COALESCE(security_version, credential_version) AS security_version
     FROM business_memberships
     WHERE business_id = $1 AND user_id = $2 LIMIT 1`,
    [params.businessId, params.userId],
  )
  const m = memRes.rows[0]
  if (!m) return
  const targetId = String(m.local_user_id || params.userId)
  const seqRes = await client.query<{ last_seq: string | number }>(
    `INSERT INTO business_sync_counters (business_id, last_seq, updated_at)
     VALUES ($1, 1, NOW())
     ON CONFLICT (business_id) DO UPDATE SET last_seq = business_sync_counters.last_seq + 1, updated_at = NOW()
     RETURNING last_seq`,
    [params.businessId],
  )
  const bseq = Number(seqRes.rows[0]?.last_seq ?? 1)
  const eventId = `usr-${targetId}-${Date.now()}-${randomUUID().slice(0, 6)}`
  await client.query(
    `INSERT INTO sync_events (
       business_id, event_id, origin_source, counter_id, entity_type, entity_id,
       operation, sync_epoch, payload, payload_hash, business_seq, created_at
     ) VALUES ($1, $2, 'cloud_owner', 'cloud-admin', 'user', $3, $4, 1, $5::jsonb, $2, $6, NOW())`,
    [
      params.businessId,
      eventId,
      targetId,
      params.operation,
      JSON.stringify({
        id: targetId,
        localUserId: targetId,
        username: m.username,
        role: m.role_code,
        isActive: m.is_active,
        allowedTabs: Array.isArray(m.allowed_tabs) ? m.allowed_tabs : undefined,
        securityVersion: Number(m.security_version),
        ...params.payload,
      }),
      bseq,
    ],
  )
}

export async function changeOwnPassword(
  pool: Pool,
  principal: { userId: string; businessId: string; sessionId: string; deviceId: string },
  input: { currentPassword?: unknown; newPassword?: unknown },
): Promise<{ ok: true; securityVersion: number }> {
  const currentPassword = String(input.currentPassword || '')
  const newPassword = String(input.newPassword || '')
  if (!currentPassword || newPassword.length < 4 || newPassword.length > 128) {
    throw new AuthError(400, 'InvalidPassword', 'Current password and new password (4-128 chars) are required.')
  }

  const userRes = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = $1 LIMIT 1',
    [principal.userId],
  )
  const row = userRes.rows[0]
  if (!row || !(await verifyPassword(currentPassword, row.password_hash))) {
    throw new AuthError(401, 'InvalidCredentials', 'Current password is incorrect.')
  }

  const nextHash = await hashPassword(newPassword)

  return withPgTransaction(async client => {
    await client.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [nextHash, principal.userId],
    )
    const memRes = await client.query<{ security_version: number }>(
      `UPDATE business_memberships
       SET must_change_password = FALSE,
           temp_password_expires_at = NULL,
           security_version = COALESCE(security_version, credential_version) + 1,
           credential_version = COALESCE(security_version, credential_version) + 1,
           updated_at = NOW()
       WHERE user_id = $1 AND business_id = $2
       RETURNING security_version`,
      [principal.userId, principal.businessId],
    )
    const nextVersion = Number(memRes.rows[0]?.security_version ?? 2)

    await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND id <> $3 AND revoked_at IS NULL',
      [principal.userId, principal.businessId, principal.sessionId],
    )
    await client.query(
      'UPDATE sessions SET credential_version = $1 WHERE id = $2',
      [nextVersion, principal.sessionId],
    )
    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id)
       VALUES ($1, $2, $3, 'Security', 'auth.change_password', $2)`,
      [principal.businessId, principal.userId, principal.deviceId],
    )
    await emitCloudUserSyncEvent(client, {
      businessId: principal.businessId,
      userId: principal.userId,
      operation: 'password_change',
      payload: { securityVersion: nextVersion },
    })
    return { ok: true, securityVersion: nextVersion }
  }, pool)
}

export async function resetStaffTempPassword(
  pool: Pool,
  principal: { userId: string; businessId: string; deviceId: string; role: CloudRole },
  input: { targetUserId?: unknown; expectedSecurityVersion?: unknown },
): Promise<{ ok: true; temporaryPassword: string; expiresAt: string; securityVersion: number }> {
  const targetUserId = String(input.targetUserId || '').trim()
  if (!targetUserId) {
    throw new AuthError(400, 'ValidationError', 'targetUserId is required.')
  }
  const expectedVer = input.expectedSecurityVersion != null ? Number(input.expectedSecurityVersion) : null

  const temporaryPassword = `vtx_${randomBytes(9).toString('base64url')}`
  const tempHash = await hashPassword(temporaryPassword)
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS).toISOString()

  return withPgTransaction(async client => {
    const targetRes = await client.query<{ role_code: CloudRole; security_version: number }>(
      `SELECT role_code, COALESCE(security_version, credential_version) AS security_version
       FROM business_memberships
       WHERE business_id = $1 AND user_id = $2
       FOR UPDATE`,
      [principal.businessId, targetUserId],
    )
    const target = targetRes.rows[0]
    if (!target) {
      throw new AuthError(404, 'StaffNotFound', 'Staff member not found in this business.')
    }
    assertCanManageTargetRole(principal.role, target.role_code)

    if (expectedVer !== null && Number.isFinite(expectedVer) && Number(target.security_version) !== expectedVer) {
      // Do NOT revoke active sessions on failed version conflict (prevents DoS)
      throw new AuthError(409, 'SecurityVersionConflict', 'Staff security version changed concurrently. Refresh and retry.')
    }

    await client.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [tempHash, targetUserId])
    const updRes = await client.query<{ security_version: number }>(
      `UPDATE business_memberships
       SET must_change_password = TRUE,
           temp_password_expires_at = $1,
           security_version = COALESCE(security_version, credential_version) + 1,
           credential_version = COALESCE(security_version, credential_version) + 1,
           updated_at = NOW()
       WHERE business_id = $2 AND user_id = $3
       RETURNING security_version`,
      [expiresAt, principal.businessId, targetUserId],
    )
    const nextVersion = Number(updRes.rows[0]?.security_version ?? Number(target.security_version) + 1)

    await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL',
      [targetUserId, principal.businessId],
    )
    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id)
       VALUES ($1, $2, $3, 'Security', 'staff.reset_temp_password', $4)`,
      [principal.businessId, principal.userId, principal.deviceId, targetUserId],
    )
    await emitCloudUserSyncEvent(client, {
      businessId: principal.businessId,
      userId: targetUserId,
      operation: 'password_reset',
      payload: { securityVersion: nextVersion, mustChangePassword: true },
    })

    return { ok: true, temporaryPassword, expiresAt, securityVersion: nextVersion }
  }, pool)
}

export async function updateStaffMembership(
  pool: Pool,
  principal: { userId: string; businessId: string; deviceId: string; role: CloudRole },
  input: {
    targetUserId?: unknown
    role?: unknown
    isActive?: unknown
    allowedTabs?: unknown
    expectedSecurityVersion?: unknown
  },
): Promise<{ ok: true; securityVersion: number }> {
  const targetUserId = String(input.targetUserId || '').trim()
  if (!targetUserId) {
    throw new AuthError(400, 'ValidationError', 'targetUserId is required.')
  }
  const nextRole = input.role !== undefined ? normalizeCloudRole(input.role) : undefined
  const nextActive = input.isActive !== undefined ? Boolean(input.isActive) : undefined
  const nextTabs = Array.isArray(input.allowedTabs) ? input.allowedTabs.map(String) : undefined
  const expectedVer = input.expectedSecurityVersion != null ? Number(input.expectedSecurityVersion) : null

  return withPgTransaction(async client => {
    const targetRes = await client.query<{ role_code: CloudRole; is_active: boolean; security_version: number }>(
      `SELECT role_code, is_active, COALESCE(security_version, credential_version) AS security_version
       FROM business_memberships
       WHERE business_id = $1 AND user_id = $2
       FOR UPDATE`,
      [principal.businessId, targetUserId],
    )
    const target = targetRes.rows[0]
    if (!target) {
      throw new AuthError(404, 'StaffNotFound', 'Staff member not found in this business.')
    }

    assertCanManageTargetRole(principal.role, target.role_code, nextRole)

    if (target.role_code === 'OWNER' && nextActive === false) {
      const ownersRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM business_memberships
         WHERE business_id = $1 AND role_code = 'OWNER' AND is_active = TRUE`,
        [principal.businessId],
      )
      if (Number(ownersRes.rows[0]?.cnt ?? 0) <= 1) {
        throw new AuthError(403, 'LastOwnerProtected', 'Cannot deactivate the last active Owner.')
      }
    }

    // Deactivation always wins (fail-closed); other changes enforce expectedSecurityVersion
    const isDeactivating = nextActive === false && target.is_active === true
    if (!isDeactivating && expectedVer !== null && Number.isFinite(expectedVer) && Number(target.security_version) !== expectedVer) {
      throw new AuthError(409, 'SecurityVersionConflict', 'Staff security version changed concurrently. Refresh and retry.')
    }

    const updRes = await client.query<{ security_version: number }>(
      `UPDATE business_memberships
       SET role_code = COALESCE($1, role_code),
           is_active = COALESCE($2, is_active),
           allowed_tabs = COALESCE($3::jsonb, allowed_tabs),
           security_version = COALESCE(security_version, credential_version) + 1,
           credential_version = COALESCE(security_version, credential_version) + 1,
           updated_at = NOW()
       WHERE business_id = $4 AND user_id = $5
       RETURNING security_version`,
      [
        nextRole ?? null,
        nextActive ?? null,
        nextTabs ? JSON.stringify(nextTabs) : null,
        principal.businessId,
        targetUserId,
      ],
    )
    const nextVersion = Number(updRes.rows[0]?.security_version ?? Number(target.security_version) + 1)

    await client.query(
      'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL',
      [targetUserId, principal.businessId],
    )
    await client.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1, $2, $3, 'Security', 'staff.update_membership', $4, $5::jsonb)`,
      [principal.businessId, principal.userId, principal.deviceId, targetUserId, JSON.stringify({ role: nextRole, isActive: nextActive })],
    )
    await emitCloudUserSyncEvent(client, {
      businessId: principal.businessId,
      userId: targetUserId,
      operation: 'upsert',
      payload: { securityVersion: nextVersion },
    })

    return { ok: true, securityVersion: nextVersion }
  }, pool)
}

export async function activateShopDevice(
  pool: Pool,
  principal: AuthenticatedPrincipal,
  body: { deviceProof?: unknown; deviceName?: unknown },
  options: {
    autoActivateSecret?: string
    medkitUrl?: string
    fetchImpl?: typeof fetch
  } = {},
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

  const bizRes = await pool.query<{ license_business_id: string | null }>(
    'SELECT license_business_id FROM businesses WHERE id = $1 LIMIT 1',
    [principal.businessId],
  )
  const licenseBusinessId = bizRes.rows[0]?.license_business_id ? String(bizRes.rows[0].license_business_id).trim() : ''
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
    await pool.query(
      `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
       VALUES ($1, $2, $3, 'Security', 'license.auto_activate_rejected', $4, $5::jsonb)`,
      [
        principal.businessId,
        principal.userId,
        principal.deviceId,
        licenseBusinessId,
        JSON.stringify({ code: data?.code || 'ACTIVATION_FAILED', status: response.status }),
      ],
    ).catch(() => {})
    throw new AuthError(
      response.status >= 400 && response.status < 500 ? response.status : 502,
      String(data?.code || 'ActivationFailed'),
      String(data?.message || 'Automatic license activation failed.'),
    )
  }

  await pool.query(
    `INSERT INTO audit_logs (business_id, actor_user_id, device_id, category, action, target_id, metadata)
     VALUES ($1, $2, $3, 'Security', 'license.auto_activate', $4, $5::jsonb)`,
    [
      principal.businessId,
      principal.userId,
      principal.deviceId,
      licenseBusinessId,
      JSON.stringify({ deviceName: payload.deviceName, product: 'retail-pos' }),
    ],
  ).catch(() => {})

  return {
    receipt: String(data.receipt),
    contact: data.contact ?? null,
    businessId: licenseBusinessId,
  }
}
