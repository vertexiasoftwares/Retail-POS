export type CloudRole = 'OWNER' | 'MANAGER' | 'INVENTORY' | 'CASHIER'
export type DeviceType = 'desktop' | 'web' | 'mobile' | 'sync_node'

export interface AuthenticatedPrincipal {
  userId: string
  businessId: string
  shopUuid: string
  businessName: string
  sessionId: string
  deviceId: string
  role: CloudRole
  permissions: string[]
  credentialVersion: number
  email: string
  fullName: string
}

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

export const ROLE_PERMISSIONS: Record<CloudRole, string[]> = {
  OWNER: [
    'dashboard.read', 'pos.sell', 'pos.return', 'pos.void', 'pos.discount', 'pos.price_override',
    'pos.refund_without_receipt', 'products.read', 'products.write', 'stock.adjust', 'purchases.write',
    'customers.read', 'customers.write', 'suppliers.write', 'expenses.write', 'cash.open', 'cash.close',
    'reports.read', 'reports.profit', 'staff.manage', 'settings.manage', 'devices.manage', 'sync.push', 'sync.pull',
  ],
  MANAGER: [
    'dashboard.read', 'pos.sell', 'pos.return', 'pos.void', 'pos.discount', 'pos.price_override',
    'pos.refund_without_receipt', 'products.read', 'products.write', 'stock.adjust', 'purchases.write',
    'customers.read', 'customers.write', 'suppliers.write', 'expenses.write', 'cash.open', 'cash.close',
    'reports.read', 'reports.profit', 'devices.manage', 'sync.push', 'sync.pull',
  ],
  INVENTORY: [
    'products.read', 'products.write', 'stock.adjust', 'purchases.write', 'suppliers.write',
  ],
  CASHIER: [
    'pos.sell', 'pos.return', 'products.read', 'customers.read', 'cash.open', 'cash.close',
  ],
}

export function normalizeCloudRole(raw: unknown): CloudRole {
  const s = String(raw || '').trim().toUpperCase()
  if (s === 'OWNER') return 'OWNER'
  if (s === 'MANAGER') return 'MANAGER'
  if (s === 'INVENTORY' || s === 'INVENTORY MANAGER') return 'INVENTORY'
  return 'CASHIER'
}

export const ROLE_HIERARCHY: Record<CloudRole, number> = {
  OWNER: 4,
  MANAGER: 3,
  INVENTORY: 2,
  CASHIER: 1,
}

export function assertCanManageTargetRole(
  actorRole: CloudRole,
  targetCurrentRole: string,
  requestedNextRole?: string,
): void {
  const actorRank = ROLE_HIERARCHY[actorRole] ?? 0
  const currentRank = ROLE_HIERARCHY[normalizeCloudRole(targetCurrentRole)] ?? 0
  if (actorRole !== 'OWNER' && currentRank >= actorRank) {
    throw new AuthError(403, 'RoleHierarchyForbidden', 'Cannot modify a user with equal or higher role.')
  }
  if (requestedNextRole) {
    const nextRank = ROLE_HIERARCHY[normalizeCloudRole(requestedNextRole)] ?? 0
    if (nextRank >= actorRank && actorRole !== 'OWNER') {
      throw new AuthError(403, 'RoleEscalationForbidden', 'Cannot assign a role equal to or higher than your own.')
    }
  }
}
