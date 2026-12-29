import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { SQL } from 'drizzle-orm';

// POST /groups/execution-verdicts. The judge (deviceGroupTargetJudge.ts) and
// the gate that reads groups for it (executionTargetGating.ts) are the real
// ones: the fake database below answers each statement with the fixture rows
// of the table it reads whose key column is among the statement's parameters,
// so a group is "loaded" exactly when the statement asks for its id.

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const STATIC_G = 'a0000000-0000-4000-8000-000000000001';
const OS_G = 'a0000000-0000-4000-8000-000000000002';
const HOSTNAME_G = 'a0000000-0000-4000-8000-000000000003';
const CYCLE_1 = 'a0000000-0000-4000-8000-000000000004';
const CYCLE_2 = 'a0000000-0000-4000-8000-000000000005';
const OTHER_ORG_G = 'b0000000-0000-4000-8000-000000000001';
const REFS_OTHER_ORG = 'a0000000-0000-4000-8000-000000000006';
const UNKNOWN_G = 'c0000000-0000-4000-8000-000000000001';
const POLICY = 'd0000000-0000-4000-8000-000000000001';
const PARTNER_G = 'f0000000-0000-4000-8000-000000000001';
const OTHER_PARTNER_G = 'f0000000-0000-4000-8000-000000000002';
const SITE_1 = 'e1000000-0000-4000-8000-000000000001';
const SITE_2 = 'e2000000-0000-4000-8000-000000000002';
const SITE_1_G = 'a0000000-0000-4000-8000-000000000011';
const SITE_2_G = 'a0000000-0000-4000-8000-000000000012';
const SITE_2_HOST_G = 'a0000000-0000-4000-8000-000000000013';
const SITE_1_REFS_SITE_2 = 'a0000000-0000-4000-8000-000000000014';
const SITE_1_HOST_G = 'a0000000-0000-4000-8000-000000000015';
const SITE_1_REFS_SITE_1 = 'a0000000-0000-4000-8000-000000000016';

const h = vi.hoisted(() => ({
  rows: new Map<unknown, Array<Record<string, unknown>>>(),
  keyColumn: new Map<unknown, string>(),
  readablePolicies: new Set<string>(),
  /** The parameters of every statement, per table read. */
  params: new Map<unknown, unknown[][]>(),
  /** Admission counts per group, answered to the raw count statement (groupAdmissions.ts). */
  admissionCounts: [] as Array<{ group_id: string; admitted: number; proposed: number; removal_proposed: number }>,
  executeParams: [] as unknown[][],
}));

vi.mock('../db', async () => {
  const { PgDialect: Dialect } = await import('drizzle-orm/pg-core');
  const dialect = new Dialect();
  const select = () => {
    let table: unknown;
    let where: SQL | undefined;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => { table = t; return chain; },
      where: (w: SQL | undefined) => { where = w; return chain; },
      groupBy: () => chain,
      then: (resolve: (rows: unknown[]) => unknown, reject: (err: unknown) => unknown) => {
        const params = where ? (dialect.sqlToQuery(where).params as unknown[]).flat() : [];
        h.params.set(table, [...(h.params.get(table) ?? []), params]);
        const key = h.keyColumn.get(table);
        const rows = (h.rows.get(table) ?? []).filter((row) => key === undefined || params.includes(row[key]));
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return chain;
  };
  const execute = vi.fn(async (query: SQL) => {
    const params = (dialect.sqlToQuery(query).params as unknown[]).flat();
    h.executeParams.push(params);
    return h.admissionCounts.filter((row) => params.includes(row.group_id));
  });
  return {
    db: { select: vi.fn(select), selectDistinct: vi.fn(select), execute },
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  };
});

vi.mock('../services/configPolicyReadable', () => ({
  readablePolicyIds: vi.fn(async (_auth: unknown, ids: readonly string[]) => ids.filter((id) => h.readablePolicies.has(id))),
}));

vi.mock('../middleware/auth', () => ({
  requireScope: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: () => Promise<void>) => {
    const granted = (c.get('permissions')?.permissions ?? []) as Array<{ resource: string; action: string }>;
    if (!granted.some((p) => p.resource === resource && p.action === action)) return c.json({ error: 'Permission denied' }, 403);
    return next();
  }),
}));

