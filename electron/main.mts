import { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, powerMonitor, safeStorage, screen, shell, type IpcMainInvokeEvent } from 'electron'
import os from 'node:os'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { LicenseClient } from './licensing/client.mjs'
import { CloudLicenseClient, type CloudRegistration } from './licensing/cloudClient.mjs'
import { LicenseAuthority } from './licensing/authority.mjs'
import { createLicenseServer } from './licensing/server.mjs'
import type { LicenseTrust } from '../src/types/licensing.js'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { DashboardChartPeriod, DashboardDateRange, DashboardQuery, PosCompleteSaleRequest, PosCreateCustomerInput, PosCreateProductInput, PosCartLineInput, ProductCatalogQuery, ProductSaveInput, SalesListQuery, SalesReturnRequest } from '../src/types/desktop-api.js'
import type { BranchActiveRequest, BranchCreateRequest, BranchUpdateRequest, TransferCancelRequest, TransferDispatchRequest, TransferQuery, TransferReceiveRequest } from '../src/types/branches.js'
import type { ReportQuery } from '../src/types/reports.js'
import { VertexiaDatabase } from './database/database.mjs'
import { AuthRepository } from './database/auth.mjs'
import { BackupService } from './backup.mjs'
import type { CustomerCollectRequest, CustomerCreateRequest, CustomerQuery, CustomerUpdateRequest, ExpensePostRequest, ExpenseQuery, ExpenseReverseRequest } from '../src/types/accounts.js'
import type { BackupRestoreRequest, CashCloseRequest, CashForceCloseRequest, CashHistoryQuery, CashMoveRequest } from '../src/types/recovery.js'
import { authorizeIpc, scopeOperation, licenseBranches } from './ipc-policy.mjs'
import { requiresTransactionLicense } from './licensing/policy.mjs'
import type { BusinessSetupInput, BusinessUpdateInput, StaffCreateInput, StaffUpdateInput } from '../src/types/auth.js'
import type { PurchaseReceiveRequest, StockAdjustmentRequest, SupplierDeleteRequest, SupplierPayRequest } from '../src/types/desktop-api.js'
import { DEFAULT_CLOUD_API_URL, HybridSyncEngine } from './sync/engine.mjs'
import { printRawReceipt, printRawTestReceipt } from './windowsRawPrinter.mjs'
import { listOutboxSummary, retryFailedOutboxEvents } from './sync/outbox.mjs'
import { CloudRemoteSessionManager } from './sync/remote-pos-adapter.mjs'

const moduleDirectory = dirname(fileURLToPath(import.meta.url))
const developmentUrl = !app.isPackaged ? process.env.VITE_DEV_SERVER_URL : undefined
const smokeTarget = !app.isPackaged ? process.env.VERTEXIA_SMOKE_TEST : undefined
if (smokeTarget && process.env.VERTEXIA_SMOKE_USER_DATA) app.setPath('userData', process.env.VERTEXIA_SMOKE_USER_DATA)
else if (!smokeTarget && !developmentUrl) app.setPath('userData', join(app.getPath('appData'), 'vertexia-retail-pos'))
if (developmentUrl) app.setName('Vertexia Retail POS Development')
app.setAppUserModelId('com.vertexia.retailpos')

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) app.quit()

const LAN_PORT = Number(process.env.PORT) || 8080
const LAN_HOST = process.env.HOST || '0.0.0.0'

function getLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces()
  const candidates: string[] = []
  for (const iface of Object.values(nets)) {
    if (!iface) continue
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal && addr.address) {
        candidates.push(addr.address)
      }
    }
  }
  return candidates.sort((a, b) => {
    const score = (ip: string) =>
      ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ? 2 : 3
    return score(a) - score(b)
  })
}

function getPrimaryLanIpv4(): string {
  return getLanIpv4Addresses()[0] || '127.0.0.1'
}

let mainWindow: BrowserWindow | null = null
let database: VertexiaDatabase | null = null
let databasePath = ''
let auth: AuthRepository | null = null
let backups: BackupService | null = null
let lanServer: {
  start: () => Promise<string>
  stop: () => Promise<void>
  syncServer?: { broadcast: (event: { type: string; branchId?: string; businessId?: string }) => void }
} | null = null
let syncEngine: HybridSyncEngine | null = null
let activeLanOrigin = ''
let appTray: Tray | null = null
let allowTrayQuit = false
let maintenance = false
let restoreNotice = ''
let smokeExportPath = ''
let licensing: LicenseClient | null = null
let cloudLicense: CloudLicenseClient | null = null
const remotePos = new CloudRemoteSessionManager({
  cloudUrl: process.env.VERTEXIA_CLOUD_API_URL || DEFAULT_CLOUD_API_URL,
  appVersion: app.getVersion(),
})
const remotePublicChannels = new Set([
  'auth:status',
  'auth:login',
  'auth:logout',
  'cloudLicense:status',
  'cloudLicense:register',
  'cloudLicense:activate',
  'cloudLicense:refresh',
  'licensing:status',
])
let smokeAuthority: LicenseAuthority | null = null
let smokeLicense: ReturnType<LicenseAuthority['issue']> | null = null
let smokeLicenseServer: ReturnType<typeof createLicenseServer> | null = null

function isPortInUseError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'EADDRINUSE')
}

async function isOwnedLocalInstance(userDataDir: string, port: number): Promise<boolean> {
  try {
    const raw = await readFile(join(userDataDir, 'lan-instance.json'), 'utf8')
    const parsed = JSON.parse(raw) as { pid?: unknown; port?: unknown; instanceSecret?: unknown }
    if (
      Number(parsed?.port) !== port ||
      !Number.isInteger(parsed?.pid) ||
      Number(parsed.pid) <= 0 ||
      typeof parsed?.instanceSecret !== 'string' ||
      !parsed.instanceSecret
    ) {
      return false
    }
    process.kill(Number(parsed.pid), 0)
    return await isExistingVertexiaInstance(port, parsed.instanceSecret)
  } catch {
    return false
  }
}

async function isExistingVertexiaInstance(port: number, instanceSecret?: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...(instanceSecret ? { 'x-vertexia-instance-proof': instanceSecret } : {}),
      },
      signal: AbortSignal.timeout(2000),
    })
    if (!response.ok) return false
    const payload = (await response.json()) as {
      service?: unknown
      status?: unknown
      instanceVerified?: unknown
    } | null
    if (!payload || typeof payload !== 'object' || payload.status !== 'ok') return false
    if (instanceSecret) {
      return payload.service === 'vertexia-retail-pos' && payload.instanceVerified === true
    }
    return payload.service === 'vertexia-retail-pos'
  } catch {
    return false
  }
}

function createAuth() { return new AuthRepository(database!.connection, undefined, channel => licensing!.authorize(channel)) }

function isDateRange(value: unknown): value is DashboardDateRange {
  return value === 'today' || value === 'yesterday' || value === 'this_week'
}

function isChartPeriod(value: unknown): value is DashboardChartPeriod {
  return value === 'today' || value === '7_days' || value === '30_days'
}

function validateDashboardQuery(value: unknown): DashboardQuery {
  if (!value || typeof value !== 'object') throw new Error('Invalid dashboard query.')
  const query = value as Partial<DashboardQuery>
  if (typeof query.branchId !== 'string' || !query.branchId) throw new Error('A branch is required.')
  if (!isDateRange(query.dateRange) || !isChartPeriod(query.chartPeriod)) throw new Error('Invalid dashboard filters.')
  return { branchId:query.branchId,dateRange:query.dateRange,chartPeriod:query.chartPeriod }
}

function trustedUrl(value: string): boolean {
  try {
    const candidate = new URL(value)
    candidate.hash = ''
    if (activeLanOrigin && candidate.origin === activeLanOrigin && candidate.pathname === '/') {
      return true
    }
    if (candidate.protocol === 'http:' && (candidate.port || '80') === String(LAN_PORT) && candidate.pathname === '/') {
      const allowedHosts = new Set(['127.0.0.1', 'localhost', ...getLanIpv4Addresses()])
      if (allowedHosts.has(candidate.hostname)) return true
    }
    const expected = developmentUrl ? new URL(developmentUrl.replace(/\/$/, '') + '/') : new URL(pathToFileURL(join(moduleDirectory, '../../dist/index.html')).href)
    expected.hash = ''
    return candidate.href === expected.href
  } catch { return false }
}

