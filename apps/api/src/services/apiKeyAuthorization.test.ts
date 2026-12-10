import { describe, it, expect, vi, beforeEach } from 'vitest';

// `apiKeyScopes.ts` (exercised for real below — it is NOT mocked) also imports
// PERMISSIONS/hasPermission from this module, so a full-replacement factory
// would blank those out for every importer in the graph. Keep the real
// exports via importOriginal and only override getUserPermissions.
vi.mock('./permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./permissions')>();
  return {
    ...actual,
    getUserPermissions: vi.fn(),
  };
});

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../db/schema', () => ({
  servicePrincipals: { id: 'id', status: 'status', scopes: 'scopes' },
  users: { id: 'id', status: 'status' },
  organizations: { id: 'id', partnerId: 'partnerId' },
}));

import {
  authorizeHumanApiKeyCreator,
  authorizeServicePrincipalKey,
  apiKeyCreatorBelongsToOrg,
  isApiKeyCreatorActiveMember,
  readApiKeyCreatorActiveMember,
} from './apiKeyAuthorization';
import { getUserPermissions } from './permissions';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import type { UserPermissions } from './permissions';

const buildSelectMock = (result: unknown[]) =>
  vi.mocked(db.select).mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result),
      }),
    }),
  } as any);

// A creator who holds devices:read + devices:write on the org axis.
const fullPerms: UserPermissions = {
  permissions: [
    { resource: 'devices', action: 'read' },
    { resource: 'devices', action: 'write' },
  ],
  partnerId: null,
  orgId: 'org-1',
  roleId: 'role-1',
  scope: 'organization',
  allowedSiteIds: ['site-a'],
} as UserPermissions;

