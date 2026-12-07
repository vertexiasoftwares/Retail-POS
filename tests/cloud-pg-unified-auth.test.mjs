import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { hashPassword } from '../cloud-pg-dist/cloud-pg/auth/crypto.mjs'
import { authenticateAccessToken } from '../cloud-pg-dist/cloud-pg/auth/service.mjs'
import {
  changeOwnPassword,
  loginWithShopUsername,
  resetStaffTempPassword,
  updateStaffMembership,
} from '../cloud-pg-dist/cloud-pg/auth/unified.mjs'
import { provisionStaffUsers } from '../cloud-pg-dist/cloud-pg/sync/service.mjs'
import { requireCloudAuth } from '../cloud-pg-dist/api/v1/_lib/auth-middleware.js'
import { handleAuthAction } from '../cloud-pg-dist/api/v1/auth/[action].js'

process.env.NODE_ENV = 'test'

function createUnifiedAuthMockPool() {
  const state = {
    businesses: [
      { id: 'biz-1', shop_uuid: '87cd630f-ee8a-4068-b18c-0524ce3b0e11', shop_code: 'ALI01', name: 'Ali Mart', city: 'Lahore', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true },
      { id: 'biz-2', shop_uuid: '22222222-2222-4222-8222-222222222222', shop_code: 'OTHER02', name: 'Other Mart', city: 'Karachi', currency: 'PKR', timezone: 'Asia/Karachi', is_active: true },
    ],
    users: [],
    memberships: [],
    devices: [],
    sessions: [],
    rateLimits: new Map(),
    auditLogs: [],
    rolePermissions: new Map([
      ['OWNER', ['dashboard.read', 'pos.sell', 'sales.read', 'users.manage', 'settings.manage', 'products.manage']],
      ['MANAGER', ['dashboard.read', 'pos.sell', 'sales.read', 'users.manage', 'products.manage']],
      ['CASHIER', ['pos.sell', 'customers.read', 'sales.read']],
      ['INVENTORY', ['products.read', 'products.manage', 'stock.adjust', 'purchases.receive']],
    ]),
  }

  const runQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim()

    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 }
    if (q.startsWith('INSERT INTO auth_rate_limits')) {
      const [key, nextResetIso, nowIso] = params
      const existing = state.rateLimits.get(key)
      const row = !existing || new Date(existing.reset_at).getTime() <= new Date(nowIso).getTime()
        ? { rate_key: key, attempt_count: 1, reset_at: new Date(nextResetIso) }
        : { rate_key: key, attempt_count: existing.attempt_count + 1, reset_at: existing.reset_at }
      state.rateLimits.set(key, row)
      return { rows: [row], rowCount: 1 }
    }
    if (q.startsWith('DELETE FROM auth_rate_limits')) {
      state.rateLimits.delete(params[0])
      return { rows: [], rowCount: 1 }
    }
    if (q.includes('FROM businesses b JOIN business_memberships m ON m.business_id = b.id JOIN users u ON u.id = m.user_id')) {
      const [shopKey, uname] = params
      const biz = state.businesses.find(b => b.shop_uuid === shopKey || (b.shop_code && b.shop_code.toUpperCase() === shopKey))
      if (!biz) return { rows: [], rowCount: 0 }
      const m = state.memberships.find(x => x.business_id === biz.id && x.username.toLowerCase() === uname)
      if (!m) return { rows: [], rowCount: 0 }
      const u = state.users.find(x => x.id === m.user_id)
      if (!u) return { rows: [], rowCount: 0 }
      return {
        rows: [{
          user_id: u.id,
          email: u.email,
          full_name: u.full_name,
          password_hash: u.password_hash,
          user_active: u.is_active,
          business_id: biz.id,
          shop_uuid: biz.shop_uuid,
          shop_code: biz.shop_code,
          business_name: biz.name,
          business_city: biz.city,
          business_currency: biz.currency,
          business_timezone: biz.timezone,
          business_active: biz.is_active,
          role_code: m.role_code,
          custom_permissions: m.custom_permissions,
          allowed_tabs: m.allowed_tabs,
          membership_active: m.is_active,
          credential_version: m.credential_version,
          security_version: m.security_version,
          must_change_password: m.must_change_password,
          temp_password_expires_at: m.temp_password_expires_at,
          failed_login_attempts: m.failed_login_attempts,
          locked_until: m.locked_until,
        }],
        rowCount: 1,
      }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = $1, locked_until = $2, updated_at = NOW()')) {
      const m = state.memberships.find(x => x.business_id === params[2] && x.user_id === params[3])
      if (m) { m.failed_login_attempts = params[0]; m.locked_until = params[1] }
      return { rows: [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE business_memberships SET failed_login_attempts = 0')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      if (m) { m.failed_login_attempts = 0; m.locked_until = null }
      return { rows: [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO devices')) {
      const row = { id: randomUUID(), business_id: params[0], user_id: params[1], device_type: params[2], device_name: params[3], is_revoked: false }
      state.devices.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sessions')) {
      const row = { id: randomUUID(), user_id: params[0], business_id: params[1], device_id: params[2], refresh_token_hash: params[3], credential_version: params[5], expires_at: new Date(params[8]), revoked_at: null }
      state.sessions.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('SELECT permission_code FROM role_permissions')) {
      const perms = state.rolePermissions.get(params[0]) ?? []
      return { rows: perms.map(p => ({ permission_code: p })), rowCount: perms.length }
    }
    if (q.startsWith('INSERT INTO audit_logs')) {
      state.auditLogs.push({ business_id: params[0], action: q })
      return { rows: [], rowCount: 1 }
    }
    if (q.includes('FROM sessions s JOIN users u ON u.id = s.user_id')) {
      const [sid, uid, bid] = params
      const s = state.sessions.find(x => x.id === sid && x.user_id === uid && x.business_id === bid)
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
          role_code: m.role_code, custom_permissions: m.custom_permissions,
          membership_active: m.is_active, credential_version: m.credential_version,
          must_change_password: m.must_change_password,
        }],
        rowCount: 1,
      }
    }
    if (q.startsWith('SELECT password_hash FROM users WHERE id =')) {
      const u = state.users.find(x => x.id === params[0])
      return { rows: u ? [{ password_hash: u.password_hash }] : [], rowCount: u ? 1 : 0 }
    }
    if (q.startsWith('UPDATE users SET password_hash = $1')) {
      const u = state.users.find(x => x.id === params[1])
      if (u) u.password_hash = params[0]
      return { rows: [], rowCount: u ? 1 : 0 }
    }
    if (q.startsWith('UPDATE business_memberships SET must_change_password = FALSE')) {
      const m = state.memberships.find(x => x.user_id === params[0] && x.business_id === params[1])
      if (m) {
        m.must_change_password = false
        m.temp_password_expires_at = null
        m.security_version += 1
        m.credential_version = m.security_version
      }
      return { rows: m ? [{ security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE business_memberships SET must_change_password = TRUE')) {
      const m = state.memberships.find(x => x.business_id === params[1] && x.user_id === params[2])
      if (m) {
        m.must_change_password = true
        m.temp_password_expires_at = new Date(params[0])
        m.security_version += 1
        m.credential_version = m.security_version
      }
      return { rows: m ? [{ security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND id <> $3')) {
      for (const s of state.sessions) {
        if (s.user_id === params[0] && s.business_id === params[1] && s.id !== params[2] && !s.revoked_at) s.revoked_at = new Date()
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND business_id = $2 AND revoked_at IS NULL')) {
      for (const s of state.sessions) {
        if (s.user_id === params[0] && s.business_id === params[1] && !s.revoked_at) s.revoked_at = new Date()
      }
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE sessions SET credential_version = $1 WHERE id = $2')) {
      const s = state.sessions.find(x => x.id === params[1])
      if (s) s.credential_version = params[0]
      return { rows: [], rowCount: s ? 1 : 0 }
    }
    if (q.startsWith('SELECT role_code, COALESCE(security_version, credential_version) AS security_version FROM business_memberships')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [{ role_code: m.role_code, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('SELECT role_code, is_active, COALESCE(security_version, credential_version) AS security_version FROM business_memberships')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [{ role_code: m.role_code, is_active: m.is_active, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('SELECT COUNT(*)::text AS cnt FROM business_memberships')) {
      const cnt = state.memberships.filter(x => x.business_id === params[0] && x.role_code === 'OWNER' && x.is_active).length
      return { rows: [{ cnt: String(cnt) }], rowCount: 1 }
    }
    if (q.startsWith('UPDATE business_memberships SET role_code = COALESCE')) {
      const m = state.memberships.find(x => x.business_id === params[3] && x.user_id === params[4])
      if (m) {
        if (params[0] != null) m.role_code = params[0]
        if (params[1] != null) m.is_active = params[1]
        if (params[2] != null) m.allowed_tabs = JSON.parse(params[2])
        m.security_version += 1
        m.credential_version = m.security_version
      }
      return { rows: m ? [{ security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('SELECT user_id, role_code, is_active, COALESCE(security_version, credential_version) AS security_version FROM business_memberships')) {
      const m = state.memberships.find(x => x.business_id === params[0] && (x.local_user_id === params[1] || x.username.toLowerCase() === params[2]))
      return { rows: m ? [{ user_id: m.user_id, role_code: m.role_code, is_active: m.is_active, security_version: m.security_version }] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO users (email, full_name, password_hash')) {
      const row = { id: randomUUID(), email: null, full_name: params[0], password_hash: params[1], is_active: params[2] }
      state.users.push(row)
      return { rows: [{ id: row.id }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO business_memberships (')) {
      const row = {
        id: randomUUID(), business_id: params[0], user_id: params[1], role_code: params[2],
        local_user_id: params[3], username: params[4], allowed_tabs: params[5] ? JSON.parse(params[5]) : null,
        is_active: params[6], must_change_password: params[7],
        security_version: 1, credential_version: 1, custom_permissions: [], temp_password_expires_at: null,
        failed_login_attempts: 0, locked_until: null,
      }
      state.memberships.push(row)
      return { rows: [], rowCount: 1 }
    }
    if (q.startsWith('UPDATE users SET full_name = $1')) {
      const u = state.users.find(x => x.id === params[3])
      if (u) {
        u.full_name = params[0]
        u.is_active = params[1]
        if (params[2]) u.password_hash = params[2]
      }
      return { rows: [], rowCount: u ? 1 : 0 }
    }
    if (q.startsWith('UPDATE business_memberships SET local_user_id = $1')) {
      const m = state.memberships.find(x => x.business_id === params[7] && x.user_id === params[8])
      if (m) {
        m.local_user_id = params[0]; m.username = params[1]; m.role_code = params[2]; m.is_active = params[3]
        if (params[4]) m.allowed_tabs = JSON.parse(params[4])
        if (params[5] != null) m.must_change_password = params[5]
        m.security_version += params[6]; m.credential_version = m.security_version
      }
      return { rows: [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('SELECT local_user_id, username, role_code, is_active, allowed_tabs')) {
      const m = state.memberships.find(x => x.business_id === params[0] && x.user_id === params[1])
      return { rows: m ? [m] : [], rowCount: m ? 1 : 0 }
    }
    if (q.startsWith('INSERT INTO business_sync_counters')) {
      return { rows: [{ last_seq: 1 }], rowCount: 1 }
    }
    if (q.startsWith('INSERT INTO sync_events')) {
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`Unhandled SQL in unified auth mock: ${q}`)
  }

  return {
    state,
    query: runQuery,
    async connect() { return { query: runQuery, release() {} } },
  }
}

test('Unified auth: username login, cross-shop isolation, temp password expiry, MustChangePassword, hierarchy, and node provisioning', async () => {
  const pool = createUnifiedAuthMockPool()
  const ownerPassHash = await hashPassword('OwnerPass#2026')
  const mgrPassHash = await hashPassword('MgrPass#2026')
  const cashPassHash = await hashPassword('CashPass#2026')
  const invPassHash = await hashPassword('InvPass#2026')

  pool.state.users.push(
    { id: 'u-owner', email: null, full_name: 'Shop Owner', password_hash: ownerPassHash, is_active: true },
    { id: 'u-mgr', email: null, full_name: 'Shop Manager', password_hash: mgrPassHash, is_active: true },
    { id: 'u-cash', email: null, full_name: 'Cashier 1', password_hash: cashPassHash, is_active: true },
    { id: 'u-inv', email: null, full_name: 'Inventory 1', password_hash: invPassHash, is_active: true },
  )
  pool.state.memberships.push(
    { id: 'm-1', business_id: 'biz-1', user_id: 'u-owner', role_code: 'OWNER', local_user_id: 'loc-owner', username: 'owner.ali', allowed_tabs: null, is_active: true, must_change_password: false, temp_password_expires_at: null, security_version: 1, credential_version: 1, custom_permissions: [], failed_login_attempts: 0, locked_until: null },
    { id: 'm-2', business_id: 'biz-1', user_id: 'u-mgr', role_code: 'MANAGER', local_user_id: 'loc-mgr', username: 'mgr.sana', allowed_tabs: ['Dashboard', 'POS', 'Reports'], is_active: true, must_change_password: false, temp_password_expires_at: null, security_version: 1, credential_version: 1, custom_permissions: [], failed_login_attempts: 0, locked_until: null },
  )

  // 1. Provisioning CASHIER & INVENTORY succeeds; OWNER and unauthorized MANAGER rejected
  await assert.rejects(
    () => provisionStaffUsers(pool, { businessId: 'biz-1', nodeId: 'node-1' }, [
      { localUserId: 'loc-evil', username: 'evil.owner', fullName: 'Evil', role: 'OWNER', isActive: true, passwordHash: cashPassHash },
    ]),
    /OwnerElevationForbidden|cannot provision/i,
  )
  await assert.rejects(
    () => provisionStaffUsers(pool, { businessId: 'biz-1', nodeId: 'node-1' }, [
      { localUserId: 'loc-mgr-new', username: 'new.mgr', fullName: 'New Mgr', role: 'MANAGER', isActive: true, passwordHash: mgrPassHash },
    ]),
    /ManagerElevationForbidden|cannot create MANAGER/i,
  )

  // Reset users/memberships for clean provisioning test of CASHIER + INVENTORY
  pool.state.users.splice(2, 2)
  const prov = await provisionStaffUsers(pool, { businessId: 'biz-1', nodeId: 'node-1' }, [
    { localUserId: 'loc-cash', username: 'cashier1', fullName: 'Cashier 1', role: 'CASHIER', isActive: true, allowedTabs: ['POS', 'Customers'], passwordHash: cashPassHash },
    { localUserId: 'loc-inv', username: 'inv1', fullName: 'Inventory 1', role: 'INVENTORY', isActive: true, allowedTabs: ['Products', 'Inventory'], passwordHash: invPassHash },
  ])
  assert.equal(prov.provisionedCount, 2)
  assert.equal(prov.conflicts.length, 0)

  // 2. Unified login via shopUuid and shopCode + allowedTabs parity
  const cashLogin = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'cashier1', password: 'CashPass#2026' })
  assert.equal(cashLogin.membership.role, 'CASHIER')
  assert.deepEqual(cashLogin.membership.allowedTabs, ['POS', 'Customers'])

  const invLogin = await loginWithShopUsername(pool, { shopUuid: '87cd630f-ee8a-4068-b18c-0524ce3b0e11', username: 'inv1', password: 'InvPass#2026' })
  assert.equal(invLogin.membership.role, 'INVENTORY')
  assert.ok(invLogin.membership.permissions.includes('stock.adjust'))

  // 3. Wrong password and cross-shop login isolation
  await assert.rejects(() => loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'cashier1', password: 'WrongPassword' }), /InvalidCredentials|Invalid shop/i)
  await assert.rejects(() => loginWithShopUsername(pool, { shopCode: 'OTHER02', username: 'cashier1', password: 'CashPass#2026' }), /InvalidCredentials|Invalid shop/i)

  // 4. Role hierarchy: Manager cannot reset Owner; Owner can reset Cashier
  const ownerLogin = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'owner.ali', password: 'OwnerPass#2026' })
  const mgrLogin = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'mgr.sana', password: 'MgrPass#2026' })
  const cashMember = pool.state.memberships.find(m => m.username === 'cashier1')

  await assert.rejects(
    () => resetStaffTempPassword(pool, { userId: mgrLogin.user.id, businessId: 'biz-1', deviceId: mgrLogin.device.id, role: 'MANAGER' }, { targetUserId: ownerLogin.user.id }),
    /InsufficientRoleHierarchy|Managers cannot/i,
  )

  // 5. Failed security version conflict does NOT revoke existing Cashier session
  await assert.rejects(
    () => resetStaffTempPassword(pool, { userId: ownerLogin.user.id, businessId: 'biz-1', deviceId: ownerLogin.device.id, role: 'OWNER' }, { targetUserId: cashMember.user_id, expectedSecurityVersion: 999 }),
    /SecurityVersionConflict/i,
  )
  const stillValid = await authenticateAccessToken(pool, cashLogin.accessToken, 'pos.sell')
  assert.equal(stillValid.userId, cashMember.user_id)

  // 6. Successful temp password reset revokes prior session, forces password change, and enforces expiry
  const resetRes = await resetStaffTempPassword(pool, { userId: ownerLogin.user.id, businessId: 'biz-1', deviceId: ownerLogin.device.id, role: 'OWNER' }, { targetUserId: cashMember.user_id, expectedSecurityVersion: 1 })
  assert.ok(resetRes.temporaryPassword.startsWith('vtx_'))
  await assert.rejects(() => authenticateAccessToken(pool, cashLogin.accessToken, 'pos.sell'), /SessionRevoked|revoked|expired|SessionExpired/i)

  const tempLogin = await loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'cashier1', password: resetRes.temporaryPassword })
  assert.equal(tempLogin.membership.mustChangePassword, true)
  await assert.rejects(
    () => requireCloudAuth({ headers: { authorization: `Bearer ${tempLogin.accessToken}` }, method: 'POST' }, { pool, permission: 'pos.sell' }),
    /MustChangePassword/i,
  )
  // change-password is allowed and unlocks normal access
  const changed = await changeOwnPassword(pool, { userId: tempLogin.user.id, businessId: 'biz-1', sessionId: tempLogin.sessionId, deviceId: tempLogin.device.id }, { currentPassword: resetRes.temporaryPassword, newPassword: 'NewCashPass#2026' })
  assert.equal(changed.ok, true)

  // Expired temp password check
  cashMember.must_change_password = true
  cashMember.temp_password_expires_at = new Date(Date.now() - 10_000)
  await assert.rejects(() => loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'cashier1', password: 'NewCashPass#2026' }), /TempPasswordExpired/i)
  cashMember.must_change_password = false
  cashMember.temp_password_expires_at = null

  // 7. Last active Owner deactivation blocked; disabled user rejected
  await assert.rejects(
    () => updateStaffMembership(pool, { userId: ownerLogin.user.id, businessId: 'biz-1', deviceId: ownerLogin.device.id, role: 'OWNER' }, { targetUserId: ownerLogin.user.id, isActive: false }),
    /LastOwnerProtected/i,
  )
  await updateStaffMembership(pool, { userId: ownerLogin.user.id, businessId: 'biz-1', deviceId: ownerLogin.device.id, role: 'OWNER' }, { targetUserId: cashMember.user_id, isActive: false })
  await assert.rejects(() => loginWithShopUsername(pool, { shopCode: 'ALI01', username: 'cashier1', password: 'NewCashPass#2026' }), /AccountDisabled|disabled/i)
})
