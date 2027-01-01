import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

vi.mock('./partnerGroupTargets', () => ({
  readOwnPartnerGroupIds: vi.fn(),
  judgePartnerGroupTargets: vi.fn(),
  readPartnerOwnerOrgIds: vi.fn(),
  readPartnerGroupMembers: vi.fn(),
}));

import { db } from '../db';
import {
  judgePartnerGroupTargets,
  readOwnPartnerGroupIds,
  readPartnerGroupMembers,
  readPartnerOwnerOrgIds,
} from './partnerGroupTargets';
import {
  MAX_FLEET_DEPLOYMENT_DEVICES,
  checkFleetPackage,
  fleetDeploymentAccess,
  fleetDeploymentPreviewSchema,
  fleetDeploymentRequestSchema,
  resolveFleetDeploymentTargets,
} from './fleetDeploymentTargets';

const P1 = '99999999-9999-4999-8999-999999999999';
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const G3 = '33333333-3333-4333-8333-333333333333';
const OA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const V1 = '44444444-4444-4444-8444-444444444444';
const C1 = '55555555-5555-4555-8555-555555555555';
const REQ = '66666666-6666-4666-8666-666666666666';
const dev = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

/** Every DB read here is `db.select(...).from(...).where(...)` (optionally `.limit()`); one row set per read, in call order. */
function queueSelects(...results: unknown[][]) {
  for (const rows of results) {
    const terminal = Object.assign(Promise.resolve(rows), { limit: vi.fn().mockResolvedValue(rows) });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue(terminal) }),
    } as never);
  }
}

const partnerAuth = (overrides: Record<string, unknown> = {}) => ({
  scope: 'partner' as const,
  partnerId: P1,
  partnerOrgAccess: 'all' as const,
  canAccessOrg: () => true,
  ...overrides,
});

