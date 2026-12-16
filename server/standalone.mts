import { basename, dirname, join } from 'node:path'
import { CloudLicenseClient, type CloudLicenseClientOptions } from '../electron/licensing/cloudClient.mjs'
import { createServer, getDefaultDatabasePath, type ServerOptions } from './server.mjs'

export async function createStandaloneServer(options: ServerOptions = {}, licensingOptions: CloudLicenseClientOptions = {}) {
  const databasePath = options.databasePath ?? getDefaultDatabasePath()
  // Each database keeps its own registration, device identity and signed license.
  const cloudLicenseClient = options.cloudLicenseClient ?? new CloudLicenseClient(
    join(dirname(databasePath), `${basename(databasePath)}.licensing`),
    licensingOptions,
  )
  return createServer({ ...options, databasePath, cloudLicenseClient })
}
