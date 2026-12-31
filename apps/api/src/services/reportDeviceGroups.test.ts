import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #13138: the device groups a report names (`filters.groupIds`) are checked
 * against the report's organization (decision 3) and, for a restricted scope,
 * against its sites (decision 5), by one batched read of `device_groups`.
 */
vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
  },
}));

import { db } from '../db';
import type { GroupReadAuth } from './deviceGroupReadAccess';
import type { UserPermissions } from './permissions';
import {
  assertReportGroupsReadableByCaller,
  reportGroupIds,
  resolveReportDeviceGroups,
} from './reportDeviceGroups';
import { ReportDeviceGroupUnavailableError, UnexecutableReportScopeError } from './reportErrors';
import type { SiteScopeV1 } from './siteScope';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_PARTNER_ID = '44444444-4444-4444-8444-444444444444';
const SITE_A = '55555555-5555-4555-8555-555555555555';
const SITE_B = '66666666-6666-4666-8666-666666666666';
const ORG_GROUP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_GROUP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE_GROUP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EVALUATED_AT = new Date('2026-12-19T10:04:00.000Z');

type GroupRow = {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  siteId: string | null;
  name: string;
  type: 'static' | 'dynamic';
  filterConditions: unknown;
  filterRevision: number;
  evaluatedRevision: number;
  evaluatedAt: Date | null;
  evaluationFailedOrgs: number;
  evaluationFailedAt: Date | null;
  orgPartnerId: string | null;
};

const RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'eq', value: 'windows' }] };

function row(overrides: Partial<GroupRow>): GroupRow {
  return {
    id: ORG_GROUP,
    orgId: ORG_ID,
    partnerId: null,
    siteId: null,
    name: 'Kiosks',
    type: 'dynamic',
    filterConditions: RULE,
    filterRevision: 3,
    evaluatedRevision: 3,
    evaluatedAt: EVALUATED_AT,
    evaluationFailedOrgs: 0,
    evaluationFailedAt: null,
    orgPartnerId: PARTNER_ID,
    ...overrides,
  };
}

let selectCalls = 0;
function returnRows(rows: GroupRow[]) {
  selectCalls = 0;
  vi.mocked(db.select).mockImplementation((() => {
    selectCalls += 1;
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'where', 'leftJoin', 'innerJoin']) chain[method] = () => chain;
    (chain as { then?: unknown }).then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
    return chain;
  }) as never);
}

const unrestricted: SiteScopeV1 = { version: 1, kind: 'unrestricted', orgId: ORG_ID };
const restrictedToA: SiteScopeV1 = { version: 1, kind: 'restricted', orgId: ORG_ID, siteIds: [SITE_A] };

beforeEach(() => {
  vi.mocked(db.select).mockReset();
});

describe('reportGroupIds', () => {
  it('reads filters.groupIds lower-cased and distinct', () => {
    expect(reportGroupIds({ filters: { groupIds: [ORG_GROUP.toUpperCase(), ORG_GROUP, PARTNER_GROUP] } }))
      .toEqual([ORG_GROUP, PARTNER_GROUP]);
    expect(reportGroupIds({})).toEqual([]);
    expect(reportGroupIds({ filters: {} })).toEqual([]);
    expect(reportGroupIds({ filters: { groupIds: null } })).toEqual([]);
    expect(reportGroupIds({ filters: { groupIds: [] } })).toEqual([]);
  });

  it('refuses a malformed stored list instead of reading it as no groups', () => {
    for (const groupIds of ['nope', ORG_GROUP, {}, [1, ORG_GROUP], ['not-a-uuid']]) {
      expect(() => reportGroupIds({ filters: { groupIds } })).toThrow(UnexecutableReportScopeError);
    }
  });
});

