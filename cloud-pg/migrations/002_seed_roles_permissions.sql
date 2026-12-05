-- Vertexia Retail POS — Forward-only Migration 002: Seed Roles and Permissions

INSERT INTO roles (code, name, description) VALUES
  ('OWNER', 'Owner', 'Full business access across sales, inventory, reports, settings, staff, and devices'),
  ('MANAGER', 'Manager', 'Operational access to sales, inventory, assigned staff, and approved reports'),
  ('CASHIER', 'Cashier', 'Counter billing, permitted payments, and own transaction history'),
  ('STAFF', 'Staff', 'Restricted account with only explicitly assigned permissions')
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description;

INSERT INTO permissions (code, description) VALUES
  ('dashboard.read', 'View business dashboard metrics'),
  ('pos.sell', 'Create sales and process checkout'),
  ('sales.read', 'View sales and transaction history'),
  ('sales.return', 'Process sales returns and refunds'),
  ('products.read', 'View product catalog and prices'),
  ('products.manage', 'Create, edit, and archive products'),
  ('stock.adjust', 'Adjust inventory stock quantities'),
  ('reports.read', 'View daily and monthly reports'),
  ('reports.profit', 'View cost and gross profit figures'),
  ('users.manage', 'Manage staff accounts and permissions'),
  ('counters.read', 'View counter status and activity'),
  ('counters.manage', 'Configure shop counters'),
  ('settings.manage', 'Manage business settings and licensing'),
  ('devices.manage', 'View and revoke registered devices and sessions'),
  ('sync.read', 'View cloud synchronization status and conflicts'),
  ('notifications.manage', 'Configure and receive push notifications')
ON CONFLICT (code) DO UPDATE SET
  description = EXCLUDED.description;

-- OWNER gets every permission
INSERT INTO role_permissions (role_code, permission_code)
SELECT 'OWNER', code FROM permissions
ON CONFLICT DO NOTHING;

-- MANAGER gets operational + approved report permissions (no owner settings/devices)
INSERT INTO role_permissions (role_code, permission_code) VALUES
  ('MANAGER', 'dashboard.read'),
  ('MANAGER', 'pos.sell'),
  ('MANAGER', 'sales.read'),
  ('MANAGER', 'sales.return'),
  ('MANAGER', 'products.read'),
  ('MANAGER', 'products.manage'),
  ('MANAGER', 'stock.adjust'),
  ('MANAGER', 'reports.read'),
  ('MANAGER', 'users.manage'),
  ('MANAGER', 'counters.read'),
  ('MANAGER', 'sync.read'),
  ('MANAGER', 'notifications.manage')
ON CONFLICT DO NOTHING;

-- CASHIER gets billing and basic read permissions
INSERT INTO role_permissions (role_code, permission_code) VALUES
  ('CASHIER', 'pos.sell'),
  ('CASHIER', 'sales.read'),
  ('CASHIER', 'products.read'),
  ('CASHIER', 'counters.read')
ON CONFLICT DO NOTHING;
