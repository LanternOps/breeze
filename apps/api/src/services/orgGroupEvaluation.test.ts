import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
const mocks = vi.hoisted(() => ({
  lock: vi.fn(), evaluate: vi.fn(), readRules: vi.fn(), select: vi.fn(), update: vi.fn(), updateSet: vi.fn(), updateWhere: vi.fn(),
  ambient: vi.fn(() => false),
}));

vi.mock('../db', () => ({
  db: { select: mocks.select, update: mocks.update },
  hasDbAccessContext: mocks.ambient,
  runOutsideDbContext: vi.fn((fn: () => unknown) => { calls.push('outside'); return fn(); }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    calls.push('system:begin');
    try { return await fn(); } finally { calls.push('system:end'); }
  }),
}));
vi.mock('./deviceGroupRowLocks', () => ({ lockGroupRows: mocks.lock }));
vi.mock('./groupMembership', () => ({ evaluateGroupMembership: mocks.evaluate }));
vi.mock('./groupFilterRefs', async (original) => ({
  ...await original<typeof import('./groupFilterRefs')>(),
  readOrgRuleGroups: mocks.readRules,
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import { evaluateOrgGroupUnderRowLock, orgGroupsReferencing } from './orgGroupEvaluation';

const GROUP = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

function groupRow(row: Record<string, unknown> | undefined) {
  const limit = vi.fn().mockResolvedValue(row ? [row] : []);
  mocks.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit }) }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  mocks.ambient.mockReturnValue(false);
  mocks.lock.mockImplementation(async (ids: string[]) => { calls.push('lock'); return ids.map((id) => ({ id })); });
  mocks.evaluate.mockImplementation(async () => { calls.push('evaluate'); return { evaluatedGroups: 1, added: 2, removed: 1 }; });
  mocks.updateWhere.mockImplementation(async () => { calls.push('stamp'); });
  mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });
  mocks.update.mockReturnValue({ set: mocks.updateSet });
});

describe('evaluateOrgGroupUnderRowLock', () => {
  it('locks the group row first, then evaluates, in one fresh system transaction', async () => {
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: RULE });
    const result = await evaluateOrgGroupUnderRowLock(GROUP);
    expect(result).toEqual({ status: 'evaluated', orgId: ORG, added: 2, removed: 1, fanOutOwedAt: expect.any(Date) });
    expect(mocks.lock).toHaveBeenCalledWith([GROUP]);
    // The changed members and the fan-out mark commit together (#13430).
    expect(calls).toEqual(['outside', 'system:begin', 'lock', 'evaluate', 'stamp', 'system:end']);
    expect(mocks.updateSet).toHaveBeenCalledWith({ fanOutOwedAt: result.fanOutOwedAt });
  });

  it('an evaluation that changes nothing writes no mark and returns the mark an earlier one left', async () => {
    const earlier = new Date('2026-12-06T10:00:00.000Z');
    mocks.evaluate.mockResolvedValueOnce({ evaluatedGroups: 1, added: 0, removed: 0 });
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: RULE, fanOutOwedAt: earlier });
    expect(await evaluateOrgGroupUnderRowLock(GROUP)).toEqual({ status: 'evaluated', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: earlier });
    expect(mocks.update).not.toHaveBeenCalled();
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: RULE, fanOutOwedAt: null });
    mocks.evaluate.mockResolvedValueOnce({ evaluatedGroups: 1, added: 0, removed: 0 });
    expect((await evaluateOrgGroupUnderRowLock(GROUP)).fanOutOwedAt).toBeNull();
  });

  it('a new mark is always later than the mark it replaces, so a clear for the older one cannot erase it', async () => {
    const ahead = new Date(Date.now() + 60_000);
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: RULE, fanOutOwedAt: ahead });
    const result = await evaluateOrgGroupUnderRowLock(GROUP);
    expect(result.fanOutOwedAt!.getTime()).toBe(ahead.getTime() + 1);
  });

  it('refuses to run inside a held DB context', async () => {
    mocks.ambient.mockReturnValue(true);
    await expect(evaluateOrgGroupUnderRowLock(GROUP)).rejects.toThrow(/no ambient DB context/);
    expect(mocks.lock).not.toHaveBeenCalled();
  });

  it('a deleted group is gone, and nothing is evaluated', async () => {
    mocks.lock.mockResolvedValueOnce([]);
    expect(await evaluateOrgGroupUnderRowLock(GROUP)).toEqual({ status: 'gone', orgId: null, added: 0, removed: 0, fanOutOwedAt: null });
    expect(mocks.evaluate).not.toHaveBeenCalled();
  });

  it('a partner-owned group is not evaluated here', async () => {
    groupRow({ id: GROUP, orgId: null, type: 'dynamic', filterConditions: RULE });
    expect((await evaluateOrgGroupUnderRowLock(GROUP)).status).toBe('gone');
    expect(mocks.evaluate).not.toHaveBeenCalled();
  });

  it('a static group, or a dynamic group with no rule, has nothing to evaluate', async () => {
    groupRow({ id: GROUP, orgId: ORG, type: 'static', filterConditions: RULE });
    expect((await evaluateOrgGroupUnderRowLock(GROUP)).status).toBe('no_rule');
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: null });
    expect((await evaluateOrgGroupUnderRowLock(GROUP)).status).toBe('no_rule');
    expect(mocks.evaluate).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty object', {}],
    ['false', false],
    ['an empty string', ''],
    ['0', 0],
  ])('a dynamic group whose stored rule is %s is not evaluated: its revision is brought up to date under the row lock and it says why', async (_label, stored) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: stored });
    const result = await evaluateOrgGroupUnderRowLock(GROUP);
    expect(result).toEqual({ status: 'unreadable_rule', orgId: ORG, added: 0, removed: 0, fanOutOwedAt: null });
    expect(mocks.evaluate).not.toHaveBeenCalled();
    expect(calls).toEqual(['outside', 'system:begin', 'lock', 'stamp', 'system:end']);
    const set = mocks.updateSet.mock.calls[0]![0] as Record<string, unknown>;
    expect(Object.keys(set)).toEqual(['evaluatedRevision']);
    expect(new PgDialect().sqlToQuery(set.evaluatedRevision as never).sql).toMatch(/greatest\("device_groups"."evaluated_revision", "device_groups"."filter_revision"\)/);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain(GROUP);
    warn.mockRestore();
  });

  it('a group with no rule stored is not stamped and logs nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    groupRow({ id: GROUP, orgId: ORG, type: 'dynamic', filterConditions: null });
    expect((await evaluateOrgGroupUnderRowLock(GROUP)).status).toBe('no_rule');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('orgGroupsReferencing', () => {
  it('returns the org groups whose rules reference the group directly, in id order', async () => {
    mocks.readRules.mockResolvedValue([
      { id: 'c', name: 'C', siteId: null, filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [GROUP] }] } },
      { id: 'b', name: 'B', siteId: null, filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [GROUP] }] } },
      { id: 'd', name: 'D', siteId: null, filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: ['c'] }] } },
      { id: 'e', name: 'E', siteId: null, filterConditions: RULE },
    ]);
    expect(await orgGroupsReferencing(ORG, GROUP)).toEqual(['b', 'c']);
    expect(mocks.readRules).toHaveBeenCalledWith(ORG);
    expect(calls).toEqual(['outside', 'system:begin', 'system:end']);
  });
});
