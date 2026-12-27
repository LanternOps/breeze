import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  findPartnerOwnedGroupIds: vi.fn().mockResolvedValue([]),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

vi.mock('./deploymentTargetResolver', () => ({
  resolveDeploymentTargetsWithWarnings: vi.fn(),
}));

vi.mock('./partnerGroupTargets', () => ({
  readOwnPartnerGroupIds: vi.fn(),
  judgePartnerGroupTargets: vi.fn(),
  readPartnerOwnerOrgIds: vi.fn(),
  readPartnerGroupMembers: vi.fn(),
}));

import { db } from '../db';
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { resolveDeploymentTargetsWithWarnings } from './deploymentTargetResolver';
import {
  judgePartnerGroupTargets,
  readOwnPartnerGroupIds,
  readPartnerGroupMembers,
  readPartnerOwnerOrgIds,
} from './partnerGroupTargets';
import {
  MAX_SCRIPT_RUN_TARGETS,
  resolveScriptRunTargets,
  scriptRunPartnerGroupAccess,
} from './scriptRunTargets';

const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const G3 = '33333333-3333-4333-8333-333333333333';
const O1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const O2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const S1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const S2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

const authAll = { user: { id: 'user-1' }, orgId: null, canAccessOrg: () => true };
const authOnly = (...orgs: string[]) => ({ user: { id: 'user-1' }, orgId: null, canAccessOrg: (o: string) => orgs.includes(o) });

type GroupRow = { id: string; orgId: string; siteId: string | null };

/**
 * Every DB read in the resolver is `db.select(...).from(...).where(...)`; queue
 * one row set per read, in call order: groups, the groups still present, then
 * (only for a site-restricted caller) the in-site device ids. Members come
 * from the per-org resolver (`groupMembers`), never from a read of its own.
 */
function queueSelects(...results: unknown[][]) {
  const mock = vi.mocked(db.select);
  for (const rows of results) {
    mock.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
    } as never);
  }
}

/** Groups the per-org resolver refuses; its verdicts also decide the summary's `refused`. */
let refusedIds: string[] = [];
function mockRefused(ids: string[] = []) {
  refusedIds = ids;
}

/**
 * The per-org resolver: its devices, warnings and refusals, and each accepted
 * group's members (`members`, by group id; as given, so a test can hand back a
 * member the device list does not hold).
 */
function mockResolvePerOrg(byOrg: Record<string, { deviceIds: string[]; warnings?: string[]; members?: Record<string, string[]> }>) {
  vi.mocked(resolveDeploymentTargetsWithWarnings).mockImplementation(async ({ orgId, targetConfig }) => {
    const groupIds = targetConfig.type === 'groups' ? targetConfig.groupIds ?? [] : [];
    return {
      deviceIds: byOrg[orgId]?.deviceIds ?? [],
      warnings: byOrg[orgId]?.warnings ?? [],
      refusedGroups: groupIds
        .filter((g) => refusedIds.includes(g))
        .map((g) => ({ id: g, refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: g })),
      groupMembers: groupIds
        .filter((g) => !refusedIds.includes(g))
        .map((g) => ({ groupId: g, deviceIds: byOrg[orgId]?.members?.[g] ?? [] })),
    };
  });
}
/** The re-read of the requested groups after their members were read (#13520). */
const present = (...groupIds: string[]) => groupIds.map((groupId) => ({ id: groupId }));

const target = (...groupIds: string[]) => ({ type: 'groups' as const, groupIds });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findPartnerOwnedGroupIds).mockReset().mockResolvedValue([]);
  vi.mocked(db.select).mockReset();
  vi.mocked(resolveDeploymentTargetsWithWarnings).mockReset();
  mockRefused();
});

