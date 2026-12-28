import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  results: [] as unknown[],
  transaction: vi.fn(),
  tighten: vi.fn(),
  execute: vi.fn(),
  readablePolicies: vi.fn(),
  readableGroups: vi.fn(),
}));

/** A query builder whose await is the next queued result. */
vi.mock('../db', () => {
  const builder: Record<string, unknown> = {
    then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => {
      const next = h.results.shift();
      if (next instanceof Error) reject(next);
      else resolve(next);
    },
  };
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'groupBy', 'limit']) builder[method] = () => builder;
  return { db: { select: vi.fn(() => builder), execute: h.execute }, withDbTransaction: h.transaction };
});
vi.mock('../db/lockTimeout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/lockTimeout')>()),
  tightenStatementTimeout: h.tighten,
}));
vi.mock('./configPolicyReadable', () => ({ readablePolicyIds: h.readablePolicies }));
vi.mock('./deviceListQuery/groups', () => ({ readableGroupIds: h.readableGroups }));
vi.mock('./deviceListQuery/scope', () => ({ deviceListScopeConditions: () => [] }));

import { db } from '../db';
import { listSiteAppliedPolicies, SITE_APPLIED_POLICIES_STATEMENT_TIMEOUT_MS, SiteAppliedPoliciesTimeoutError } from './siteAppliedPolicies';

const site = { id: 'site-1', orgId: 'org-1' };
const run = () => listSiteAppliedPolicies(site, {} as never, {} as never);

const org = [{ partnerId: 'partner-1' }];
const siteDevices = [
  { deviceRole: 'workstation', osType: 'windows', count: 30 },
  { deviceRole: 'server', osType: 'windows', count: 6 },
  { deviceRole: 'server', osType: 'linux', count: 4 },
];
const candidate = (id: string, level: string, extra: Record<string, unknown> = {}) => ({
  assignmentId: `a-${id}`, level, roleFilter: null, osFilter: null, policyId: `p-${id}`, policyName: id, groupId: null, groupName: null, ...extra,
});
const inGroup = (groupId: string, extra: Record<string, unknown> = {}) => ({ groupId, groupName: `Group ${groupId}`, ...extra });
const links = (...ids: string[]) => ids.map((id) => ({ policyId: `p-${id}`, featureType: 'patch' }));

describe('listSiteAppliedPolicies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.results.length = 0;
    h.transaction.mockImplementation((fn: () => unknown) => fn());
    h.tighten.mockReset().mockResolvedValue(0);
    h.execute.mockReset();
    h.readablePolicies.mockImplementation(async (_auth: unknown, ids: string[]) => ids);
    h.readableGroups.mockImplementation(async (_tx: unknown, _auth: unknown, _p: unknown, ids: string[]) => new Set(ids));
  });

  it('counts through the role and OS filters, both together, and keeps a row that matches nothing', async () => {
    h.results.push(org, siteDevices, [
      candidate('all', 'partner'),
      candidate('windows', 'organization', { osFilter: ['windows'] }),
      candidate('windows servers', 'organization', { osFilter: ['windows'], roleFilter: ['server'] }),
      candidate('macs', 'organization', { osFilter: ['macos'] }),
      candidate('empty filter', 'organization', { osFilter: [] }),
    ], links('all', 'windows', 'windows servers', 'macs', 'empty filter'));
    const list = await run();
    expect(list.deviceCount).toBe(40);
    expect(Object.fromEntries(list.rows.map((row) => [row.policy.name, row.matchingDevices])))
      .toEqual({ all: 40, windows: 36, 'windows servers': 6, macs: 0, 'empty filter': 0 });
  });

  it('a site with no devices still lists its partner and organization rows', async () => {
    h.results.push(org, [], [candidate('b', 'organization'), candidate('a', 'partner')], links('a', 'b'));
    expect(await run()).toMatchObject({ siteId: 'site-1', deviceCount: 0, rows: [{ level: 'partner', matchingDevices: 0 }, { level: 'organization', matchingDevices: 0 }] });
  });

  it('leaves out a policy without features, one the caller may not read, and a group with no matching member', async () => {
    h.readablePolicies.mockResolvedValue(['p-featureless', 'p-no member', 'p-filtered out', 'p-listed']);
    h.results.push(org, siteDevices, [
      candidate('featureless', 'partner'),
      candidate('unreadable', 'partner'),
      candidate('no member', 'device_group', inGroup('g1')),
      candidate('filtered out', 'device_group', inGroup('g2', { osFilter: ['macos'] })),
      candidate('listed', 'device_group', inGroup('g2')),
    ], links('no member', 'filtered out', 'listed'), [{ groupId: 'g2', deviceRole: 'server', osType: 'linux', count: 3 }]);
    expect((await run()).rows).toEqual([{
      assignmentId: 'a-listed', policy: { id: 'p-listed', name: 'listed' }, level: 'device_group',
      group: { id: 'g2', name: 'Group g2' }, roleFilter: null, osFilter: null, matchingDevices: 3, features: ['patch'],
    }]);
  });

  it('withholds the id and the name of a group the device list would not let the caller filter on', async () => {
    h.readableGroups.mockResolvedValue(new Set());
    h.results.push(org, siteDevices, [candidate('x', 'device_group', inGroup('g1'))], links('x'), [{ groupId: 'g1', deviceRole: 'server', osType: 'linux', count: 3 }]);
    const list = await run();
    expect(list.rows).toMatchObject([{ level: 'device_group', group: null, matchingDevices: 3 }]);
    expect(JSON.stringify(list)).not.toContain('g1');
  });

  it('a cancelled count is the timeout error, caught outside its savepoint; any other failure stays itself', async () => {
    let settled = '';
    h.transaction.mockImplementation(async (fn: () => Promise<unknown>) => {
      try { return await fn(); } catch (error) { settled = 'rejected'; throw error; }
    });
    h.results.push(org, Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    await expect(run()).rejects.toBeInstanceOf(SiteAppliedPoliciesTimeoutError);
    expect(settled).toBe('rejected');
    for (const fault of [
      Object.assign(new Error('no such column'), { code: '42703' }),
      // Cancelled on purpose: the same SQLSTATE, not a read that took too long.
      Object.assign(new Error('canceling statement due to user request'), { code: '57014' }),
    ]) {
      h.results.push(org, fault);
      await expect(run()).rejects.toBe(fault);
    }
  });

  it('limits every read of devices, the policy read rule included, and restores the limit it replaced', async () => {
    let limitedReads = 0;
    let limited = false;
    h.tighten.mockImplementation(async () => { limited = true; return 60_000; });
    h.execute.mockImplementation(async () => { limited = false; });
    h.readablePolicies.mockImplementation(async (_auth: unknown, ids: string[]) => { if (limited) limitedReads += 1; return ids; });
    h.results.push(org, siteDevices, [candidate('x', 'device_group', inGroup('g1'))], links('x'), []);
    await run();
    expect(limitedReads).toBe(1);
    expect(h.tighten.mock.calls).toEqual(Array.from({ length: 3 }, () => [db, SITE_APPLIED_POLICIES_STATEMENT_TIMEOUT_MS]));
    expect(h.execute.mock.calls.map(([query]) => new PgDialect().sqlToQuery(query as SQL)).map(({ sql, params }) => [sql, params]))
      .toEqual(Array.from({ length: 3 }, () => [`SELECT set_config('statement_timeout', $1, true)`, ['60000ms']]));
  });

  it('fails when the organization row cannot be read, rather than listing nothing', async () => {
    h.results.push([]);
    await expect(run()).rejects.toThrow(/not readable/);
  });
});