describe('resolveReportDeviceGroups', () => {
  it('reads nothing when no group is named', async () => {
    returnRows([]);
    await expect(resolveReportDeviceGroups(ORG_ID, [], unrestricted)).resolves.toEqual([]);
    expect(selectCalls).toBe(0);
  });

  it("passes a group of the report's organization, in one read, with its evaluation state", async () => {
    returnRows([row({})]);
    await expect(resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], unrestricted)).resolves.toEqual([{
      id: ORG_GROUP,
      name: 'Kiosks',
      owner: 'organization',
      evaluationState: 'current',
      evaluatedAt: EVALUATED_AT.toISOString(),
      static: false,
    }]);
    expect(selectCalls).toBe(1);
  });

  it("passes a partner-wide group of the organization's partner", async () => {
    returnRows([row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID, name: 'All laptops' })]);
    const refs = await resolveReportDeviceGroups(ORG_ID, [PARTNER_GROUP], unrestricted);
    expect(refs).toEqual([expect.objectContaining({ id: PARTNER_GROUP, owner: 'partner', name: 'All laptops' })]);
  });

  it('returns the groups in the order the report names them', async () => {
    returnRows([
      row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID, name: 'B' }),
      row({ id: ORG_GROUP, name: 'A' }),
    ]);
    const refs = await resolveReportDeviceGroups(ORG_ID, [ORG_GROUP, PARTNER_GROUP], unrestricted);
    expect(refs.map((ref) => ref.id)).toEqual([ORG_GROUP, PARTNER_GROUP]);
  });

  it('throws for a group of another organization', async () => {
    returnRows([row({ orgId: OTHER_ORG_ID })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], unrestricted))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('throws for a partner-wide group of another partner', async () => {
    returnRows([row({ id: PARTNER_GROUP, orgId: null, partnerId: OTHER_PARTNER_ID })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [PARTNER_GROUP], unrestricted))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('throws for a partner-wide group when the organization has no partner', async () => {
    returnRows([row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID, orgPartnerId: null })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [PARTNER_GROUP], unrestricted))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('throws for a missing (deleted) group, even when another named group exists', async () => {
    returnRows([row({})]);
    const err = await resolveReportDeviceGroups(ORG_ID, [ORG_GROUP, PARTNER_GROUP], unrestricted).catch((e) => e);
    expect(err).toBeInstanceOf(ReportDeviceGroupUnavailableError);
    expect(err.code).toBe('report_group_unavailable');
    expect(err.message).toBe(
      'A device group this report uses is no longer available to you. Choose another group or remove it.',
    );
  });

  it('throws for an org-wide group under a restricted scope', async () => {
    returnRows([row({ siteId: null })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], restrictedToA))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('throws for a partner-wide group under a restricted scope (no site)', async () => {
    returnRows([row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID, siteId: null })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [PARTNER_GROUP], restrictedToA))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('throws for a group at a site outside a restricted scope', async () => {
    returnRows([row({ id: SITE_GROUP, siteId: SITE_B })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [SITE_GROUP], restrictedToA))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('passes a group at an allowed site under a restricted scope', async () => {
    returnRows([row({ id: SITE_GROUP, siteId: SITE_A })]);
    await expect(resolveReportDeviceGroups(ORG_ID, [SITE_GROUP], restrictedToA))
      .resolves.toEqual([expect.objectContaining({ id: SITE_GROUP })]);
  });

  it('refuses a scope that is neither unrestricted nor restricted to the organization', async () => {
    returnRows([row({})]);
    await expect(resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], { version: 1, kind: 'restricted', orgId: OTHER_ORG_ID, siteIds: [SITE_A] }))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
    await expect(resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], { version: 1, kind: 'legacy_unscoped', orgId: ORG_ID }))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
    await expect(resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], { version: 1, kind: 'partner_wide', partnerId: PARTNER_ID }))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('takes evaluationState and evaluatedAt from groupEvaluationState', async () => {
    returnRows([row({ evaluatedRevision: 2, filterRevision: 3 })]);
    const [pending] = await resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], unrestricted);
    expect(pending).toMatchObject({ evaluationState: 'pending', evaluatedAt: EVALUATED_AT.toISOString() });

    returnRows([row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID, evaluationFailedOrgs: 2 })]);
    const [partial] = await resolveReportDeviceGroups(ORG_ID, [PARTNER_GROUP], unrestricted);
    expect(partial).toMatchObject({ evaluationState: 'partial' });

    returnRows([row({ type: 'static', filterConditions: null, evaluatedAt: null })]);
    const [fixed] = await resolveReportDeviceGroups(ORG_ID, [ORG_GROUP], unrestricted);
    expect(fixed).toMatchObject({ evaluationState: 'current', evaluatedAt: null, static: true });
  });
});

describe('assertReportGroupsReadableByCaller', () => {
  function orgAuth(overrides: Partial<GroupReadAuth> = {}): GroupReadAuth {
    return {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: PARTNER_ID,
      partnerOrgAccess: undefined,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (orgId: string) => orgId === ORG_ID,
      ...overrides,
    } as GroupReadAuth;
  }

  function partnerAuth(overrides: Partial<GroupReadAuth> = {}): GroupReadAuth {
    return {
      scope: 'partner',
      orgId: null,
      partnerId: PARTNER_ID,
      partnerOrgAccess: 'all',
      accessibleOrgIds: [ORG_ID, OTHER_ORG_ID],
      canAccessOrg: () => true,
      ...overrides,
    } as GroupReadAuth;
  }

  const restrictedPerms = { allowedSiteIds: [SITE_A] } as UserPermissions;

  it('passes an org group and a partner group for an org user', async () => {
    returnRows([row({}), row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID })]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [ORG_GROUP, PARTNER_GROUP], orgAuth(), undefined))
      .resolves.toBeUndefined();
  });

  it('refuses a group of organization B on a report of organization A for a multi-org partner user', async () => {
    returnRows([row({ orgId: OTHER_ORG_ID })]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [ORG_GROUP], partnerAuth(), undefined))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('refuses an org-wide group for a site-restricted caller', async () => {
    returnRows([row({ siteId: null })]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [ORG_GROUP], orgAuth(), restrictedPerms))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('passes a group at an allowed site for a site-restricted caller', async () => {
    returnRows([row({ id: SITE_GROUP, siteId: SITE_A })]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [SITE_GROUP], orgAuth(), restrictedPerms))
      .resolves.toBeUndefined();
  });

  it('refuses a partner group for a partner user without organization access (canListGroupMembers)', async () => {
    returnRows([row({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER_ID })]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [PARTNER_GROUP], partnerAuth({ partnerOrgAccess: 'none' }), undefined))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('refuses a missing group', async () => {
    returnRows([]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [ORG_GROUP], orgAuth(), undefined))
      .rejects.toBeInstanceOf(ReportDeviceGroupUnavailableError);
  });

  it('reads nothing when no group is named', async () => {
    returnRows([]);
    await expect(assertReportGroupsReadableByCaller(ORG_ID, [], orgAuth(), undefined)).resolves.toBeUndefined();
    expect(selectCalls).toBe(0);
  });
});
