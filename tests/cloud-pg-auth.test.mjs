import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import {
  authenticateAccessToken,
  AuthError,
  listDevices,
  listUserSessions,
  loginWithEmailPassword,
  logoutAllSessions,
  logoutSession,
  refreshSession,
  registerBusinessOwner,
  requestPasswordReset,
  resetPasswordWithToken,
  revokeDevice,
} from '../cloud-pg-dist/cloud-pg/auth/service.mjs'
import { consumeRateLimit } from '../cloud-pg-dist/cloud-pg/auth/rate-limit.mjs'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'

process.env.NODE_ENV = 'test'

function createInMemoryAuthPool() {
  const state = {
    businesses: [],
    counters: [],
    users: [],
    memberships: [],
    devices: [],
    sessions: [],
    resetTokens: [],
    rateLimits: new Map(),
    auditLogs: [],
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'reports.read', 'reports.profit', 'settings.manage', 'devices.manage']],
      ['MANAGER', ['dashboard.read', 'pos.sell', 'sales.read', 'reports.read']],
      ['CASHIER', ['pos.sell', 'sales.read']],
      ['STAFF', []],
    ]),
  }

  const execQuery = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') {
      return { rows: [], rowCount: 0 }
    }

    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      const [key, nextResetIso, nowIso] = params
      const nowMs = new Date(nowIso).getTime()
      const existing = state.rateLimits.get(key)
      let row
      if (!existing || new Date(existing.reset_at).getTime() <= nowMs) {
        row = { rate_key: key, attempt_count: 1, reset_at: new Date(nextResetIso) }
      } else {
        row = { rate_key: key, attempt_count: existing.attempt_count + 1, reset_at: existing.reset_at }
      }
      state.rateLimits.set(key, row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('DELETE FROM auth_rate_limits')) {
      state.rateLimits.delete(params[0])
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('SELECT 1 FROM users WHERE email = $1')) {
      const found = state.users.some(u => u.email === params[0])
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 }
    }

    if (q.startsWith('INSERT INTO businesses')) {
      const [shop_uuid, name, city, phone] = params
      const row = { id: randomUUID(), shop_uuid, name, city, phone, currency: 'PKR', timezone: 'Asia/Karachi', is_active: true, created_at: new Date() }
      state.businesses.push(row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO counters')) {
      state.counters.push({ business_id: params[0], id: 'counter-1', counter_number: 1, name: 'Main Counter', status: 'active' })
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO users')) {
      const [email, full_name, password_hash] = params
      const row = { id: randomUUID(), email, full_name, password_hash, is_active: true, email_verified: false, failed_login_attempts: 0, locked_until: null, created_at: new Date() }
      state.users.push(row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO business_memberships')) {
      const [business_id, user_id] = params
      const row = { id: randomUUID(), business_id, user_id, role_code: 'OWNER', custom_permissions: [], is_active: true, credential_version: 1, created_at: new Date() }
      state.memberships.push(row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO devices')) {
      const [business_id, user_id, device_type, device_name, platform, app_version] = params
      const row = { id: randomUUID(), business_id, user_id, device_type, device_name, platform, app_version, is_revoked: false, last_seen_at: new Date(), created_at: new Date() }
      state.devices.push(row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('SELECT id, is_revoked FROM devices')) {
      const [id, user_id, business_id] = params
      const d = state.devices.find(x => x.id === id && x.user_id === user_id && x.business_id === business_id)
      return { rows: d ? [d] : [], rowCount: d ? 1 : 0 }
    }

    if (q.startsWith('UPDATE devices SET last_seen_at = NOW(), device_name')) {
      const d = state.devices.find(x => x.id === params[2])
      if (d) { d.device_name = params[0]; d.app_version = params[1]; d.last_seen_at = new Date() }
      return { rows: [], rowCount: d ? 1 : 0 }
    }

    if (q.startsWith('UPDATE devices SET last_seen_at = NOW() WHERE id = $1')) {
      const d = state.devices.find(x => x.id === params[0])
      if (d) d.last_seen_at = new Date()
      return { rows: [], rowCount: d ? 1 : 0 }
    }

    if (q.startsWith('INSERT INTO sessions')) {
      const [user_id, business_id, device_id, refresh_token_hash, token_family_id, credential_version, ip_address, user_agent, expires_at] = params
      const row = {
        id: randomUUID(),
        user_id,
        business_id,
        device_id,
        refresh_token_hash,
        token_family_id,
        credential_version,
        ip_address,
        user_agent,
        expires_at: new Date(expires_at),
        revoked_at: null,
        replaced_by_session_id: null,
        created_at: new Date(),
        last_refreshed_at: null,
      }
      state.sessions.push(row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('SELECT permission_code FROM role_permissions')) {
      const perms = state.rolePermissions.get(params[0]) ?? []
      return { rows: perms.map(p => ({ permission_code: p })), rowCount: perms.length }
    }

    if (q.startsWith('INSERT INTO audit_logs')) {
      state.auditLogs.push({ business_id: params[0], actor_user_id: params[1], device_id: params[2], category: params[3], action: params[4], target_id: params[5], metadata: params[6] })
      return { rows: [], rowCount: 1 }
    }

    if (q.includes('FROM users u LEFT JOIN business_memberships m')) {
      const u = state.users.find(x => x.email === params[0])
      if (!u) return { rows: [], rowCount: 0 }
      const m = state.memberships.find(x => x.user_id === u.id && x.is_active)
      const b = m ? state.businesses.find(x => x.id === m.business_id) : null
      return {
        rows: [{
          user_id: u.id, email: u.email, full_name: u.full_name, password_hash: u.password_hash,
          user_active: u.is_active, failed_login_attempts: u.failed_login_attempts, locked_until: u.locked_until,
          business_id: b?.id ?? null, shop_uuid: b?.shop_uuid ?? null, business_name: b?.name ?? null,
          business_city: b?.city ?? '', business_currency: b?.currency ?? 'PKR', business_timezone: b?.timezone ?? 'Asia/Karachi',
          business_active: b?.is_active ?? false, role_code: m?.role_code ?? null,
          custom_permissions: m?.custom_permissions ?? [], membership_active: m?.is_active ?? false,
          credential_version: m?.credential_version ?? 1,
        }],
        rowCount: 1,
      }
    }

    if (q.startsWith('UPDATE users SET failed_login_attempts = $1')) {
      const u = state.users.find(x => x.id === params[2])
      if (u) { u.failed_login_attempts = params[0]; u.locked_until = params[1] ? new Date(params[1]) : null }
      return { rows: [], rowCount: u ? 1 : 0 }
    }

    if (q.startsWith('UPDATE users SET failed_login_attempts = 0')) {
      const u = state.users.find(x => x.id === params[0])
      if (u) { u.failed_login_attempts = 0; u.locked_until = null }
      return { rows: [], rowCount: u ? 1 : 0 }
    }

    if (q.includes('WHERE s.refresh_token_hash = $1')) {
      const s = state.sessions.find(x => x.refresh_token_hash === params[0])
      if (!s) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === s.user_id)
      const b = state.businesses.find(x => x.id === s.business_id)
      const d = state.devices.find(x => x.id === s.device_id)
      const m = state.memberships.find(x => x.user_id === s.user_id && x.business_id === s.business_id)
      return {
        rows: [{
          ...s,
          email: u.email, full_name: u.full_name, user_active: u.is_active,
          shop_uuid: b.shop_uuid, business_name: b.name, business_city: b.city, business_currency: b.currency, business_timezone: b.timezone, business_active: b.is_active,
          device_type: d.device_type, device_name: d.device_name, device_revoked: d.is_revoked,
          role_code: m.role_code, custom_permissions: m.custom_permissions, membership_active: m.is_active, current_cv: m.credential_version,
        }],
        rowCount: 1,
      }
    }

    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE token_family_id = $1')) {
      let count = 0
      for (const s of state.sessions) {
        if (s.token_family_id === params[0] && !s.revoked_at) { s.revoked_at = new Date(); count++ }
      }
      return { rows: [], rowCount: count }
    }

    if (q.startsWith('UPDATE sessions SET revoked_at = NOW(), replaced_by_session_id = $1')) {
      const s = state.sessions.find(x => x.id === params[1])
      if (s) { s.revoked_at = new Date(); s.replaced_by_session_id = params[0]; s.last_refreshed_at = new Date() }
      return { rows: [], rowCount: s ? 1 : 0 }
    }

    if (q.includes('WHERE s.id = $1 AND s.user_id = $2 AND s.business_id = $3')) {
      const s = state.sessions.find(x => x.id === params[0] && x.user_id === params[1] && x.business_id === params[2])
      if (!s) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === s.user_id)
      const b = state.businesses.find(x => x.id === s.business_id)
      const d = state.devices.find(x => x.id === s.device_id)
      const m = state.memberships.find(x => x.user_id === s.user_id && x.business_id === s.business_id)
      return {
        rows: [{
          user_id: u.id, email: u.email, full_name: u.full_name, user_active: u.is_active,
          business_id: b.id, shop_uuid: b.shop_uuid, business_name: b.name, business_active: b.is_active,
          session_id: s.id, session_revoked: s.revoked_at, session_expires: s.expires_at,
          device_id: d.id, device_revoked: d.is_revoked,
          role_code: m.role_code, custom_permissions: m.custom_permissions, membership_active: m.is_active, credential_version: m.credential_version,
        }],
        rowCount: 1,
      }
    }

    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND business_id = $3')) {
      const s = state.sessions.find(x => x.id === params[0] && x.user_id === params[1] && x.business_id === params[2] && !x.revoked_at)
      if (s) s.revoked_at = new Date()
      return { rows: [], rowCount: s ? 1 : 0 }
    }

    if (q.startsWith('UPDATE business_memberships SET credential_version = credential_version + 1, updated_at = NOW() WHERE user_id = $1 AND business_id = $2')) {
      for (const m of state.memberships) {
        if (m.user_id === params[0] && m.business_id === params[1]) m.credential_version += 1
      }
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2')) {
      let count = 0
      for (const s of state.sessions) {
        if (s.user_id === params[0] && s.business_id === params[1] && !s.revoked_at) { s.revoked_at = new Date(); count++ }
      }
      return { rows: [], rowCount: count }
    }

    if (q.includes('FROM sessions s JOIN devices d ON d.id = s.device_id WHERE s.user_id = $1')) {
      const rows = state.sessions
        .filter(s => s.user_id === params[0] && s.business_id === params[1] && !s.revoked_at && s.expires_at.getTime() > Date.now())
        .map(s => {
          const d = state.devices.find(x => x.id === s.device_id)
          return { ...s, device_type: d.device_type, device_name: d.device_name, platform: d.platform, device_revoked: d.is_revoked }
        })
      return { rows, rowCount: rows.length }
    }

    if (q.includes('FROM devices d JOIN users u ON u.id = d.user_id WHERE d.business_id = $1')) {
      const rows = state.devices
        .filter(d => d.business_id === params[0] && (params.length === 1 || d.user_id === params[1]))
        .map(d => {
          const u = state.users.find(x => x.id === d.user_id)
          return { ...d, email: u.email, full_name: u.full_name }
        })
      return { rows, rowCount: rows.length }
    }

    if (q.startsWith('UPDATE devices SET is_revoked = TRUE')) {
      const d = state.devices.find(x => x.id === params[0] && x.business_id === params[1] && (params.length === 2 || x.user_id === params[2]))
      if (!d) return { rows: [], rowCount: 0 }
      d.is_revoked = true
      return { rows: [{ id: d.id }], rowCount: 1 }
    }

    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE device_id = $1')) {
      let count = 0
      for (const s of state.sessions) {
        if (s.device_id === params[0] && s.business_id === params[1] && !s.revoked_at) { s.revoked_at = new Date(); count++ }
      }
      return { rows: [], rowCount: count }
    }

    if (q.startsWith('SELECT id, is_active FROM users WHERE email = $1')) {
      const u = state.users.find(x => x.email === params[0])
      return { rows: u ? [{ id: u.id, is_active: u.is_active }] : [], rowCount: u ? 1 : 0 }
    }

    if (q.startsWith('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1')) {
      for (const t of state.resetTokens) { if (t.user_id === params[0] && !t.used_at) t.used_at = new Date() }
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('INSERT INTO password_reset_tokens')) {
      const row = { id: randomUUID(), user_id: params[0], token_hash: params[1], expires_at: new Date(params[2]), used_at: null }
      state.resetTokens.push(row)
      return { rows: [row], rowCount: 1 }
    }

    if (q.startsWith('SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = $1')) {
      const t = state.resetTokens.find(x => x.token_hash === params[0])
      return { rows: t ? [t] : [], rowCount: t ? 1 : 0 }
    }

    if (q.startsWith('UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1')) {
      const t = state.resetTokens.find(x => x.id === params[0])
      if (t) t.used_at = new Date()
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('UPDATE users SET password_hash = $1')) {
      const u = state.users.find(x => x.id === params[1])
      if (u) { u.password_hash = params[0]; u.failed_login_attempts = 0; u.locked_until = null }
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('UPDATE business_memberships SET credential_version = credential_version + 1, updated_at = NOW() WHERE user_id = $1')) {
      for (const m of state.memberships) { if (m.user_id === params[0]) m.credential_version += 1 }
      return { rows: [], rowCount: 1 }
    }

    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL')) {
      for (const s of state.sessions) { if (s.user_id === params[0] && !s.revoked_at) s.revoked_at = new Date() }
      return { rows: [], rowCount: 1 }
    }

    throw new Error(`Unhandled mock SQL: ${q}`)
  }

  const pool = {
    state,
    query: execQuery,
    async connect() {
      return { query: execQuery, release() {} }
    },
  }
  return pool
}