describe('fleetDeploymentAccess', () => {
  it('organization scope is denied with 403', () => {
    const result = fleetDeploymentAccess({ scope: 'organization', partnerId: P1, partnerOrgAccess: null }, undefined);
    expect(result).toMatchObject({ kind: 'denied', status: 403, code: 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED' });
  });

  it('system scope is denied with 403 (no partner to pin the owner check to)', () => {
    const result = fleetDeploymentAccess({ scope: 'system', partnerId: null, partnerOrgAccess: null }, undefined);
    expect(result).toMatchObject({ kind: 'denied', status: 403, code: 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED' });
  });

  it('a partner user with selected organization access → FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED', () => {
    const result = fleetDeploymentAccess({ scope: 'partner', partnerId: P1, partnerOrgAccess: 'selected' }, undefined);
    expect(result).toMatchObject({ kind: 'denied', status: 403, code: 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED' });
    expect((result as { error: string }).error).toMatch(/every organization/);
  });

  it('a partner user with a site list → FLEET_DEPLOYMENT_SITE_RESTRICTED', () => {
    const result = fleetDeploymentAccess({ scope: 'partner', partnerId: P1, partnerOrgAccess: 'all' }, { allowedSiteIds: [dev(1)] });
    expect(result).toMatchObject({ kind: 'denied', status: 403, code: 'FLEET_DEPLOYMENT_SITE_RESTRICTED' });
  });

  it('a full-access partner user is allowed, pinned to its partner', () => {
    expect(fleetDeploymentAccess({ scope: 'partner', partnerId: P1, partnerOrgAccess: 'all' }, {}))
      .toEqual({ kind: 'allowed', partnerId: P1 });
  });
});

describe('resolveFleetDeploymentTargets', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    vi.mocked(readOwnPartnerGroupIds).mockReset();
    vi.mocked(judgePartnerGroupTargets).mockReset();
    vi.mocked(readPartnerOwnerOrgIds).mockReset().mockResolvedValue([OA, OB]);
    vi.mocked(readPartnerGroupMembers).mockReset();
  });

  /** The owner check answers `owned` on every call (first check and the re-read after the members). */
  const owned = (...ids: string[]) => vi.mocked(readOwnPartnerGroupIds).mockResolvedValue(new Set(ids));
  const judged = (groups: { groupId: string; deviceIds: string[] }[], refused: string[] = []) =>
    vi.mocked(judgePartnerGroupTargets).mockResolvedValue({
      groups,
      missing: [],
      refused: refused.map((id) => ({ id, refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: id })),
    });
  const members = (rows: { groupId: string; deviceId: string; orgId: string }[]) =>
    vi.mocked(readPartnerGroupMembers).mockResolvedValue(rows);

  it('another partner\'s group and an unknown id both → 404 DEVICE_GROUP_NOT_FOUND, same body', async () => {
    owned(G1);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1, G2, G3] });
    expect(result).toMatchObject({ ok: false, status: 404, code: 'DEVICE_GROUP_NOT_FOUND' });
    expect((result as { error: string }).error).toContain(G2);
    expect((result as { error: string }).error).toContain(G3);
    expect(judgePartnerGroupTargets).not.toHaveBeenCalled();
  });

  it('an organization-owned group id → 404 DEVICE_GROUP_NOT_FOUND (the owner check reads partner groups only)', async () => {
    owned();
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1] });
    expect(result).toMatchObject({ ok: false, status: 404, code: 'DEVICE_GROUP_NOT_FOUND' });
  });

  it('lowercases ids before the owner check', async () => {
    owned(G1);
    judged([{ groupId: G1, deviceIds: [dev(1)] }]);
    members([{ groupId: G1, deviceId: dev(1), orgId: OA }]);
    queueSelects([{ id: OA, name: 'Org A' }]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1.toUpperCase()] });
    expect(result.ok).toBe(true);
    expect(vi.mocked(readOwnPartnerGroupIds).mock.calls[0]).toEqual([P1, [G1]]);
  });

  it('a refused group is left out with a warning; the others resolve per organization', async () => {
    owned(G1, G2);
    judged([{ groupId: G1, deviceIds: [dev(1), dev(2)] }], [G2]);
    members([
      { groupId: G1, deviceId: dev(1), orgId: OA },
      { groupId: G1, deviceId: dev(2), orgId: OB },
    ]);
    queueSelects([{ id: OA, name: 'Org A' }, { id: OB, name: 'Org B' }]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1, G2] });
    expect(result).toMatchObject({ ok: true, deviceCount: 2 });
    if (!result.ok) throw new Error('expected ok');
    expect(result.warnings).toEqual([expect.stringContaining(G2)]);
    expect(Object.fromEntries(result.byOrg)).toEqual({ [OA]: [dev(1)], [OB]: [dev(2)] });
    expect(Object.fromEntries(result.orgNames)).toEqual({ [OA]: 'Org A', [OB]: 'Org B' });
  });

  it('every group refused → 400 NO_TARGETS', async () => {
    owned(G1);
    judged([], [G1]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1] });
    expect(result).toMatchObject({ ok: false, status: 400, code: 'NO_TARGETS' });
    expect(readPartnerGroupMembers).not.toHaveBeenCalled();
  });

  it('groups with no members → 400 NO_TARGETS', async () => {
    owned(G1);
    judged([{ groupId: G1, deviceIds: [] }]);
    members([]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1] });
    expect(result).toMatchObject({ ok: false, status: 400, code: 'NO_TARGETS' });
  });

  it('members outside auth.canAccessOrg are dropped (owner organizations narrowed first)', async () => {
    vi.mocked(readPartnerOwnerOrgIds).mockResolvedValue([OA, OB, OC]);
    owned(G1);
    judged([{ groupId: G1, deviceIds: [dev(1), dev(2), dev(3)] }]);
    members([
      { groupId: G1, deviceId: dev(1), orgId: OA },
      { groupId: G1, deviceId: dev(3), orgId: OC },
    ]);
    queueSelects([{ id: OA, name: 'Org A' }]);
    const auth = partnerAuth({ canAccessOrg: (orgId: string) => orgId !== OC });
    const result = await resolveFleetDeploymentTargets({ auth, partnerId: P1, partnerGroupIds: [G1] });
    expect(vi.mocked(readPartnerGroupMembers).mock.calls[0]![0].ownerOrgIds).toEqual([OA, OB]);
    if (!result.ok) throw new Error('expected ok');
    expect(Object.fromEntries(result.byOrg)).toEqual({ [OA]: [dev(1)] });
    expect(result.deviceCount).toBe(1);
  });

  it('a device in two groups counts once', async () => {
    owned(G1, G2);
    judged([{ groupId: G1, deviceIds: [dev(1)] }, { groupId: G2, deviceIds: [dev(1)] }]);
    members([
      { groupId: G1, deviceId: dev(1), orgId: OA },
      { groupId: G2, deviceId: dev(1), orgId: OA },
    ]);
    queueSelects([{ id: OA, name: 'Org A' }]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1, G2] });
    if (!result.ok) throw new Error('expected ok');
    expect(result.deviceCount).toBe(1);
    expect(result.byOrg.get(OA)).toEqual([dev(1)]);
  });

  it(`${MAX_FLEET_DEPLOYMENT_DEVICES + 1} distinct devices → 400 FLEET_DEPLOYMENT_TOO_MANY_DEVICES naming the count`, async () => {
    const rows = Array.from({ length: MAX_FLEET_DEPLOYMENT_DEVICES + 1 }, (_, i) => ({ groupId: G1, deviceId: dev(i + 1), orgId: i % 2 ? OA : OB }));
    owned(G1);
    judged([{ groupId: G1, deviceIds: rows.map((row) => row.deviceId) }]);
    members(rows);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1] });
    expect(result).toMatchObject({ ok: false, status: 400, code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES', count: 501 });
    expect((result as { error: string }).error).toContain('501');
  });

  it(`${MAX_FLEET_DEPLOYMENT_DEVICES} distinct devices → ok`, async () => {
    const rows = Array.from({ length: MAX_FLEET_DEPLOYMENT_DEVICES }, (_, i) => ({ groupId: G1, deviceId: dev(i + 1), orgId: OA }));
    owned(G1);
    judged([{ groupId: G1, deviceIds: rows.map((row) => row.deviceId) }]);
    members(rows);
    queueSelects([{ id: OA, name: 'Org A' }]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1] });
    expect(result).toMatchObject({ ok: true, deviceCount: 500 });
  });

  it('a group deleted while its members were read → 404, nothing silently shrunk', async () => {
    vi.mocked(readOwnPartnerGroupIds)
      .mockResolvedValueOnce(new Set([G1, G2]))
      .mockResolvedValueOnce(new Set([G1]));
    judged([{ groupId: G1, deviceIds: [dev(1)] }, { groupId: G2, deviceIds: [dev(2)] }]);
    members([{ groupId: G1, deviceId: dev(1), orgId: OA }]);
    const result = await resolveFleetDeploymentTargets({ auth: partnerAuth(), partnerId: P1, partnerGroupIds: [G1, G2] });
    expect(result).toMatchObject({ ok: false, status: 404, code: 'DEVICE_GROUP_NOT_FOUND' });
    expect((result as { error: string }).error).toContain(G2);
  });
});