const channelSyncEvent: Record<string, string> = {
  'pos:complete-sale': 'sale:completed',
  'sales:create-return': 'sale:returned',
  'sales:create-manual-return': 'sale:returned',
  'products:save': 'product:updated',
  'products:toggle-status': 'product:updated',
  'products:delete': 'product:updated',
  'products:import-csv': 'product:updated',
  'retail:adjust-stock': 'inventory:changed',
  'retail:receive-purchase': 'purchase:received',
  'retail:pay-supplier': 'cash:updated',
  'retail:create-supplier': 'purchase:received',
  'retail:delete-supplier': 'purchase:received',
  'transfers:dispatch': 'transfer:dispatched',
  'transfers:receive': 'transfer:received',
  'transfers:cancel': 'transfer:cancelled',
  'pos:open-shift': 'shift:opened',
  'cash:close-shift': 'shift:closed',
  'cash:force-close': 'shift:closed',
  'cash:move': 'cash:updated',
  'customers:collect': 'cash:updated',
  'expenses:post': 'cash:updated',
  'expenses:reverse': 'cash:updated',
  'branches:create': 'branch:created',
  'branches:update': 'branch:updated',
  'branches:set-active': 'branch:updated',
  'auth:update-business': 'branch:updated',
}

function handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !trustedUrl(event.senderFrame.url)) throw new Error('Untrusted desktop request.')
    if (maintenance && channel !== 'auth:status') throw new Error(auth ? 'Data restore is in progress. Please wait before using the POS.' : restoreNotice || 'Data recovery requires support.')
    if (remotePos.isActive() && !remotePublicChannels.has(channel)) {
      if (channel === 'auth:change-password') {
        return listener(event, ...args)
      }
      try {
        remotePos.authorize(channel)
      } catch (error) {
        if (!remotePos.currentSession()) mainWindow.webContents.send('auth:session-expired')
        throw error
      }
      return remotePos.handleChannel(channel, args)
    }
    try { authorizeIpc(auth!, database!, channel, args) }
    catch (error) { if (!auth?.current()) mainWindow.webContents.send('auth:session-expired'); throw error }
    const session = auth?.current()
    licensing!.authorize(channel)
    if (requiresTransactionLicense(channel)) for (const id of licenseBranches(database!, channel, args, session?.branchId)) licensing!.authorize(channel, id)
    if (session) scopeOperation(channel, args, session.userId)
    const result = await listener(event, ...args)
    const eventType = channelSyncEvent[channel]
    if (eventType && lanServer?.syncServer && session) {
      lanServer.syncServer.broadcast({
        type: eventType,
        branchId: session.branchId,
        businessId: session.businessId,
      })
    }
    return result
  })
}

function reportBranches(query: ReportQuery) {
  const session = auth!.require('reports.read', query.branchId)
  const ids = query.allBranches ? session.branches.map(branch => branch.id) : [query.branchId]
  for (const id of ids) auth!.require('reports.read',id)
  return ids
}
let appZoomFactor = 1.0

