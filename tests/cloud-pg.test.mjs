import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPoolConfig, checkDatabaseHealth } from '../cloud-pg-dist/cloud-pg/db/pool.mjs'
import { loadMigrationFiles, runMigrations } from '../cloud-pg-dist/cloud-pg/migrations/runner.mjs'
import { applySecurityAndCors } from '../cloud-pg-dist/api/v1/_lib/http.js'

const migrationsDir = fileURLToPath(new URL('../cloud-pg/migrations', import.meta.url))

test('forward-only SQL migrations load in order with valid checksums and no destructive DDL', () => {
  const migrations = loadMigrationFiles(migrationsDir)
  assert.ok(migrations.length >= 2)
  assert.equal(migrations[0].version, '001')
  assert.equal(migrations[1].version, '002')
  for (const m of migrations) {
    assert.match(m.checksum, /^[a-f0-9]{64}$/)
    assert.equal(/\bDROP\s+TABLE\b/i.test(m.sql), false)
    assert.equal(/\bTRUNCATE\b/i.test(m.sql), false)
  }
  assert.match(migrations[0].sql, /CREATE TABLE IF NOT EXISTS businesses/i)
  assert.match(migrations[0].sql, /CREATE TABLE IF NOT EXISTS sync_events/i)
  assert.match(migrations[0].sql, /CREATE TABLE IF NOT EXISTS push_notification_tokens/i)
})

test('buildPoolConfig enables SSL for remote cloud hosts, strips sslmode, and disables for localhost', () => {
  const remote = buildPoolConfig('postgresql://user:pass@db.example.supabase.co:5432/postgres?sslmode=require&pgbouncer=true')
  assert.ok(remote.ssl)
  assert.equal(remote.max, 5)
  assert.equal(remote.connectionString.includes('sslmode='), false)
  assert.equal(remote.connectionString.includes('pgbouncer=true'), true)

  const local = buildPoolConfig('postgresql://user:pass@localhost:5432/postgres')
  assert.equal(local.ssl, undefined)
})

test('checkDatabaseHealth reports unconfigured gracefully when DATABASE_CENTRAL_URL is unset', async () => {
  const prev = process.env.DATABASE_CENTRAL_URL
  delete process.env.DATABASE_CENTRAL_URL
  try {
    const status = await checkDatabaseHealth()
    assert.equal(status.configured, false)
    assert.equal(status.connected, false)
  } finally {
    if (prev !== undefined) process.env.DATABASE_CENTRAL_URL = prev
  }
})

test('runMigrations applies pending migrations once and rejects checksum tampering', async () => {
  const appliedRows = []
  const executedSql = []
  const fakeClient = {
    async query(sql, params) {
      const trimmed = String(sql).trim()
      if (trimmed.startsWith('SELECT version, checksum FROM schema_migrations')) {
        return { rows: [...appliedRows], rowCount: appliedRows.length }
      }
      if (trimmed.startsWith('INSERT INTO schema_migrations')) {
        appliedRows.push({ version: params[0], name: params[1], checksum: params[2] })
        return { rows: [], rowCount: 1 }
      }
      executedSql.push(trimmed)
      return { rows: [], rowCount: 0 }
    },
    release() {},
  }
  const fakePool = { async connect() { return fakeClient } }

  const migrations = loadMigrationFiles(migrationsDir)
  const first = await runMigrations(fakePool, migrationsDir)
  assert.equal(first.applied.length, migrations.length)
  assert.equal(first.skipped.length, 0)

  const second = await runMigrations(fakePool, migrationsDir)
  assert.equal(second.applied.length, 0)
  assert.equal(second.skipped.length, migrations.length)

  // Tamper checksum in recorded table -> must throw
  appliedRows[0].checksum = '0'.repeat(64)
  await assert.rejects(() => runMigrations(fakePool, migrationsDir), /Checksum mismatch/)
})

test('applySecurityAndCors blocks disallowed origins and permits configured origins', () => {
  const prevOrigins = process.env.CLOUD_CORS_ORIGINS
  process.env.CLOUD_CORS_ORIGINS = 'https://owner.vertexia.app'
  try {
    const makeRes = () => {
      const headers = new Map()
      const res = new EventEmitter()
      res.statusCode = 200
      res.body = ''
      res.setHeader = (k, v) => headers.set(k.toLowerCase(), v)
      res.end = chunk => { if (chunk) res.body += String(chunk) }
      res.headersMap = headers
      return res
    }

    const blockedRes = makeRes()
    const okBlocked = applySecurityAndCors({ method: 'GET', headers: { origin: 'https://evil.example' } }, blockedRes)
    assert.equal(okBlocked, false)
    assert.equal(blockedRes.statusCode, 403)

    const allowedRes = makeRes()
    const okAllowed = applySecurityAndCors({ method: 'GET', headers: { origin: 'https://owner.vertexia.app' } }, allowedRes)
    assert.equal(okAllowed, true)
    assert.equal(allowedRes.headersMap.get('access-control-allow-origin'), 'https://owner.vertexia.app')
    assert.equal(allowedRes.headersMap.get('x-content-type-options'), 'nosniff')
  } finally {
    if (prevOrigins === undefined) delete process.env.CLOUD_CORS_ORIGINS
    else process.env.CLOUD_CORS_ORIGINS = prevOrigins
  }
})

test('Vercel API cloud-pg build emits required .mjs modules and bundled TLS CA certificate', () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url))
  const requiredFiles = [
    'cloud-pg/db/pool.mjs',
    'cloud-pg/auth/crypto.mjs',
    'cloud-pg/auth/rate-limit.mjs',
    'cloud-pg/auth/bootstrap.mjs',
    'cloud-pg/auth/service.mjs',
    'cloud-pg/auth/unified.mjs',
    'cloud-pg/sync/hmac.mjs',
    'cloud-pg/sync/node-crypto.mjs',
    'cloud-pg/sync/service.mjs',
    'cloud-pg/certs/supabase-prod-ca-2021.crt',
  ]
  for (const relPath of requiredFiles) {
    assert.equal(existsSync(join(rootDir, relPath)), true, `Missing required Vercel runtime file: ${relPath}`)
  }
})

test('Vercel health endpoints /api/cloud/health and /api/v1/health return structured JSON health response', async () => {
  const { default: cloudHealth } = await import('../cloud-pg-dist/api/cloud/health.js')
  const { default: v1Health } = await import('../cloud-pg-dist/api/v1/health.js')

  for (const handler of [cloudHealth, v1Health]) {
    const req = { method: 'GET', url: '/api/cloud/health', headers: {} }
    const res = { statusCode: 200, body: '', setHeader() {}, end(chunk) { if (chunk) this.body += String(chunk) } }
    await handler(req, res)
    assert.equal(res.statusCode, 200)
    const json = JSON.parse(res.body)
    assert.equal(json.ok, true)
    assert.equal(json.service, 'vertexia-cloud-api')
    assert.equal(json.database.engine, 'postgresql')
  }
})
