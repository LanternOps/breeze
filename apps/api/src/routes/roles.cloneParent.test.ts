// A clone keeps the parent of its source; when it cannot, the answer names the
// permissions that did not come along.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { directory, inheritance } = vi.hoisted(() => ({
  directory: { getEffectivePermissions: vi.fn(), resolveRoleActingScope: vi.fn() },
  inheritance: { resolveRoleLineage: vi.fn(), isPermittedParentRole: vi.fn() },
}));
vi.mock('../services/roleDirectory', () => ({
  getRoleDetail: vi.fn(),
  getRoleEffectivePermissions: vi.fn(),
  listRoleUsers: vi.fn(),
  listRolesForScope: vi.fn(),
  resolvePartnerFocusedOrgId: vi.fn(),
  ...directory,
}));
vi.mock('../services/roleInheritance', () => ({
  MAX_ROLE_INHERITANCE_DEPTH: 5,
  getRolePermissionGrants: vi.fn(),
  getRoleSubtreeHeight: vi.fn(async () => 0),
  ...inheritance,
}));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: vi.fn(async () => ({
    permissions: [{ resource: 'devices', action: 'read' }, { resource: 'alerts', action: 'read' }],
    partnerId: 'partner-1', orgId: null, roleId: 'role-admin', scope: 'partner',
  })),
}));
vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { scope: 'partner', partnerId: 'partner-1', partnerOrgAccess: 'all', orgId: null, user: { id: 'user-1', email: 'admin@example.com' } });
    return next();
  }),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
}));
vi.mock('../services/auditService', () => ({ createAuditLogAsync: vi.fn() }));

import { db } from '../db';
import { roleRoutes } from './roles';

const limited = (rows: unknown[]) => ({ from: () => ({ where: () => ({ limit: async () => rows }) }) }) as any;
const joined = (rows: unknown[]) => ({ from: () => ({ innerJoin: () => ({ where: async () => rows }) }) }) as any;

const SOURCE = { id: 'role-1', name: 'Child', description: null, scope: 'partner', isSystem: false, forceMfa: false, parentRoleId: 'parent-1', partnerId: 'partner-1', orgId: null };
const PARENT = { id: 'parent-1', scope: 'partner', isSystem: false, partnerId: 'partner-1', orgId: null };
const OWN = [{ permissionId: 'p-1', resource: 'devices', action: 'read' }];