function registerIpc() {
  ipcMain.handle('desktop-window-control', (_event, action) => controlDesktopWindow(String(action)))
  ipcMain.handle('desktop-window-state', () => getDesktopWindowState())
  ipcMain.handle('desktop-set-zoom', (_event, factor: number) => {
    if (typeof factor === 'number' && factor >= 0.5 && factor <= 3.0) {
      appZoomFactor = Math.round(factor * 100) / 100
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.setZoomFactor(appZoomFactor)
      }
    }
    return appZoomFactor
  })
  ipcMain.handle('desktop-get-zoom', () => appZoomFactor)
  ipcMain.handle('printer:get-list', async () => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) return []
    try {
      if (typeof mainWindow.webContents.getPrintersAsync === 'function') {
        return await mainWindow.webContents.getPrintersAsync()
      }
      const legacy = (mainWindow.webContents as unknown as { getPrinters?: () => unknown[] }).getPrinters
      return typeof legacy === 'function' ? legacy() : []
    } catch {
      return []
    }
  })
  ipcMain.handle('printer:raw-test', async (_event, payload: { printerName?: string } = {}) => {
    const printerName = String(payload?.printerName || '').trim()
    if (!printerName) return { success: false, reason: 'Printer name is required' }
    try {
      const output = await printRawTestReceipt(printerName)
      return { success: true, printerName, output }
    } catch (error) {
      return { success: false, printerName, reason: error instanceof Error ? error.message : 'Raw printer test failed' }
    }
  })
  ipcMain.handle('printer:print-raw', async (_event, payload: Record<string, unknown> = {}) => {
    const content = String(payload?.content || '')
    const printerName = String(payload?.printerName || '').trim()
    const paperSize = payload?.paperSize === '80mm' ? '80mm' : '58mm'
    const autoPrint = payload?.autoPrint !== false
    const logoDataUrl = typeof payload?.logoDataUrl === 'string' ? payload.logoDataUrl : ''
    const showLogoOnReceipt = payload?.showLogoOnReceipt !== false
    if (!content || !autoPrint) {
      return { success: false, reason: 'Receipt content unavailable or auto print disabled' }
    }
    try {
      let logoBitmap: { data: Buffer; width: number; height: number } | null = null
      if (showLogoOnReceipt && logoDataUrl.startsWith('data:image/')) {
        try {
          const image = nativeImage.createFromDataURL(logoDataUrl)
          if (!image.isEmpty()) {
            const { width, height } = image.getSize()
            const maxWidth = (paperSize === '80mm' ? 42 : 32) * 12
            const scale = Math.min(maxWidth / width, 260 / height)
            const resized = image.resize({
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
              quality: 'best',
            })
            const size = resized.getSize()
            logoBitmap = { data: resized.toBitmap(), ...size }
          }
        } catch {
          // Ignore invalid logo and print text receipt
        }
      }
      const output = await printRawReceipt(printerName, content, paperSize, logoBitmap)
      return { success: true, printerName, paperSize, output }
    } catch (error) {
      return { success: false, printerName, paperSize, reason: error instanceof Error ? error.message : 'Raw print failed' }
    }
  })
  ipcMain.handle('printer:print-receipt', async (_event, payload: Record<string, unknown> = {}) => {
    const content = String(payload?.content || '')
    const printerName = String(payload?.printerName || '').trim()
    const paperSize = payload?.paperSize === '80mm' ? '80mm' : '58mm'
    const autoPrint = payload?.autoPrint !== false
    const diagnostic = payload?.diagnostic === true
    const logoDataUrl = typeof payload?.logoDataUrl === 'string' ? payload.logoDataUrl : ''
    const printContent = diagnostic ? 'TEST RECEIPT\nLine 1\nLine 2\n1234567890' : content
    if (!printContent || !autoPrint) {
      return { success: false, reason: 'Receipt content unavailable or auto print disabled' }
    }
    const printWindow = new BrowserWindow({
      show: diagnostic,
      width: 400,
      height: 800,
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    })
    const pageWidth = paperSize === '80mm' ? '80mm' : '58mm'
    const pageSize = paperSize === '80mm' ? 'auto' : pageWidth
    const safeLogoDataUrl = /^data:image\/(?:png|jpe?g|webp);base64,/i.test(logoDataUrl) ? logoDataUrl : ''
    const logoMarkup = safeLogoDataUrl ? `<img class="receipt-logo" src="${safeLogoDataUrl}" alt="Receipt logo">` : ''
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      body { margin: 0; padding: 12px; font-family: monospace; font-size: 12px; line-height: 1.5; width: ${pageWidth}; }
      .receipt-logo { display: block; max-width: 100%; max-height: 220px; object-fit: contain; margin: 0 auto 8px; }
      pre { white-space: pre-wrap; word-break: break-word; margin: 0; }
      @page { size: ${pageSize}; margin: 0; }
    </style></head><body>${logoMarkup}<pre>${String(printContent).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre></body></html>`
    try {
      await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      await printWindow.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const options: Electron.WebContentsPrintOptions = {
        silent: true,
        printBackground: true,
        deviceName: printerName || undefined,
        margins: { marginType: 'none' },
      }
      await new Promise<void>((resolve, reject) => {
        printWindow.webContents.print(options, (success, failureReason) => {
          if (success) resolve()
          else reject(new Error(failureReason || 'Printer did not accept the receipt'))
        })
      })
      return { success: true, printerName: printerName || 'default', paperSize }
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : 'Receipt print failed', printerName: printerName || 'default', paperSize }
    } finally {
      if (!printWindow.isDestroyed()) printWindow.close()
    }
  })
  handle('licensing:status', () => licensing!.status())
  handle('licensing:activate', (_event, key) => licensing!.activate(key))
  handle('licensing:refresh', () => licensing!.refresh())
  handle('cloudLicense:status', () => cloudLicense!.inspect())
  handle('cloudLicense:register', (_event, reg) => cloudLicense!.register(reg as CloudRegistration))
  handle('cloudLicense:activate', async (_event, key, businessId) => {
    const result = await cloudLicense!.activate(String(key), businessId ? String(businessId) : undefined)
    if (!auth!.status().needsSetup && syncEngine?.status().linked) {
      const receipt = cloudLicense!.getSignedReceipt()
      if (receipt) {
        void syncEngine.syncLicenseIdentity(receipt).catch(() => {})
      }
    }
    return result
  })
  handle('cloudLicense:refresh', async () => {
    const current = cloudLicense!.inspect()
    if (!current.accessAllowed && !cloudLicense!.getSignedReceipt() && remotePos.isActive()) {
      const remoteSession = remotePos.currentSession()
      const token = remotePos.getAccessToken()
      if (remoteSession?.role === 'Owner' && token) {
        return cloudLicense!.activateAutomatic(
          remotePos.getCloudUrl(),
          token,
          remotePos.getLicenseRegistration()?.businessId,
        )
      }
    }
    return cloudLicense!.refresh()
  })
  handle('branches:list', () => database!.branches.list())
  handle('branches:create', (_event, request) => database!.branches.create(request as BranchCreateRequest))
  handle('branches:update', (_event, request) => database!.branches.update(request as BranchUpdateRequest))
  handle('branches:set-active', (_event, request) => database!.branches.setActive(request as BranchActiveRequest))
  handle('transfers:list', (_event, query) => database!.transfers.list(query as TransferQuery))
  handle('transfers:detail', (_event, branchId, id) => database!.transfers.detail(requiredId(branchId),requiredId(id)))
  handle('transfers:dispatch', (_event, request) => database!.transfers.dispatch(request as TransferDispatchRequest))
  handle('transfers:receive', (_event, request) => database!.transfers.receive(request as TransferReceiveRequest))
  handle('transfers:cancel', (_event, request) => database!.transfers.cancel(request as TransferCancelRequest))
  handle('reports:snapshot', (_event, query) => database!.reports.snapshot(query as ReportQuery,reportBranches(query as ReportQuery)))
  handle('reports:valuation', (_event, branchId) => database!.reports.valuation(requiredId(branchId)))
  handle('reports:export-csv', async (_event, input) => {
    const query=input as ReportQuery,caller=auth!.current()!.userId
    // Validate before opening a dialog and re-check the session after it closes.
    database!.reports.snapshot(query,reportBranches(query))
    const result=smokeTarget==='reports' ? {canceled:false,filePath:join(app.getPath('userData'),'reports.csv')} : await dialog.showSaveDialog(mainWindow!,{title:'Export report',defaultPath:'vertexia-'+query.section+'-'+query.dateFrom+'.csv',filters:[{name:'CSV file',extensions:['csv']}]})
    if(result.canceled||!result.filePath)return{canceled:true}
    authorizeIpc(auth!,database!,'reports:export-csv',[query])
    if(auth!.current()!.userId!==caller)throw new Error('Session changed. Export was cancelled.')
    if(!result.filePath.toLowerCase().endsWith('.csv'))throw new Error('Save this report as a .csv file.')
    await writeFile(result.filePath,database!.reports.exportCsv(query,reportBranches(query)),'utf8')
    return{canceled:false,path:result.filePath}
  })
  handle('customers:list', (_event, query) => database!.accounts.customers(query as CustomerQuery))
  handle('customers:detail', (_event, branchId, customerId, page) => database!.accounts.customerDetail(requiredId(branchId), requiredId(customerId), page === undefined ? 1 : requiredInteger(page, 'page')))
  handle('customers:receipt', (_event, branchId, receiptId) => database!.accounts.receipt(requiredId(branchId), requiredId(receiptId)))
  handle('customers:create', (_event, request) => database!.accounts.createCustomer(request as CustomerCreateRequest))
  handle('customers:update', (_event, request) => database!.accounts.updateCustomer(request as CustomerUpdateRequest))
  handle('customers:collect', (_event, request) => database!.accounts.collect(request as CustomerCollectRequest))
  handle('expenses:list', (_event, query) => database!.accounts.expenses(query as ExpenseQuery))
  handle('expenses:post', (_event, request) => database!.accounts.postExpense(request as ExpensePostRequest))
  handle('expenses:reverse', (_event, request) => database!.accounts.reverseExpense(request as ExpenseReverseRequest))
  handle('cash:get-snapshot', (_event, branchId, range) => database!.cash.snapshot(requiredId(branchId), auth!.current()!.role === 'Cashier' ? auth!.current()!.userId : undefined, range as CashHistoryQuery | undefined))
  handle('cash:close-shift', (_event, request) => database!.cash.close(request as CashCloseRequest))
  handle('cash:move', (_event, request) => database!.cash.move(request as CashMoveRequest))
  handle('cash:force-close', (_event, request) => database!.cash.forceClose(request as CashForceCloseRequest))
  handle('backup:get-status', () => backups!.status())
  handle('backup:create', () => backups!.create())
  handle('backup:export', async (_event, id) => {
    const caller = auth!.require('backup.manage').userId
    const record = backups!.status().records.find(record => record.id === requiredId(id))
    if (!record) throw new Error('Backup is unavailable.')
    const result = smokeTarget === 'recovery' ? { canceled: false, filePath: join(app.getPath('userData'), 'exported-smoke-backup.sqlite') } : await dialog.showSaveDialog(mainWindow!, { title: 'Save a backup copy', defaultPath: record.fileName, filters: [{ name: 'Vertexia SQLite backup', extensions: ['sqlite'] }] })
    if (result.canceled || !result.filePath) return { canceled: true }
    if (auth!.require('backup.manage').userId !== caller) throw new Error('Session changed. Export was cancelled.')
    const exported = await backups!.export(record.id, result.filePath)
    if (smokeTarget === 'recovery') smokeExportPath = exported.path
    return { canceled: false, path: exported.path }
  })
  handle('backup:preview', async () => {
    const caller = auth!.require('backup.manage').userId
    const result = smokeTarget === 'recovery' ? { canceled: false, filePaths: [smokeExportPath] } : await dialog.showOpenDialog(mainWindow!, { title: 'Choose a Vertexia backup to review', properties: ['openFile'], filters: [{ name: 'Vertexia SQLite backup', extensions: ['sqlite'] }] })
    if (result.canceled || !result.filePaths[0]) return { canceled: true }
    if (auth!.require('backup.manage').userId !== caller) throw new Error('Session changed. Restore selection was cancelled.')
    return { canceled: false, summary: await backups!.preview(result.filePaths[0], caller) }
  })
  handle('backup:cancel', (_event, token) => backups!.cancel(requiredId(token), auth!.current()!.userId))
  handle('backup:restore', async (_event, input) => {
    const request = input as BackupRestoreRequest
    if (!request || typeof request !== 'object') throw new Error('Invalid restore request.')
    const ownerId = await auth!.verifyForRestore(request.currentPassword)
    let result: { safetyBackupPath: string }
    try { result = await backups!.restore(request, ownerId, {
      authorize: () => { if (auth!.require('backup.manage').userId !== ownerId) throw new Error('Session changed. Restore was cancelled.') },
      close: () => { auth!.logout(); database!.close(); database = null; auth = null },
      reopen: () => { database = new VertexiaDatabase(databasePath); auth = createAuth() },
      setMaintenance: value => { maintenance = value },
      quiesce: () => auth!.whenIdle(),
    })
    } catch (error) {
      if (!auth?.current()) {
        restoreNotice = error instanceof Error ? error.message : 'Restore did not complete.'
        if (auth) restoreNotice += ' Sign in again to inspect the retained data.'
        mainWindow!.webContents.send('auth:session-expired')
      }
      throw error
    }
    restoreNotice = `Backup restored. Sign in using the owner credentials from that backup. Safety copy: ${result.safetyBackupPath}`
    mainWindow!.webContents.send('auth:session-expired')
    return result
  })
  handle('auth:status', () => {
    if (remotePos.isActive()) {
      return { ...remotePos.getAuthStatus(), notice: restoreNotice }
    }
    return { ...(auth?.status() ?? { needsSetup: false, businessName: 'Vertexia data recovery', session: null }), notice: restoreNotice }
  })
  handle('auth:setup', async (_event, input) => {
    cloudLicense?.clearReceiptCache()
    syncEngine?.resetRegistrationState()
    const session = await auth!.setup(input as BusinessSetupInput)
    return session
  })
  handle('auth:login', async (_event, username, password) => {
    if (remotePos.isActive()) {
      throw new Error('Sign out before switching accounts.')
    }
    const localStatus = auth!.status()
    if (localStatus.needsSetup) {
      const session = await remotePos.login(String(username ?? ''), String(password ?? ''))
      const reg = remotePos.getLicenseRegistration()
      if (reg && cloudLicense) {
        const existingReg = cloudLicense.getRegistration()
        if (!existingReg?.businessId || existingReg.businessId !== reg.businessId) {
          cloudLicense.saveRegistration(reg)
        }
      }
      if (cloudLicense && !cloudLicense.inspect().accessAllowed && session.role === 'Owner') {
        const token = remotePos.getAccessToken()
        if (token) {
          try {
            await cloudLicense.activateAutomatic(remotePos.getCloudUrl(), token, reg?.businessId)
          } catch (err: any) {
            const code = String(err?.code || '')
            if (['SUSPENDED', 'EXPIRED', 'DEVICE_RELEASED', 'NO_LICENSE', 'PRODUCT_MISMATCH'].includes(code)) {
              await remotePos.logout().catch(() => {})
              throw new Error(err?.message || 'License is not active. Contact Vertexia.')
            }
            console.warn(
              '[CloudLicense] Automatic keyless activation on Owner login did not complete:',
              err instanceof Error ? err.message : String(err),
            )
          }
        }
      }
      restoreNotice = ''
      return session
    }
    const session = await auth!.login(username, password)
    restoreNotice = ''
    if (
      session.role === 'Owner' &&
      syncEngine &&
      cloudLicense?.getSignedReceipt()
    ) {
      const receipt = cloudLicense.getSignedReceipt() || ''
      if (!syncEngine.status().linked) {
        const instRow = database!.connection.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get() as { value?: string } | undefined
        const installationId = String(instRow?.value || '')
        if (installationId && receipt) {
          void syncEngine.autoConnectWithLocalOwner({
            username: String(username ?? ''),
            password: String(password ?? ''),
            licenseReceipt: receipt,
            installationId,
          }).catch((err: unknown) => {
            console.warn('[CloudSync] Auto-connect on Owner login skipped:', err instanceof Error ? err.message : String(err))
          })
        }
      } else if (receipt) {
        void syncEngine.syncLicenseIdentity(receipt).catch(() => {})
      }
    }
    if (session.role === 'Owner' && syncEngine?.status().linked) {
      void syncEngine.syncOwnerCredentials().catch(() => {})
    }
    return session
  })
  handle('auth:logout', async () => {
    if (remotePos.isActive()) {
      await remotePos.logout()
      return
    }
    return auth!.logout()
  })
  handle('auth:select-branch', (_event, branchId) => auth!.selectBranch(requiredId(branchId)))
  handle('auth:list-users', () => auth!.listUsers())
  handle('auth:create-user', (_event, input) => auth!.createUser(input as StaffCreateInput))
  handle('auth:update-user', (_event, input) => auth!.updateUser(input as StaffUpdateInput))
  handle('auth:delete-user', (_event, userId) => {
    if (remotePos.isActive()) {
      remotePos.authorize('auth:delete-user')
      return remotePos.handleChannel('auth:delete-user', [requiredId(userId)])
    }
    return auth!.deleteUser(requiredId(userId))
  })
  handle('auth:reset-password', (_event, userId, password) => auth!.resetPassword(requiredId(userId), password as string))
  handle('auth:change-password', async (_event, current, next) => {
    if (remotePos.isActive()) {
      return remotePos.changePassword(String(current ?? ''), String(next ?? ''))
    }
    const updated = await auth!.changePassword(current as string, next as string)
    if (updated.role === 'Owner' && syncEngine?.status().linked) {
      void syncEngine.syncOwnerCredentials().catch(() => {})
    }
    return updated
  })
  handle('auth:verify-password', (_event, secret) => {
    if (remotePos.isActive()) {
      remotePos.authorize('auth:verify-password')
      return remotePos.handleChannel('auth:verify-password', [secret])
    }
    return auth!.verifyCurrentPassword(secret as string)
  })
  handle('auth:update-business', (_event, input) => {
    if (remotePos.isActive()) {
      remotePos.authorize('auth:update-business')
      return remotePos.handleChannel('auth:update-business', [input])
    }
    return auth!.updateBusinessProfile(input as BusinessUpdateInput)
  })
  handle('sync:get-status', () => {
    const instRow = database!.connection.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get() as { value?: string } | undefined
    return {
      shopUuid: database!.shopUuid,
      installationId: String(instRow?.value || ''),
      licenseId: cloudLicense?.inspect()?.license_id || null,
      ...listOutboxSummary(database!.connection),
      engine: syncEngine
        ? syncEngine.status()
        : { enabled: false, linked: false, registered: false, cloudUrl: DEFAULT_CLOUD_API_URL, defaultCloudUrl: DEFAULT_CLOUD_API_URL },
    }
  })
  handle('sync:set-cloud-url', (_event, cloudUrl) => {
    if (!syncEngine) throw new Error('Cloud sync engine is not active.')
    syncEngine.setCloudUrl(String(cloudUrl ?? ''))
    return {
      shopUuid: database!.shopUuid,
      ...listOutboxSummary(database!.connection),
      engine: syncEngine.status(),
    }
  })
  handle('sync:link-cloud', async (_event, input) => {
    if (!syncEngine) throw new Error('Cloud sync engine is not active.')
    const req = (input ?? {}) as { email?: string; password?: string; cloudUrl?: string }
    const linked = await syncEngine.linkWithOwnerCredentials({
      email: String(req.email ?? ''),
      password: String(req.password ?? ''),
      cloudUrl: req.cloudUrl ? String(req.cloudUrl) : undefined,
    })
    return {
      ...linked,
      ...listOutboxSummary(database!.connection),
      engine: syncEngine.status(),
    }
  })
  handle('sync:bootstrap-cloud', async (_event, input) => {
    if (!syncEngine) throw new Error('Cloud sync engine is not active.')
    const req = (input ?? {}) as {
      username?: string
      password?: string
      bootstrapAuthToken?: string
      cloudUrl?: string
      licenseReceipt?: string
      installationId?: string
    }
    const instRow = database!.connection.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get() as { value?: string } | undefined
    const receipt = req.licenseReceipt?.trim() || cloudLicense?.getSignedReceipt() || ''
    const installationId = req.installationId?.trim() || String(instRow?.value || '')
    const result = await syncEngine.bootstrapWithLocalOwner({
      username: String(req.username ?? ''),
      password: String(req.password ?? ''),
      bootstrapAuthToken: String(req.bootstrapAuthToken ?? ''),
      licenseReceipt: receipt,
      installationId,
      cloudUrl: req.cloudUrl ? String(req.cloudUrl) : undefined,
    })
    return {
      ...result,
      ...listOutboxSummary(database!.connection),
      engine: syncEngine.status(),
    }
  })
  handle('sync:auto-connect', async (_event, input) => {
    if (!syncEngine) throw new Error('Cloud sync engine is not active.')
    const req = (input ?? {}) as {
      username?: string
      password?: string
      cloudUrl?: string
      licenseReceipt?: string
      installationId?: string
    }
    const instRow = database!.connection.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get() as { value?: string } | undefined
    const receipt = req.licenseReceipt?.trim() || cloudLicense?.getSignedReceipt() || ''
    const installationId = req.installationId?.trim() || String(instRow?.value || '')
    const result = await syncEngine.autoConnectWithLocalOwner({
      username: String(req.username ?? ''),
      password: String(req.password ?? ''),
      licenseReceipt: receipt,
      installationId,
      cloudUrl: req.cloudUrl ? String(req.cloudUrl) : undefined,
    })
    return {
      ...result,
      ...listOutboxSummary(database!.connection),
      engine: syncEngine.status(),
    }
  })
  handle('sync:trigger', async () => {
    if (!syncEngine) return { synced: false, reason: 'Cloud sync engine is not active.' }
    return syncEngine.triggerNow()
  })
  handle('sync:retry-failed', async () => {
    const retriedCount = retryFailedOutboxEvents(database!.connection, new Date().toISOString())
    const triggered = syncEngine ? await syncEngine.triggerNow() : null
    return { ok: true, retriedCount, triggered }
  })
  handle('retail:get-snapshot', (_event, branchId: unknown) => database!.retail.getSnapshot(requiredId(branchId)))
  handle('retail:adjust-stock', (_event, request: unknown) => database!.retail.adjustStock(request as StockAdjustmentRequest))
  handle('retail:receive-purchase', (_event, request: unknown) => database!.retail.receivePurchase(request as PurchaseReceiveRequest))
  handle('retail:pay-supplier', (_event, request: unknown) => database!.retail.paySupplier(request as SupplierPayRequest))
  handle('retail:create-supplier', (_event, input: unknown, phone?: unknown) => database!.retail.createSupplier(input as any, phone as string | undefined))
  handle('retail:delete-supplier', (_event, request: unknown) => database!.retail.deleteSupplier(request as SupplierDeleteRequest))
  handle('dashboard:get-snapshot', (_event, query: unknown) => {
    const result = database!.getDashboardSnapshot(validateDashboardQuery(query))
    result.branches = result.branches.filter(branch => auth!.current()!.branches.some(assigned => assigned.id === branch.id))
    return result
  })
  handle('dashboard:search', (_event, term: unknown, branchId: unknown) => {
    if (typeof term !== 'string' || typeof branchId !== 'string') throw new Error('Invalid search request.')
    return database!.search(term.slice(0, 100), branchId)
  })
  handle('system:get-database-path', () => databasePath)
  handle('system:get-support-info', async () => {
    let dbBytes: number | null = null
    try {
      if (databasePath) {
        const info = await stat(databasePath)
        dbBytes = info.size
      }
    } catch {
      dbBytes = null
    }
    let cloud = null
    try {
      cloud = cloudLicense?.inspect() ?? null
    } catch {
      cloud = null
    }
    const local = licensing?.status() ?? null
    const session = auth?.current()
    const lanUrl = activeLanOrigin || `http://${getPrimaryLanIpv4()}:${LAN_PORT}`
    return {
      appVersion: app.getVersion(),
      os: `${os.type()} ${os.release()} (${process.platform} ${process.arch})`,
      databaseSizeBytes: dbBytes,
      licenseId: cloud?.license_id || local?.licenseId || 'Unregistered',
      licenseStatus: cloud?.status || local?.state || 'Unknown',
      licenseExpiryDate: cloud?.expires_at ?? local?.expiresAt ?? null,
      deviceId: cloud?.deviceId || local?.deviceId || os.hostname(),
      shopName: session?.businessName || local?.customerName || '',
      lanUrl,
      lanPort: LAN_PORT,
    }
  })
  handle('system:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !/^https:\/\/(wa\.me|api\.whatsapp\.com)\//i.test(url)) {
      throw new Error('Only WhatsApp support links can be opened externally.')
    }
    await shell.openExternal(url)
    return { opened: true }
  })
  handle('pos:get-bootstrap', (_event, branchId: unknown) => {
    const data = database!.getPosBootstrap(requiredId(branchId))
    if (data.activeShiftId && auth!.current()!.role === 'Cashier') {
      const owner = database!.connection.prepare('SELECT cashier_id FROM cash_shifts WHERE id=?').get(data.activeShiftId)
      if (owner?.cashier_id !== auth!.current()!.userId) data.activeShiftId = null
    }
    return data
  })
  handle('pos:complete-sale', (_event, request: unknown) => database!.completePosSale(request as PosCompleteSaleRequest))
  handle('pos:hold-sale', (_event, branchId: unknown, customerId: unknown, lines: unknown) => database!.holdPosSale(requiredId(branchId),requiredId(customerId),lines as PosCartLineInput[]))
  handle('pos:resume-held-sale', (_event, id: unknown) => database!.resumePosSale(requiredId(id)))
  handle('pos:delete-held-sale', (_event, id: unknown) => database!.deleteHeldPosSale(requiredId(id)))
  handle('pos:open-shift', (_event, branchId: unknown, openingCashPaisa: unknown, operationId: unknown, note: unknown, counterId: unknown) => database!.openPosShift(requiredId(branchId),requiredInteger(openingCashPaisa,'opening cash'),operationId as string | undefined, typeof note === 'string' ? note : undefined, typeof counterId === 'string' ? counterId : undefined))
  handle('pos:create-product', (_event, branchId: unknown, input: unknown) => {
    const result = database!.createPosProduct(requiredId(branchId),input as PosCreateProductInput)
    void syncEngine?.triggerNow().catch(() => {})
    return result
  })
  handle('pos:create-customer', (_event, input: unknown) => database!.createPosCustomer(input as PosCreateCustomerInput))
  handle('products:list', (_event, query: unknown) => database!.listProducts(query as ProductCatalogQuery))
  handle('products:save', (_event, branchId: unknown, input: unknown) => {
    const result = database!.saveProduct(requiredId(branchId),input as ProductSaveInput)
    void syncEngine?.triggerNow().catch(() => {})
    return result
  })
  handle('products:toggle-status', (_event, branchId: unknown, id: unknown) => {
    const result = database!.toggleProductStatus(requiredId(branchId),requiredId(id))
    void syncEngine?.triggerNow().catch(() => {})
    return result
  })
  handle('products:delete', (_event, branchId: unknown, id: unknown) => {
    const result = database!.deleteProduct(requiredId(branchId),requiredId(id))
    void syncEngine?.triggerNow().catch(() => {})
    return result
  })
  handle('products:import-csv', (_event, branchId: unknown, csv: unknown) => {
    if(typeof csv!=='string') throw new Error('Invalid CSV file.')
    const result = database!.importProductsCsv(requiredId(branchId),csv)
    void syncEngine?.triggerNow().catch(() => {})
    return result
  })
  handle('products:export-csv', async (_event, branchId: unknown) => {
    const result=await dialog.showSaveDialog(mainWindow!,{ title:'Export Products',defaultPath:`vertexia-products-${new Date().toISOString().slice(0,10)}.csv`,filters:[{name:'CSV file',extensions:['csv']}] })
    if(result.canceled||!result.filePath) return {canceled:true}
    authorizeIpc(auth!, database!, 'products:export-csv', [branchId])
    await writeFile(result.filePath,database!.exportProductsCsv(requiredId(branchId)),'utf8')
    return {canceled:false,path:result.filePath}
  })
  handle('sales:get-snapshot', (_event, query:unknown) => database!.getSalesSnapshot(query as SalesListQuery))
  handle('sales:get-detail', (_event, branchId:unknown, saleId:unknown) => {
    const result = database!.getSalesDetail(requiredId(branchId),requiredId(saleId))
    if (!auth!.current()!.permissions.includes('dashboard.read')) result.costPaisa = 0
    return result
  })
  handle('sales:find-by-invoice', (_event, branchId:unknown, invoiceNumber:unknown) => {
    if (typeof invoiceNumber !== 'string') throw new Error('Invalid invoice query.')
    const result = database!.findSaleByInvoiceNumber(requiredId(branchId), invoiceNumber)
    if (result && !auth!.current()!.permissions.includes('dashboard.read')) result.costPaisa = 0
    return result
  })
  handle('sales:create-return', (_event, request:unknown) => database!.createSalesReturn(request as SalesReturnRequest))
  handle('sales:create-manual-return', (_event, request:unknown) => database!.createManualReturn(request as any))
  handle('sales:list-returns', (_event, query:unknown) => database!.getReturnsList(query as any))
  handle('sales:export-csv', async (_event, query:unknown) => {
    const salesQuery=query as SalesListQuery
    const result=await dialog.showSaveDialog(mainWindow!,{title:'Export Sales',defaultPath:`vertexia-sales-${new Date().toISOString().slice(0,10)}.csv`,filters:[{name:'CSV file',extensions:['csv']}]})
    if(result.canceled||!result.filePath)return{canceled:true}
    authorizeIpc(auth!, database!, 'sales:export-csv', [query])
    await writeFile(result.filePath,database!.exportSalesCsv(salesQuery),'utf8')
    return{canceled:false,path:result.filePath}
  })
}