import { deviceGroups, deviceGroupMemberships, configPolicyEffectiveFeatureLinks } from '../db/schema';
import { __setReviewedGroupsExecuteForTest } from '../services/executionGroupMembers';
import { groupsExecutionRoutes } from './groupsExecution';

type GroupRow = {
  id: string; orgId: string | null; partnerId: string | null; siteId: string | null;
  type: 'static' | 'dynamic'; filterFieldsUsed: string[] | null; filterConditions: unknown; hasRuleMembers: boolean;
};

const rule = (conditions: unknown[]) => ({ operator: 'AND', conditions });
const ref = (groupId: string) => ({ field: 'groupId', operator: 'equals', value: groupId });

function group(id: string, overrides: Partial<GroupRow> = {}): GroupRow {
  return {
    id, orgId: ORG_A, partnerId: null, siteId: null, type: 'dynamic',
    filterFieldsUsed: ['osType'], filterConditions: rule([{ field: 'osType', operator: 'equals', value: 'windows' }]),
    hasRuleMembers: false, ...overrides,
  };
}

const GROUPS: GroupRow[] = [
  group(STATIC_G, { type: 'static', filterFieldsUsed: [], filterConditions: null }),
  group(OS_G),
  group(HOSTNAME_G, { filterFieldsUsed: ['hostname'], filterConditions: rule([{ field: 'hostname', operator: 'contains', value: 'pos-' }]) }),
  group(CYCLE_1, { filterFieldsUsed: ['groupId'], filterConditions: rule([ref(CYCLE_2)]) }),
  group(CYCLE_2, { filterFieldsUsed: ['groupId'], filterConditions: rule([ref(CYCLE_1)]) }),
  group(OTHER_ORG_G, { orgId: ORG_B }),
  group(PARTNER_G, { orgId: null, partnerId: PARTNER }),
  group(OTHER_PARTNER_G, { orgId: null, partnerId: '44444444-4444-4444-8444-444444444444' }),
  group(SITE_1_G, { siteId: SITE_1 }),
  group(SITE_2_G, { siteId: SITE_2 }),
  group(SITE_2_HOST_G, { siteId: SITE_2, filterFieldsUsed: ['hostname'], filterConditions: rule([{ field: 'hostname', operator: 'contains', value: 'pos-' }]) }),
  group(SITE_1_REFS_SITE_2, { siteId: SITE_1, filterFieldsUsed: ['groupId'], filterConditions: rule([ref(SITE_2_HOST_G)]) }),
  group(SITE_1_HOST_G, { siteId: SITE_1, filterFieldsUsed: ['hostname'], filterConditions: rule([{ field: 'hostname', operator: 'contains', value: 'kiosk-' }]) }),
  group(SITE_1_REFS_SITE_1, { siteId: SITE_1, filterFieldsUsed: ['groupId'], filterConditions: rule([ref(SITE_1_HOST_G)]) }),
];

const COUNTS = [
  { groupId: STATIC_G, count: 3 },
  { groupId: OS_G, count: 12 },
  { groupId: HOSTNAME_G, count: 133 },
  { groupId: OTHER_ORG_G, count: 40 },
  { groupId: PARTNER_G, count: 7 },
];

const orgUser = {
  scope: 'organization', orgId: ORG_A, partnerId: PARTNER, partnerOrgAccess: undefined,
  accessibleOrgIds: [ORG_A], canAccessOrg: (id: string) => id === ORG_A,
  orgCondition: () => undefined, user: { id: 'user-1' },
};
const devicesRead = { permissions: [{ resource: 'devices', action: 'read' }], scope: 'organization', orgId: ORG_A, partnerId: PARTNER, roleId: 'r' };

const partnerUser = {
  scope: 'partner', orgId: null, partnerId: PARTNER, partnerOrgAccess: 'all',
  accessibleOrgIds: [ORG_A, ORG_B], canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
  orgCondition: () => undefined, user: { id: 'user-2' },
};

