-- Vertexia Retail POS — Forward-only Migration 003: Full Sync Entity Parity & Per-Business Sequence

-- 1. Per-business monotonic sequence counter for gap-free tenant sync checkpoints
CREATE TABLE IF NOT EXISTS business_sync_counters (
  business_id UUID PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  last_seq BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE sync_events
  ADD COLUMN IF NOT EXISTS business_seq BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_events_biz_bseq
  ON sync_events (business_id, business_seq)
  WHERE business_seq IS NOT NULL;

-- 1b. Extend counters.status check to preserve local pending/active/inactive/revoked states
ALTER TABLE counters DROP CONSTRAINT IF EXISTS counters_status_check;
ALTER TABLE counters ADD CONSTRAINT counters_status_check
  CHECK (status IN ('pending', 'active', 'inactive', 'revoked'));

-- 1c. Track expense reversals explicitly without altering posted expenses silently
ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS reversal_of TEXT,
  ADD COLUMN IF NOT EXISTS reversal_reason TEXT NOT NULL DEFAULT '';

-- 2. Additional Synced Retail Tables matching local sync_outbox entity types
CREATE TABLE IF NOT EXISTS sale_returns (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  return_number TEXT NOT NULL,
  sale_id TEXT NOT NULL,
  business_date DATE NOT NULL,
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  total_paisa BIGINT NOT NULL,
  refund_method TEXT NOT NULL DEFAULT 'cash',
  reason TEXT NOT NULL DEFAULT '',
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS manual_returns (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  return_number TEXT NOT NULL,
  business_date DATE NOT NULL,
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  customer_name TEXT NOT NULL DEFAULT 'Walk-in Customer',
  total_paisa BIGINT NOT NULL,
  refund_method TEXT NOT NULL DEFAULT 'cash',
  reason TEXT NOT NULL DEFAULT '',
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS customer_receipts (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  receipt_number TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  business_date DATE NOT NULL,
  amount_paisa BIGINT NOT NULL,
  method TEXT NOT NULL DEFAULT 'cash',
  note TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS suppliers (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  balance_paisa BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS purchases (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  purchase_number TEXT NOT NULL,
  supplier_id TEXT,
  supplier_name TEXT NOT NULL DEFAULT '',
  business_date DATE NOT NULL,
  total_paisa BIGINT NOT NULL,
  paid_paisa BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'received',
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS supplier_payments (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  payment_number TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  business_date DATE NOT NULL,
  amount_paisa BIGINT NOT NULL,
  method TEXT NOT NULL DEFAULT 'cash',
  note TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS cash_shifts (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  opened_by TEXT NOT NULL,
  closed_by TEXT,
  opening_float_paisa BIGINT NOT NULL DEFAULT 0,
  closing_cash_paisa BIGINT,
  expected_cash_paisa BIGINT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'force_closed')),
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  PRIMARY KEY (business_id, id)
);

CREATE TABLE IF NOT EXISTS cash_movements (
  business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  counter_id TEXT NOT NULL DEFAULT 'counter-1',
  movement_type TEXT NOT NULL,
  amount_paisa BIGINT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (business_id, id)
);

CREATE INDEX IF NOT EXISTS idx_sale_returns_biz_date ON sale_returns (business_id, business_date DESC);
CREATE INDEX IF NOT EXISTS idx_purchases_biz_date ON purchases (business_id, business_date DESC);
CREATE INDEX IF NOT EXISTS idx_cash_shifts_biz_status ON cash_shifts (business_id, status, opened_at DESC);