describe('POST /roles/:id/clone and the parent role', () => {
  const app = new Hono().route('/roles', roleRoutes);
  const values = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    directory.resolveRoleActingScope.mockResolvedValue({ scope: 'partner', partnerId: 'partner-1' });
    inheritance.isPermittedParentRole.mockReturnValue(true);
    inheritance.resolveRoleLineage.mockResolvedValue([PARENT]);
    vi.mocked(db.select)
      .mockReset()
      .mockReturnValueOnce(limited([SOURCE]))
      .mockReturnValueOnce(joined(OWN))
      .mockReturnValueOnce(limited([PARENT]))
      .mockReturnValueOnce(joined(OWN));
    values.mockImplementation((row: any) => ({
      returning: async () => [{ id: 'role-2', isSystem: false, createdAt: new Date(), updatedAt: new Date(), ...row }],
    }));
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ insert: () => ({ values }) }));
  });

  const request = (body: Record<string, unknown> = {}) => app.request('/roles/role-1/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Copy', ...body }),
  });
  const clone = async (body?: Record<string, unknown>) => {
    const res = await request(body);
    expect(res.status).toBe(201);
    return res.json();
  };

  it('keeps the parent', async () => {
    directory.getEffectivePermissions.mockResolvedValue([{ resource: 'alerts', action: 'read' }]);
    const body = await clone();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ name: 'Copy', parentRoleId: 'parent-1' }));
    expect(body).toMatchObject({ parentRoleId: 'parent-1', parentRoleOmitted: false, missingPermissions: [] });
  });

  it('names what the clone lacks when the parent grants more than the caller may assign', async () => {
    directory.getEffectivePermissions.mockResolvedValue([
      { resource: 'devices', action: 'read', inherited: false },
      { resource: 'users', action: 'write', inherited: true },
    ]);
    const body = await clone();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ name: 'Copy', parentRoleId: null }));
    expect(body).toMatchObject({
      parentRoleId: null,
      parentRoleOmitted: true,
      missingPermissions: [{ resource: 'users', action: 'write' }],
    });
  });

  it('does not link a parent the role may not inherit from', async () => {
    directory.getEffectivePermissions.mockResolvedValue([{ resource: 'alerts', action: 'read' }]);
    inheritance.isPermittedParentRole.mockReturnValue(false);
    expect(await clone()).toMatchObject({ parentRoleId: null, parentRoleOmitted: true });
  });

  it('does not link a parent that would exceed the inheritance depth', async () => {
    directory.getEffectivePermissions.mockResolvedValue([{ resource: 'alerts', action: 'read', inherited: true }]);
    inheritance.resolveRoleLineage.mockResolvedValue(Array.from({ length: 6 }, () => PARENT));
    expect(await clone()).toMatchObject({ parentRoleId: null, missingPermissions: [{ resource: 'alerts', action: 'read' }] });
  });

  it('counts as missing only what the source itself inherits, not all its parent grants', async () => {
    inheritance.isPermittedParentRole.mockReturnValue(false);
    // The walk of the source ends before this parent: the source never had users:write.
    directory.getEffectivePermissions.mockImplementation(async (id: string) => id === 'role-1'
      ? [
          { resource: 'devices', action: 'read', inherited: false },
          { resource: 'alerts', action: 'read', inherited: true },
        ]
      : [{ resource: 'users', action: 'write', inherited: false }]);
    expect(await clone()).toMatchObject({ parentRoleOmitted: true, missingPermissions: [{ resource: 'alerts', action: 'read' }] });
  });

  describe('with a parent named in the request', () => {
    const CHOSEN = '11111111-1111-4111-8111-111111111111';

    it('gives the clone that parent, not the one of the source', async () => {
      directory.getEffectivePermissions.mockResolvedValue([{ resource: 'alerts', action: 'read' }]);
      const body = await clone({ parentRoleId: CHOSEN });
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ parentRoleId: CHOSEN }));
      expect(directory.getEffectivePermissions).toHaveBeenCalledWith(CHOSEN);
      expect(body).toMatchObject({ parentRoleId: CHOSEN, parentRoleOmitted: false, missingPermissions: [] });
    });

    it('makes a clone without a parent for null, and reports nothing as left out', async () => {
      vi.mocked(db.select).mockReset()
        .mockReturnValueOnce(limited([SOURCE]))
        .mockReturnValueOnce(joined(OWN))
        .mockReturnValueOnce(joined(OWN));
      const body = await clone({ parentRoleId: null });
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ parentRoleId: null }));
      expect(body).toMatchObject({ parentRoleId: null, parentRoleOmitted: false, missingPermissions: [] });
    });

    // Refused as on create, and nothing is written.
    it.each([
      ['that the caller may not assign', 403, /users:write/, () => {
        directory.getEffectivePermissions.mockResolvedValue([{ resource: 'users', action: 'write' }]);
      }],
      ['the role may not inherit from', 400, /not accessible/, () => {
        directory.getEffectivePermissions.mockResolvedValue([]);
        inheritance.isPermittedParentRole.mockReturnValue(false);
      }],
      ['that is too deep', 400, /levels deep/, () => {
        directory.getEffectivePermissions.mockResolvedValue([]);
        inheritance.resolveRoleLineage.mockResolvedValue(Array.from({ length: 6 }, () => PARENT));
      }],
    ] as const)('refuses a parent %s', async (_name, status, message, arrange) => {
      arrange();
      const res = await request({ parentRoleId: CHOSEN });
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatch(message);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });
});
