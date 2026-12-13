/**
 * Per-device group re-evaluation in phases (#13870): every candidate group's
 * desired membership is computed before the organization's export lock, then
 * applied set-based under it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog } from '../db/schema';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), insert: vi.fn(), delete: vi.fn(), update: vi.fn(), execute: vi.fn(),
  matches: vi.fn(), matchesMany: vi.fn(), afterCommit: vi.fn(), peripheral: vi.fn(),
  exportLock: vi.fn(), rowLocks: vi.fn(), advisory: vi.fn(),
}));
vi.mock('../db', () => ({
  db: { select: mocks.select, insert: mocks.insert, delete: mocks.delete, update: mocks.update, execute: mocks.execute },
  runAfterDbContextCommit: mocks.afterCommit,
}));
vi.mock('./filterEngine', () => ({
  deviceMatchesFilter: mocks.matches, deviceMatchesFilters: mocks.matchesMany, evaluateFilter: vi.fn(), extractFieldsFromFilter: () => [],
}));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: mocks.peripheral }));
vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  acquireMembershipExportOrgLock: mocks.exportLock,
  acquirePartnerGroupRowLocks: mocks.rowLocks,
  acquireGroupOrgMembershipLocks: mocks.advisory,
}));

import {
  DEVICE_REEVALUATION_LOCK_CLASS,
  applyDesiredMemberships,
  logAndScheduleMembershipChanges,
  orderByGroupReferences,
  planDeviceMembershipChanges,
  type CandidateGroup,
  type DesiredMembership,
  type DeviceMembershipPlan,
  type EvaluationDevice,
} from './deviceMembershipDiff';
import { collectGroupRefs } from './groupFilterRefCollect';
import { deviceMatchesFiltersOneByOne } from '../testUtils/deviceMatchesFiltersOneByOne';
import { isFilterConditionGroup } from './deviceGroupFilterShape';
import { evaluateDeviceGroupMemberships } from './groupMembership';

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

/**
 * Rows per table. `afterLock` values replace the plain ones once the export
 * lock has been taken (null: the row is gone).
 */