describe('checkFleetPackage', () => {
  beforeEach(() => vi.mocked(db.select).mockReset());

  it('a partner-owned package (catalog path) → ok, with its catalog id', async () => {
    queueSelects([{ id: C1, orgId: null, partnerId: P1 }]);
    expect(await checkFleetPackage({ catalogId: C1 }, P1)).toEqual({ ok: true, catalogId: C1 });
  });

  it('a partner-owned package (version path) → ok, with the version\'s catalog id', async () => {
    queueSelects([{ catalogId: C1 }], [{ id: C1, orgId: null, partnerId: P1 }]);
    expect(await checkFleetPackage({ softwareVersionId: V1 }, P1)).toEqual({ ok: true, catalogId: C1 });
  });

  it('an organization-owned package → 400 FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED', async () => {
    queueSelects([{ id: C1, orgId: OA, partnerId: null }]);
    expect(await checkFleetPackage({ catalogId: C1 }, P1))
      .toMatchObject({ ok: false, status: 400, code: 'FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED' });
  });

  it('an archived (or unknown) package → 404', async () => {
    queueSelects([]);
    expect(await checkFleetPackage({ catalogId: C1 }, P1)).toMatchObject({ ok: false, status: 404 });
  });

  it('an unknown version → 404', async () => {
    queueSelects([]);
    expect(await checkFleetPackage({ softwareVersionId: V1 }, P1)).toMatchObject({ ok: false, status: 404 });
  });

  it("another partner's package → 404", async () => {
    queueSelects([{ id: C1, orgId: null, partnerId: OC }]);
    expect(await checkFleetPackage({ catalogId: C1 }, P1)).toMatchObject({ ok: false, status: 404 });
  });
});

