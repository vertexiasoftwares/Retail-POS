import { randomBytes, scryptSync } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { buildPoolConfig, getDirectConnectionString } from '../db/pool.mjs'

function hashPasswordScrypt(password: string): string {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(password, Buffer.from(salt, 'hex'), 64, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 160 * 1024 * 1024,
  })
  return `scrypt-v1$${salt}$${derived.toString('hex')}`
}

export async function seedDevelopmentData(poolOverride?: Pool): Promise<{
  businessId: string
  shopUuid: string
  ownerEmail: string
}> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Development seed cannot run when NODE_ENV=production.')
  }

  let ownPool: Pool | null = null
  const pool =
    poolOverride ??
    (() => {
      const conn = getDirectConnectionString()
      if (!conn) throw new Error('PG_DIRECT_URL or DATABASE_CENTRAL_URL is required.')
      ownPool = new Pool(buildPoolConfig(conn))
      return ownPool
    })()

  const devShopUuid = '11111111-1111-4111-8111-111111111111'
  const devOwnerEmail = process.env.DEV_SEED_OWNER_EMAIL || 'owner@vertexia.local'
  const devOwnerPassword = process.env.DEV_SEED_OWNER_PASSWORD || 'VertexiaDev#2026'

  try {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')

      const bizRes = await client.query<{ id: string }>(
        `INSERT INTO businesses (shop_uuid, name, city, phone, currency, timezone)
         VALUES ($1, 'Vertexia Demo Retail Store', 'Karachi', '0300-0000000', 'PKR', 'Asia/Karachi')
         ON CONFLICT (shop_uuid) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [devShopUuid],
      )
      const businessId = bizRes.rows[0].id

      await client.query(
        `INSERT INTO counters (business_id, id, counter_number, name, status)
         VALUES ($1, 'counter-1', 1, 'Main Counter', 'active')
         ON CONFLICT (business_id, id) DO NOTHING`,
        [businessId],
      )

      const passwordHash = hashPasswordScrypt(devOwnerPassword)
      const userRes = await client.query<{ id: string }>(
        `INSERT INTO users (email, full_name, password_hash, email_verified)
         VALUES ($1, 'Demo Store Owner', $2, TRUE)
         ON CONFLICT (email) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [devOwnerEmail.toLowerCase(), passwordHash],
      )
      const userId = userRes.rows[0].id

      await client.query(
        `INSERT INTO business_memberships (business_id, user_id, role_code)
         VALUES ($1, $2, 'OWNER')
         ON CONFLICT (business_id, user_id) DO NOTHING`,
        [businessId, userId],
      )

      await client.query('COMMIT')
      return { businessId, shopUuid: devShopUuid, ownerEmail: devOwnerEmail.toLowerCase() }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  } finally {
    if (ownPool) await (ownPool as Pool).end()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  seedDevelopmentData()
    .then(res => {
      console.log('Development seed complete:', res)
    })
    .catch(err => {
      console.error('Development seed failed:', err instanceof Error ? err.message : err)
      process.exitCode = 1
    })
}
