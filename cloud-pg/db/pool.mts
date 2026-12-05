import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg'

declare global {
  var __vertexiaPgPool: Pool | undefined
}

let cachedSupabaseCa: string | null | undefined

function loadSupabaseRootCa(): string | undefined {
  if (cachedSupabaseCa !== undefined) return cachedSupabaseCa ?? undefined
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, '../certs/supabase-prod-ca-2021.crt'),
    join(process.cwd(), 'cloud-pg/certs/supabase-prod-ca-2021.crt'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedSupabaseCa = readFileSync(candidate, 'utf8')
      return cachedSupabaseCa
    }
  }
  cachedSupabaseCa = null
  return undefined
}

export interface DatabaseHealthStatus {
  configured: boolean
  connected: boolean
  latencyMs: number | null
  appliedMigrations: number
  latestMigration: string | null
  error?: string
}

function shouldUseSsl(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString)
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase()
    if (sslMode === 'disable') return false
    if (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full') return true
    const host = parsed.hostname.toLowerCase()
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1'
  } catch {
    return process.env.NODE_ENV === 'production'
  }
}

export function sanitizeConnectionStringForSsl(connectionString: string): string {
  try {
    const parsed = new URL(connectionString)
    parsed.searchParams.delete('sslmode')
    return parsed.toString()
  } catch {
    return connectionString
  }
}

export function buildPoolConfig(connectionString: string): PoolConfig {
  const max = Math.max(1, Math.min(20, Number(process.env.PG_POOL_MAX ?? 5) || 5))
  const useSsl = shouldUseSsl(connectionString)
  const sanitizedUrl = useSsl ? sanitizeConnectionStringForSsl(connectionString) : connectionString
  let caPem = process.env.PG_SSL_CA_PEM?.replace(/\\n/g, '\n').trim()
  if (!caPem && useSsl) {
    try {
      const host = new URL(connectionString).hostname.toLowerCase()
      if (host.endsWith('.supabase.co') || host.endsWith('.pooler.supabase.com')) {
        caPem = loadSupabaseRootCa()
      }
    } catch {}
  }

  return {
    connectionString: sanitizedUrl,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 8_000,
    allowExitOnIdle: true,
    ssl: useSsl
      ? {
          rejectUnauthorized: true,
          ...(caPem ? { ca: caPem } : {}),
        }
      : undefined,
  }
}

export function getCentralConnectionString(): string {
  return String(process.env.DATABASE_CENTRAL_URL || '').trim()
}

export function getDirectConnectionString(): string {
  return String(process.env.PG_DIRECT_URL || process.env.DATABASE_CENTRAL_URL || '').trim()
}

export function getPgPool(): Pool {
  const connectionString = getCentralConnectionString()
  if (!connectionString) {
    throw new Error('DATABASE_CENTRAL_URL is not configured.')
  }
  if (!globalThis.__vertexiaPgPool) {
    globalThis.__vertexiaPgPool = new Pool(buildPoolConfig(connectionString))
  }
  return globalThis.__vertexiaPgPool
}

export async function closePgPool(): Promise<void> {
  if (globalThis.__vertexiaPgPool) {
    const pool = globalThis.__vertexiaPgPool
    globalThis.__vertexiaPgPool = undefined
    await pool.end()
  }
}

export async function pgQuery<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  poolOverride?: Pool,
): Promise<QueryResult<T>> {
  const pool = poolOverride ?? getPgPool()
  return pool.query<T>(text, params)
}

export async function withPgTransaction<T>(
  work: (client: PoolClient) => Promise<T>,
  poolOverride?: Pool,
): Promise<T> {
  const pool = poolOverride ?? getPgPool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

export async function checkDatabaseHealth(poolOverride?: Pool): Promise<DatabaseHealthStatus> {
  const connectionString = getCentralConnectionString()
  if (!connectionString && !poolOverride) {
    return {
      configured: false,
      connected: false,
      latencyMs: null,
      appliedMigrations: 0,
      latestMigration: null,
    }
  }

  const started = Date.now()
  try {
    const pool = poolOverride ?? getPgPool()
    await pool.query('SELECT 1')
    const latencyMs = Date.now() - started

    let appliedMigrations = 0
    let latestMigration: string | null = null
    try {
      const res = await pool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version DESC',
      )
      appliedMigrations = res.rowCount ?? res.rows.length
      latestMigration = res.rows[0]?.version ?? null
    } catch {
      // schema_migrations may not exist yet before first migration
    }

    return {
      configured: true,
      connected: true,
      latencyMs,
      appliedMigrations,
      latestMigration,
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Database connection check failed.'
    return {
      configured: true,
      connected: false,
      latencyMs: Date.now() - started,
      appliedMigrations: 0,
      latestMigration: null,
      error: message,
    }
  }
}
