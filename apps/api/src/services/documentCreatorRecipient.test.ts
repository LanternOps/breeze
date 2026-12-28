import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbResults } = vi.hoisted(() => ({ dbResults: [] as unknown[][] }));
vi.mock('../db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'where', 'limit']) chain[m] = vi.fn(() => chain);
  (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve(dbResults.shift() ?? []).then(resolve);
  return { db: chain };
});

const { getUserPermissionsMock } = vi.hoisted(() => ({ getUserPermissionsMock: vi.fn() }));
vi.mock('./permissions', async (importOriginal) => ({
  ...await importOriginal<typeof import('./permissions')>(),
  getUserPermissions: getUserPermissionsMock,
}));

import { resolveCreatorNotifyEmail } from './documentCreatorRecipient';

const READ = { resource: 'quotes', action: 'read' };
const perms = (over: Record<string, unknown> = {}) => ({
  permissions: [READ], partnerId: 'p1', orgId: null, roleId: 'r', scope: 'partner', orgAccess: 'all', ...over,
});
const base = { userId: 'u1', partnerId: 'p1', orgId: 'org-1', permission: READ, scopes: ['partner'] as const };

beforeEach(() => {
  vi.clearAllMocks();
  dbResults.length = 0;
  dbResults.push([{ email: ' tech@example.test ', status: 'active' }]);
  getUserPermissionsMock.mockResolvedValue(perms());
});

describe('resolveCreatorNotifyEmail', () => {
  it('returns the trimmed email of an active creator with access', async () => {
    expect(await resolveCreatorNotifyEmail(base)).toBe('tech@example.test');
  });

  it('returns null with no creator, and never reads permissions', async () => {
    dbResults.length = 0;
    expect(await resolveCreatorNotifyEmail({ ...base, userId: null })).toBeNull();
    expect(getUserPermissionsMock).not.toHaveBeenCalled();
  });

  it('returns null for a creator row with no email', async () => {
    dbResults.length = 0;
    dbResults.push([{ email: '  ', status: 'active' }]);
    expect(await resolveCreatorNotifyEmail(base)).toBeNull();
  });

  it('returns null for a membership on another partner', async () => {
    getUserPermissionsMock.mockResolvedValue(perms({ partnerId: 'p2' }));
    expect(await resolveCreatorNotifyEmail(base)).toBeNull();
  });

  it('returns null for a system-scope resolution', async () => {
    getUserPermissionsMock.mockResolvedValue(perms({ scope: 'system', partnerId: null }));
    expect(await resolveCreatorNotifyEmail(base)).toBeNull();
  });

  it('applies the site guard to a site-restricted membership', async () => {
    const orgScoped = { ...base, scopes: ['organization'] as const };
    getUserPermissionsMock.mockResolvedValue(perms({ scope: 'organization', orgId: 'org-1', partnerId: null, allowedSiteIds: ['s1'] }));
    expect(await resolveCreatorNotifyEmail({ ...orgScoped, siteId: 's1' })).toBe('tech@example.test');

    dbResults.push([{ email: 'tech@example.test', status: 'active' }]);
    expect(await resolveCreatorNotifyEmail({ ...orgScoped, siteId: 's2' })).toBeNull();

    dbResults.push([{ email: 'tech@example.test', status: 'active' }]);
    // An org-level document is out of reach for a site-restricted member.
    expect(await resolveCreatorNotifyEmail({ ...orgScoped, siteId: null })).toBeNull();
  });

  it('asks the resolver about the organization only where the document admits organization users', async () => {
    await resolveCreatorNotifyEmail(base);
    expect(getUserPermissionsMock).toHaveBeenLastCalledWith('u1', { partnerId: 'p1' }, { bypassCache: true });
    dbResults.push([{ email: 'tech@example.test', status: 'active' }]);
    await resolveCreatorNotifyEmail({ ...base, scopes: ['partner', 'organization'] });
    expect(getUserPermissionsMock).toHaveBeenLastCalledWith('u1', { partnerId: 'p1', orgId: 'org-1' }, { bypassCache: true });
  });
});
