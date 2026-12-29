/**
 * #6096 finding 6 — `authorizeAssignmentTarget` early-returns "valid" whenever
 * `auth.allowedSiteIds` is unset, and at level `device` / `device_group` it only
 * ever checked the resolved SITE. A device-bound AI run could therefore apply
 * (or remove) a configuration policy on a sibling device at its own site, and a
 * device-LESS analysis run could do it anywhere in the org.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  readWithPartnerAxisVisibility: vi.fn(),
}));
vi.mock('../db/partnerAxisRead', () => ({ readWithPartnerAxisVisibility: vi.fn() }));
vi.mock('./executionGroupMembers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionGroupMembers')>()),
  storedDeviceIdsForGroups: vi.fn(),
}));

import { db } from '../db';
import { storedDeviceIdsForGroups } from './executionGroupMembers';
import { assignmentTargetKey, authorizeAssignmentTarget, authorizeAssignmentTargets } from './configurationPolicy';
import type { AuthContext } from '../middleware/auth';

const mockDb = db as unknown as { select: ReturnType<typeof vi.fn> };

function auth(allowedDeviceIds?: string[], allowedSiteIds?: string[]): AuthContext {
  return {
    principal: { kind: 'ai_agent' },
    user: { id: 'u1' },
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    allowedDeviceIds,
    allowedSiteIds,
    canAccessSite: (s: string | null | undefined) => (!allowedSiteIds ? true : !!s && allowedSiteIds.includes(s)),
  } as unknown as AuthContext;
}

/**
 * device read = select({siteId}); group read = select({siteId}); a group's
 * stored members come from the shared member reader (storedDeviceIdsForGroups).
 */
function mockReads(opts: { deviceSiteId?: string | null; groupSiteId?: string | null; memberIds?: string[] }) {
  vi.mocked(storedDeviceIdsForGroups).mockImplementation(async (ids) => new Map(ids.map((id) => [id, opts.memberIds ?? []])));
  mockDb.select.mockImplementation(() => {
    return {
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([{ siteId: opts.deviceSiteId !== undefined ? opts.deviceSiteId : opts.groupSiteId ?? null }]),
        }),
      }),
    };
  });
}

describe('authorizeAssignmentTarget — exact-device axis', () => {
  beforeEach(() => vi.clearAllMocks());

  it('denies a device target outside the allowlist, even at an allowed site', async () => {
    mockReads({ deviceSiteId: 'site-1' });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], ['site-1']), 'device', 'dev-2');
    expect(r.valid).toBe(false);
  });

  it('denies it for a device-LESS analysis run (no allowedSiteIds)', async () => {
    mockReads({ deviceSiteId: 'site-1' });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], undefined), 'device', 'dev-2');
    expect(r.valid).toBe(false);
  });

  it('still allows the run\'s OWN device', async () => {
    mockReads({ deviceSiteId: 'site-1' });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], ['site-1']), 'device', 'dev-1');
    expect(r.valid).toBe(true);
  });

  it('denies a device_group whose membership reaches outside the allowlist', async () => {
    mockReads({ deviceSiteId: undefined, groupSiteId: 'site-1', memberIds: ['dev-1', 'dev-2'] });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], ['site-1']), 'device_group', 'grp-1');
    expect(r.valid).toBe(false);
    expect(storedDeviceIdsForGroups).toHaveBeenCalledWith(['grp-1']);
  });

  it('allows a device_group whose membership is entirely inside the allowlist', async () => {
    mockReads({ deviceSiteId: undefined, groupSiteId: 'site-1', memberIds: ['dev-1'] });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], ['site-1']), 'device_group', 'grp-1');
    expect(r.valid).toBe(true);
  });

  it('denies an EMPTY device_group — `members.some` is vacuously false (#6096 I8)', async () => {
    mockReads({ deviceSiteId: undefined, groupSiteId: 'site-1', memberIds: [] });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], ['site-1']), 'device_group', 'grp-empty');
    expect(r.valid).toBe(false);
  });

  it('denies an empty device_group for a device-LESS analysis run too', async () => {
    mockReads({ deviceSiteId: undefined, groupSiteId: 'site-1', memberIds: [] });
    const r = await authorizeAssignmentTarget(auth(['dev-1'], undefined), 'device_group', 'grp-empty');
    expect(r.valid).toBe(false);
  });

  it('an empty device_group stays assignable for a site-only caller (no device ceiling)', async () => {
    mockReads({ deviceSiteId: undefined, groupSiteId: 'site-1', memberIds: [] });
    const r = await authorizeAssignmentTarget(auth(undefined, ['site-1']), 'device_group', 'grp-empty');
    expect(r.valid).toBe(true);
  });

  it('denies a SITE target for a device-restricted caller (fans out past the allowlist)', async () => {
    mockReads({});
    const r = await authorizeAssignmentTarget(auth(['dev-1'], undefined), 'site', 'site-1');
    expect(r.valid).toBe(false);
  });

  it('denies organization level for a device-restricted caller with no site ceiling', async () => {
    mockReads({});
    const r = await authorizeAssignmentTarget(auth(['dev-1'], undefined), 'organization', 'org-1');
    expect(r.valid).toBe(false);
  });

  it('is a no-op for an unrestricted caller', async () => {
    mockReads({});
    expect((await authorizeAssignmentTarget(auth(undefined, undefined), 'organization', 'org-1')).valid).toBe(true);
    expect((await authorizeAssignmentTarget(auth(undefined, undefined), 'device', 'dev-2')).valid).toBe(true);
  });
});