describe('fleetDeploymentRequestSchema', () => {
  const base = {
    requestId: REQ,
    name: 'Chrome',
    catalogId: C1,
    deploymentType: 'install',
    partnerGroupIds: [G1],
    scheduleType: 'immediate',
  };
  const issueCodes = (body: Record<string, unknown>) => {
    const parsed = fleetDeploymentRequestSchema.safeParse(body);
    if (parsed.success) return null;
    return parsed.error.issues.map((issue) => (issue as { params?: { code?: string } }).params?.code ?? issue.code);
  };

  it('accepts an immediate install', () => {
    expect(issueCodes(base)).toBeNull();
  });

  it('scheduleType maintenance → FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED', () => {
    expect(issueCodes({ ...base, scheduleType: 'maintenance' })).toContain('FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED');
  });

  it('the refusal of maintenance names what to use instead', () => {
    const parsed = fleetDeploymentRequestSchema.safeParse({ ...base, scheduleType: 'maintenance' });
    expect(parsed.error!.issues.map((issue) => issue.message).join()).toContain('policy_window');
  });

  it('accepts policy_window, for the create and for the preview, and refuses a start time or a window id with it', () => {
    const body = { ...base, scheduleType: 'policy_window' };
    const { requestId: _drop, ...previewBody } = body;
    expect(issueCodes(body)).toBeNull();
    for (const [schema, input] of [[fleetDeploymentRequestSchema, body], [fleetDeploymentPreviewSchema, previewBody]] as const) {
      expect(schema.safeParse(input).success).toBe(true);
      const withTime = schema.safeParse({ ...input, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
      expect(withTime.error!.issues.map((issue) => issue.path)).toEqual([['scheduledAt']]);
      expect(schema.safeParse({ ...input, maintenanceWindowId: G2 }).success).toBe(false);
    }
    expect(issueCodes({ ...body, deploymentType: 'uninstall' })).not.toBeNull();
  });

  it('deploymentType uninstall → refused', () => {
    expect(issueCodes({ ...base, deploymentType: 'uninstall' })).not.toBeNull();
  });

  it('a target key of the per-org route (targetType, targetIds, maintenanceWindowId) → refused as unknown', () => {
    for (const extra of [{ targetType: 'groups' }, { targetIds: [G1] }, { maintenanceWindowId: G2 }]) {
      expect(issueCodes({ ...base, ...extra })).toContain('unrecognized_keys');
    }
  });

  it('needs exactly one of softwareVersionId and catalogId', () => {
    expect(issueCodes({ ...base, softwareVersionId: V1 })).not.toBeNull();
    const { catalogId: _drop, ...neither } = base;
    expect(issueCodes(neither)).not.toBeNull();
  });

  it('1 to 100 partner group ids', () => {
    expect(issueCodes({ ...base, partnerGroupIds: [] })).not.toBeNull();
    expect(issueCodes({ ...base, partnerGroupIds: Array.from({ length: 101 }, (_, i) => dev(i + 1)) })).not.toBeNull();
    expect(issueCodes({ ...base, partnerGroupIds: Array.from({ length: 100 }, (_, i) => dev(i + 1)) })).toBeNull();
  });

  it('a scheduled request needs a future scheduledAt', () => {
    expect(issueCodes({ ...base, scheduleType: 'scheduled' })).not.toBeNull();
    expect(issueCodes({ ...base, scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - 60_000).toISOString() })).not.toBeNull();
    expect(issueCodes({ ...base, scheduleType: 'scheduled', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() })).toBeNull();
  });

  it('requires a requestId', () => {
    const { requestId: _drop, ...rest } = base;
    expect(issueCodes(rest)).not.toBeNull();
  });
});
