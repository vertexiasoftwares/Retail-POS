import fs from 'node:fs'
import { Pool } from 'pg'
import {
  getMongoContext,
  provisionBusinessDatabase,
  resolveBusinessDbName,
} from '../cloud-mongo-dist/cloud-mongo/db/client.mjs'

function loadEnvFile(path = '.env') {
  if (!fs.existsSync(path)) return
  for (const line of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match) continue
    let val = match[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (!process.env[match[1]]) process.env[match[1]] = val
  }
}

loadEnvFile('.env')

const pgUrl = String(process.env.DATABASE_CENTRAL_URL || process.env.PG_DIRECT_URL || '').trim()
if (!pgUrl) {
  console.error('DATABASE_CENTRAL_URL is not set; skipping PG read.')
  process.exit(1)
}

const parsed = new URL(pgUrl)
parsed.searchParams.delete('sslmode')
const caFile = fs.existsSync('cloud-pg/certs/prod-ca-2021.crt') ? fs.readFileSync('cloud-pg/certs/prod-ca-2021.crt', 'utf8') : undefined
const pool = new Pool({ connectionString: parsed.toString(), ssl: caFile ? { rejectUnauthorized: true, ca: caFile } : { rejectUnauthorized: false } })
const ctx = await getMongoContext()

try {
  const { rows: businesses } = await pool.query('SELECT * FROM businesses ORDER BY created_at ASC')
  console.log(`Found ${businesses.length} business(es) in PostgreSQL.`)

  for (const biz of businesses) {
    const dbName = resolveBusinessDbName(biz.id)
    const { db } = await provisionBusinessDatabase(ctx.client, biz.id, dbName)
    await ctx.registryDb.collection('businesses').updateOne(
      { id: biz.id },
      {
        $setOnInsert: {
          id: biz.id,
          shopUuid: String(biz.shop_uuid).toLowerCase(),
          shopCode: biz.shop_code ?? null,
          licenseBusinessId: biz.license_business_id ? String(biz.license_business_id) : null,
          dbName,
          name: biz.name,
          city: biz.city || '',
          phone: biz.phone || '',
          currency: biz.currency || 'PKR',
          timezone: biz.timezone || 'Asia/Karachi',
          allowNegativeStock: Boolean(biz.allow_negative_stock),
          createdAt: new Date(biz.created_at || Date.now()).toISOString(),
          updatedAt: new Date(biz.updated_at || Date.now()).toISOString(),
        },
      },
      { upsert: true },
    )

    const { rows: memberships } = await pool.query(
      `SELECT m.*, u.email, u.full_name, u.password_hash, u.is_active AS user_active
       FROM business_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.business_id = $1`,
      [biz.id],
    )
    for (const m of memberships) {
      await ctx.registryDb.collection('users').updateOne(
        { id: m.user_id },
        {
          $setOnInsert: {
            id: m.user_id,
            ...(m.email ? { email: String(m.email).toLowerCase() } : {}),
            fullName: m.full_name || m.username || 'Owner',
            passwordHash: m.password_hash,
            isActive: Boolean(m.user_active),
            emailVerified: false,
            failedAttempts: 0,
            lockedUntil: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
        { upsert: true },
      )
      await ctx.registryDb.collection('business_memberships').updateOne(
        { businessId: biz.id, userId: m.user_id },
        {
          $setOnInsert: {
            businessId: biz.id,
            userId: m.user_id,
            localUserId: m.local_user_id ?? null,
            username: m.username ? String(m.username).toLowerCase() : null,
            roleCode: m.role_code || 'OWNER',
            permissions: m.permissions ?? null,
            allowedTabs: m.allowed_tabs ?? null,
            isActive: Boolean(m.is_active),
            mustChangePassword: Boolean(m.must_change_password),
            securityVersion: Number(m.security_version ?? m.credential_version ?? 1),
            credentialVersion: Number(m.credential_version ?? 1),
            updatedAt: new Date().toISOString(),
          },
        },
        { upsert: true },
      )
    }

    const { rows: nodes } = await pool.query('SELECT * FROM devices WHERE business_id = $1 AND node_id IS NOT NULL', [biz.id])
    for (const n of nodes) {
      if (!n.node_secret_enc) continue
      await ctx.registryDb.collection('sync_nodes').updateOne(
        { nodeId: n.node_id },
        {
          $setOnInsert: {
            nodeId: n.node_id,
            businessId: biz.id,
            shopUuid: String(biz.shop_uuid).toLowerCase(),
            installationId: n.installation_id || '',
            devicePublicKeyPem: n.device_public_key_pem || '',
            nodeSecretEncrypted: n.node_secret_enc,
            nodeSecretKeyVersion: Number(n.node_secret_key_version ?? 1),
            isRevoked: Boolean(n.is_revoked),
            lastSyncAt: n.last_seen_at ? new Date(n.last_seen_at).toISOString() : null,
            createdAt: new Date(n.created_at || Date.now()).toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
        { upsert: true },
      )
    }

    const { rows: products } = await pool.query('SELECT * FROM products WHERE business_id = $1', [biz.id])
    for (const p of products) {
      await db.collection('products').updateOne(
        { id: p.id },
        {
          $setOnInsert: {
            id: p.id,
            sku: p.sku ?? null,
            barcode: p.barcode ?? null,
            name: p.name,
            category: p.category || 'General',
            brand: p.brand ?? null,
            unit: p.unit || 'Piece',
            visualKind: p.visual_kind || 'default',
            purchasePricePaisa: Number(p.purchase_price_paisa ?? 0),
            sellingPricePaisa: Number(p.selling_price_paisa ?? 0),
            minimumStockMilli: Number(p.minimum_stock_milli ?? 0),
            isDeleted: Boolean(p.is_deleted),
            createdAt: new Date(p.created_at || Date.now()).toISOString(),
            updatedAt: new Date(p.updated_at || Date.now()).toISOString(),
          },
        },
        { upsert: true },
      )
    }

    const { rows: stocks } = await pool.query('SELECT * FROM stock_levels WHERE business_id = $1', [biz.id])
    for (const s of stocks) {
      await db.collection('stock_levels').updateOne(
        { productId: s.product_id },
        { $setOnInsert: { productId: s.product_id, quantityMilli: Number(s.quantity_milli ?? 0), updatedAt: new Date().toISOString() } },
        { upsert: true },
      )
    }

    const { rows: customers } = await pool.query('SELECT * FROM customers WHERE business_id = $1', [biz.id])
    for (const c of customers) {
      await db.collection('customers').updateOne(
        { id: c.id },
        {
          $setOnInsert: {
            id: c.id,
            name: c.name,
            phone: c.phone ?? null,
            isWalkIn: Boolean(c.is_walk_in),
            balancePaisa: Number(c.balance_paisa ?? 0),
            isDeleted: Boolean(c.is_deleted),
            createdAt: new Date(c.created_at || Date.now()).toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
        { upsert: true },
      )
    }

    const { rows: sales } = await pool.query('SELECT * FROM sales WHERE business_id = $1', [biz.id])
    for (const s of sales) {
      await db.collection('sales').updateOne(
        { id: s.id },
        {
          $setOnInsert: {
            id: s.id,
            invoiceNumber: s.invoice_number,
            customerId: s.customer_id ?? null,
            subtotalPaisa: Number(s.subtotal_paisa ?? 0),
            discountPaisa: Number(s.discount_paisa ?? 0),
            totalPaisa: Number(s.total_paisa ?? 0),
            costPaisa: Number(s.cost_paisa ?? 0),
            status: s.status || 'completed',
            completedAt: new Date(s.completed_at || Date.now()).toISOString(),
          },
        },
        { upsert: true },
      )
    }

    console.log(`Migrated business ${biz.name} (${biz.id}) -> MongoDB db ${dbName} (${products.length} products, ${sales.length} sales, ${customers.length} customers)`)
  }
} finally {
  await pool.end()
  await ctx.client.close()
}