describe('authorizeAssignmentTargets — exact-device axis over many groups', () => {
  const GROUP_SITES: Record<string, string> = {
    'grp-empty': 'site-1', 'grp-out': 'site-1', 'grp-in': 'site-1', 'grp-other-site': 'site-2',
  };
  const MEMBERS: Record<string, string[]> = {
    'grp-empty': [], 'grp-out': ['dev-1', 'dev-2'], 'grp-in': ['dev-1'], 'grp-other-site': ['dev-1'],
  };
  const targets = Object.keys(GROUP_SITES).map((targetId) => ({ level: 'device_group' as const, targetId }));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storedDeviceIdsForGroups).mockImplementation(async (ids) => new Map(ids.map((id) => [id, MEMBERS[id] ?? []])));
    const groups = Object.entries(GROUP_SITES).map(([id, siteId]) => ({ id, siteId }));
    mockDb.select.mockImplementation(() => {
      const chain: any = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.groupBy = () => Promise.resolve([]);
      chain.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => Promise.resolve(groups).then(ok, err);
      return chain;
    });
  });

  const verdicts = (result: Map<string, boolean>) =>
    Object.fromEntries(Object.keys(GROUP_SITES).map((id) => [id, result.get(assignmentTargetKey('device_group', id))]));

  it('reads the site-legible groups\' stored members through the shared reader: empty and out-of-scope groups are denied', async () => {
    const result = await authorizeAssignmentTargets(auth(['dev-1'], ['site-1']), targets);
    expect(storedDeviceIdsForGroups).toHaveBeenCalledTimes(1);
    expect(storedDeviceIdsForGroups).toHaveBeenCalledWith(['grp-empty', 'grp-out', 'grp-in']);
    expect(verdicts(result)).toEqual({ 'grp-empty': false, 'grp-out': false, 'grp-in': true, 'grp-other-site': false });
  });

  it('agrees with the single-target check for a device-LESS analysis run', async () => {
    const result = await authorizeAssignmentTargets(auth(['dev-1'], undefined), targets);
    expect(verdicts(result)).toEqual({ 'grp-empty': false, 'grp-out': false, 'grp-in': true, 'grp-other-site': true });
  });

  it('an empty allowlist admits no group', async () => {
    const result = await authorizeAssignmentTargets(auth([], undefined), targets);
    expect(verdicts(result)).toEqual({ 'grp-empty': false, 'grp-out': false, 'grp-in': false, 'grp-other-site': false });
  });

  it('a site-only caller reads no members', async () => {
    const result = await authorizeAssignmentTargets(auth(undefined, ['site-1']), targets);
    expect(storedDeviceIdsForGroups).not.toHaveBeenCalled();
    expect(verdicts(result)).toEqual({ 'grp-empty': true, 'grp-out': true, 'grp-in': true, 'grp-other-site': false });
  });
});
