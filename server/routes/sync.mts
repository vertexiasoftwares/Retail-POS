import type { FastifyInstance } from 'fastify'
import type { VertexiaDatabase } from '../../electron/database/database.mjs'
import type { AuthRepository } from '../../electron/database/auth.mjs'
import { listOutboxSummary, retryFailedOutboxEvents } from '../../electron/sync/outbox.mjs'
import type { CloudLicenseClient } from '../../electron/licensing/cloudClient.mjs'
import { enforceAuth } from '../auth-guard.mjs'

export interface SyncController {
  status: () => Record<string, unknown>
  triggerNow: () => Promise<Record<string, unknown>>
  setCloudUrl?: (cloudUrl: string) => string
  linkWithOwnerCredentials?: (input: { email: string; password: string; cloudUrl?: string }) => Promise<Record<string, unknown>>
  bootstrapWithLocalOwner?: (input: { username: string; password: string; bootstrapAuthToken: string; licenseReceipt: string; installationId: string; cloudUrl?: string }) => Promise<Record<string, unknown>>
  autoConnectWithLocalOwner?: (input: { username: string; password: string; licenseReceipt: string; installationId: string; cloudUrl?: string }) => Promise<Record<string, unknown>>
  syncLicenseIdentity?: (licenseReceipt: string) => Promise<void>
  syncOwnerCredentials?: (force?: boolean) => Promise<{ ok: boolean; skipped?: boolean; updated?: boolean }>
}

