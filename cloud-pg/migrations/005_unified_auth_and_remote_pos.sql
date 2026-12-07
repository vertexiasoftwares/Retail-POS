-- Vertexia Retail POS — Forward-only Migration 005: Trusted Onboarding, Unified Auth & Permission Parity
-- Note: Modifies users.email constraint (DROP NOT NULL + partial unique index WHERE email IS NOT NULL)
-- while keeping all 001-004 data and existing email-based V1 auth compatible.

-- 1. Trusted Bootstrap Challenges, Single-Use Token Tracking & Revocation Lists
CREATE TABLE IF NOT EXISTS public.bootstrap_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_uuid UUID NOT NULL,
  node_id TEXT NOT NULL,
  device_pub_fp TEXT NOT NULL,
  nonce_hash TEXT NOT NULL,
  license_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  idempotency_key TEXT NOT NULL,
  claimed_business_id UUID REFERENCES public.businesses(id) ON DELETE CASCADE,
  claimed_device_id UUID REFERENCES public.devices(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce uniqueness at challenge issuance (both unconsumed and consumed)
CREATE UNIQUE INDEX IF NOT EXISTS bootstrap_challenges_shop_idem_uidx
  ON public.bootstrap_challenges (shop_uuid, idempotency_key);

CREATE TABLE IF NOT EXISTS public.consumed_bootstrap_tokens (
  jti TEXT PRIMARY KEY,
  shop_uuid UUID NOT NULL,
  license_id TEXT NOT NULL,
  device_pub_fp TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.revoked_bootstrap_tokens (
  jti TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.revoked_licenses (
  license_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Unified Identity Support on users & businesses
ALTER TABLE public.users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_idx
  ON public.users (LOWER(email)) WHERE email IS NOT NULL;

ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS shop_code TEXT UNIQUE;
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS allow_negative_stock BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.business_memberships
  ADD COLUMN IF NOT EXISTS local_user_id TEXT,
  ADD COLUMN IF NOT EXISTS username TEXT,
  ADD COLUMN IF NOT EXISTS security_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS profile_revision INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS temp_password_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS memberships_biz_username_uidx
  ON public.business_memberships (business_id, LOWER(username)) WHERE username IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS memberships_biz_local_user_uidx
  ON public.business_memberships (business_id, local_user_id) WHERE local_user_id IS NOT NULL;

-- 3. Role & Permission Parity with Local POS (including INVENTORY)
INSERT INTO public.roles (code, name, description) VALUES
  ('INVENTORY', 'Inventory', 'Products, stock adjustments, purchases, and transfers')
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description;

INSERT INTO public.permissions (code, description) VALUES
  ('branches.manage', 'Manage business profile and counter configuration'),
  ('transfers.read', 'View stock transfers'),
  ('transfers.dispatch', 'Dispatch stock transfers'),
  ('transfers.receive', 'Receive stock transfers'),
  ('transfers.cancel', 'Cancel stock transfers'),
  ('pos.discount', 'Apply discounts during POS checkout'),
  ('customers.create', 'Create customer records'),
  ('customers.read', 'View customers and balances'),
  ('customers.manage', 'Edit customer records'),
  ('customers.collect', 'Collect customer payments and udhaar'),
  ('expenses.read', 'View business expenses'),
  ('expenses.manage', 'Create and reverse business expenses'),
  ('shifts.open', 'Open cash shifts'),
  ('shifts.read', 'View cash shifts'),
  ('shifts.close', 'Close cash shifts'),
  ('cash.manage', 'Record cash drawer movements and force close shifts'),
  ('backup.manage', 'Manage backups and restore snapshots'),
  ('retail.read', 'View retail inventory and supplier summaries'),
  ('purchases.receive', 'Receive supplier purchases'),
  ('suppliers.pay', 'Record supplier payments'),
  ('data.export', 'Export business reports and data')
ON CONFLICT (code) DO UPDATE SET
  description = EXCLUDED.description;

-- OWNER gets every permission
INSERT INTO public.role_permissions (role_code, permission_code)
SELECT 'OWNER', code FROM public.permissions
ON CONFLICT DO NOTHING;

-- MANAGER gets full operational permissions (matches src/shared/auth-policy.ts operational list)
INSERT INTO public.role_permissions (role_code, permission_code) VALUES
  ('MANAGER', 'transfers.read'),
  ('MANAGER', 'transfers.dispatch'),
  ('MANAGER', 'transfers.receive'),
  ('MANAGER', 'transfers.cancel'),
  ('MANAGER', 'pos.discount'),
  ('MANAGER', 'customers.create'),
  ('MANAGER', 'customers.read'),
  ('MANAGER', 'customers.manage'),
  ('MANAGER', 'customers.collect'),
  ('MANAGER', 'expenses.read'),
  ('MANAGER', 'expenses.manage'),
  ('MANAGER', 'shifts.open'),
  ('MANAGER', 'shifts.read'),
  ('MANAGER', 'shifts.close'),
  ('MANAGER', 'cash.manage'),
  ('MANAGER', 'retail.read'),
  ('MANAGER', 'purchases.receive'),
  ('MANAGER', 'suppliers.pay'),
  ('MANAGER', 'data.export')
ON CONFLICT DO NOTHING;

-- CASHIER parity with src/shared/auth-policy.ts
INSERT INTO public.role_permissions (role_code, permission_code) VALUES
  ('CASHIER', 'customers.create'),
  ('CASHIER', 'customers.read'),
  ('CASHIER', 'customers.collect'),
  ('CASHIER', 'shifts.open'),
  ('CASHIER', 'shifts.read'),
  ('CASHIER', 'shifts.close')
ON CONFLICT DO NOTHING;

-- INVENTORY parity with src/shared/auth-policy.ts
INSERT INTO public.role_permissions (role_code, permission_code) VALUES
  ('INVENTORY', 'transfers.read'),
  ('INVENTORY', 'transfers.dispatch'),
  ('INVENTORY', 'transfers.receive'),
  ('INVENTORY', 'products.read'),
  ('INVENTORY', 'products.manage'),
  ('INVENTORY', 'retail.read'),
  ('INVENTORY', 'stock.adjust'),
  ('INVENTORY', 'purchases.receive')
ON CONFLICT DO NOTHING;