describe('resolveScriptRunTargets', () => {
  it('refuses partner groups invisible to an org session before its RLS lookup', async () => {
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([G1]);
    const canAccessOrg = vi.fn(() => false);
    const result = await resolveScriptRunTargets({ auth: { canAccessOrg }, permissions: undefined, target: target(G1) });
    expect(result).toMatchObject({ ok: false, status: 400, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [G1] });
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([G1]);
    expect(db.select).not.toHaveBeenCalled();
    expect(canAccessOrg).not.toHaveBeenCalled();
    expect(resolveDeploymentTargetsWithWarnings).not.toHaveBeenCalled();
  });

  it('refuses partner groups with 400 PARTNER_GROUP_TARGET_UNSUPPORTED before access checks or dispatch', async () => {
    queueSelects([{ id: G1, orgId: null, siteId: null }]);
    const canAccessOrg = vi.fn(() => false);
    const result = await resolveScriptRunTargets({ auth: { canAccessOrg }, permissions: undefined, target: target(G1) });
    expect(result).toMatchObject({ ok: false, status: 400, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [G1] });
    expect(canAccessOrg).not.toHaveBeenCalled();
    expect(resolveDeploymentTargetsWithWarnings).not.toHaveBeenCalled();
  });

  it('resolves a group to its members and reports per-group counts', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }] satisfies GroupRow[], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1), id(2)], members: { [G1]: [id(1), id(2)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1) });

    expect(r).toEqual({
      ok: true,
      deviceIds: [id(1), id(2)],
      warnings: [],
      resolvedGroups: [{ id: G1, orgId: O1, memberCount: 2, refused: false }],
      resolvedDeviceOrgIds: { [id(1)]: O1, [id(2)]: O1 },
      outsideSites: 0,
    });
    expect(resolveDeploymentTargetsWithWarnings).toHaveBeenCalledWith({
      orgId: O1,
      targetConfig: { type: 'groups', groupIds: [G1] },
    });
  });

  it('capability path (script runs): counts members from the resolver\'s per-group members, with no membership read of its own', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O1, siteId: null }], present(G1, G2));
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1), id(2)], members: { [G1]: [id(1), id(2)], [G2]: [id(2)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(r.ok && r.resolvedGroups.map((g) => g.memberCount)).toEqual([2, 1]);
    // The group read and the re-read of the groups still present; nothing else.
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('returns TOO_MANY_TARGETS naming the count and per-group counts when over the cap', async () => {
    const many = Array.from({ length: MAX_SCRIPT_RUN_TARGETS + 1 }, (_, i) => id(i));
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: many, members: { [G1]: many } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1) });

    expect(r).toMatchObject({
      ok: false,
      status: 400,
      code: 'TOO_MANY_TARGETS',
      count: 501,
      perGroupCounts: [{ id: G1, memberCount: 501 }],
    });
    expect(MAX_SCRIPT_RUN_TARGETS).toBe(500);
  });

  it('names missing group ids instead of shrinking the run', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }]); // G2 absent (deleted, or hidden by RLS)

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: [G2] });
    expect(resolveDeploymentTargetsWithWarnings).not.toHaveBeenCalled();
  });

  it('treats an inaccessible org exactly like a missing group (no existence leak)', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O2, siteId: null }]);

    const inaccessible = await resolveScriptRunTargets({ auth: authOnly(O1), permissions: undefined, target: target(G1, G2) });
    queueSelects([{ id: G1, orgId: O1, siteId: null }]);
    const missing = await resolveScriptRunTargets({ auth: authOnly(O1), permissions: undefined, target: target(G1, G2) });

    expect(inaccessible).toEqual(missing);
    expect(inaccessible).toMatchObject({ code: 'GROUP_NOT_FOUND', groupIds: [G2] });
  });

  it('rejects a group outside a site-restricted caller\'s allowlist, and a site-less group, as not found', async () => {
    queueSelects([
      { id: G1, orgId: O1, siteId: S1 },
      { id: G2, orgId: O1, siteId: S2 },
      { id: G3, orgId: O1, siteId: null },
    ]);

    const r = await resolveScriptRunTargets({
      auth: authAll,
      permissions: { allowedSiteIds: [S1] } as never,
      target: target(G1, G2, G3),
    });

    expect(r).toMatchObject({ ok: false, code: 'GROUP_NOT_FOUND', groupIds: [G2, G3] });
  });

  it('returns NO_TARGETS for a valid but empty group', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: [] } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1) });

    expect(r).toMatchObject({ ok: false, status: 400, code: 'NO_TARGETS', count: 0 });
  });

  it('dedupes a device that is in two groups', async () => {
    queueSelects(
      [{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O1, siteId: null }],
      present(G1, G2),
    );
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1), id(2), id(1)], members: { [G1]: [id(1), id(2)], [G2]: [id(1)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(r.ok && r.deviceIds).toEqual([id(1), id(2)]);
    expect(r.ok && r.resolvedGroups.map((g) => g.memberCount)).toEqual([2, 1]);
  });

  it('dedupes repeated group ids in the request', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1)], members: { [G1]: [id(1)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G1) });

    expect(r.ok && r.resolvedGroups).toHaveLength(1);
  });

  it('keeps allowed groups and surfaces the refusal of an execution-refused group', async () => {
    queueSelects(
      [{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O1, siteId: null }],
      present(G1, G2),
    );
    mockRefused([G2]);
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1)], warnings: [`Device group ${G2} was excluded`], members: { [G1]: [id(1)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.deviceIds).toEqual([id(1)]);
    expect(r.warnings).toEqual([`Device group ${G2} was excluded`]);
    expect(r.resolvedGroups).toEqual([
      { id: G1, orgId: O1, memberCount: 1, refused: false },
      { id: G2, orgId: O1, memberCount: 0, refused: true },
    ]);
  });

  it('fails NO_TARGETS with the refusal warnings when every requested group is refused', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockRefused([G1]);
    mockResolvePerOrg({ [O1]: { deviceIds: [], warnings: ['refused G1'] } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1) });

    expect(r).toMatchObject({ ok: false, code: 'NO_TARGETS', warnings: ['refused G1'] });
    expect(r.ok === false && r.error).toMatch(/refused/i);
  });

  it('resolves each org separately so the per-org device predicate always applies', async () => {
    queueSelects(
      [{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O2, siteId: null }],
      present(G1, G2),
    );
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1)], members: { [G1]: [id(1)] } }, [O2]: { deviceIds: [id(2)], members: { [G2]: [id(2)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(resolveDeploymentTargetsWithWarnings).toHaveBeenCalledTimes(2);
    expect(resolveDeploymentTargetsWithWarnings).toHaveBeenCalledWith({ orgId: O1, targetConfig: { type: 'groups', groupIds: [G1] } });
    expect(resolveDeploymentTargetsWithWarnings).toHaveBeenCalledWith({ orgId: O2, targetConfig: { type: 'groups', groupIds: [G2] } });
    expect(r.ok && r.deviceIds).toEqual([id(1), id(2)]);
  });

  it('never counts a membership row the per-org resolver did not return', async () => {
    // A member naming a device the org-scoped resolver dropped must not
    // inflate the member count shown to the caller.
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1)], members: { [G1]: [id(1), id(9)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1) });

    expect(r.ok && r.resolvedGroups[0]?.memberCount).toBe(1);
  });

  it("counts an organization group's members only among devices resolved in that organization", async () => {
    // A member of O1's group names id(2), which O2's group resolved in O2:
    // O1's member read (devices.org_id = O1) never returns it, so it is not counted.
    queueSelects(
      [{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O2, siteId: null }],
      present(G1, G2),
    );
    mockResolvePerOrg({
      [O1]: { deviceIds: [id(1)], members: { [G1]: [id(1), id(2)] } },
      [O2]: { deviceIds: [id(2)], members: { [G2]: [id(2)] } },
    });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(r.ok && r.resolvedGroups).toEqual([
      { id: G1, orgId: O1, memberCount: 1, refused: false },
      { id: G2, orgId: O2, memberCount: 1, refused: false },
    ]);
  });

  it('applies the site allowlist to the resolved set and warns about what it dropped', async () => {
    queueSelects(
      [{ id: G1, orgId: O1, siteId: S1 }],
      present(G1),
      [{ id: id(1) }],
    );
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1), id(2)], members: { [G1]: [id(1), id(2)] } } });

    const r = await resolveScriptRunTargets({
      auth: authAll,
      permissions: { allowedSiteIds: [S1] } as never,
      target: target(G1),
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.deviceIds).toEqual([id(1)]);
    expect(r.resolvedGroups[0]?.memberCount).toBe(1);
    expect(r.warnings.some((w) => /1 device/.test(w) && /site/.test(w))).toBe(true);
    expect(r.outsideSites).toBe(1);
  });

  it('above the cap, says how many devices the site allowlist dropped', async () => {
    const inSite = Array.from({ length: MAX_SCRIPT_RUN_TARGETS + 1 }, (_, i) => id(i));
    const all = [...inSite, id(9001), id(9002)];
    queueSelects([{ id: G1, orgId: O1, siteId: S1 }], present(G1), inSite.map((deviceId) => ({ id: deviceId })));
    mockResolvePerOrg({ [O1]: { deviceIds: all, members: { [G1]: all } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: { allowedSiteIds: [S1] } as never, target: target(G1) });

    expect(r).toMatchObject({ ok: false, code: 'TOO_MANY_TARGETS', count: 501, outsideSites: 2 });
  });

  it("leaves a device the caller's site allowlist removed out of resolvedDeviceOrgIds", async () => {
    queueSelects(
      [{ id: G1, orgId: O1, siteId: S1 }],
      present(G1),
      [{ id: id(1) }],
    );
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1), id(2)], members: { [G1]: [id(1), id(2)] } } });

    const r = await resolveScriptRunTargets({
      auth: authAll,
      permissions: { allowedSiteIds: [S1] } as never,
      target: target(G1),
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resolvedDeviceOrgIds).toEqual({ [id(1)]: O1 });
  });

  it('treats an empty site allowlist as access to no group', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: S1 }]);

    const r = await resolveScriptRunTargets({
      auth: authAll,
      permissions: { allowedSiteIds: [] } as never,
      target: target(G1),
    });

    expect(r).toMatchObject({ ok: false, code: 'GROUP_NOT_FOUND', groupIds: [G1] });
  });

  it('answers GROUP_NOT_FOUND for a group deleted while its members were read, instead of shrinking the run (#13520)', async () => {
    // G2 existed at the first read; its members were gone by the member read, and so was G2.
    queueSelects(
      [{ id: G1, orgId: O1, siteId: null }, { id: G2, orgId: O1, siteId: null }],
      [{ id: G1 }],
    );
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1)], members: { [G1]: [id(1)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2) });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: [G2] });
  });

  it('answers GROUP_NOT_FOUND, not NO_TARGETS, when every requested group was deleted during the request (#13520)', async () => {
    queueSelects([{ id: G1, orgId: O1, siteId: null }], []);
    mockResolvePerOrg({ [O1]: { deviceIds: [] } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1) });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: [G1] });
  });
});