function requiredId(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 100) throw new Error('Invalid identifier.')
  return value
}

function requiredInteger(value: unknown, label: string) {
  if (!Number.isInteger(value) || Number(value) < 0) throw new Error(`Invalid ${label}.`)
  return Number(value)
}

let windowControlQueue: Promise<unknown> = Promise.resolve()
let normalWindowBounds: Electron.Rectangle | null = null

const getDesktopWindowState = () =>
  !mainWindow || mainWindow.isDestroyed()
    ? null
    : {
        maximized: mainWindow.isMaximized(),
        fullscreen: mainWindow.isFullScreen(),
        minimized: mainWindow.isMinimized(),
        version: app.getVersion(),
      }

const changeFullscreen = (window: BrowserWindow, enabled: boolean) => {
  if (window.isFullScreen() === enabled) return Promise.resolve()
  return new Promise<void>((resolve) => {
    window.once((enabled ? 'enter-full-screen' : 'leave-full-screen') as any, () => setImmediate(resolve))
    window.setFullScreen(enabled)
  })
}

const changeMaximized = (window: BrowserWindow, enabled: boolean) => {
  if (window.isMaximized() === enabled) return Promise.resolve()
  return new Promise<void>((resolve) => {
    window.once((enabled ? 'maximize' : 'unmaximize') as any, () => setImmediate(resolve))
    if (enabled) window.maximize()
    else window.unmaximize()
  })
}