describe('authorizeHumanApiKeyCreator', () => {
  beforeEach(() => vi.clearAllMocks());

  it('authorizes when the creator still holds every stored scope, returning live allowedSiteIds', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);
    const res = await authorizeHumanApiKeyCreator({
      createdBy: 'user-1', orgId: 'org-1', partnerId: 'partner-1', scopes: ['devices:read', 'devices:write'],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.allowedSiteIds).toEqual(['site-a']);
      expect(res.clampedScopes).toEqual(['devices:read', 'devices:write']);
    }
    // Both axes offered so a partner-admin creator (no org row) still resolves.
    expect(getUserPermissions).toHaveBeenCalledWith('user-1', { orgId: 'org-1', partnerId: 'partner-1' });
  });

  it('DENIES (no_membership) when the creator has no live membership on either axis (null perms) — the off-boarding gate and the fail-closed rule', async () => {
    vi.mocked(getUserPermissions).mockResolvedValue(null);
    const res = await authorizeHumanApiKeyCreator({
      createdBy: 'user-1', orgId: 'org-1', partnerId: 'partner-1', scopes: ['devices:read'],
    });
    expect(res).toEqual({ ok: false, reason: 'no_membership' });
  });

  it('DENIES (scope_exceeds_current_permissions) when the creator no longer holds a stored scope (permission reduction re-clamp)', async () => {
    const reduced = { ...fullPerms, permissions: [{ resource: 'devices', action: 'read' }] } as UserPermissions;
    vi.mocked(getUserPermissions).mockResolvedValue(reduced);
    const res = await authorizeHumanApiKeyCreator({
      createdBy: 'user-1', orgId: 'org-1', partnerId: 'partner-1', scopes: ['devices:read', 'devices:write'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('scope_exceeds_current_permissions');
  });

  // Distinct from `no_membership` on purpose: a failed read establishes
  // NOTHING about the creator, and `routes/apiKeys.ts` treats a proven-dead
  // creator (`no_membership`) as licence to revoke. Collapsing the two would
  // let a transient DB/Redis fault authorize revoking a LIVE key.
  it('FAILS CLOSED (lookup_error, NOT no_membership) when the permission read THROWS (DB/RLS error), never authorizing', async () => {
    vi.mocked(getUserPermissions).mockRejectedValue(new Error('RLS/DB down'));
    const res = await authorizeHumanApiKeyCreator({
      createdBy: 'user-1', orgId: 'org-1', partnerId: 'partner-1', scopes: ['devices:read'],
    });
    expect(res).toEqual({ ok: false, reason: 'lookup_error' });
  });

  // A partner creator's org access can be narrowed (orgAccess/allowedOrgIds)
  // without removing their partner_users role row — so getUserPermissions still
  // resolves a role, but the creator can no longer reach the key's org. The key
  // must not outlive that access.
  it('DENIES (no_membership) when a partner creator lost access to the key org (orgAccess narrowed) despite a live partner role', async () => {
    const narrowedPartner = {
      permissions: [{ resource: 'devices', action: 'read' }],
      partnerId: 'partner-1',
      orgId: null,
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'selected',
      allowedOrgIds: ['org-2'],
      allowedSiteIds: undefined,
    } as UserPermissions;
    vi.mocked(getUserPermissions).mockResolvedValue(narrowedPartner);
    const res = await authorizeHumanApiKeyCreator({
      createdBy: 'user-1', orgId: 'org-1', partnerId: 'partner-1', scopes: ['devices:read'],
    });
    expect(res).toEqual({ ok: false, reason: 'no_membership' });
  });

  it('authorizes a partner creator who still has access to the key org', async () => {
    const partnerWithAccess = {
      permissions: [{ resource: 'devices', action: 'read' }],
      partnerId: 'partner-1',
      orgId: null,
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'selected',
      allowedOrgIds: ['org-1'],
      allowedSiteIds: undefined,
    } as UserPermissions;
    vi.mocked(getUserPermissions).mockResolvedValue(partnerWithAccess);
    const res = await authorizeHumanApiKeyCreator({
      createdBy: 'user-1', orgId: 'org-1', partnerId: 'partner-1', scopes: ['devices:read'],
    });
    expect(res.ok).toBe(true);
  });
});

describe('authorizeServicePrincipalKey', () => {
  beforeEach(() => vi.clearAllMocks());

  it('authorizes when the principal is active and the stored scopes are a subset of its current scopes', async () => {
    buildSelectMock([{ status: 'active', scopes: ['ai:read', 'devices:read'] }]);
    const res = await authorizeServicePrincipalKey({ principalId: 'principal-1', scopes: ['ai:read'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.clampedScopes).toEqual(['ai:read']);
      expect(res.allowedSiteIds).toBeUndefined();
      expect(res.permissions).toBeNull();
    }
  });

  // Guard-bite (a): a disabled principal's key is rejected.
  it('DENIES (no_membership) when the principal status is not active (disable-cascade gate)', async () => {
    buildSelectMock([{ status: 'disabled', scopes: ['ai:read'] }]);
    const res = await authorizeServicePrincipalKey({ principalId: 'principal-1', scopes: ['ai:read'] });
    expect(res).toEqual({ ok: false, reason: 'no_membership' });
  });

  // Guard-bite (d): fail-closed on a missing/errored principal read.
  it('DENIES (no_membership) when the principal row is missing', async () => {
    buildSelectMock([]);
    const res = await authorizeServicePrincipalKey({ principalId: 'principal-missing', scopes: ['ai:read'] });
    expect(res).toEqual({ ok: false, reason: 'no_membership' });
  });

  it('FAILS CLOSED (no_membership) when the principal read THROWS (DB/RLS error), never authorizing', async () => {
    vi.mocked(db.select).mockImplementation(() => {
      throw new Error('RLS/DB down');
    });
    const res = await authorizeServicePrincipalKey({ principalId: 'principal-1', scopes: ['ai:read'] });
    expect(res).toEqual({ ok: false, reason: 'no_membership' });
  });

  // Guard-bite (b): a service key's stored scope not covered by the
  // principal's CURRENT scopes is rejected — this is a plain subset check
  // against the principal's own ceiling, never a human permission lookup.
  it('DENIES (scope_exceeds_current_permissions) when a stored scope is not in the principal\'s current scopes', async () => {
    buildSelectMock([{ status: 'active', scopes: ['ai:read'] }]);
    const res = await authorizeServicePrincipalKey({
      principalId: 'principal-1',
      scopes: ['ai:read', 'ai:execute_admin'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('scope_exceeds_current_permissions');
      expect(res.detail).toMatchObject({ exceededScopes: ['ai:execute_admin'] });
    }
  });

  it('reads the principal under withSystemDbAccessContext (auth path runs before request RLS context)', async () => {
    const { withSystemDbAccessContext } = await import('../db');
    buildSelectMock([{ status: 'active', scopes: ['ai:read'] }]);
    await authorizeServicePrincipalKey({ principalId: 'principal-1', scopes: ['ai:read'] });
    expect(withSystemDbAccessContext).toHaveBeenCalled();
  });
});

describe('isApiKeyCreatorActiveMember', () => {
  beforeEach(() => vi.clearAllMocks());

  // Reads, in order: the creator's user row, then the key org's partner.
  const reads = (userRows: unknown[], orgRows: unknown[] = [{ partnerId: 'partner-1' }]) => {
    for (const rows of [userRows, orgRows]) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      } as any);
    }
  };
  const ask = () => isApiKeyCreatorActiveMember({ createdBy: 'creator-1', orgId: 'org-1' });

  it('is true for an active user who still has a role on the org', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);
    expect(await ask()).toBe(true);
    // Live answer, never a cached permission set.
    expect(getUserPermissions).toHaveBeenCalledWith(
      'creator-1',
      { orgId: 'org-1', partnerId: 'partner-1' },
      { bypassCache: true },
    );
  });

  it('is true for a partner user whose org access still reaches the org', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue({
      ...fullPerms, scope: 'partner', orgId: null, partnerId: 'partner-1', orgAccess: 'all',
    } as UserPermissions);
    expect(await ask()).toBe(true);
  });

  it.each([
    ['the user row is gone', [] as unknown[]],
    ['the user is disabled', [{ status: 'disabled' }]],
    ['the user is only invited', [{ status: 'invited' }]],
  ])('is false when %s', async (_label, userRows) => {
    reads(userRows);
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);
    expect(await ask()).toBe(false);
  });

  it('is false for an active user with no role on the org or its partner', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(null);
    expect(await ask()).toBe(false);
  });

  it('is false for a partner user whose org access no longer reaches the org', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue({
      ...fullPerms, scope: 'partner', orgId: null, partnerId: 'partner-1', orgAccess: 'selected', allowedOrgIds: ['org-2'],
    } as UserPermissions);
    expect(await ask()).toBe(false);
  });

  it('answers true when a read fails, so nobody is treated as gone on an error', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockRejectedValue(new Error('db down'));
    expect(await ask()).toBe(true);
  });
});