export function registerSyncRoutes(
  app: FastifyInstance,
  db: VertexiaDatabase,
  auth: AuthRepository,
  syncController?: SyncController,
  cloudLicenseClient?: CloudLicenseClient,
): void {
  const resolveInstallationId = () => {
    const row = db.connection.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get() as { value?: string } | undefined
    return String(row?.value || '')
  }

  // GET /api/sync/status
  app.get('/api/sync/status', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db)
    if (!guarded) return
    const outbox = listOutboxSummary(db.connection)
    const licenseInfo = cloudLicenseClient?.inspect()
    return {
      shopUuid: db.shopUuid,
      installationId: resolveInstallationId(),
      licenseId: licenseInfo?.license_id || null,
      ...outbox,
      engine: syncController ? syncController.status() : { enabled: false, mode: 'local_only' },
    }
  })

  // GET /api/sync/conflicts
  app.get('/api/sync/conflicts', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage')
    if (!guarded) return
    const conflicts = db.connection
      .prepare('SELECT * FROM sync_conflicts ORDER BY resolved_at DESC LIMIT 100')
      .all()
    const logs = db.connection
      .prepare('SELECT * FROM sync_logs ORDER BY created_at DESC LIMIT 100')
      .all()
    return { conflicts, logs }
  })

  // POST /api/sync/trigger
  app.post('/api/sync/trigger', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage', undefined, true)
    if (!guarded) return
    if (!syncController) {
      return { ok: true, triggered: false, reason: 'Cloud sync engine not attached to this server instance.' }
    }
    const result = await syncController.triggerNow()
    return { ok: true, triggered: true, result }
  })

  // POST /api/sync/retry-failed
  app.post('/api/sync/retry-failed', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage', undefined, true)
    if (!guarded) return
    const retried = retryFailedOutboxEvents(db.connection, new Date().toISOString())
    const triggered = syncController ? await syncController.triggerNow() : null
    return { ok: true, retriedCount: retried, triggered }
  })

  // POST /api/sync/cloud-url
  app.post('/api/sync/cloud-url', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage', undefined, true)
    if (!guarded) return
    if (!syncController?.setCloudUrl) {
      return reply.status(400).send({ error: 'SyncUnavailable', message: 'Cloud sync engine is not attached.', statusCode: 400 })
    }
    const body = (request.body ?? {}) as { cloudUrl?: string }
    try {
      syncController.setCloudUrl(String(body.cloudUrl ?? ''))
      return { shopUuid: db.shopUuid, ...listOutboxSummary(db.connection), engine: syncController.status() }
    } catch (err: any) {
      return reply.status(400).send({ error: 'InvalidCloudUrl', message: err?.message || 'Invalid Cloud URL.', statusCode: 400 })
    }
  })

  // POST /api/sync/link
  app.post('/api/sync/link', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage', undefined, true)
    if (!guarded) return
    if (!syncController?.linkWithOwnerCredentials) {
      return reply.status(400).send({ error: 'SyncUnavailable', message: 'Cloud sync engine is not attached.', statusCode: 400 })
    }
    const body = (request.body ?? {}) as { email?: string; password?: string; cloudUrl?: string }
    try {
      const result = await syncController.linkWithOwnerCredentials({
        email: String(body.email ?? ''),
        password: String(body.password ?? ''),
        cloudUrl: body.cloudUrl ? String(body.cloudUrl) : undefined,
      })
      return { ...result, ...listOutboxSummary(db.connection), engine: syncController.status() }
    } catch (err: any) {
      return reply.status(400).send({ error: 'CloudLinkError', message: err?.message || 'Failed to link cloud node.', statusCode: 400 })
    }
  })

  // POST /api/sync/bootstrap
  app.post('/api/sync/bootstrap', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage', undefined, true)
    if (!guarded) return
    if (!syncController?.bootstrapWithLocalOwner) {
      return reply.status(400).send({ error: 'SyncUnavailable', message: 'Cloud bootstrap is not attached.', statusCode: 400 })
    }
    const body = (request.body ?? {}) as { username?: string; password?: string; bootstrapAuthToken?: string; licenseReceipt?: string; installationId?: string; cloudUrl?: string }
    try {
      const licenseReceipt = String(body.licenseReceipt ?? '').trim() || cloudLicenseClient?.getSignedReceipt() || ''
      const installationId = String(body.installationId ?? '').trim() || resolveInstallationId()
      const result = await syncController.bootstrapWithLocalOwner({
        username: String(body.username ?? ''),
        password: String(body.password ?? ''),
        bootstrapAuthToken: String(body.bootstrapAuthToken ?? ''),
        licenseReceipt,
        installationId,
        cloudUrl: body.cloudUrl ? String(body.cloudUrl) : undefined,
      })
      return { ...result, ...listOutboxSummary(db.connection), engine: syncController.status() }
    } catch (err: any) {
      return reply.status(400).send({ error: 'CloudBootstrapError', message: err?.message || 'Failed to activate cloud sync.', statusCode: 400 })
    }
  })

  // POST /api/sync/auto-connect
  app.post('/api/sync/auto-connect', async (request, reply) => {
    const guarded = enforceAuth(request, reply, auth, db, 'settings.manage', undefined, true)
    if (!guarded) return
    if (!syncController?.autoConnectWithLocalOwner) {
      return reply.status(400).send({ error: 'SyncUnavailable', message: 'Cloud auto-connect is not attached.', statusCode: 400 })
    }
    const body = (request.body ?? {}) as { username?: string; password?: string; licenseReceipt?: string; installationId?: string; cloudUrl?: string }
    try {
      const licenseReceipt = String(body.licenseReceipt ?? '').trim() || cloudLicenseClient?.getSignedReceipt() || ''
      const installationId = String(body.installationId ?? '').trim() || resolveInstallationId()
      const result = await syncController.autoConnectWithLocalOwner({
        username: String(body.username ?? ''),
        password: String(body.password ?? ''),
        licenseReceipt,
        installationId,
        cloudUrl: body.cloudUrl ? String(body.cloudUrl) : undefined,
      })
      return { ...result, ...listOutboxSummary(db.connection), engine: syncController.status() }
    } catch (err: any) {
      return reply.status(400).send({ error: 'CloudAutoConnectError', message: err?.message || 'Failed to connect cloud sync.', statusCode: 400 })
    }
  })
}
