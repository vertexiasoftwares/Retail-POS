import { contextBridge, ipcRenderer, webFrame } from 'electron'
import type { DashboardQuery, ManualReturnRequest, PosCompleteSaleRequest, PosCreateCustomerInput, PosCreateProductInput, PosCartLineInput, ProductCatalogQuery, ProductSaveInput, ReturnsListQuery, SalesListQuery, SalesReturnRequest, VertexiaDesktopApi } from '../src/types/desktop-api.js'

const api: VertexiaDesktopApi = {
  licensing: {
    status: () => ipcRenderer.invoke('licensing:status'),
    activate: key => ipcRenderer.invoke('licensing:activate', key),
    refresh: () => ipcRenderer.invoke('licensing:refresh'),
  },
  cloudLicense: {
    status: () => ipcRenderer.invoke('cloudLicense:status'),
    register: reg => ipcRenderer.invoke('cloudLicense:register', reg),
    activate: (key, businessId) => ipcRenderer.invoke('cloudLicense:activate', key, businessId),
    refresh: () => ipcRenderer.invoke('cloudLicense:refresh'),
  },
  branches: {
    list: () => ipcRenderer.invoke('branches:list'),
    create: request => ipcRenderer.invoke('branches:create',request),
    update: request => ipcRenderer.invoke('branches:update',request),
    setActive: request => ipcRenderer.invoke('branches:set-active',request),
  },
  transfers: {
    list: query => ipcRenderer.invoke('transfers:list',query),
    detail: (branchId,id) => ipcRenderer.invoke('transfers:detail',branchId,id),
    dispatch: request => ipcRenderer.invoke('transfers:dispatch',request),
    receive: request => ipcRenderer.invoke('transfers:receive',request),
    cancel: request => ipcRenderer.invoke('transfers:cancel',request),
  },
  reports: {
    snapshot: query => ipcRenderer.invoke('reports:snapshot',query),
    valuation: branchId => ipcRenderer.invoke('reports:valuation',branchId),
    exportCsv: query => ipcRenderer.invoke('reports:export-csv',query),
  },
  customers: {
    list: query => ipcRenderer.invoke('customers:list', query),
    detail: (branchId, customerId, page) => ipcRenderer.invoke('customers:detail', branchId, customerId, page),
    receipt: (branchId, receiptId) => ipcRenderer.invoke('customers:receipt', branchId, receiptId),
    create: request => ipcRenderer.invoke('customers:create', request),
    update: request => ipcRenderer.invoke('customers:update', request),
    collect: request => ipcRenderer.invoke('customers:collect', request),
  },
  expenses: {
    list: query => ipcRenderer.invoke('expenses:list', query),
    post: request => ipcRenderer.invoke('expenses:post', request),
    reverse: request => ipcRenderer.invoke('expenses:reverse', request),
  },
  cash: {
    getSnapshot: (branchId, range) => ipcRenderer.invoke('cash:get-snapshot', branchId, range),
    closeShift: request => ipcRenderer.invoke('cash:close-shift', request),
    move: request => ipcRenderer.invoke('cash:move', request),
    forceClose: request => ipcRenderer.invoke('cash:force-close', request),
  },
  backup: {
    getStatus: () => ipcRenderer.invoke('backup:get-status'),
    create: () => ipcRenderer.invoke('backup:create'),
    export: id => ipcRenderer.invoke('backup:export', id),
    previewRestore: () => ipcRenderer.invoke('backup:preview'),
    cancelRestore: token => ipcRenderer.invoke('backup:cancel', token),
    restore: request => ipcRenderer.invoke('backup:restore', request),
  },
  auth: {
    status: () => ipcRenderer.invoke('auth:status'),
    setup: input => ipcRenderer.invoke('auth:setup', input),
    login: (username, password) => ipcRenderer.invoke('auth:login', username, password),
    logout: () => ipcRenderer.invoke('auth:logout'),
    selectBranch: branchId => ipcRenderer.invoke('auth:select-branch', branchId),
    listUsers: () => ipcRenderer.invoke('auth:list-users'),
    createUser: input => ipcRenderer.invoke('auth:create-user', input),
    updateUser: input => ipcRenderer.invoke('auth:update-user', input),
    deleteUser: userId => ipcRenderer.invoke('auth:delete-user', userId),
    resetPassword: (userId, password) => ipcRenderer.invoke('auth:reset-password', userId, password),
    changePassword: (currentPassword, newPassword) => ipcRenderer.invoke('auth:change-password', currentPassword, newPassword),
    verifyPassword: (password) => ipcRenderer.invoke('auth:verify-password', password),
    updateBusiness: (input) => ipcRenderer.invoke('auth:update-business', input),
    onSessionExpired: callback => {
      const listener = () => callback()
      ipcRenderer.on('auth:session-expired', listener)
      return () => ipcRenderer.removeListener('auth:session-expired', listener)
    },
  },
  retail: {
    getSnapshot: branchId => ipcRenderer.invoke('retail:get-snapshot', branchId),
    adjustStock: request => ipcRenderer.invoke('retail:adjust-stock', request),
    receivePurchase: request => ipcRenderer.invoke('retail:receive-purchase', request),
    paySupplier: request => ipcRenderer.invoke('retail:pay-supplier', request),
    createSupplier: (name, phone) => ipcRenderer.invoke('retail:create-supplier', name, phone),
    deleteSupplier: request => ipcRenderer.invoke('retail:delete-supplier', request),
  },
  dashboard: {
    getSnapshot: (query: DashboardQuery) => ipcRenderer.invoke('dashboard:get-snapshot', query),
    search: (term: string, branchId: string) => ipcRenderer.invoke('dashboard:search', term, branchId),
  },
  pos: {
    getBootstrap: (branchId: string) => ipcRenderer.invoke('pos:get-bootstrap',branchId),
    completeSale: (request: PosCompleteSaleRequest) => ipcRenderer.invoke('pos:complete-sale',request),
    holdSale: (branchId: string,customerId: string,lines: PosCartLineInput[]) => ipcRenderer.invoke('pos:hold-sale',branchId,customerId,lines),
    resumeHeldSale: (id: string) => ipcRenderer.invoke('pos:resume-held-sale',id),
    deleteHeldSale: (id: string) => ipcRenderer.invoke('pos:delete-held-sale',id),
    openShift: (branchId: string,openingCashPaisa: number,operationId?: string,note?: string,counterId?: string) => ipcRenderer.invoke('pos:open-shift',branchId,openingCashPaisa,operationId,note,counterId),
    createProduct: (branchId: string,input: PosCreateProductInput) => ipcRenderer.invoke('pos:create-product',branchId,input),
    createCustomer: (input: PosCreateCustomerInput) => ipcRenderer.invoke('pos:create-customer',input),
  },
  products: {
    list: (query:ProductCatalogQuery) => ipcRenderer.invoke('products:list',query),
    save: (branchId:string,input:ProductSaveInput) => ipcRenderer.invoke('products:save',branchId,input),
    toggleStatus: (branchId:string,id:string) => ipcRenderer.invoke('products:toggle-status',branchId,id),
    delete: (branchId:string,id:string) => ipcRenderer.invoke('products:delete',branchId,id),
    importCsv: (branchId:string,csv:string) => ipcRenderer.invoke('products:import-csv',branchId,csv),
    exportCsv: (branchId:string) => ipcRenderer.invoke('products:export-csv',branchId),
  },
  sales: {
    getSnapshot: (query:SalesListQuery) => ipcRenderer.invoke('sales:get-snapshot',query),
    getDetail: (branchId:string,saleId:string) => ipcRenderer.invoke('sales:get-detail',branchId,saleId),
    findByInvoice: (branchId:string,invoiceNumber:string) => ipcRenderer.invoke('sales:find-by-invoice',branchId,invoiceNumber),
    createReturn: (request:SalesReturnRequest) => ipcRenderer.invoke('sales:create-return',request),
    createManualReturn: (request:ManualReturnRequest) => ipcRenderer.invoke('sales:create-manual-return',request),
    listReturns: (query:ReturnsListQuery) => ipcRenderer.invoke('sales:list-returns',query),
    exportCsv: (query:SalesListQuery) => ipcRenderer.invoke('sales:export-csv',query),
  },
  system: {
    getDatabasePath: () => ipcRenderer.invoke('system:get-database-path'),
    getSupportInfo: () => ipcRenderer.invoke('system:get-support-info'),
    openExternal: (url: string) => ipcRenderer.invoke('system:open-external', url),
  },
  sync: {
    getStatus: () => ipcRenderer.invoke('sync:get-status'),
    setCloudUrl: (cloudUrl: string) => ipcRenderer.invoke('sync:set-cloud-url', cloudUrl),
    linkCloud: (input: { email: string; password: string; cloudUrl?: string }) => ipcRenderer.invoke('sync:link-cloud', input),
    bootstrapCloud: (input: { username: string; password: string; bootstrapAuthToken: string; cloudUrl?: string; licenseReceipt?: string; installationId?: string }) =>
      ipcRenderer.invoke('sync:bootstrap-cloud', input),
    autoConnect: (input: { username: string; password: string; cloudUrl?: string; licenseReceipt?: string; installationId?: string }) =>
      ipcRenderer.invoke('sync:auto-connect', input),
    trigger: () => ipcRenderer.invoke('sync:trigger'),
    retryFailed: () => ipcRenderer.invoke('sync:retry-failed'),
  },
  zoom: {
    setZoomFactor: (factor: number) => {
      try { webFrame.setZoomFactor(factor) } catch {}
      try { void ipcRenderer.invoke('desktop-set-zoom', factor) } catch {}
    },
    getZoomFactor: () => {
      try { return webFrame.getZoomFactor() } catch { return 1 }
    },
    onZoomFactorChange: (callback: (factor: number) => void) => {
      const listener = (_event: unknown, factor: number) => callback(factor)
      ipcRenderer.on('desktop-zoom-changed', listener)
      return () => ipcRenderer.removeListener('desktop-zoom-changed', listener)
    },
  },
  printer: {
    getList: () => ipcRenderer.invoke('printer:get-list'),
    printReceipt: payload => ipcRenderer.invoke('printer:print-receipt', payload),
    printRawReceipt: payload => ipcRenderer.invoke('printer:print-raw', payload),
    rawTest: printerName => ipcRenderer.invoke('printer:raw-test', { printerName }),
  },
}

contextBridge.exposeInMainWorld('vertexia', api)
contextBridge.exposeInMainWorld('desktopApp', {
  controlWindow: (action: string) => ipcRenderer.invoke('desktop-window-control', action),
  getWindowState: () => ipcRenderer.invoke('desktop-window-state'),
  onWindowStateChange: (callback: (state: any) => void) => {
    const listener = (_event: any, state: any) => callback(state)
    ipcRenderer.on('desktop-window-state-changed', listener)
    return () => ipcRenderer.removeListener('desktop-window-state-changed', listener)
  },
  getPrinterList: () => ipcRenderer.invoke('printer:get-list'),
  printReceipt: (payload: unknown) => ipcRenderer.invoke('printer:print-receipt', payload),
  printRawReceipt: (payload: unknown) => ipcRenderer.invoke('printer:print-raw', payload),
  rawPrinterTest: (printerName: string) => ipcRenderer.invoke('printer:raw-test', { printerName }),
})
