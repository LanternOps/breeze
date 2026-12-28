/**
 * Unit coverage for resolveAssignmentDevices (#8442; the partner-wide scheduler
 * cases from #1724/#2280/#3182 moved here from patchSchedulerWorker.test.ts).
 *
 * The db is a mocked chain, so every where()/join condition is compiled through
 * PgDialect and asserted on its params / SQL text. A mock that ignores its
 * argument would pass against broken code. The REAL schema and the REAL
 * matchesRoleOsFilter run; only the db, the member reader and the audit are stubbed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
}));

type Refused = Array<{ id: string; refusedFields: string[] }>;
// The shared execution member reader (#13824). By default every requested
// group runs on (and covers) `dev-m`; the reader's own semantics are covered in
// executionGroupMembers.test.ts.
const mockReadExecutionGroupMembers = vi.fn(async (groupIds: string[], _options?: unknown) => ({
  groups: groupIds.map((groupId) => ({ groupId, source: 'members' as 'members' | 'admissions', deviceIds: ['dev-m'], notAdmitted: 0 })),
  refusedGroups: [] as Refused,
}));
const mockReadProtectiveGroupMembers = vi.fn(async (groupIds: string[], _options?: unknown) => ({
  members: new Map(groupIds.map((id) => [id.toLowerCase(), ['dev-m']])),
  refusedGroups: [] as Refused,
}));
vi.mock('./executionGroupMembers', () => ({
  readExecutionGroupMembers: (...args: [string[], unknown?]) => mockReadExecutionGroupMembers(...args),
  readProtectiveGroupMembers: (...args: [string[], unknown?]) => mockReadProtectiveGroupMembers(...args),
}));
const mockAuditRefusedExecutionGroups = vi.fn();
vi.mock('./executionTargetGating', () => ({
  auditRefusedExecutionGroups: (...args: unknown[]) => mockAuditRefusedExecutionGroups(...args),
}));

import { db } from '../db';
import { deviceGroups, devices, organizations } from '../db/schema';
import { resolveAssignmentDevices, type AssignmentToExpand } from './configPolicyAssignmentDevices';

const dialect = new PgDialect();
const render = (condition: unknown) => dialect.sqlToQuery(condition as SQL);

const AUDIT = 'patch_schedule.execution_target_refused_agent_reported_fields';
const PARTNER_TARGET = '88888888-8888-4888-8888-888888888888';

type Row = { id: string; deviceRole?: string | null; osType?: string | null };

function assignment(level: string, targetId: string, filters: Partial<AssignmentToExpand> = {}): AssignmentToExpand {
  return { level, targetId, roleFilter: null, osFilter: null, ...filters };
}

/** A chainable select() whose where() (or limit(), for device level) resolves to rows. */
function mockChain(rows: Row[], terminal: 'where' | 'limit' = 'where') {
  const chain: any = {
    from: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => (terminal === 'where' ? Promise.resolve(rows) : chain)),
    limit: vi.fn(() => Promise.resolve(rows)),
  };
  vi.mocked(db.select).mockReturnValueOnce(chain);
  return chain;
}

const resolveOpts = { refusedGroups: 'resolve' as const, auditAction: AUDIT };

afterEach(() => {
  vi.clearAllMocks();
});