const state = {
  membershipRows: [] as Array<{ groupId: string; isPinned: boolean }>,
  device: undefined as EvaluationDevice | undefined,
  deviceAfterLock: undefined as EvaluationDevice | null | undefined,
  groups: [] as CandidateGroup[],
  groupsAfterLock: undefined as CandidateGroup[] | undefined,
  exportLocked: false,
  deviceReadsUnderLock: 0,
};
/** Mock events, appended as they happen: deviceLock, rowLocks, advisory, match:<key>, exportLock, delete, insert:<ids>. */
let events: string[] = [];
let membershipWheres: SQL[] = [];
function routeSelects() {
  mocks.select.mockImplementation(() => ({
    from: (table: unknown) => {
      const rows = (): unknown[] => {
        if (table === deviceGroupMemberships) return state.membershipRows;
        if (table === devices) {
          if (state.exportLocked) state.deviceReadsUnderLock++;
          const row = state.exportLocked && state.deviceAfterLock !== undefined ? state.deviceAfterLock : state.device;
          return row ? [row] : [];
        }
        if (table === deviceGroups) return state.exportLocked && state.groupsAfterLock ? state.groupsAfterLock : state.groups;
        return [];
      };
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
    events.push(`match:${key}`);
    const result = results[key];
    if (result instanceof Error) throw result;
    return result ?? false;
  });
}

/** deviceMatchesFilters answers from `mocks.matches`, one filter at a time. */
function matchesManyFromMatches() {
  mocks.matchesMany.mockImplementation(deviceMatchesFiltersOneByOne(mocks.matches));
}

beforeEach(() => {
  vi.resetAllMocks();
  matchesManyFromMatches();
  Object.assign(state, {
    membershipRows: [], device: undefined, deviceAfterLock: undefined, groups: [], groupsAfterLock: undefined,
    exportLocked: false, deviceReadsUnderLock: 0,
  });
  events = [];
  membershipWheres = [];
  routeSelects();
  mocks.execute.mockImplementation(async (statement: SQL) => {
    if (dialect.sqlToQuery(statement).sql.includes(`pg_advisory_xact_lock(${DEVICE_REEVALUATION_LOCK_CLASS},`)) events.push('deviceLock');
    return [];
  });
  mocks.exportLock.mockImplementation(async () => { events.push('exportLock'); state.exportLocked = true; });
  mocks.rowLocks.mockImplementation(async () => { events.push('rowLocks'); });
  mocks.advisory.mockImplementation(async () => { events.push('advisory'); });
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
    state.membershipRows = [{ groupId: 'g2', isPinned: false }, { groupId: 'g3', isPinned: true }];
    matchByGroup({ g1: true, g2: false, g3: false });
    const plan = await planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3')], { collectFailures: false });
    expect(Object.fromEntries(plan.desired)).toEqual({ g1: 'match', g2: 'miss', g3: 'miss' });
    expect(plan.changed).toBe(true);
    expect(plan.deferred).toEqual([]);
    expect(plan.evaluatedGroups).toBe(3);
  });

  it('outside the group\'s site is outside_site without evaluating the filter', async () => {
    state.membershipRows = [{ groupId: 'g1', isPinned: true }];
    const plan = await planDeviceMembershipChanges(device, [group('g1', { siteId: 'site-2' })], { collectFailures: false });
    expect(plan.desired.get('g1')).toBe('outside_site');
    // A pinned row outside the group's site still differs: the site boundary wins over a pin.
    expect(plan.changed).toBe(true);
    expect(mocks.matches).not.toHaveBeenCalled();
  });

  it('nothing differs → changed is false', async () => {
    state.membershipRows = [{ groupId: 'g1', isPinned: false }, { groupId: 'g3', isPinned: true }];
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
    state.membershipRows = [{ groupId: 'g1', isPinned: false }];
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
    state.membershipRows = [{ groupId: 'g2', isPinned: false }];
    matchByGroup({ g1: true, g2: false });
    await planDeviceMembershipChanges(device, [group('g1'), group('g2'), group('g3', { siteId: 'site-2' })], { collectFailures: true });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.exportLock).not.toHaveBeenCalled();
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

  it('throws the first filter error, in reference order, when failures are not collected', async () => {
    matchByGroup({ g1: new Error('first'), g2: new Error('second'), g3: true });
    await expect(planDeviceMembershipChanges(device, [group('g3'), group('g2'), group('g1')], { collectFailures: false }))
      .rejects.toThrow('first');
  });

  it('evaluates every candidate that references no other candidate in one deviceMatchesFilters call', async () => {
    matchByGroup({ g1: true, g2: false, g3: true });
    const plan = await planDeviceMembershipChanges(device, [group('g3'), group('g1'), group('g2'), group('g4', { siteId: 'site-2' })], { collectFailures: false });
    expect(mocks.matchesMany).toHaveBeenCalledTimes(1);
    const [deviceId, filters, options] = mocks.matchesMany.mock.calls[0]!;
    expect(deviceId).toBe(device.id);
    expect(filters.map((f: { key: string }) => f.key)).toEqual(['g1', 'g2', 'g3']);
    expect(filters[0].filter).toEqual(ruleFor('g1'));
    expect(options).toEqual({ excludeDecommissioned: true });
    expect(Object.fromEntries(plan.desired)).toEqual({ g1: 'match', g2: 'miss', g3: 'match', g4: 'outside_site' });
  });

  it('a referencing group is evaluated in a later call than the group it references; groups of one tier share a call', async () => {
    // Every answer equals its row, so nothing is deferred and each tier is evaluated.
    state.membershipRows = [{ groupId: 'a', isPinned: false }, { groupId: 'c', isPinned: false }];
    matchByGroup({ a: true, b: false, 'ref:a': true, 'ref:b': false, 'ref:c': false });
    await planDeviceMembershipChanges(device,
      [group('a'), group('b'), referencing('c', 'a'), referencing('d', 'b'), referencing('e', 'c', 'in')], { collectFailures: false });
    expect(mocks.matchesMany.mock.calls.map((call) => call[1].map((f: { key: string }) => f.key))).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  });

  it('matches the one-group-at-a-time evaluation for generated candidate sets', async () => {
    let seed = 13870;
    const random = () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (let run = 0; run < 5000; run++) {
        const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].slice(0, 1 + Math.floor(random() * 8));
        const outside = ['x', 'y'];
        // Sparse to dense references, so cycles and long chains both occur.
        const density = random();
        const groups = ids.map((id) => {
          const refs = random() < 0.5 ? [pick([...ids, ...outside])] : [];
          if (random() < density) refs.push(pick(ids));
          if (random() < density) refs.push(pick(ids));
          const filterConditions = random() < 0.08 ? { nope: true } : {
            operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: id },
              ...refs.map((ref) => ({ field: 'groupId', operator: pick(['in', 'notIn']), value: [ref] }))],
          };
          return group(id, { filterConditions, siteId: random() < 0.15 ? 'site-2' : pick([null, 'site-1']) });
        });
        const answers = Object.fromEntries(ids.map((id) => [id, random() < 0.1 ? new Error(`fail ${id}`) : random() < 0.5]));
        state.membershipRows = ids.flatMap((id) => random() < 0.5 ? [{ groupId: id, isPinned: random() < 0.3 }] : []);
        const pending = new Set(outside.filter(() => random() < 0.5));
        const collectFailures = random() < 0.5;
        const outcome = async (evaluate: () => Promise<DeviceMembershipPlan>) => {
          try {
            const plan = await evaluate();
            return { desired: [...plan.desired], deferred: plan.deferred, differing: plan.differing,
              changed: plan.changed, evaluatedGroups: plan.evaluatedGroups, order: plan.groups.map((g) => g.id) };
          } catch (error) {
            return { error: error instanceof AggregateError
              ? { message: error.message, errors: error.errors.map((e: Error) => e.message) } : (error as Error).message };
          }
        };
        const answer = async (_deviceId: string, filter: { conditions: Array<{ value: unknown }> }) => {
          const result = answers[String(filter.conditions[0]!.value)];
          if (result instanceof Error) throw result;
          return result;
        };
        mocks.matches.mockImplementation(answer);
        const expected = await outcome(() => sequentialPlan(device, groups, { collectFailures, pending }, answer));
        const actual = await outcome(() => planDeviceMembershipChanges(device, groups, { collectFailures, pending }));
        expect({ run, ...actual }).toEqual({ run, ...expected });
      }
    } finally {
      consoleError.mockRestore();
    }
  });
});

