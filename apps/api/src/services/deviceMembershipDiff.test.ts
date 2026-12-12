/**
 * Per-device group re-evaluation in phases (#13870): every candidate group's
 * desired membership is computed before the organization's export lock, then
 * applied set-based under it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { deviceGroupMemberships, groupMembershipLog } from '../db/schema';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), insert: vi.fn(), delete: vi.fn(), update: vi.fn(), execute: vi.fn(),
  matches: vi.fn(), afterCommit: vi.fn(), peripheral: vi.fn(),
}));
vi.mock('../db', () => ({
  db: { select: mocks.select, insert: mocks.insert, delete: mocks.delete, update: mocks.update, execute: mocks.execute },
  runAfterDbContextCommit: mocks.afterCommit,
}));
vi.mock('./filterEngine', () => ({ deviceMatchesFilter: mocks.matches }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: mocks.peripheral }));

import {
  applyDesiredMemberships,
  logAndScheduleMembershipChanges,
  orderByGroupReferences,
  planDeviceMembershipChanges,
  type CandidateGroup,
  type EvaluationDevice,
} from './deviceMembershipDiff';

const dialect = new PgDialect();
const ORG = '00000000-0000-4000-8000-000000000001';
const device: EvaluationDevice = {
  id: 'device-1', orgId: ORG, siteId: 'site-1', partnerId: 'partner-1', orgType: 'customer',
};
const ruleFor = (value: string) => ({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value }] });
function group(id: string, extra: Partial<CandidateGroup> = {}): CandidateGroup {
  return { id, orgId: ORG, partnerId: null, type: 'dynamic', siteId: null, filterConditions: ruleFor(id), filterRevision: 1, ...extra };
}
const referencing = (id: string, referenced: string, operator = 'notIn') => group(id, {
  filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator, value: [referenced] }] },
});

/** A drizzle select chain whose rows depend on the table it reads. */
let membershipRows: Array<{ groupId: string; isPinned: boolean }> = [];
let membershipWheres: SQL[] = [];
function routeSelects() {
  mocks.select.mockImplementation(() => ({
    from: (table: unknown) => {
      const rows = () => table === deviceGroupMemberships ? membershipRows : [];
      const terminal = {
        limit: () => Promise.resolve(rows()), orderBy: () => Promise.resolve(rows()),
        then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) =>
          Promise.resolve(rows()).then(resolve, reject),
      };
      const chain = {
        innerJoin: () => chain,
        where: (where: SQL) => { if (table === deviceGroupMemberships) membershipWheres.push(where); return terminal; },
      };
      return chain;
    },
  }));
}