describe('resolveAssignmentDevices — partner / org scoping', () => {
  it('resolves every device under the partner when the policy has no owning org (partner-wide)', async () => {
    const chain = mockChain([{ id: 'dev-a' }, { id: 'dev-b' }]);
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('partner', PARTNER_TARGET),
      { policyOrgId: null, policyPartnerId: null },
      resolveOpts,
    );
    expect(deviceIds).toEqual(['dev-a', 'dev-b']);
    // No org clamp: the partner id reaches organizations.partner_id only.
    const { sql, params } = render(chain.where.mock.calls[0][0]);
    expect(sql).toContain('"organizations"."partner_id"');
    expect(sql).not.toContain('"devices"."org_id"');
    expect(params).toContain(PARTNER_TARGET);
  });

  it('clamps an org-owned policy (policyOrgId set) by devices.orgId, not organizations.partnerId', async () => {
    const chain = mockChain([{ id: 'dev-a' }]);
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('organization', 'org-x'),
      { policyOrgId: 'org-x', policyPartnerId: null },
      resolveOpts,
    );
    expect(deviceIds).toEqual(['dev-a']);
    // Every subset branch inner-joins organizations (for the partner re-clamp / holding org).
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const { sql, params } = render(chain.where.mock.calls[0][0]);
    expect(params).toContain('org-x');
    expect(sql).toContain('"devices"."org_id"');
    expect(sql).not.toContain('"organizations"."partner_id"');
  });

  it('re-clamps an ORGANIZATION-level subset assignment on a partner-owned policy to the policy partner (TOCTOU, #2280)', async () => {
    const chain = mockChain([{ id: 'dev-a' }]);
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('organization', 'org-x'),
      { policyOrgId: null, policyPartnerId: 'partner-123' },
      resolveOpts,
    );
    expect(deviceIds).toEqual(['dev-a']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const { sql, params } = render(chain.where.mock.calls[0][0]);
    expect(params).toContain('org-x');
    expect(params).toContain('partner-123');
    expect(sql).toContain('"organizations"."partner_id"');
  });

  it('re-clamps a SITE-level subset assignment on a partner-owned policy to the policy partner (#2280)', async () => {
    const chain = mockChain([{ id: 'dev-a' }]);
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('site', 'site-x'),
      { policyOrgId: null, policyPartnerId: 'partner-123' },
      resolveOpts,
    );
    expect(deviceIds).toEqual(['dev-a']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const { sql, params } = render(chain.where.mock.calls[0][0]);
    expect(sql).toContain('"devices"."site_id"');
    expect(params).toContain('site-x');
    expect(params).toContain('partner-123');
  });

  it('re-clamps a DEVICE_GROUP-level subset assignment on a partner-owned policy to the policy partner (#2280)', async () => {
    const chain = mockChain([{ id: 'dev-a' }]);
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: null, policyPartnerId: 'partner-123' },
      resolveOpts,
    );
    expect(deviceIds).toEqual(['dev-a']);
    // organizations for the clamp, then the group with its owner checked against the device's org (#3182).
    expect(chain.from).toHaveBeenCalledWith(devices);
    expect(chain.innerJoin).toHaveBeenCalledTimes(2);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    expect(chain.innerJoin.mock.calls[1][0]).toBe(deviceGroups);
    expect(render(chain.innerJoin.mock.calls[1][1]).params).toContain('group-x');
    const { sql, params } = render(chain.where.mock.calls[0][0]);
    expect(params).toContain('partner-123');
    expect(sql).toContain('"organizations"."partner_id"');
  });

  it('re-clamps a DEVICE-level subset assignment on a partner-owned policy to the policy partner (#2280)', async () => {
    // The device branch chains .limit(1) after .where().
    const chain = mockChain([{ id: 'dev-a' }], 'limit');
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('device', 'dev-x'),
      { policyOrgId: null, policyPartnerId: 'partner-123' },
      resolveOpts,
    );
    expect(deviceIds).toEqual(['dev-a']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    expect(chain.limit).toHaveBeenCalledWith(1);
    const { params } = render(chain.where.mock.calls[0][0]);
    expect(params).toContain('dev-x');
    expect(params).toContain('partner-123');
  });

  it('adds the partner + holding-org clamp for every subset level when requirePartnerId is set', async () => {
    const chain = mockChain([{ id: 'dev-a' }]);
    await resolveAssignmentDevices(
      assignment('site', 'site-x'),
      { policyOrgId: null, policyPartnerId: null, requirePartnerId: 'ring-partner' },
      resolveOpts,
    );
    const { sql, params } = render(chain.where.mock.calls[0][0]);
    expect(params).toContain('ring-partner');
    expect(sql).toContain('"organizations"."partner_id"');
    expect(sql).toContain('"organizations"."type" <>');
  });

  it('returns nothing for an unknown level', async () => {
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('galaxy', 'x'),
      { policyOrgId: null, policyPartnerId: null },
      resolveOpts,
    );
    expect(deviceIds).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('resolveAssignmentDevices — device_group', () => {
  it('expands a partner-group assignment through the partner-aware owner predicate, clamped', async () => {
    const chain = mockChain([{ id: 'dev-a' }, { id: 'dev-b' }]);
    const result = await resolveAssignmentDevices(
      assignment('device_group', 'partner-group'),
      { policyOrgId: null, policyPartnerId: 'partner-a', requirePartnerId: 'partner-a' },
      resolveOpts,
    );
    expect(result.deviceIds).toEqual(['dev-a', 'dev-b']);
    const owner = render(chain.innerJoin.mock.calls[1][1]);
    expect(owner.sql).toContain('"device_groups"."id" = $1');
    expect(owner.params).toEqual(['partner-group']);
    expect(owner.sql).toContain('"device_groups"."org_id" = "devices"."org_id"');
    expect(owner.sql).toMatch(/"device_groups"\."org_id" IS NULL AND "device_groups"\."partner_id" =\s*\(SELECT/);
    expect(owner.sql).toContain('"organizations"."id" = "devices"."org_id"');
    const clamp = render(chain.where.mock.calls[0][0]);
    expect(clamp.sql).toContain('"organizations"."partner_id"');
    expect(clamp.sql).toContain('"devices"."is_ephemeral"');
    expect(clamp.sql).toContain('"organizations"."type" <>');
    expect(clamp.params).toEqual(expect.arrayContaining(['partner-a', false]));
  });

  it('#3182 — the owner check ties the group to the org the device sits in', async () => {
    // An empty result simulates the owner check filtering out a device whose
    // org does not own the group.
    const chain = mockChain([]);
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      resolveOpts,
    );
    expect(deviceIds).toEqual([]);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    expect(render(chain.innerJoin.mock.calls[0][1]).sql).toContain('"devices"."org_id" = "organizations"."id"');
    expect(chain.innerJoin.mock.calls[1][0]).toBe(deviceGroups);

    const groupJoin = render(chain.innerJoin.mock.calls[1][1]).sql;
    expect(groupJoin).toContain('"device_groups"."id" = $1');
    expect(groupJoin).toContain('"device_groups"."org_id" = "devices"."org_id"');

    const where = render(chain.where.mock.calls[0][0]);
    expect(where.sql).toContain('"devices"."org_id" = $');
    expect(where.params).toContain('org-y');
  });

  it('still resolves a refused device_group when refusedGroups is "resolve", and audits the refusal', async () => {
    const refused = [{ id: 'group-x', refusedFields: ['hostname'] }];
    mockReadProtectiveGroupMembers.mockResolvedValueOnce({ members: new Map([['group-x', ['dev-legit']]]), refusedGroups: refused });
    mockChain([{ id: 'dev-legit' }]);

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      resolveOpts,
    );

    expect(result.deviceIds).toEqual(['dev-legit']);
    expect(result.refusedGroups).toEqual(refused);
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith('org-y', AUDIT, refused, { partnerId: null });
  });

  it('attributes the refusal audit of a partner-wide policy to its partner (#13521)', async () => {
    const refused = [{ id: 'group-x', refusedFields: ['hostname'] }];
    mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [], refusedGroups: refused });

    await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: null, policyPartnerId: 'partner-p' },
      { refusedGroups: 'exclude', auditAction: AUDIT },
    );

    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(null, AUDIT, refused, { partnerId: 'partner-p' });
  });

  it('with refusedGroups "exclude", returns [] and the refused groups without querying devices', async () => {
    const refused = [{ id: 'group-x', refusedFields: ['hostname'] }];
    mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [], refusedGroups: refused });

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      { refusedGroups: 'exclude', auditAction: 'update_ring.refused' },
    );

    expect(result).toEqual({ deviceIds: [], refusedGroups: refused });
    expect(db.select).not.toHaveBeenCalled();
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith('org-y', 'update_ring.refused', refused, { partnerId: null });
  });
});

