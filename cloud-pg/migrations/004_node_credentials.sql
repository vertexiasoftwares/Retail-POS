-- Vertexia Retail POS — Forward-only Migration 004: Per-Node Encrypted Sync Credentials

ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS node_secret_enc TEXT,
  ADD COLUMN IF NOT EXISTS credential_issued_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS credential_expires_at TIMESTAMPTZ;