test('registration creates isolated tenant, owner membership, JWT, and blocks duplicate emails', async () => {
  const pool = createInMemoryAuthPool()
  const reg = await registerBusinessOwner(pool, {
    businessName: 'Al-Noor Super Mart',
    fullName: 'Tariq Mahmood',
    email: 'Tariq@NoorMart.pk',
    password: 'StrongPassword#2026',
    city: 'Karachi',
    deviceType: 'web_browser',
    deviceName: 'Office Chrome',
  })
  assert.equal(reg.user.email, 'tariq@noormart.pk')
  assert.equal(reg.membership.role, 'OWNER')
  assert.ok(reg.accessToken.split('.').length === 3)
  assert.ok(reg.refreshToken.startsWith('vtx_rt_'))

  await assert.rejects(
    registerBusinessOwner(pool, {
      businessName: 'Duplicate Mart',
      fullName: 'Other',
      email: 'tariq@noormart.pk',
      password: 'StrongPassword#2026',
    }),
    err => err instanceof AuthError && err.statusCode === 409,
  )
})

test('login, invalid credentials, token rotation, and refresh-token reuse family revocation', async () => {
  const pool = createInMemoryAuthPool()
  await registerBusinessOwner(pool, {
    businessName: 'Lahore Mart',
    fullName: 'Ali Owner',
    email: 'ali@lahoremart.pk',
    password: 'OwnerPass#2026',
  })

  await assert.rejects(
    loginWithEmailPassword(pool, { email: 'ali@lahoremart.pk', password: 'WrongPassword' }),
    err => err instanceof AuthError && err.statusCode === 401,
  )

  const loginRes = await loginWithEmailPassword(pool, {
    email: 'ali@lahoremart.pk',
    password: 'OwnerPass#2026',
    deviceType: 'android_app',
    deviceName: 'Pixel 8 Owner',
  })

  // Rotate refresh token once
  const rotated = await refreshSession(pool, loginRes.refreshToken)
  assert.notEqual(rotated.refreshToken, loginRes.refreshToken)
  assert.notEqual(rotated.sessionId, loginRes.sessionId)

  // Replay old refresh token -> triggers reuse detection & revokes entire family
  await assert.rejects(
    refreshSession(pool, loginRes.refreshToken),
    err => err instanceof AuthError && err.code === 'RefreshTokenReused',
  )

  // Newer token in the same family is now also revoked!
  await assert.rejects(
    refreshSession(pool, rotated.refreshToken),
    err => err instanceof AuthError && err.code === 'RefreshTokenReused',
  )
})