describe('readApiKeyCreatorActiveMember (the answer a service key\'s tools act on)', () => {
  beforeEach(() => vi.clearAllMocks());

  const reads = (userRows: unknown[], orgRows: unknown[] = [{ partnerId: 'partner-1' }]) => {
    for (const rows of [userRows, orgRows]) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      } as any);
    }
  };
  const ask = () => readApiKeyCreatorActiveMember({ createdBy: 'owner-1', orgId: 'org-1' });

  it('is true for an active user who still has a role on the org, read in its own system transaction', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);
    expect(await ask()).toBe(true);
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
  });

  it('is false for a disabled user who keeps the membership row', async () => {
    reads([{ status: 'disabled' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);
    expect(await ask()).toBe(false);
  });

  it('is false for an active user removed from the org', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(null);
    expect(await ask()).toBe(false);
  });

  it('lets a failed read throw instead of answering true', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockRejectedValue(new Error('db down'));
    await expect(ask()).rejects.toThrow('db down');
  });
});

describe('apiKeyCreatorBelongsToOrg (inside the caller\'s transaction)', () => {
  beforeEach(() => vi.clearAllMocks());

  const reads = (userRows: unknown[], orgRows: unknown[] = [{ partnerId: 'partner-1' }]) => {
    for (const rows of [userRows, orgRows]) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      } as any);
    }
  };
  const ask = () => apiKeyCreatorBelongsToOrg({ createdBy: 'creator-1', orgId: 'org-1' });

  it('reads in the transaction it is called from, without opening another', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);

    expect(await ask()).toBe(true);
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
    expect(getUserPermissions).toHaveBeenCalledWith(
      'creator-1',
      { orgId: 'org-1', partnerId: 'partner-1' },
      { bypassCache: true },
    );
  });

  it('is false for a disabled user', async () => {
    reads([{ status: 'disabled' }]);
    vi.mocked(getUserPermissions).mockResolvedValue(fullPerms);
    expect(await ask()).toBe(false);
  });

  it('lets a failed read throw, so nothing proceeds on an error', async () => {
    reads([{ status: 'active' }]);
    vi.mocked(getUserPermissions).mockRejectedValue(new Error('db down'));
    await expect(ask()).rejects.toThrow('db down');
  });
});