describe('scriptRunPartnerGroupAccess', () => {
  const P1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  it('allows a partner user with access to every organization and no site list', () => {
    expect(scriptRunPartnerGroupAccess({ scope: 'partner', partnerId: P1, partnerOrgAccess: 'all' }, undefined))
      .toEqual({ kind: 'allowed', partnerId: P1 });
  });

  it('denies a partner user with selected organization access, naming the requirement', () => {
    const access = scriptRunPartnerGroupAccess({ scope: 'partner', partnerId: P1, partnerOrgAccess: 'selected' }, undefined);
    expect(access).toEqual({ kind: 'denied', error: expect.stringContaining('access to all organizations') });
  });

  it('denies a partner user with access to every organization but a site list', () => {
    const access = scriptRunPartnerGroupAccess(
      { scope: 'partner', partnerId: P1, partnerOrgAccess: 'all' },
      { allowedSiteIds: [S1] } as never,
    );
    expect(access).toEqual({ kind: 'denied', error: expect.stringContaining('sites') });
  });

  it('leaves organization scope, system scope and a partner context without a partner on the unchanged path', () => {
    expect(scriptRunPartnerGroupAccess({ scope: 'organization', partnerId: P1, partnerOrgAccess: 'all' }, undefined)).toBeUndefined();
    expect(scriptRunPartnerGroupAccess({ scope: 'system', partnerId: null, partnerOrgAccess: null }, undefined)).toBeUndefined();
    expect(scriptRunPartnerGroupAccess({ scope: 'partner', partnerId: null, partnerOrgAccess: 'all' }, undefined)).toBeUndefined();
  });
});