test('logout, logout-all, device revocation, and single-use password reset', async () => {
  const pool = createInMemoryAuthPool()
  const s1 = await registerBusinessOwner(pool, {
    businessName: 'City Mart',
    fullName: 'Owner One',
    email: 'owner@citymart.pk',
    password: 'InitialPass#2026',
  })
  const s2 = await loginWithEmailPassword(pool, {
    email: 'owner@citymart.pk',
    password: 'InitialPass#2026',
    deviceType: 'android_app',
    deviceName: 'Owner Phone',
  })

  const principal1 = await authenticateAccessToken(pool, s1.accessToken)
  const sessions = await listUserSessions(pool, principal1)
  assert.equal(sessions.length, 2)

  // Logout session 1 only -> session 2 stays valid
  await logoutSession(pool, principal1)
  await assert.rejects(authenticateAccessToken(pool, s1.accessToken), /revoked|expired/i)
  const principal2 = await authenticateAccessToken(pool, s2.accessToken)
  assert.equal(principal2.userId, s2.user.id)

  // Revoke device 2 -> session 2 immediately rejected
  const devices = await listDevices(pool, principal2)
  assert.equal(devices.length, 2)
  await revokeDevice(pool, principal2, s2.device.id)
  await assert.rejects(authenticateAccessToken(pool, s2.accessToken), /revoked/i)

  // Login again, then logout-all
  const s3 = await loginWithEmailPassword(pool, { email: 'owner@citymart.pk', password: 'InitialPass#2026' })
  const principal3 = await authenticateAccessToken(pool, s3.accessToken)
  await logoutAllSessions(pool, principal3)
  await assert.rejects(authenticateAccessToken(pool, s3.accessToken), /revoked|expired/i)

  // Forgot & reset password (single-use)
  const forgot = await requestPasswordReset(pool, 'owner@citymart.pk', '127.0.0.1', { returnTokenForTest: true })
  assert.ok(forgot.debugResetToken)
  await resetPasswordWithToken(pool, forgot.debugResetToken, 'NewStrongPass#2026')
  // Replay same reset token -> rejected
  await assert.rejects(resetPasswordWithToken(pool, forgot.debugResetToken, 'AnotherPass#2026'), /invalid or has expired/i)
  // Old password fails, new password succeeds
  await assert.rejects(loginWithEmailPassword(pool, { email: 'owner@citymart.pk', password: 'InitialPass#2026' }), /Invalid/)
  const s4 = await loginWithEmailPassword(pool, { email: 'owner@citymart.pk', password: 'NewStrongPass#2026' })
  assert.equal(s4.user.email, 'owner@citymart.pk')
})