const restoreNormalWindow = async (window: BrowserWindow) => {
  await changeFullscreen(window, false)
  await changeMaximized(window, false)
  const workArea = screen.getDisplayMatching(window.getBounds()).workArea
  const saved = normalWindowBounds || window.getNormalBounds()
  const width = Math.min(saved.width, workArea.width)
  const height = Math.min(saved.height, workArea.height)
  window.setBounds({
    width,
    height,
    x: Math.max(workArea.x, Math.min(saved.x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(saved.y, workArea.y + workArea.height - height)),
  })
}

const controlDesktopWindow = (action: string) => {
  const operation = windowControlQueue.then(async () => {
    const window = mainWindow
    if (!window || window.isDestroyed()) return null
    try {
      if (action === 'minimize') {
        if (window.isFullScreen()) await restoreNormalWindow(window)
        window.minimize()
      } else if (action === 'toggle-fullscreen' || action === 'enter-fullscreen') {
        const enabled = action === 'enter-fullscreen' || !window.isFullScreen()
        if (enabled) {
          normalWindowBounds = window.isMaximized() ? window.getNormalBounds() : window.getBounds()
          await changeFullscreen(window, true)
        } else {
          await restoreNormalWindow(window)
        }
      } else if (action === 'toggle-maximize') {
        if (window.isFullScreen() || window.isMaximized()) await restoreNormalWindow(window)
        else await changeMaximized(window, true)
      } else if (action === 'close') {
        window.close()
      }
      return getDesktopWindowState()
    } catch (e) {
      console.warn('Window control error:', e)
      return null
    }
  })
  windowControlQueue = operation.catch(() => {})
  return operation
}

async function createWindow() {
  const initialHash = smokeTarget === 'licensing' ? 'license' : smokeTarget === 'branches' ? 'branches' : smokeTarget === 'reports' ? 'reports' : smokeTarget === 'accounts' ? 'customers' : smokeTarget === 'recovery' ? 'cash-shifts' : smokeTarget === 'retail' ? 'purchases' : smokeTarget === 'pos' || smokeTarget === 'products' ? smokeTarget : 'dashboard'
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 360,
    minHeight: 640,
    show: false,
    frame: false,
    thickFrame: true,
    icon: join(moduleDirectory, '../../public/retail-pos-icon.png'),
    backgroundColor: '#f8fafc',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(moduleDirectory, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !smokeTarget,
    },
  })
  try {
    mainWindow.setIcon(join(moduleDirectory, '../../public/retail-pos-icon.png'))
  } catch {}
  mainWindow.webContents.setWindowOpenHandler(() => ({ action:'deny' }))
  mainWindow.webContents.setVisualZoomLevelLimits(1, 3).catch(() => {})
  mainWindow.webContents.on('zoom-changed', (_event, zoomDirection) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const current = mainWindow.webContents.getZoomFactor()
    const next = zoomDirection === 'in' ? Math.min(2.0, current + 0.05) : Math.max(0.65, current - 0.05)
    appZoomFactor = Math.round(next * 100) / 100
    mainWindow.webContents.setZoomFactor(appZoomFactor)
    mainWindow.webContents.send('desktop-zoom-changed', appZoomFactor)
  })
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F11' && input.type === 'keyDown' && !input.isAutoRepeat) {
      event.preventDefault()
      controlDesktopWindow('toggle-fullscreen').catch(() => {})
      return
    }
    if ((input.control || input.meta) && input.type === 'keyDown' && mainWindow && !mainWindow.isDestroyed()) {
      if (input.key === '=' || input.key === '+' || input.code === 'NumpadAdd' || input.code === 'Equal') {
        const factor = Math.min(2.0, mainWindow.webContents.getZoomFactor() + 0.05)
        appZoomFactor = Math.round(factor * 100) / 100
        mainWindow.webContents.setZoomFactor(appZoomFactor)
        mainWindow.webContents.send('desktop-zoom-changed', appZoomFactor)
        event.preventDefault()
      } else if (input.key === '-' || input.key === '_' || input.code === 'NumpadSubtract' || input.code === 'Minus') {
        const factor = Math.max(0.65, mainWindow.webContents.getZoomFactor() - 0.05)
        appZoomFactor = Math.round(factor * 100) / 100
        mainWindow.webContents.setZoomFactor(appZoomFactor)
        mainWindow.webContents.send('desktop-zoom-changed', appZoomFactor)
        event.preventDefault()
      } else if (input.key === '0' || input.code === 'Numpad0' || input.code === 'Digit0') {
        appZoomFactor = 1.0
        mainWindow.webContents.setZoomFactor(1.0)
        mainWindow.webContents.send('desktop-zoom-changed', 1.0)
        event.preventDefault()
      }
    }
  })
  const reassertZoom = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    try {
      mainWindow.webContents.setZoomFactor(appZoomFactor)
    } catch {}
  }
  mainWindow.on('restore', reassertZoom)
  mainWindow.on('focus', reassertZoom)
  mainWindow.on('show', reassertZoom)
  mainWindow.webContents.on('did-finish-load', reassertZoom)
  const publishWindowState = () => {
    setImmediate(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('desktop-window-state-changed', getDesktopWindowState())
    })
  }
  mainWindow.on('maximize', publishWindowState)
  mainWindow.on('unmaximize', publishWindowState)
  mainWindow.on('enter-full-screen', publishWindowState)
  mainWindow.on('leave-full-screen', publishWindowState)
  mainWindow.on('minimize', publishWindowState)
  mainWindow.on('restore', publishWindowState)

  const rememberNormalBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (!mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
      normalWindowBounds = mainWindow.getBounds()
    }
  }
  mainWindow.on('move', rememberNormalBounds)
  mainWindow.on('resize', rememberNormalBounds)
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error(`Vertexia preload failed at ${preloadPath}:`, error)
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = trustedUrl(url)
    if (!allowed) event.preventDefault()
  })
  mainWindow.once('ready-to-show', () => { if (!smokeTarget) mainWindow?.show() })
  if (developmentUrl) {
    await mainWindow.loadURL(`${developmentUrl}/#${initialHash}`)
  } else if (!smokeTarget) {
    const lanUrl = activeLanOrigin || `http://${getPrimaryLanIpv4()}:${LAN_PORT}`
    try {
      await mainWindow.loadURL(`${lanUrl}/#${initialHash}`)
    } catch {
      try {
        await mainWindow.loadURL(`http://127.0.0.1:${LAN_PORT}/#${initialHash}`)
      } catch {
        await mainWindow.loadFile(join(moduleDirectory, '../../dist/index.html'), { hash: initialHash })
      }
    }
  } else {
    await mainWindow.loadFile(join(moduleDirectory, '../../dist/index.html'), { hash: initialHash })
  }

  if (smokeTarget) {
    try {
      if (smokeTarget === 'retail' || smokeTarget === 'auth' || smokeTarget === 'recovery' || smokeTarget === 'accounts' || smokeTarget === 'reports' || smokeTarget === 'branches') await mainWindow.webContents.session.enableNetworkEmulation({ offline:true })
      await mainWindow.webContents.executeJavaScript(await readFile(join(moduleDirectory, '../../scripts/auth-browser-setup.js'), 'utf8'))
    } catch (error) { console.error('VERTEXIA_AUTH_SETUP_FAILED', error); app.exit(1); return }
  }
  if (smokeTarget === 'licensing') {
    try {
      const script = await readFile(join(moduleDirectory, '../../scripts/licensing-browser-smoke.js'), 'utf8')
      const run = (phase: string, value = '') => mainWindow!.webContents.executeJavaScript('(' + script + ')(' + JSON.stringify(phase) + ',' + JSON.stringify(phase === 'activate' ? smokeLicense!.activationKey : value) + ')')
      const activation = await run('activate')
      const testBranchId = await run('branch-create') as string
      await licensing!.refresh()
      const testBranch = smokeAuthority!.db.prepare('SELECT id FROM company_branches WHERE local_id=?').get(testBranchId)!
      smokeAuthority!.changeBranchStatus(String(testBranch.id), 'suspended', 'Desktop smoke individual branch lock')
      const branchLock = await run('branch-lock', testBranchId)
      smokeAuthority!.changeBranchStatus(String(testBranch.id), 'active', 'Desktop smoke individual branch unlock')
      const branchUnlock = await run('branch-unlock', testBranchId)
      smokeAuthority!.changeStatus(smokeLicense!.licenseId, 'suspended', 'Desktop smoke suspension')
      const suspension = await run('suspend')
      smokeAuthority!.renew(smokeLicense!.licenseId, Date.now() + 60 * 86400000, 'Desktop smoke renewal')
      smokeAuthority!.changeStatus(smokeLicense!.licenseId, 'active', 'Desktop smoke resume')
      const renewal = await run('renew')
      smokeLicenseServer!.close(); smokeLicenseServer = null
      const offline = await run('offline')
      if (process.env.VERTEXIA_SMOKE_SCREENSHOT) await writeFile(process.env.VERTEXIA_SMOKE_SCREENSHOT, (await mainWindow.webContents.capturePage()).toPNG())
      console.log('VERTEXIA_LICENSING_SMOKE', JSON.stringify({ activation, branchLock, branchUnlock, suspension, renewal, offline }))
      app.exit(0)
    } catch (error) { console.error('VERTEXIA_LICENSING_SMOKE_FAILED', error); app.exit(1) }
    return
  }
  if (smokeTarget === 'retail' || smokeTarget === 'auth' || smokeTarget === 'recovery' || smokeTarget === 'accounts' || smokeTarget === 'reports' || smokeTarget === 'branches') {
    try {
      await mainWindow.webContents.session.enableNetworkEmulation({ offline:true })
      const script = await readFile(join(moduleDirectory, smokeTarget === 'branches' ? '../../scripts/branches-browser-smoke.js' : smokeTarget === 'reports' ? '../../scripts/reports-browser-smoke.js' : smokeTarget === 'accounts' ? '../../scripts/accounts-browser-smoke.js' : smokeTarget === 'recovery' ? '../../scripts/recovery-browser-smoke.js' : smokeTarget === 'auth' ? '../../scripts/auth-browser-smoke.js' : '../../scripts/retail-browser-smoke.js'), 'utf8')
      const running = mainWindow.webContents.executeJavaScript(script)
      // The branch smoke driver uses the real company authority for approvals. No renderer
      // administration API exists; these markers are used only in isolated development tests.
      let finished = false
      void running.then(() => { finished = true }, () => { finished = true })
      if (smokeTarget === 'branches') while (!finished) {
        const pending = await mainWindow.webContents.executeJavaScript('window.__vertexiaSmokeBranchApproval === "requested"')
        if (pending) {
          await licensing!.refresh()
          const branches = smokeAuthority!.db.prepare("SELECT id FROM company_branches WHERE status='pending'").all()
          for (const branch of branches) smokeAuthority!.changeBranchStatus(String(branch.id), 'active', 'Isolated branch workflow smoke approval')
          await licensing!.refresh()
          await mainWindow.webContents.executeJavaScript('window.__vertexiaSmokeBranchApproval = "approved"')
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const result = await running
      await mainWindow.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 300))')
      if (process.env.VERTEXIA_SMOKE_SCREENSHOT) await writeFile(process.env.VERTEXIA_SMOKE_SCREENSHOT, (await mainWindow.webContents.capturePage()).toPNG())
      console.log(smokeTarget === 'branches' ? 'VERTEXIA_BRANCHES_SMOKE' : smokeTarget === 'reports' ? 'VERTEXIA_REPORTS_SMOKE' : smokeTarget === 'accounts' ? 'VERTEXIA_ACCOUNTS_SMOKE' : smokeTarget === 'recovery' ? 'VERTEXIA_RECOVERY_SMOKE' : smokeTarget === 'auth' ? 'VERTEXIA_AUTH_SMOKE' : 'VERTEXIA_RETAIL_SMOKE',JSON.stringify(result))
      app.exit(0)
    } catch(error) { console.error('VERTEXIA_RETAIL_SMOKE_FAILED',error);app.exit(1) }
    return
  }
  if (smokeTarget) {
    const result = await mainWindow.webContents.executeJavaScript(`new Promise(resolve => {
      let attempts = 0;
      const timer = setInterval(() => {
        const dashboardHeading = document.querySelector('.dashboard h1')?.textContent || '';
        const posReady = Boolean(document.querySelector('.pos-screen'));
        const productsReady = Boolean(document.querySelector('.products-page .catalog-table-card,.products-page .catalog-grid-view')) && !document.querySelector('.products-loading');
        const error = document.querySelector('.dashboard-state.error,.pos-runtime-state.error,.pos-toast.error')?.textContent || '';
        if (dashboardHeading || posReady || productsReady || error || attempts++ > 60) {
          clearInterval(timer);
          resolve({ api: typeof window.vertexia === 'object', dashboardHeading, posReady, productsReady, error });
        }
      }, 100);
    })`)
    console.log('VERTEXIA_DESKTOP_SMOKE',JSON.stringify(result))
    const ready = smokeTarget === 'pos' ? result.posReady : smokeTarget === 'products' ? result.productsReady : result.dashboardHeading
    app.exit(result.api && ready && !result.error ? 0 : 1)
  }
}

