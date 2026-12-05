# Secure POS Node Installation & Owner Linking Guide

## Architecture
- **No Shared Global Secret:** A POS installation cannot register or claim a `shopUuid` using a shared `CLOUD_NODE_HMAC_SECRET`.
- **Owner-Authorized Initial Linking:**
  1. The business Owner signs in via `/api/v1/auth/login` (or `/api/v1/auth/register`) to obtain a short-lived Owner JWT (`role = 'OWNER'`, `devices.manage` permission).
  2. The shop PC calls `POST /api/v1/sync/register-node` with `Authorization: Bearer <ownerAccessToken>` and `{ nodeId, shopUuid, deviceName, appVersion, platform }`.
  3. The Cloud API verifies that `shopUuid` matches the Owner's authenticated business (`403 CrossTenantForbidden` otherwise), generates a unique 32-byte random `nodeSecret`, encrypts it at rest (`AES-256-GCM` using the dedicated server-side `CLOUD_NODE_MASTER_KEY`), stores `node_secret_enc` in `public.devices`, and returns `nodeSecret` once.
  4. The shop PC encrypts `nodeSecret` with Electron `safeStorage` (Windows DPAPI) and persists it in `sync_state.cloud_node_secret`, then clears the temporary Owner JWT.
- **Subsequent Sync (`/api/v1/sync/push`, `/api/v1/sync/pull`):**
  - Linked nodes continue syncing even after the Owner JWT expires. Owner JWT is only required for initial linking or re-linking/rotation.
  - Every request is signed with `HMAC-SHA256(nodeSecret, "${shopUuid}|${timestamp}|${rawBody}")`.
  - The server decrypts `(business_id, node_id)`'s `node_secret_enc`, checks `devices.is_revoked = FALSE`, checks `credential_expires_at`, and enforces a 5-minute replay window.
- **Revocation:** Revoking a device via `DELETE /api/v1/auth/devices?id=<deviceId>` sets `is_revoked = TRUE` and immediately blocks all future sync requests (`403 NodeRevoked`).