describe('resolveScriptRunTargets with partner groups (route caller only)', () => {
  const P1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const PG1 = '44444444-4444-4444-8444-444444444444';
  const PG2 = '55555555-5555-4555-8555-555555555555';
  const allowed = { kind: 'allowed' as const, partnerId: P1 };

  function mockPartner(opts: {
    own: string[];
    allowedGroupIds?: string[];
    refused?: string[];
    missing?: string[];
    ownerOrgIds?: string[];
    members?: { groupId: string; deviceId: string; orgId: string }[];
  }) {
    vi.mocked(readOwnPartnerGroupIds).mockResolvedValue(new Set(opts.own));
    // The judgement carries each accepted group's stored members (the shared member reader's).
    const allowedGroupIds = opts.allowedGroupIds ?? opts.own.filter((g) => !(opts.refused ?? []).includes(g));
    vi.mocked(judgePartnerGroupTargets).mockResolvedValue({
      groups: allowedGroupIds.map((groupId) => ({
        groupId,
        deviceIds: (opts.members ?? []).filter((member) => member.groupId === groupId).map((member) => member.deviceId),
      })),
      refused: (opts.refused ?? []).map((g) => ({ id: g, refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: g })),
      missing: (opts.missing ?? []).map((g) => ({ id: g, refusedFields: ['unresolvable'], reason: 'missing' as never, causeGroupId: g })),
    });
    vi.mocked(readPartnerOwnerOrgIds).mockResolvedValue(opts.ownerOrgIds ?? [O1, O2]);
    vi.mocked(readPartnerGroupMembers).mockResolvedValue(opts.members ?? []);
  }

  beforeEach(() => {
    vi.mocked(readOwnPartnerGroupIds).mockReset();
    vi.mocked(judgePartnerGroupTargets).mockReset();
    vi.mocked(readPartnerOwnerOrgIds).mockReset();
    vi.mocked(readPartnerGroupMembers).mockReset();
  });

  it('resolves the partner\'s own group to its stored members in every owner organization, split per organization', async () => {
    mockPartner({
      own: [PG1],
      members: [
        { groupId: PG1, deviceId: id(1), orgId: O1 },
        { groupId: PG1, deviceId: id(2), orgId: O2 },
      ],
    });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(PG1), partnerGroups: allowed });

    expect(r).toEqual({
      ok: true,
      deviceIds: [id(1), id(2)],
      warnings: [],
      resolvedGroups: [{ id: PG1, orgId: null, memberCount: 2, refused: false }],
      resolvedDeviceOrgIds: { [id(1)]: O1, [id(2)]: O2 },
      outsideSites: 0,
      byOrg: {
        [O1]: { deviceIds: [id(1)], resolvedGroups: [{ id: PG1, orgId: null, memberCount: 1, refused: false }] },
        [O2]: { deviceIds: [id(2)], resolvedGroups: [{ id: PG1, orgId: null, memberCount: 1, refused: false }] },
      },
    });
    expect(readOwnPartnerGroupIds).toHaveBeenCalledWith(P1, [PG1]);
    expect(judgePartnerGroupTargets).toHaveBeenCalledWith(P1, [PG1]);
    expect(readPartnerOwnerOrgIds).toHaveBeenCalledWith(P1);
    expect(readPartnerGroupMembers).toHaveBeenCalledWith({ partnerId: P1, groups: [{ groupId: PG1, deviceIds: expect.any(Array) }], ownerOrgIds: [O1, O2] });
    // The unpinned classifier is never used for this caller.
    expect(findPartnerOwnedGroupIds).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('reads members only in owner organizations the caller can access', async () => {
    // The reader also hands back a row in O2, which the caller cannot access: it is not resolved.
    mockPartner({
      own: [PG1],
      ownerOrgIds: [O1, O2],
      members: [{ groupId: PG1, deviceId: id(1), orgId: O1 }, { groupId: PG1, deviceId: id(2), orgId: O2 }],
    });

    const r = await resolveScriptRunTargets({ auth: authOnly(O1), permissions: undefined, target: target(PG1), partnerGroups: allowed });

    expect(readPartnerGroupMembers).toHaveBeenCalledWith({ partnerId: P1, groups: [{ groupId: PG1, deviceIds: [id(1), id(2)] }], ownerOrgIds: [O1] });
    expect(r).toEqual({
      ok: true,
      deviceIds: [id(1)],
      warnings: [],
      resolvedGroups: [{ id: PG1, orgId: null, memberCount: 1, refused: false }],
      resolvedDeviceOrgIds: { [id(1)]: O1 },
      outsideSites: 0,
      byOrg: { [O1]: { deviceIds: [id(1)], resolvedGroups: [{ id: PG1, orgId: null, memberCount: 1, refused: false }] } },
    });
  });

  it('lowercases ids before the owner check, so an owned id in uppercase resolves', async () => {
    const upper = 'ABCDEF12-3456-4789-8ABC-DEF012345678';
    const lower = upper.toLowerCase();
    mockPartner({ own: [lower], members: [{ groupId: lower, deviceId: id(1), orgId: O1 }] });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(upper), partnerGroups: allowed });

    expect(readOwnPartnerGroupIds).toHaveBeenCalledWith(P1, [lower]);
    expect(r).toMatchObject({ ok: true, deviceIds: [id(1)] });
  });

  it('names another partner\'s group and an unknown id in one GROUP_NOT_FOUND, exactly as for an unknown id', async () => {
    // Neither is the caller's partner's own group, and the caller's RLS shows neither.
    mockPartner({ own: [] });
    queueSelects([]);

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, G2), partnerGroups: allowed });

    expect(r).toEqual({
      ok: false,
      status: 404,
      code: 'GROUP_NOT_FOUND',
      error: `Device group(s) not found or not accessible: ${G1}, ${G2}`,
      groupIds: [G1, G2],
    });
    expect(judgePartnerGroupTargets).not.toHaveBeenCalled();
    expect(readPartnerGroupMembers).not.toHaveBeenCalled();
  });

  it('treats a visible group with no organization that the owner check did not return as not found', async () => {
    mockPartner({ own: [] });
    queueSelects([{ id: G1, orgId: null, siteId: null }]);

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1), partnerGroups: allowed });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: [G1] });
  });

  it('a value that is not a UUID reaches no query and is not found', async () => {
    mockPartner({ own: [] });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target('not-a-uuid'), partnerGroups: allowed });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: ['not-a-uuid'] });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('runs only the members of groups the gate accepts and reports the refused group', async () => {
    mockPartner({
      own: [PG1, PG2],
      refused: [PG2],
      members: [{ groupId: PG1, deviceId: id(1), orgId: O1 }],
    });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(PG1, PG2), partnerGroups: allowed });

    expect(readPartnerGroupMembers).toHaveBeenCalledWith({ partnerId: P1, groups: [{ groupId: PG1, deviceIds: expect.any(Array) }], ownerOrgIds: [O1, O2] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.deviceIds).toEqual([id(1)]);
    expect(r.resolvedGroups).toEqual([
      { id: PG1, orgId: null, memberCount: 1, refused: false },
      { id: PG2, orgId: null, memberCount: 0, refused: true },
    ]);
    expect(r.warnings).toEqual([expect.stringContaining(`Device group ${PG2} was excluded`)]);
  });

  it('every partner group refused: NO_TARGETS', async () => {
    mockPartner({ own: [PG1], refused: [PG1], allowedGroupIds: [] });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(PG1), partnerGroups: allowed });

    expect(r).toMatchObject({ ok: false, status: 400, code: 'NO_TARGETS', error: expect.stringContaining('refused') });
  });

  it('a group deleted between the owner check and the gate is not found', async () => {
    mockPartner({ own: [PG1], allowedGroupIds: [], missing: [PG1] });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(PG1), partnerGroups: allowed });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: [PG1] });
    expect(readPartnerGroupMembers).not.toHaveBeenCalled();
  });

  it('a group deleted after the gate, while its members were read, is not found (#13520)', async () => {
    mockPartner({ own: [PG1, PG2], members: [{ groupId: PG1, deviceId: id(1), orgId: O1 }] });
    vi.mocked(readOwnPartnerGroupIds)
      .mockResolvedValueOnce(new Set([PG1, PG2]))
      .mockResolvedValueOnce(new Set([PG1]));

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(PG1, PG2), partnerGroups: allowed });

    expect(r).toMatchObject({ ok: false, status: 404, code: 'GROUP_NOT_FOUND', groupIds: [PG2] });
  });

  it('mixes an organization group and a partner group: deduped, split per organization', async () => {
    mockPartner({
      own: [PG1],
      members: [
        { groupId: PG1, deviceId: id(1), orgId: O1 },
        { groupId: PG1, deviceId: id(3), orgId: O2 },
      ],
    });
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: [id(1), id(2)], members: { [G1]: [id(1), id(2)] } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, PG1), partnerGroups: allowed });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect([...r.deviceIds].sort()).toEqual([id(1), id(2), id(3)]);
    expect(r.resolvedGroups).toEqual([
      { id: G1, orgId: O1, memberCount: 2, refused: false },
      { id: PG1, orgId: null, memberCount: 2, refused: false },
    ]);
    // Each organization's share names only its own groups and the partner's,
    // with members counted among its own devices: O2 never sees O1's group.
    expect(r.byOrg).toEqual({
      [O1]: {
        deviceIds: [id(1), id(2)],
        resolvedGroups: [
          { id: G1, orgId: O1, memberCount: 2, refused: false },
          { id: PG1, orgId: null, memberCount: 1, refused: false },
        ],
      },
      [O2]: {
        deviceIds: [id(3)],
        resolvedGroups: [{ id: PG1, orgId: null, memberCount: 1, refused: false }],
      },
    });
  });

  it('holds organization and partner groups to the one cap across organizations', async () => {
    const orgDevices = Array.from({ length: 300 }, (_, i) => id(i));
    const partnerDevices = Array.from({ length: 201 }, (_, i) => id(1_000 + i));
    mockPartner({ own: [PG1], members: partnerDevices.map((deviceId) => ({ groupId: PG1, deviceId, orgId: O2 })) });
    queueSelects([{ id: G1, orgId: O1, siteId: null }], present(G1));
    mockResolvePerOrg({ [O1]: { deviceIds: orgDevices, members: { [G1]: orgDevices } } });

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(G1, PG1), partnerGroups: allowed });

    expect(r).toMatchObject({
      ok: false,
      status: 400,
      code: 'TOO_MANY_TARGETS',
      count: 501,
      perGroupCounts: [{ id: G1, memberCount: 300 }, { id: PG1, memberCount: 201 }],
    });
  });

  it('a denied partner caller naming their own partner\'s group gets 403 with the requirement', async () => {
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([PG1]);

    const r = await resolveScriptRunTargets({
      auth: authAll,
      permissions: undefined,
      target: target(PG1),
      partnerGroups: { kind: 'denied', error: 'needs access to all organizations' },
    });

    expect(r).toEqual({
      ok: false,
      status: 403,
      code: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
      error: 'needs access to all organizations',
      groupIds: [PG1],
    });
    expect(readOwnPartnerGroupIds).not.toHaveBeenCalled();
  });

  it('without the option (organization scope, system scope, the AI path) a partner group keeps the 400 refusal', async () => {
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([PG1]);

    const r = await resolveScriptRunTargets({ auth: authAll, permissions: undefined, target: target(PG1) });

    expect(r).toMatchObject({ ok: false, status: 400, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [PG1] });
    expect(readOwnPartnerGroupIds).not.toHaveBeenCalled();
  });
});