let permissions: unknown = devicesRead;
let auth: unknown = orgUser;

function app() {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('auth' as never, auth as never);
    c.set('permissions' as never, permissions as never);
    await next();
  });
  hono.route('/groups', groupsExecutionRoutes);
  return hono;
}

async function verdicts(body: unknown) {
  const res = await app().request('/groups/execution-verdicts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

const execution = (body: any, id: string) => body.data.find((d: any) => d.groupId === id)?.execution;

beforeEach(() => {
  permissions = devicesRead;
  auth = orgUser;
  __setReviewedGroupsExecuteForTest(null);
  h.admissionCounts = [{ group_id: HOSTNAME_G, admitted: 2, proposed: 5, removal_proposed: 1 }];
  h.executeParams = [];
  h.params.clear();
  h.rows.clear();
  h.keyColumn.clear();
  h.rows.set(deviceGroups, GROUPS);
  h.keyColumn.set(deviceGroups, 'id');
  h.rows.set(deviceGroupMemberships, COUNTS);
  h.keyColumn.set(deviceGroupMemberships, 'groupId');
  h.rows.set(configPolicyEffectiveFeatureLinks, [
    { configPolicyId: POLICY, featureType: 'patch' },
    { configPolicyId: POLICY, featureType: 'software_policy' },
    { configPolicyId: POLICY, featureType: 'remote_access' },
  ]);
  h.keyColumn.set(configPolicyEffectiveFeatureLinks, 'configPolicyId');
  h.readablePolicies = new Set([POLICY]);
});

describe('POST /groups/execution-verdicts', () => {
  it('answers members for a static group and a dynamic group on server-controlled fields', async () => {
    const { status, body } = await verdicts({ groupIds: [STATIC_G, OS_G] });
    expect(status).toBe(200);
    expect(body.data.map((d: any) => d.groupId)).toEqual([STATIC_G, OS_G]);
    expect(execution(body, STATIC_G)).toEqual({ source: 'members', memberCount: 3 });
    expect(execution(body, OS_G)).toEqual({ source: 'members', memberCount: 12 });
  });

  it('answers admissions with fields ["hostname"] and the admission counts for a hostname rule (a reviewed group)', async () => {
    const { status, body } = await verdicts({ groupIds: [HOSTNAME_G] });
    expect(status).toBe(200);
    expect(execution(body, HOSTNAME_G)).toEqual({
      source: 'admissions', fields: ['hostname'], causeGroupId: HOSTNAME_G, memberCount: 133,
      admitted: 2, proposed: 5, removalProposed: 1,
    });
    // Counted in the caller's organization only.
    expect(h.executeParams.at(-1)).toEqual(expect.arrayContaining([ORG_A]));
  });

  it('with reviewed groups not running (test switch), answers refused/refused_fields for a hostname rule, as before', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const { body } = await verdicts({ groupIds: [HOSTNAME_G] });
    expect(execution(body, HOSTNAME_G)).toEqual({
      source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: HOSTNAME_G, memberCount: 133,
    });
    expect(h.executeParams).toEqual([]);
  });

  it('answers refused/cycle for a chain of references that returns to a group on the path', async () => {
    const { body } = await verdicts({ groupIds: [CYCLE_1] });
    expect(execution(body, CYCLE_1)).toMatchObject({ source: 'refused', reason: 'cycle', memberCount: 0 });
    expect(execution(body, CYCLE_1).fields).toBeUndefined();
    expect([CYCLE_1, CYCLE_2]).toContain(execution(body, CYCLE_1).causeGroupId);
  });

  // A cycle behind a device-reported field is decided by the judge's walk,
  // which keeps walking past device-reported fields once feature #13824
  // wave A2a lands (contract C4); until then the field refusal is reached first.
  it.todo('answers refused/cycle for a cycle even when a device-reported field is also used');

  it('answers refused/unavailable with memberCount 0 for another org\'s group and for an unknown id', async () => {
    const { status, body } = await verdicts({ groupIds: [OTHER_ORG_G, UNKNOWN_G] });
    expect(status).toBe(200);
    for (const id of [OTHER_ORG_G, UNKNOWN_G]) {
      // The same answer for both, so the response does not say which exists.
      expect(execution(body, id)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
    }
  });

  it('answers a group that references another org\'s group as refused/unavailable, without naming a group the caller cannot read', async () => {
    h.rows.set(deviceGroups, [...GROUPS, group(REFS_OTHER_ORG, { filterFieldsUsed: ['groupId'], filterConditions: rule([ref(OTHER_ORG_G)]) })]);
    const { body } = await verdicts({ groupIds: [REFS_OTHER_ORG] });
    expect(execution(body, REFS_OTHER_ORG)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
  });

  it('a partner caller that can read the other org\'s group gets it named as the cause', async () => {
    auth = partnerUser;
    h.rows.set(deviceGroups, [...GROUPS, group(REFS_OTHER_ORG, { filterFieldsUsed: ['groupId'], filterConditions: rule([ref(OTHER_ORG_G)]) })]);
    const { body } = await verdicts({ groupIds: [REFS_OTHER_ORG] });
    expect(execution(body, REFS_OTHER_ORG)).toEqual({ source: 'refused', reason: 'unavailable', causeGroupId: OTHER_ORG_G, memberCount: 0 });
  });

  it('400 for 0 or 21 ids, and for a non-uuid', async () => {
    expect((await verdicts({ groupIds: [] })).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => `e0000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect((await verdicts({ groupIds: many })).status).toBe(400);
    expect((await verdicts({ groupIds: many.slice(0, 20) })).status).toBe(200);
    expect((await verdicts({ groupIds: ['not-a-uuid'] })).status).toBe(400);
    expect((await verdicts({ groupIds: [OS_G], policyId: 'nope' })).status).toBe(400);
  });

  it('403 without devices:read', async () => {
    permissions = { ...devicesRead, permissions: [{ resource: 'devices', action: 'write' }] };
    const { status } = await verdicts({ groupIds: [OS_G] });
    expect(status).toBe(403);
  });

  it('with policyId, lists execution_gated features as skips and the rest as applies', async () => {
    const { status, body } = await verdicts({ groupIds: [HOSTNAME_G, OS_G, CYCLE_1], policyId: POLICY });
    expect(status).toBe(200);
    const effect = (id: string) => body.data.find((d: any) => d.groupId === id).policyEffect;
    // A reviewed group applies execution-gated features to its admitted devices.
    expect(effect(HOSTNAME_G)).toEqual({ skips: [], applies: ['patch', 'remote_access', 'software_policy'] });
    expect(effect(OS_G)).toEqual({ skips: [], applies: ['patch', 'remote_access', 'software_policy'] });
    expect(effect(CYCLE_1)).toEqual({ skips: ['remote_access', 'software_policy'], applies: ['patch'] });
  });

  it('with a policyId the caller cannot read, answers 404 and judges nothing', async () => {
    h.readablePolicies = new Set();
    const { status, body } = await verdicts({ groupIds: [OS_G], policyId: POLICY });
    expect(status).toBe(404);
    expect(body.data).toBeUndefined();
  });

  it('without policyId, carries no policyEffect', async () => {
    const { body } = await verdicts({ groupIds: [OS_G] });
    expect(body.data[0].policyEffect).toBeUndefined();
  });

  describe('which groups the caller may read', () => {
    it("a partner caller reads its own partner's group; another partner's group is unavailable", async () => {
      auth = partnerUser;
      const { body } = await verdicts({ groupIds: [PARTNER_G, OTHER_PARTNER_G, OTHER_ORG_G] });
      expect(execution(body, PARTNER_G)).toEqual({ source: 'members', memberCount: 7 });
      expect(execution(body, OTHER_PARTNER_G)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
      // An organization the partner can access is readable.
      expect(execution(body, OTHER_ORG_G)).toEqual({ source: 'members', memberCount: 40 });
    });

    it('a partner caller with no organization access gets its partner group as unavailable', async () => {
      auth = { ...partnerUser, partnerOrgAccess: 'none' };
      const { body } = await verdicts({ groupIds: [PARTNER_G] });
      expect(execution(body, PARTNER_G)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
    });

    it("an organization caller gets its partner's group as unavailable", async () => {
      const { body } = await verdicts({ groupIds: [PARTNER_G] });
      expect(execution(body, PARTNER_G)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
    });

    it('a site-restricted caller reads only groups bound to its sites', async () => {
      permissions = { ...devicesRead, allowedSiteIds: [SITE_1] };
      const { body } = await verdicts({ groupIds: [SITE_1_G, SITE_2_G, OS_G] });
      expect(execution(body, SITE_1_G)).toEqual({ source: 'members', memberCount: 0 });
      expect(execution(body, SITE_2_G)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
      // A group bound to no site is not a site-restricted caller's to read.
      expect(execution(body, OS_G)).toEqual({ source: 'refused', reason: 'unavailable', memberCount: 0 });
    });

    it('a site-restricted caller is not told the reason, fields or id of a referenced group on another site', async () => {
      permissions = { ...devicesRead, allowedSiteIds: [SITE_1] };
      const { status, body } = await verdicts({ groupIds: [SITE_1_REFS_SITE_2] });
      expect(status).toBe(200);
      // Still reviewed: the verdict does not depend on who asks; what decided it is not named.
      expect(execution(body, SITE_1_REFS_SITE_2)).toEqual({ source: 'admissions', memberCount: 0, admitted: 0, proposed: 0, removalProposed: 0 });
      expect(JSON.stringify(body)).not.toContain(SITE_2_HOST_G);
      expect(JSON.stringify(body)).not.toContain('hostname');
    });

    it('a site-restricted caller still gets the full answer for a referenced group on its own site', async () => {
      permissions = { ...devicesRead, allowedSiteIds: [SITE_1] };
      const { body } = await verdicts({ groupIds: [SITE_1_REFS_SITE_1] });
      expect(execution(body, SITE_1_REFS_SITE_1)).toEqual({
        source: 'admissions', fields: ['hostname'], causeGroupId: SITE_1_HOST_G, memberCount: 0, admitted: 0, proposed: 0, removalProposed: 0,
      });
    });

    it('an unrestricted caller gets the reason, fields and id of a referenced group on any site', async () => {
      const { body } = await verdicts({ groupIds: [SITE_1_REFS_SITE_2] });
      expect(execution(body, SITE_1_REFS_SITE_2)).toEqual({
        source: 'admissions', fields: ['hostname'], causeGroupId: SITE_2_HOST_G, memberCount: 0, admitted: 0, proposed: 0, removalProposed: 0,
      });
    });

    it('reads the refused groups and their cause groups of one answer in one statement', async () => {
      await verdicts({ groupIds: [SITE_1_REFS_SITE_2, SITE_1_REFS_SITE_1, CYCLE_1] });
      // The judge's own reads hold either the requested groups or the groups they reference, never both.
      const disclosureReads = (h.params.get(deviceGroups) ?? [])
        .filter((params) => params.includes(SITE_2_HOST_G) && params.includes(SITE_1_REFS_SITE_2));
      expect(disclosureReads).toHaveLength(1);
      expect(disclosureReads[0]).toEqual(expect.arrayContaining([SITE_1_HOST_G, SITE_1_REFS_SITE_1]));
    });

    it("counts members only in the caller's organizations", async () => {
      await verdicts({ groupIds: [OS_G] });
      const [countParams] = h.params.get(deviceGroupMemberships) ?? [];
      expect(countParams).toEqual(expect.arrayContaining([OS_G, ORG_A]));
      expect(countParams).not.toContain(ORG_B);
    });
  });

  it('answers each distinct id once, in request order, under the id as first sent', async () => {
    const { body } = await verdicts({ groupIds: [OS_G.toUpperCase(), STATIC_G, OS_G] });
    expect(body.data.map((d: any) => d.groupId)).toEqual([OS_G.toUpperCase(), STATIC_G]);
    expect(body.data[0].execution).toEqual({ source: 'members', memberCount: 12 });
  });
});