test('server-side RBAC, cross-tenant isolation, DB rate limiting, and CSRF protection', async () => {
  const pool = createInMemoryAuthPool()
  const bizA = await registerBusinessOwner(pool, {
    businessName: 'Shop A',
    fullName: 'Owner A',
    email: 'ownera@shopa.pk',
    password: 'PasswordA#2026',
  })
  const bizB = await registerBusinessOwner(pool, {
    businessName: 'Shop B',
    fullName: 'Owner B',
    email: 'ownerb@shopb.pk',
    password: 'PasswordB#2026',
  })

  // Cross-tenant isolation: Owner A cannot access Business B
  await assert.rejects(
    authenticateAccessToken(pool, bizA.accessToken, 'dashboard.read', bizB.business.id),
    err => err instanceof AuthError && err.statusCode === 403 && err.code === 'CrossTenantForbidden',
  )

  // RBAC: Downgrade Owner A's membership to CASHIER -> forbidden on settings.manage
  pool.state.memberships[0].role_code = 'CASHIER'
  await assert.rejects(
    authenticateAccessToken(pool, bizA.accessToken, 'settings.manage'),
    err => err instanceof AuthError && err.statusCode === 403 && err.code === 'Forbidden',
  )
  // Allowed on pos.sell
  const cashierPrincipal = await authenticateAccessToken(pool, bizA.accessToken, 'pos.sell')
  assert.equal(cashierPrincipal.role, 'CASHIER')

  // DB-backed rate limit
  for (let i = 0; i < 3; i++) {
    const r = await consumeRateLimit(pool, 'test:rate:key', 3, 60_000)
    assert.equal(r.allowed, true)
  }
  const blocked = await consumeRateLimit(pool, 'test:rate:key', 3, 60_000)
  assert.equal(blocked.allowed, false)

  // CSRF protection on cookie-authenticated HTTP call
  const makeRes = () => {
    const headers = new Map()
    const res = new EventEmitter()
    res.statusCode = 200
    res.body = ''
    res.setHeader = (k, v) => headers.set(k.toLowerCase(), v)
    res.end = chunk => { if (chunk) res.body += String(chunk) }
    return res
  }
  const csrfFailRes = makeRes()
  await handleAuthAction(
    {
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: `vertexia_access=${encodeURIComponent(bizB.accessToken)}; vertexia_csrf=abc123` },
      body: {},
    },
    csrfFailRes,
    pool,
  )
  assert.equal(csrfFailRes.statusCode, 403)
  assert.match(csrfFailRes.body, /CsrfInvalid/)
})