/** deviceMatchesFilter answers from a per-group table, keyed by the rule's value. */
function matchByGroup(results: Record<string, boolean | Error>) {
  mocks.matches.mockImplementation(async (_deviceId: string, filter: { conditions: Array<{ value: unknown }> }) => {
    const value = filter.conditions[0]?.value;
    const key = Array.isArray(value) ? `ref:${value[0]}` : String(value);
    const result = results[key];
    if (result instanceof Error) throw result;
    return result ?? false;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  membershipRows = [];
  membershipWheres = [];
  routeSelects();
  mocks.execute.mockResolvedValue([]);
});

describe('planDeviceMembershipChanges (read phase)', () => {
  it('reads every candidate\'s membership in one query', async () => {
    matchByGroup({ g1: true, g2: false, g3: true });
    await planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3')], { collectFailures: false });
    expect(membershipWheres).toHaveLength(1);
    const { sql, params } = dialect.sqlToQuery(membershipWheres[0]!);
    expect(sql).toContain('"device_group_memberships"."device_id" = ');
    expect(sql).toContain('"device_group_memberships"."org_id" = ');
    expect(params).toEqual(expect.arrayContaining([device.id, ORG, 'g1', 'g2', 'g3']));
    expect(mocks.matches).toHaveBeenCalledTimes(3);
    for (const call of mocks.matches.mock.calls) expect(call[2]).toEqual({ excludeDecommissioned: true });
  });

  it('desired state follows the add/keep/remove rule', async () => {
    membershipRows = [{ groupId: 'g2', isPinned: false }, { groupId: 'g3', isPinned: true }];
    matchByGroup({ g1: true, g2: false, g3: false });
    const plan = await planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3')], { collectFailures: false });
    expect(Object.fromEntries(plan.desired)).toEqual({ g1: 'match', g2: 'miss', g3: 'miss' });
    expect(plan.changed).toBe(true);
    expect(plan.deferred).toEqual([]);
    expect(plan.evaluatedGroups).toBe(3);
  });

  it('outside the group\'s site is outside_site without evaluating the filter', async () => {
    membershipRows = [{ groupId: 'g1', isPinned: true }];
    const plan = await planDeviceMembershipChanges(device, [group('g1', { siteId: 'site-2' })], { collectFailures: false });
    expect(plan.desired.get('g1')).toBe('outside_site');
    // A pinned row outside the group's site still differs: the site boundary wins over a pin.
    expect(plan.changed).toBe(true);
    expect(mocks.matches).not.toHaveBeenCalled();
  });

  it('nothing differs → changed is false', async () => {
    membershipRows = [{ groupId: 'g1', isPinned: false }, { groupId: 'g3', isPinned: true }];
    matchByGroup({ g1: true, g2: false, g3: false });
    const plan = await planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3'), group('g4', { siteId: 'site-2' })], { collectFailures: false });
    expect(plan.changed).toBe(false);
    expect(plan.deferred).toEqual([]);
    expect(plan.desired.size).toBe(4);
  });

  it('a group referencing a changed candidate is deferred', async () => {
    // g2's rule excludes members of g1; g1 starts matching, so g2's answer
    // depends on g1's write and must not be taken from the read phase.
    matchByGroup({ g1: true, 'ref:g1': true });
    const plan = await planDeviceMembershipChanges(device, [referencing('g2', 'g1'), group('g1')], { collectFailures: false });
    expect(plan.deferred).toEqual(['g2']);
    expect(plan.desired.has('g2')).toBe(false);
    expect(plan.desired.get('g1')).toBe('match');
    expect(mocks.matches).toHaveBeenCalledTimes(1);
  });

  it('a group referencing an unchanged candidate is not deferred', async () => {
    membershipRows = [{ groupId: 'g1', isPinned: false }];
    matchByGroup({ g1: true, 'ref:g1': false });
    const plan = await planDeviceMembershipChanges(device, [referencing('g2', 'g1'), group('g1')], { collectFailures: false });
    expect(plan.deferred).toEqual([]);
    expect(plan.desired.get('g2')).toBe('miss');
  });

  it('defers a group that references a deferred group', async () => {
    matchByGroup({ g1: true });
    const plan = await planDeviceMembershipChanges(device,
      [referencing('g3', 'g2', 'in'), referencing('g2', 'g1'), group('g1')], { collectFailures: false });
    expect(plan.deferred).toEqual(['g2', 'g3']);
  });

  it('issues no write and takes no lock', async () => {
    membershipRows = [{ groupId: 'g2', isPinned: false }];
    matchByGroup({ g1: true, g2: false });
    await planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3', { siteId: 'site-2' })], { collectFailures: true });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.afterCommit).not.toHaveBeenCalled();
  });

  it('collects every failure in created mode and throws one AggregateError', async () => {
    matchByGroup({ g1: true, g2: new Error('filter failed'), g3: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3')], { collectFailures: true });
    await expect(pending).rejects.toBeInstanceOf(AggregateError);
    await expect(pending).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'filter failed' })],
      message: 'device.created: 1 of 3 dynamic group evaluations failed for device device-1',
    });
    expect(mocks.matches).toHaveBeenCalledTimes(3);
    error.mockRestore();
  });

  it('throws the first filter error when failures are not collected', async () => {
    matchByGroup({ g1: new Error('first'), g2: true });
    await expect(planDeviceMembershipChanges(device, [group('g1'), group('g2')], { collectFailures: false }))
      .rejects.toThrow('first');
    expect(mocks.matches).toHaveBeenCalledTimes(1);
  });
});

describe('orderByGroupReferences', () => {
  it('orders a referencing group after the group it references, whatever the ids', () => {
    const ordered = orderByGroupReferences([referencing('a-ref', 'z-base'), group('z-base'), group('m-other')]);
    expect(ordered.map((g) => g.id)).toEqual(['m-other', 'z-base', 'a-ref']);
  });

  it('keeps id order for unrelated groups and for a stored cycle', () => {
    expect(orderByGroupReferences([group('c'), group('a'), group('b')]).map((g) => g.id)).toEqual(['a', 'b', 'c']);
    const cycle = orderByGroupReferences([referencing('b', 'a'), referencing('a', 'b')]);
    expect(cycle.map((g) => g.id)).toEqual(['a', 'b']);
  });

  it('ignores references to groups outside the candidate set', () => {
    expect(orderByGroupReferences([referencing('a', 'not-a-candidate'), group('b')]).map((g) => g.id)).toEqual(['a', 'b']);
  });
});