// #13824: the group's devices come from the shared execution member reader.
// Update-ring counts and compliance ('exclude') are capability-like: a refused
// group contributes nothing, so they read the reader's execution groups. Patch
// scheduling and policy reach ('resolve') are protective: a refused group
// still resolves its stored members, so they read the protective members.
describe('resolveAssignmentDevices — device_group through the shared member reader', () => {
  const scan = { rows: new Map(), notFound: new Set(), pending: new Map() } as any;

  it('"exclude", capability: runs on the reader\'s execution groups, selected by id in one array parameter', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [{ groupId: 'group-x', source: 'members', deviceIds: ['dev-a', 'dev-b'], notAdmitted: 0 }],
      refusedGroups: [],
    });
    const chain = mockChain([{ id: 'dev-a' }, { id: 'dev-b' }]);

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      { refusedGroups: 'exclude', auditAction: 'update_ring.refused', scan },
    );

    expect(result).toEqual({ deviceIds: ['dev-a', 'dev-b'], refusedGroups: [] });
    expect(mockReadExecutionGroupMembers).toHaveBeenCalledTimes(1);
    expect(mockReadExecutionGroupMembers).toHaveBeenCalledWith(['group-x'], { scan });
    expect((mockReadExecutionGroupMembers.mock.calls[0]?.[1] as { scan: unknown }).scan).toBe(scan);
    expect(mockReadProtectiveGroupMembers).not.toHaveBeenCalled();
    const where = render(chain.where.mock.calls[0][0]);
    expect(where.sql).toContain('"devices"."id" = ANY($');
    expect(where.sql).toContain('::uuid[]');
    expect(where.params).toEqual(expect.arrayContaining([['dev-a', 'dev-b'], false, 'org-y']));
  });

  it('"exclude", capability: a reviewed group\'s admitted devices keep the owner check and clamps', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [{ groupId: 'group-r', source: 'admissions', deviceIds: ['dev-c'], notAdmitted: 3 }],
      refusedGroups: [],
    });
    const chain = mockChain([{ id: 'dev-c' }]);

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-r'),
      { policyOrgId: null, policyPartnerId: 'partner-a', requirePartnerId: 'partner-a' },
      { refusedGroups: 'exclude', auditAction: null },
    );

    expect(result.deviceIds).toEqual(['dev-c']);
    expect(chain.innerJoin.mock.calls.map((call: unknown[]) => call[0])).toEqual([organizations, deviceGroups]);
    expect(render(chain.innerJoin.mock.calls[1][1]).sql).toContain('"device_groups"."org_id" = "devices"."org_id"');
    const where = render(chain.where.mock.calls[0][0]);
    expect(where.sql).toContain('"organizations"."type" <>');
    expect(where.params).toEqual(expect.arrayContaining([['dev-c'], false, 'partner-a']));
  });

  it('"resolve", protective: reads the protective members, judged when an audit action is set', async () => {
    mockChain([{ id: 'dev-m' }]);

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      { ...resolveOpts, scan },
    );

    expect(result).toEqual({ deviceIds: ['dev-m'], refusedGroups: [] });
    expect(mockReadProtectiveGroupMembers).toHaveBeenCalledTimes(1);
    expect(mockReadProtectiveGroupMembers).toHaveBeenCalledWith(['group-x'], { judge: true, scan });
    expect(mockReadExecutionGroupMembers).not.toHaveBeenCalled();
  });

  it('"resolve", protective: not judged when the audit action is null', async () => {
    mockChain([{ id: 'dev-m' }]);

    await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      { refusedGroups: 'resolve', auditAction: null },
    );

    expect(mockReadProtectiveGroupMembers).toHaveBeenCalledWith(['group-x'], expect.objectContaining({ judge: false }));
    expect(mockReadExecutionGroupMembers).not.toHaveBeenCalled();
  });

  it('"resolve", protective: a refused group still returns its stored members, with the refusal', async () => {
    const refused = [{ id: 'GROUP-X', refusedFields: ['tags'] }];
    // The reader keys members by lower-case group id.
    mockReadProtectiveGroupMembers.mockResolvedValueOnce({ members: new Map([['group-x', ['dev-a', 'dev-b']]]), refusedGroups: refused });
    const chain = mockChain([{ id: 'dev-a' }, { id: 'dev-b' }]);

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'GROUP-X'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      resolveOpts,
    );

    expect(result).toEqual({ deviceIds: ['dev-a', 'dev-b'], refusedGroups: refused });
    expect(render(chain.where.mock.calls[0][0]).params).toEqual(expect.arrayContaining([['dev-a', 'dev-b'], false, 'org-y']));
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith('org-y', AUDIT, refused, { partnerId: null });
  });

  it('a group with no devices resolves [] without a device query, in either mode', async () => {
    mockReadProtectiveGroupMembers.mockResolvedValueOnce({ members: new Map([['group-x', []]]), refusedGroups: [] });
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [{ groupId: 'group-x', source: 'members', deviceIds: [], notAdmitted: 0 }],
      refusedGroups: [],
    });
    const scope = { policyOrgId: 'org-y', policyPartnerId: null };

    expect(await resolveAssignmentDevices(assignment('device_group', 'group-x'), scope, resolveOpts))
      .toEqual({ deviceIds: [], refusedGroups: [] });
    expect(await resolveAssignmentDevices(assignment('device_group', 'group-x'), scope, { refusedGroups: 'exclude', auditAction: null }))
      .toEqual({ deviceIds: [], refusedGroups: [] });
    expect(db.select).not.toHaveBeenCalled();
  });
});