/**
 * The read phase as it was before deviceMatchesFilters: one candidate at a
 * time, in reference order. The batched read phase must give the same plan or
 * the same error for every input.
 */
async function sequentialPlan(
  planDevice: EvaluationDevice,
  groups: readonly CandidateGroup[],
  opts: { collectFailures: boolean; pending?: ReadonlySet<string> },
  matches: (deviceId: string, filter: never) => Promise<boolean>,
): Promise<DeviceMembershipPlan> {
  const ordered = orderByGroupReferences(groups);
  const plan: DeviceMembershipPlan = {
    device: planDevice, groups: ordered, desired: new Map(), deferred: [], differing: [], changed: false, evaluatedGroups: 0,
  };
  if (ordered.length === 0) return plan;
  const current = new Map(state.membershipRows.map((row) => [row.groupId, row]));
  const unsettled = new Set<string>(opts.pending);
  const failures: unknown[] = [];
  const differs = (desired: DesiredMembership, row: { isPinned: boolean } | undefined) =>
    desired === 'match' ? row === undefined : desired === 'miss' ? row !== undefined && !row.isPinned : row !== undefined;
  for (const g of ordered) {
    if ([...collectGroupRefs(g.filterConditions)].some((ref) => ref !== g.id && unsettled.has(ref))) {
      plan.deferred.push(g.id);
      unsettled.add(g.id);
      continue;
    }
    if (!isFilterConditionGroup(g.filterConditions)) continue;
    let desired: DesiredMembership;
    if (g.siteId !== null && planDevice.siteId !== g.siteId) {
      desired = 'outside_site';
    } else {
      try {
        desired = await matches(planDevice.id, g.filterConditions as never) ? 'match' : 'miss';
      } catch (error) {
        if (!opts.collectFailures) throw error;
        failures.push(error);
        continue;
      }
    }
    plan.desired.set(g.id, desired);
    plan.evaluatedGroups++;
    if (differs(desired, current.get(g.id))) {
      plan.differing.push(g.id);
      plan.changed = true;
      unsettled.add(g.id);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures,
      `device.created: ${failures.length} of ${ordered.length} dynamic group evaluations failed for device ${planDevice.id}`);
  }
  return plan;
}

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
      const ids = Array.isArray(values) ? values.map((row: { groupId: string }) => row.groupId) : [];
      if (table === deviceGroupMemberships) events.push(`insert:${ids.join(',')}`);
      const rows = ids.filter((id) => returned.inserted === undefined || returned.inserted.includes(id)).map((groupId) => ({ groupId }));
      return {
        onConflictDoNothing: () => ({ returning: () => Promise.resolve(rows) }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
      };
    },
  }));
  mocks.delete.mockImplementation(() => ({
    where: (where: SQL) => {
      deletes.push(where);
      events.push('delete');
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

describe('evaluateDeviceGroupMemberships (job shape)', () => {
  beforeEach(() => {
    state.device = device;
    mocks.afterCommit.mockImplementation((_label: string, work: () => unknown) => work());
    mocks.peripheral.mockResolvedValue('job');
  });
  const run = (options: { changedFields?: string[]; all?: boolean } = { changedFields: ['hostname'] }) =>
    evaluateDeviceGroupMemberships(device.id, options);

  it('takes the device lock first and the export lock only after every filter evaluation', async () => {
    state.groups = [group('g1'), group('g2'), group('g3')];
    matchByGroup({ g1: true, g2: true, g3: true });
    captureWrites();
    await run();
    expect(events.slice(0, 5)).toEqual(['deviceLock', 'match:g1', 'match:g2', 'match:g3', 'exportLock']);
    expect(events.filter((e) => e.startsWith('match:'))).toHaveLength(3);
    expect(mocks.exportLock).toHaveBeenCalledTimes(1);
    expect(mocks.exportLock).toHaveBeenCalledWith(ORG);
  });

  it('takes no export lock when nothing differs', async () => {
    state.groups = [group('g1'), group('g2')];
    state.membershipRows = [{ groupId: 'g1', isPinned: false }];
    matchByGroup({ g1: true, g2: false });
    captureWrites();
    expect(await run()).toEqual({ evaluatedGroups: 2, added: 0, removed: 0 });
    expect(mocks.exportLock).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('writes nothing when the device moved org during the wait', async () => {
    state.groups = [group('g1'), group('g2')];
    state.membershipRows = [{ groupId: 'g2', isPinned: false }];
    state.deviceAfterLock = { ...device, orgId: '00000000-0000-4000-8000-0000000000ff' };
    matchByGroup({ g1: true, g2: false });
    captureWrites();
    const summary = await run();
    expect(summary.added + summary.removed).toBe(0);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.afterCommit).not.toHaveBeenCalled();
    expect(mocks.exportLock).toHaveBeenCalledTimes(1);
    expect(mocks.exportLock).toHaveBeenCalledWith(ORG);
  });

  it('writes nothing when the device was deleted or its partner eligibility changed during the wait', async () => {
    for (const afterLock of [null, { ...device, orgType: 'quick_support' }, { ...device, partnerId: 'partner-2' }]) {
      vi.clearAllMocks();
      events = [];
      Object.assign(state, {
        exportLocked: false, deviceAfterLock: afterLock, groups: [group('g1'), group('g2')],
        membershipRows: [{ groupId: 'g2', isPinned: false }],
      });
      matchByGroup({ g1: true, g2: false });
      captureWrites();
      await run();
      expect(events).toContain('exportLock');
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(mocks.afterCommit).not.toHaveBeenCalled();
    }
  });

  it('re-evaluates a group whose revision changed during the wait, once', async () => {
    state.groups = [group('g1'), group('g2')];
    state.groupsAfterLock = [group('g1', { filterRevision: 2, filterConditions: ruleFor('g1-new') }), group('g2')];
    matchByGroup({ g1: true, 'g1-new': false, g2: true });
    const { inserts } = captureWrites();
    const summary = await run();
    expect(events.filter((e) => e.startsWith('match:'))).toEqual(['match:g1', 'match:g2', 'match:g1-new']);
    expect(state.deviceReadsUnderLock).toBe(1);
    expect(inserts.filter((i) => i.table === deviceGroupMemberships).map((i) => i.values)).toEqual([[
      { groupId: 'g2', deviceId: device.id, orgId: ORG, addedBy: 'dynamic_rule' },
    ]]);
    expect(summary).toEqual({ evaluatedGroups: 2, added: 1, removed: 0 });
  });

  it('re-evaluates every group when the device site changed during the wait', async () => {
    state.groups = [group('g1', { siteId: 'site-1' }), group('g2')];
    state.deviceAfterLock = { ...device, siteId: 'site-2' };
    state.membershipRows = [{ groupId: 'g1', isPinned: true }];
    matchByGroup({ g1: true, g2: true });
    const { deletes } = captureWrites({ inserted: ['g2'] });
    await run();
    // The pinned row was in-site at read time; after the move it is outside the group's site.
    expect(deletes).toHaveLength(1);
    expect(dialect.sqlToQuery(deletes[0]!).params).toContain('g1');
    expect(events.filter((e) => e.startsWith('match:'))).toEqual(['match:g1', 'match:g2', 'match:g2']);
  });

  it('drops a group deleted during the wait', async () => {
    state.groups = [group('g1'), group('g2')];
    state.groupsAfterLock = [group('g1')];
    matchByGroup({ g1: true, g2: true });
    const { inserts } = captureWrites();
    await run();
    expect(inserts.filter((i) => i.table === deviceGroupMemberships).map((i) => i.values)).toEqual([[
      { groupId: 'g1', deviceId: device.id, orgId: ORG, addedBy: 'dynamic_rule' },
    ]]);
  });

  it('evaluates a deferred group after its referenced group\'s write', async () => {
    // g2 (excludes members of g1) sorts first; the device joins g1, so it must leave g2.
    state.groups = [referencing('g0-excludes', 'g1'), group('g1')];
    state.membershipRows = [{ groupId: 'g0-excludes', isPinned: false }];
    matchByGroup({ g1: true, 'ref:g1': false });
    captureWrites({ deleted: ['g0-excludes'] });
    const summary = await run();
    expect(events.filter((e) => e !== 'deviceLock')).toEqual(['match:g1', 'exportLock', 'insert:g1', 'match:ref:g1', 'delete']);
    expect(summary).toEqual({ evaluatedGroups: 2, added: 1, removed: 1 });
  });

  it('a group saved during the wait with a reference to a pending group is evaluated after that group\'s write', async () => {
    // g2 had no reference at read time; it was saved meanwhile to follow g1, whose row this job adds.
    state.groups = [group('g1'), group('g2')];
    state.groupsAfterLock = [group('g1'), { ...referencing('g2', 'g1', 'in'), filterRevision: 2 }];
    matchByGroup({ g1: true, g2: false, 'ref:g1': true });
    captureWrites();
    await run();
    expect(events.filter((e) => e !== 'deviceLock')).toEqual(['match:g1', 'match:g2', 'exportLock', 'insert:g1', 'match:ref:g1', 'insert:g2']);
  });

  it('a deferred group whose filter fails: created mode aggregates over every planned group, changed mode throws it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.groups = [referencing('g0-excludes', 'g1'), group('g1')];
    matchByGroup({ g1: true, 'ref:g1': new Error('deferred filter failed') });
    captureWrites();
    await expect(run({ all: true })).rejects.toMatchObject({
      message: 'device.created: 1 of 2 dynamic group evaluations failed for device device-1',
      errors: [expect.objectContaining({ message: 'deferred filter failed' })],
    });
    expect(mocks.afterCommit).not.toHaveBeenCalled();
    Object.assign(state, { exportLocked: false });
    await expect(run()).rejects.toThrow('deferred filter failed');
    error.mockRestore();
  });

  it('a group changed to static or re-owned during the wait drops out', async () => {
    state.groups = [group('g1'), group('g2'), group('g3')];
    state.groupsAfterLock = [group('g1'), group('g2', { type: 'static', filterRevision: 2 }),
      group('g3', { orgId: '00000000-0000-4000-8000-0000000000ff', filterRevision: 2 })];
    matchByGroup({ g1: true, g2: true, g3: true });
    const { inserts } = captureWrites();
    await run();
    expect(inserts.filter((i) => i.table === deviceGroupMemberships).map((i) => i.values)).toEqual([[
      { groupId: 'g1', deviceId: device.id, orgId: ORG, addedBy: 'dynamic_rule' },
    ]]);
  });

  it('the work under the lock takes no group or membership lock', async () => {
    const partnerGroup = group('p1', { orgId: null, partnerId: device.partnerId });
    state.groups = [group('g1'), partnerGroup];
    state.groupsAfterLock = [group('g1', { filterRevision: 9 }), partnerGroup];
    matchByGroup({ g1: true, p1: true });
    captureWrites();
    await run({ all: true });
    const lockAt = events.indexOf('exportLock');
    expect(lockAt).toBeGreaterThan(0);
    expect(events.slice(0, lockAt)).toEqual(expect.arrayContaining(['rowLocks', 'advisory']));
    expect(events.slice(lockAt)).not.toContain('rowLocks');
    expect(events.slice(lockAt)).not.toContain('advisory');
    expect(mocks.exportLock).toHaveBeenCalledTimes(1);
  });

  it('throws the created-mode AggregateError before the export lock', async () => {
    state.groups = [group('g1'), group('g2'), group('g3')];
    matchByGroup({ g1: true, g2: new Error('filter failed'), g3: true });
    captureWrites();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run({ all: true })).rejects.toBeInstanceOf(AggregateError);
    expect(events.filter((e) => e.startsWith('match:'))).toHaveLength(3);
    expect(mocks.exportLock).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('schedules one peripheral enqueue for a job that changes three groups', async () => {
    state.groups = [group('g1'), group('g2'), group('g3')];
    state.membershipRows = [{ groupId: 'g3', isPinned: false }];
    matchByGroup({ g1: true, g2: true, g3: false });
    const { inserts } = captureWrites({ deleted: ['g3'] });
    expect(await run()).toEqual({ evaluatedGroups: 3, added: 2, removed: 1 });
    expect(mocks.afterCommit).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.peripheral).toHaveBeenCalledTimes(1));
    expect(mocks.peripheral).toHaveBeenCalledWith(device.id, 'dynamic_membership_changed');
    expect(inserts.filter((i) => i.table === groupMembershipLog)).toHaveLength(1);
  });

  it('the device lock class is 1000401', async () => {
    expect(DEVICE_REEVALUATION_LOCK_CLASS).toBe(1000401);
    state.groups = [];
    await run();
    const statement = mocks.execute.mock.calls.map(([q]) => dialect.sqlToQuery(q as SQL))[0]!;
    expect(statement.sql).toBe('SELECT pg_advisory_xact_lock(1000401, hashtext($1::text))');
    expect(statement.params).toEqual([device.id]);
  });
});
