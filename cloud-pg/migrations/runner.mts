import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { buildPoolConfig, getCentralConnectionString, getDirectConnectionString } from '../db/pool.mjs'

export interface MigrationFile {
  version: string
  name: string
  filename: string
  sql: string
  checksum: string
}

export interface MigrationRunResult {
  applied: string[]
  skipped: string[]
  total: number
}

export function loadMigrationFiles(migrationsDir?: string): MigrationFile[] {
  const dir = migrationsDir ?? dirname(fileURLToPath(import.meta.url))
  const files = readdirSync(dir)
    .filter(name => /^\d+_.*\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b))

  return files.map(filename => {
    const sql = readFileSync(join(dir, filename), 'utf8')
    const version = filename.split('_')[0]
    const name = filename.replace(/^\d+_/, '').replace(/\.sql$/i, '')
    const checksum = createHash('sha256').update(sql).digest('hex')
    return { version, name, filename, sql, checksum }
  })
}

export async function runMigrations(
  poolOverride?: Pool,
  migrationsDir?: string,
): Promise<MigrationRunResult> {
  const migrations = loadMigrationFiles(migrationsDir)
  let ownPool: Pool | null = null
  const pool =
    poolOverride ??
    (() => {
      const conn = getDirectConnectionString()
      if (!conn) {
        throw new Error('PG_DIRECT_URL or DATABASE_CENTRAL_URL is required to run migrations.')
      }
      ownPool = new Pool(buildPoolConfig(conn))
      return ownPool
    })()

  try {
    let client
    try {
      client = await pool.connect()
    } catch (connectErr: unknown) {
      const code = (connectErr as { code?: string })?.code
      const central = getCentralConnectionString()
      if (!poolOverride && (code === 'ENOTFOUND' || code === 'EAI_AGAIN') && central && ownPool) {
        await ownPool.end().catch(() => undefined)
        ownPool = new Pool(buildPoolConfig(central))
        client = await ownPool.connect()
      } else {
        throw connectErr
      }
    }
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          checksum TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `)

      const existingRes = await client.query<{ version: string; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations ORDER BY version',
      )
      const appliedMap = new Map(existingRes.rows.map(r => [r.version, r.checksum]))

      const applied: string[] = []
      const skipped: string[] = []

      for (const m of migrations) {
        const existingChecksum = appliedMap.get(m.version)
        if (existingChecksum) {
          if (existingChecksum !== m.checksum) {
            throw new Error(
              `Checksum mismatch on already-applied migration ${m.filename}. Never modify applied migrations; add a new forward-only migration instead.`,
            )
          }
          skipped.push(m.filename)
          continue
        }

        await client.query('BEGIN')
        try {
          await client.query(m.sql)
          await client.query(
            'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
            [m.version, m.name, m.checksum],
          )
          await client.query('COMMIT')
          applied.push(m.filename)
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined)
          throw err
        }
      }

      return { applied, skipped, total: migrations.length }
    } finally {
      client.release()
    }
  } finally {
    if (ownPool) {
      await (ownPool as Pool).end()
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runMigrations()
    .then(result => {
      console.log(
        `Migrations complete. Applied: ${result.applied.length}, Skipped: ${result.skipped.length}, Total: ${result.total}`,
      )
      if (result.applied.length) console.log('Newly applied:', result.applied.join(', '))
    })
    .catch(err => {
      console.error('Migration failed:', err instanceof Error ? err.message : err)
      process.exitCode = 1
    })
}