// A read (policy reach, #12465 D11) expands assignments to count devices; it
// must never write audit rows. auditAction null is that switch.
describe('resolveAssignmentDevices — auditAction', () => {
  const refused = [{ id: 'group-x', refusedFields: ['hostname'] }];

  it('resolve with auditAction null uses no verdict, so it does not judge the group or audit', async () => {
    mockReadProtectiveGroupMembers.mockResolvedValueOnce({ members: new Map([['group-x', ['dev-legit']]]), refusedGroups: [] });
    mockChain([{ id: 'dev-legit' }]);

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      { refusedGroups: 'resolve', auditAction: null },
    );

    expect(result).toEqual({ deviceIds: ['dev-legit'], refusedGroups: [] });
    expect(mockReadProtectiveGroupMembers).toHaveBeenCalledWith(['group-x'], expect.objectContaining({ judge: false }));
    expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('auditAction null skips the refused-group audit (exclude)', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [], refusedGroups: refused });

    const result = await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      { refusedGroups: 'exclude', auditAction: null },
    );

    expect(result).toEqual({ deviceIds: [], refusedGroups: refused });
    expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('a string auditAction still audits', async () => {
    mockReadProtectiveGroupMembers.mockResolvedValueOnce({ members: new Map([['group-x', ['dev-legit']]]), refusedGroups: refused });
    mockChain([{ id: 'dev-legit' }]);

    await resolveAssignmentDevices(
      assignment('device_group', 'group-x'),
      { policyOrgId: 'org-y', policyPartnerId: null },
      resolveOpts,
    );

    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledTimes(1);
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith('org-y', AUDIT, refused, { partnerId: null });
  });
});

