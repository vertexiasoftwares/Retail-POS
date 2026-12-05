-- Vertexia Retail POS — Forward-only Migration 001: Initial Cloud Schema
-- Architecture: Multi-tenant cloud storage where each business is Single-Shop, Multi-Counter.
-- Money values are stored as integer paisa (BIGINT); quantities as integer milli-units (BIGINT).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Businesses (Tenants) & Counters (Single-Shop, Multi-Counter)
CREATE TABLE IF NOT EXISTS businesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_uuid UUID UNIQUE NOT NULL,
  name TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'PKR',
  timezone TEXT NOT NULL DEFAULT 'Asia/Karachi',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS counters (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE RESTRICT,
  id TEXT NOT NULL,
  counter_number INTEGER NOT NULL CHECK (counter_number >= 1),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  last_seen_at TIMESTAMPTZ,
  sync_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, counter_number)
);

-- 2. Users, Roles, Permissions, Memberships, Devices & Sessions
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS roles (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS permissions (
  code TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_code TEXT NOT NULL REFERENCES roles(code) ON DELETE CASCADE,
  permission_code TEXT NOT NULL REFERENCES permissions(code) ON DELETE CASCADE,
  PRIMARY KEY (role_code, permission_code)
);

CREATE TABLE IF NOT EXISTS business_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_code TEXT NOT NULL REFERENCES roles(code),
  custom_permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_tabs JSONB,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  credential_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, user_id)
);

CREATE TABLE IF NOT EXISTS devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_type TEXT NOT NULL CHECK (device_type IN ('desktop_pos', 'web_browser', 'android_app')),
  device_name TEXT NOT NULL,
  node_id TEXT,
  platform TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, node_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  refresh_token_hash TEXT UNIQUE NOT NULL,
  token_family_id UUID NOT NULL,
  credential_version INTEGER NOT NULL DEFAULT 1,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by_session_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_refreshed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  rate_key TEXT PRIMARY KEY,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL
);

-- 3. Offline-First Sync Infrastructure
CREATE TABLE IF NOT EXISTS sync_events (
  seq BIGSERIAL PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  node_id TEXT NOT NULL,
  sync_epoch INTEGER NOT NULL DEFAULT 1,
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  origin_source TEXT NOT NULL DEFAULT 'local' CHECK (origin_source IN ('local', 'cloud_owner')),
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, event_id)
);

CREATE TABLE IF NOT EXISTS sync_checkpoints (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  last_pushed_seq BIGINT NOT NULL DEFAULT 0,
  last_pulled_seq BIGINT NOT NULL DEFAULT 0,
  last_sync_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy', 'degraded', 'paused')),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, node_id)
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  event_id TEXT,
  conflict_type TEXT NOT NULL,
  local_summary TEXT NOT NULL,
  cloud_summary TEXT NOT NULL,
  resolution TEXT NOT NULL,
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Synced Retail Operational Tables (Single-Shop, Multi-Counter)
CREATE TABLE IF NOT EXISTS products (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  sku TEXT NOT NULL,
  barcode TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'Piece',
  purchase_price_paisa BIGINT NOT NULL DEFAULT 0,
  selling_price_paisa BIGINT NOT NULL DEFAULT 0,
  mrp_paisa BIGINT NOT NULL DEFAULT 0,
  low_stock_milli BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  sync_version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, sku)
);

CREATE TABLE IF NOT EXISTS stock_levels (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  quantity_milli BIGINT NOT NULL DEFAULT 0,
  sync_version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, product_id),
  FOREIGN KEY (business_id, product_id) REFERENCES products(business_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS stock_movements (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  movement_type TEXT NOT NULL,
  quantity_delta_milli BIGINT NOT NULL,
  reference_type TEXT NOT NULL DEFAULT '',
  reference_id TEXT NOT NULL DEFAULT '',
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  note TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS customers (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  balance_paisa BIGINT NOT NULL DEFAULT 0,
  is_walk_in BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS sales (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  business_date DATE NOT NULL,
  counter_id TEXT NOT NULL,
  cashier_id TEXT NOT NULL,
  cashier_name TEXT NOT NULL DEFAULT '',
  customer_id TEXT,
  customer_name TEXT NOT NULL DEFAULT 'Walk-in Customer',
  payment_method TEXT NOT NULL,
  subtotal_paisa BIGINT NOT NULL,
  discount_paisa BIGINT NOT NULL DEFAULT 0,
  total_paisa BIGINT NOT NULL,
  cost_paisa BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'voided', 'returned_partial', 'returned_full')),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  completed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, invoice_number)
);

CREATE TABLE IF NOT EXISTS expenses (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  expense_number TEXT NOT NULL,
  business_date DATE NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'cash',
  amount_paisa BIGINT NOT NULL CHECK (amount_paisa >= 0),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, expense_number)
);

-- 5. Audit Logs & Expo Push Notification Tokens
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  actor_user_id TEXT,
  device_id UUID,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS push_notification_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id UUID REFERENCES devices(id) ON DELETE CASCADE,
  expo_push_token TEXT UNIQUE NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  preferences JSONB NOT NULL DEFAULT '{"lowStock":true,"dailySummary":true,"syncFailures":true,"securityAlerts":true}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Performance & Tenant-Isolation Indexes
CREATE INDEX IF NOT EXISTS idx_memberships_user ON business_memberships (user_id, is_active);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices (user_id, business_id, is_revoked);
CREATE INDEX IF NOT EXISTS idx_sessions_user_active ON sessions (user_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_family ON sessions (token_family_id);
CREATE INDEX IF NOT EXISTS idx_sync_events_biz_seq ON sync_events (business_id, seq);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_biz_time ON sync_conflicts (business_id, resolved_at DESC);
CREATE INDEX IF NOT EXISTS idx_products_biz_active_name ON products (business_id, is_deleted, is_active, name);
CREATE INDEX IF NOT EXISTS idx_products_biz_barcode ON products (business_id, barcode) WHERE barcode <> '';
CREATE INDEX IF NOT EXISTS idx_stock_movements_biz_prod_time ON stock_movements (business_id, product_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_biz_date_completed ON sales (business_id, business_date DESC, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_biz_counter_date ON sales (business_id, counter_id, business_date DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_biz_date ON expenses (business_id, business_date DESC, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_biz_time ON audit_logs (business_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_tokens_biz_active ON push_notification_tokens (business_id, is_active);
