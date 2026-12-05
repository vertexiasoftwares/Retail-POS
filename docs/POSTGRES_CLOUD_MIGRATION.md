# Vertexia Retail POS — PostgreSQL Cloud Schema & Migration Guide

## Overview
The new Vercel-compatible Cloud API (`api/v1/`) uses Managed PostgreSQL (`cloud-pg/`) and is completely isolated from the legacy `cloud-server/` (MongoDB) implementation and the local SQLite database (`vertexia.db`).

## Environment Variables (Server-Side Only)
- `DATABASE_CENTRAL_URL` — Pooled PostgreSQL connection string used by Vercel Functions at runtime (e.g., Supabase Transaction/Session Pooler, Neon Pooler, or Railway PostgreSQL).
- `PG_DIRECT_URL` — Direct PostgreSQL connection string used only for running forward-only DDL migrations (`npm run db:migrate`). Falls back to `DATABASE_CENTRAL_URL` if unset.
- `PG_POOL_MAX` — Optional pool size per serverless instance (default `5`, clamped `1..20`).
- `PG_SSL_REJECT_UNAUTHORIZED` — Optional SSL verification flag (defaults to `true`).
- `CLOUD_CORS_ORIGINS` — Comma-separated allowlist of origins permitted to call `/api/v1/*`.

## Forward-Only Migrations
Migrations live in `cloud-pg/migrations/` as numbered `.sql` files (`001_initial_schema.sql`, `002_seed_roles_permissions.sql`, ...).

- Run pending migrations safely:
  ```bash
  npm run db:migrate
  ```
- Each migration's SHA-256 checksum is recorded in `schema_migrations`. Modifying an already-applied migration fails fast with a checksum mismatch error.
- Always add a **new** numbered `.sql` file for schema changes; never edit or delete applied migrations or run `DROP TABLE` / `TRUNCATE` in production.

## Safe Rollback & Recovery Strategy
1. **Before running any migration in production:** Take a logical snapshot (`pg_dump --format=custom --no-owner "$PG_DIRECT_URL" > backup.dump`) or create a provider point-in-time snapshot.
2. **Code rollback:** Because migrations are additive and forward-only, rolling back a Vercel deployment to the previous release remains compatible with the database.
3. **Schema rollback:** If a new migration introduces an issue, write a **new forward migration** (e.g. `003_revert_...sql`) rather than manually deleting rows from `schema_migrations`.
4. **Restore:** Restore from the pre-migration snapshot using `pg_restore` into a staging database first, verify `SELECT count(*) FROM sales;`, and then promote.