describe('resolveAssignmentDevices — role / OS filter (#8442)', () => {
  const rows: Row[] = [
    { id: 'ws-linux', deviceRole: 'workstation', osType: 'linux' },
    { id: 'ws-win', deviceRole: 'workstation', osType: 'windows' },
    { id: 'srv-linux', deviceRole: 'server', osType: 'linux' },
    { id: 'srv-win', deviceRole: 'server', osType: 'windows' },
  ];
  const scope = { policyOrgId: 'org-x', policyPartnerId: null };

  async function resolve(filters: Partial<AssignmentToExpand>, data: Row[] = rows) {
    mockChain(data);
    const { deviceIds } = await resolveAssignmentDevices(assignment('organization', 'org-x', filters), scope, resolveOpts);
    return deviceIds;
  }

  it('keeps every device when both filters are null', async () => {
    expect(await resolve({})).toEqual(['ws-linux', 'ws-win', 'srv-linux', 'srv-win']);
  });

  it('roleFilter ["workstation"] drops servers', async () => {
    expect(await resolve({ roleFilter: ['workstation'] })).toEqual(['ws-linux', 'ws-win']);
  });

  it('osFilter ["linux"] drops windows devices', async () => {
    expect(await resolve({ osFilter: ['linux'] })).toEqual(['ws-linux', 'srv-linux']);
  });

  it('combines role and OS filters (AND)', async () => {
    expect(await resolve({ roleFilter: ['server'], osFilter: ['windows'] })).toEqual(['srv-win']);
  });

  it('an EMPTY roleFilter or osFilter array matches no device', async () => {
    expect(await resolve({ roleFilter: [] })).toEqual([]);
    expect(await resolve({ osFilter: [] })).toEqual([]);
  });

  it('drops a device with a null deviceRole when roleFilter is non-null, keeps it when null', async () => {
    const data: Row[] = [{ id: 'no-role', deviceRole: null, osType: 'linux' }];
    expect(await resolve({ roleFilter: ['workstation'] }, data)).toEqual([]);
    expect(await resolve({ roleFilter: null }, data)).toEqual(['no-role']);
  });

  it('drops a device with a null osType when osFilter is non-null', async () => {
    const data: Row[] = [{ id: 'no-os', deviceRole: 'server', osType: null }];
    expect(await resolve({ osFilter: ['linux'] }, data)).toEqual([]);
  });

  it('applies the filter at device level too', async () => {
    mockChain([{ id: 'dev-a', deviceRole: 'server', osType: 'linux' }], 'limit');
    const { deviceIds } = await resolveAssignmentDevices(
      assignment('device', 'dev-a', { roleFilter: ['workstation'] }),
      scope,
      resolveOpts,
    );
    expect(deviceIds).toEqual([]);
  });

  it('de-duplicates device ids', async () => {
    const data: Row[] = [
      { id: 'dev-a', deviceRole: 'server', osType: 'linux' },
      { id: 'dev-a', deviceRole: 'server', osType: 'linux' },
      { id: 'dev-b', deviceRole: 'server', osType: 'linux' },
    ];
    expect(await resolve({}, data)).toEqual(['dev-a', 'dev-b']);
  });
});