app.whenReady().then(async () => {
  databasePath = join(app.getPath('userData'), 'data', 'vertexia.db')
  database = new VertexiaDatabase(databasePath)
  let trust: LicenseTrust | null = null
  if (smokeTarget) {
    const keys = generateKeyPairSync('ed25519')
    smokeAuthority = new LicenseAuthority(join(app.getPath('userData'), 'smoke-company.db'), keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    smokeLicense = smokeAuthority.issue('Smoke Test Business', Date.now() + 30 * 86400000)
    smokeLicenseServer = createLicenseServer(smokeAuthority)
    await new Promise<void>(resolve => smokeLicenseServer!.listen(0, '127.0.0.1', resolve))
    smokeLicenseServer.unref()
    const address = smokeLicenseServer.address()
    if (!address || typeof address === 'string') throw new Error('Smoke license server did not start.')
    trust = { serviceUrl: 'http://127.0.0.1:' + address.port, issuerPublicKey: smokeAuthority.publicKey }
  } else {
    const trustPath = app.isPackaged ? join(process.resourcesPath, 'licensing-trust.json') : process.env.VERTEXIA_LICENSE_CONFIG
    if (trustPath && existsSync(trustPath)) {
      try { trust = JSON.parse(await readFile(trustPath, 'utf8')) as LicenseTrust }
      catch { trust = { serviceUrl: 'invalid', issuerPublicKey: '' } }
    }
  }
  cloudLicense = new CloudLicenseClient(join(app.getPath('userData'), 'licensing'))
  licensing = new LicenseClient({ path: join(app.getPath('userData'), 'licensing', 'device.bin'), trust, allowLocal: !app.isPackaged,
    cloudClient: cloudLicense,
    binding: () => String(database!.connection.prepare("SELECT value FROM app_meta WHERE key='installation_id'").get()!.value),
    currentBranch: () => auth?.current()?.branchId,
    inventory: () => ({
      businessName: String(database!.connection.prepare('SELECT name FROM businesses ORDER BY created_at LIMIT 1').get()!.name),
      ownerName: String(database!.connection.prepare("SELECT name FROM users WHERE role='Owner' AND is_active=1 ORDER BY created_at LIMIT 1").get()!.name),
      branches: database!.connection.prepare('SELECT id,name,code,city FROM branches ORDER BY code,id').all().map(b => ({ id: String(b.id), name: String(b.name), code: String(b.code), city: String(b.city) })),
    }),
    protector: {
      encrypt: value => { if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure device storage is unavailable.'); return safeStorage.encryptString(value) },
      decrypt: value => { if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure device storage is unavailable.'); return safeStorage.decryptString(value) },
    },
  })
  if (smokeTarget && smokeTarget !== 'licensing') await licensing.activate(smokeLicense!.activationKey)
  auth = createAuth()
  backups = new BackupService(() => database!, databasePath, join(app.getPath('userData'), 'data', 'backups'))
  const lockSession = () => { auth?.logout(); mainWindow?.webContents.send('auth:session-expired') }
  powerMonitor.on('suspend', lockSession)
  powerMonitor.on('lock-screen', lockSession)
  registerIpc()
  const isWebAppMode = !smokeTarget && !developmentUrl
  if (isWebAppMode) {
    const isRemoteFreshInstall = auth!.status().needsSetup
    const instanceSecret = randomBytes(32).toString('hex')
    let bindHost = isRemoteFreshInstall ? '127.0.0.1' : LAN_HOST
    let bindPort = LAN_PORT
    activeLanOrigin = isRemoteFreshInstall ? `http://127.0.0.1:${bindPort}` : `http://${getPrimaryLanIpv4()}:${bindPort}`
    syncEngine = new HybridSyncEngine({
      db: database.connection,
      appVersion: app.getVersion(),
      apiMode: process.env.VERTEXIA_CLOUD_API_MODE === 'legacy' ? 'legacy' : 'v1',
      secretStore: safeStorage.isEncryptionAvailable()
        ? {
            encrypt: (plain: string) => `safeStorage:v1:${safeStorage.encryptString(plain).toString('base64')}`,
            decrypt: (stored: string) => {
              if (!stored.startsWith('safeStorage:v1:')) {
                throw new Error('Plaintext node credential rejected.')
              }
              return safeStorage.decryptString(Buffer.from(stored.slice('safeStorage:v1:'.length), 'base64'))
            },
          }
        : undefined,
      onUsersReconciled: userIds => {
        auth?.purgeMemorySessionsForUsers(userIds)
      },
      verifyLocalOwner: async (username: string, password: string) => {
        const active = auth!.current()
        if (active) {
          const verified = await auth!.verifyCurrentPassword(password)
          if (!verified?.ok) {
            throw new Error('Local Owner password verification failed.')
          }
          if (active.role !== 'Owner' || active.username.toLowerCase() !== username.trim().toLowerCase()) {
            throw new Error('Sign in locally as the active Owner account to authorize Cloud bootstrap.')
          }
          return { userId: active.userId, fullName: active.name, username: active.username }
        }
        return auth!.verifyOwnerCredentials(username, password)
      },
      getLicenseReceipt: () => cloudLicense?.getSignedReceipt() ?? null,
    })
    let serverBound = false
    while (!serverBound) {
      let startupError: unknown = null
      try {
        const serverModulePath = join(moduleDirectory, '../../server-dist/server/server.mjs')
        const { createServer } = (await import(pathToFileURL(serverModulePath).href)) as {
          createServer: (opts: Record<string, unknown>) => Promise<NonNullable<typeof lanServer>>
        }
        lanServer = await createServer({
          port: bindPort,
          host: bindHost,
          databasePath,
          staticPath: join(moduleDirectory, '../../dist'),
          database,
          auth,
          backupService: backups,
          licenseClient: licensing,
          cloudLicenseClient: cloudLicense,
          syncController: syncEngine,
          remotePos,
          instanceSecret,
          logger: false,
        })
        const boundUrl = await lanServer.start()
        const boundPort = Number(new URL(boundUrl).port || bindPort)
        activeLanOrigin = isRemoteFreshInstall ? `http://127.0.0.1:${boundPort}` : `http://${getPrimaryLanIpv4()}:${boundPort}`
        await writeFile(join(app.getPath('userData'), 'lan-instance.json'), JSON.stringify({ pid: process.pid, port: boundPort, instanceSecret }), 'utf8')
        if (!isRemoteFreshInstall) {
          syncEngine.start()
        }
        serverBound = true
        console.log(`[Vertexia Web Server] Online at ${activeLanOrigin} (${bindHost}:${boundPort})`)
      } catch (error) {
        startupError = error
        lanServer = null
        console.warn(`[Vertexia Web Server] Could not bind LAN server on port ${bindPort}:`, error)
      }

      if (serverBound) break

      if (isPortInUseError(startupError)) {
        const ownedInstance = await isOwnedLocalInstance(app.getPath('userData'), bindPort)
        if (ownedInstance) {
          console.log(`[Vertexia Web Server] Verified existing Vertexia instance owned by current user on port ${bindPort}; opening ${activeLanOrigin}.`)
          await shell.openExternal(activeLanOrigin)
          allowTrayQuit = true
          setTimeout(() => app.quit(), 400)
          return
        }

        if (isRemoteFreshInstall && bindPort !== 0) {
          // Port 8080 is occupied by another Windows user or application; bind Remote Mode on an isolated ephemeral loopback port
          bindPort = 0
          bindHost = '127.0.0.1'
          continue
        }

        const result = await dialog.showMessageBox({
          type: 'error',
          title: `Port ${LAN_PORT} Already in Use`,
          message: `Vertexia Retail POS cannot start because port ${LAN_PORT} is already occupied by another application or Windows user session.`,
          detail:
            `Please close the other application using port ${LAN_PORT} and click Retry, or click Quit to exit.`,
          buttons: ['Retry', 'Quit'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        })
        if (result.response === 1) {
          allowTrayQuit = true
          app.quit()
          return
        }
        continue
      }

      const errorMessage = startupError instanceof Error ? startupError.message : String(startupError)
      const result = await dialog.showMessageBox({
        type: 'error',
        title: 'Vertexia Retail POS Server Error',
        message: `Vertexia Retail POS could not start its local server on port ${LAN_PORT}.`,
        detail: `${errorMessage}\n\nClick Retry to try again, or Quit to exit.`,
        buttons: ['Retry', 'Quit'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      if (result.response === 1) {
        allowTrayQuit = true
        app.quit()
        return
      }
    }

    const iconFile = join(moduleDirectory, '../../public/retail-pos-icon.png')
    const rawIcon = existsSync(iconFile) ? nativeImage.createFromPath(iconFile) : nativeImage.createEmpty()
    const trayIcon = rawIcon.isEmpty() ? rawIcon : rawIcon.resize({ width: 16, height: 16 })
    appTray = new Tray(trayIcon)
    appTray.setToolTip(`Vertexia Retail POS — ${activeLanOrigin}`)
    appTray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `Open POS in Browser (${activeLanOrigin})`, click: () => void shell.openExternal(activeLanOrigin) },
        { label: `Copy LAN URL (${activeLanOrigin})`, click: () => clipboard.writeText(activeLanOrigin) },
        { type: 'separator' },
        {
          label: 'Restart Server',
          click: () => {
            app.relaunch({ args: ['--background'] })
            allowTrayQuit = true
            app.exit(0)
          },
        },
        {
          label: 'Stop Server & Quit',
          click: () => {
            allowTrayQuit = true
            app.quit()
          },
        },
      ])
    )
    appTray.on('click', () => {
      void shell.openExternal(activeLanOrigin)
    })

    if (!process.argv.includes('--background')) {
      await shell.openExternal(activeLanOrigin)
    }
  } else {
    await createWindow()
  }
  if (!smokeTarget) {
    void licensing.automatic()
    const licenseTimer = setInterval(() => { if (!maintenance) void licensing!.automatic() }, 10000)
    licenseTimer.unref()
    void backups.automatic()
    const timer = setInterval(() => { if (!maintenance) void backups!.automatic() }, 15 * 60 * 1000)
    timer.unref()
  }
})

app.on('second-instance', () => {
  if (!smokeTarget && !developmentUrl) {
    const targetUrl = activeLanOrigin || `http://${getPrimaryLanIpv4()}:${LAN_PORT}`
    void shell.openExternal(targetUrl)
    return
  }
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

app.on('window-all-closed', () => {
  if (!smokeTarget && !developmentUrl && !allowTrayQuit) return
  app.quit()
})
let waitingToQuit = false
app.on('before-quit', event => {
  allowTrayQuit = true
  if (backups?.status().busy) { event.preventDefault(); if (!waitingToQuit) { waitingToQuit = true; void backups.whenIdle().then(() => app.quit()) } }
})
app.on('will-quit', () => {
  appTray?.destroy()
  appTray = null
  syncEngine?.stop()
  syncEngine = null
  void lanServer?.stop()
  void rm(join(app.getPath('userData'), 'lan-instance.json'), { force: true }).catch(() => {})
  smokeLicenseServer?.close()
  smokeAuthority?.close()
  database?.close()
})
