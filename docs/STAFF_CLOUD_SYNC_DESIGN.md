# Staff Account Cloud Synchronization — Future Design Notes

## Current Behavior
- Local POS staff accounts (`username` + `role` + `allowedTabs`) emit `entityType: 'user'` events into `sync_outbox`.
- `cloud-pg/sync/service.mts` records these events in `public.sync_events` for auditability and **does not** automatically insert rows into `public.users` or `public.business_memberships`.
- This prevents creating duplicate cloud user accounts or colliding with email-based Phase 4 accounts (`public.users.email`).

## Future Requirements (When Staff Remote Login Is Enabled)
1. **Explicit Email Linking:** Local staff records must capture an optional verified email or explicit Owner invite before linking to a `public.users` identity.
2. **Staff Activity Read Projection:** For Remote Dashboard & Mobile App staff activity views, project local `user` events into a dedicated `staff_profiles (business_id, local_user_id, name, role, is_active)` table rather than `public.users` (which is reserved for authenticated cloud identities).
3. **Credential Isolation:** Never sync local LAN `scrypt` password hashes to cloud `public.users` automatically without Owner approval.