/** insert(...).values(...).onConflictDoNothing().returning(...) and a plain awaited insert. */
function captureWrites(returned: { inserted?: string[]; deleted?: string[] } = {}) {
  const inserts: Array<{ table: unknown; values: unknown }> = [];
  const deletes: SQL[] = [];
  mocks.insert.mockImplementation((table: unknown) => ({
    values: (values: unknown) => {
      inserts.push({ table, values });
      const rows = (returned.inserted ?? []).map((groupId) => ({ groupId }));
      return {
        onConflictDoNothing: () => ({ returning: () => Promise.resolve(rows) }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
      };
    },
  }));
  mocks.delete.mockImplementation(() => ({
    where: (where: SQL) => {
      deletes.push(where);
      return { returning: () => Promise.resolve((returned.deleted ?? []).map((groupId) => ({ groupId }))) };
    },
  }));
  return { inserts, deletes };
}

describe('applyDesiredMemberships (under the export lock)', () => {
  const desired = new Map([
    ['g1', 'match'], ['g2', 'match'], ['g3', 'miss'], ['g4', 'outside_site'],
  ] as const);

  it('applies every candidate in one delete and one insert', async () => {
    const { inserts, deletes } = captureWrites({ inserted: ['g1', 'g2'], deleted: ['g3'] });
    const applied = await applyDesiredMemberships(device, desired);
    expect(mocks.delete).toHaveBeenCalledTimes(1);
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(deletes).toHaveLength(1);
    expect(inserts[0]!.table).toBe(deviceGroupMemberships);
    expect(inserts[0]!.values).toEqual([
      { groupId: 'g1', deviceId: device.id, orgId: ORG, addedBy: 'dynamic_rule' },
      { groupId: 'g2', deviceId: device.id, orgId: ORG, addedBy: 'dynamic_rule' },
    ]);
    expect(applied).toEqual({ added: ['g1', 'g2'], removed: ['g3'] });
  });

  it('the delete keeps a pinned in-site row and removes an outside-site row', async () => {
    const { deletes } = captureWrites();
    await applyDesiredMemberships(device, desired);
    const { sql, params } = dialect.sqlToQuery(deletes[0]!);
    expect(sql).toMatch(/"device_group_memberships"\."device_id" = \$\d+/);
    expect(sql).toMatch(/"device_group_memberships"\."org_id" = \$\d+/);
    // miss: only an unpinned row; outside_site: any row.
    expect(sql).toMatch(/\("device_group_memberships"\."group_id" in \(\$(\d+)\) and "device_group_memberships"\."is_pinned" = \$\d+\) or "device_group_memberships"\."group_id" in \(\$(\d+)\)/);
    const pinnedClause = /"group_id" in \(\$(\d+)\) and "device_group_memberships"\."is_pinned" = \$(\d+)/.exec(sql)!;
    expect(params[Number(pinnedClause[1]) - 1]).toBe('g3');
    expect(params[Number(pinnedClause[2]) - 1]).toBe(false);
    const outsideClause = /or "device_group_memberships"\."group_id" in \(\$(\d+)\)/.exec(sql)!;
    expect(params[Number(outsideClause[1]) - 1]).toBe('g4');
    expect(params).toEqual(expect.arrayContaining([device.id, ORG]));
  });

  it('results come only from RETURNING', async () => {
    captureWrites({ inserted: ['g1'], deleted: [] });
    expect(await applyDesiredMemberships(device, desired)).toEqual({ added: ['g1'], removed: [] });
  });

  it('skips a statement whose id list is empty', async () => {
    captureWrites({ inserted: ['g1'] });
    await applyDesiredMemberships(device, new Map([['g1', 'match']]));
    expect(mocks.delete).not.toHaveBeenCalled();
    captureWrites();
    await applyDesiredMemberships(device, new Map([['g3', 'miss']]));
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.delete).toHaveBeenCalledTimes(1);
  });
});

describe('logAndScheduleMembershipChanges', () => {
  it('logs once and schedules once', async () => {
    const { inserts } = captureWrites();
    mocks.afterCommit.mockImplementation((_label: string, work: () => unknown) => work());
    mocks.peripheral.mockResolvedValue('job');
    await logAndScheduleMembershipChanges(device, { added: ['g1', 'g2'], removed: ['g3'] });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.table).toBe(groupMembershipLog);
    expect(inserts[0]!.values).toEqual([
      { groupId: 'g1', deviceId: device.id, orgId: ORG, action: 'added', reason: 'filter_match' },
      { groupId: 'g2', deviceId: device.id, orgId: ORG, action: 'added', reason: 'filter_match' },
      { groupId: 'g3', deviceId: device.id, orgId: ORG, action: 'removed', reason: 'filter_unmatch' },
    ]);
    expect(mocks.afterCommit).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.peripheral).toHaveBeenCalledTimes(1));
    expect(mocks.peripheral).toHaveBeenCalledWith(device.id, 'dynamic_membership_changed');
  });

  it('with empty lists, neither is called', async () => {
    captureWrites();
    await logAndScheduleMembershipChanges(device, { added: [], removed: [] });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.afterCommit).not.toHaveBeenCalled();
  });
});
