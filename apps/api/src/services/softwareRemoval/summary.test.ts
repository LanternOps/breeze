import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { softwareRemovalTitleKey } from '@breeze/shared';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../../db', () => ({ db: { execute }, withDbTransaction: (fn: () => unknown) => fn() }));
const { heldAutomaticUninstalls } = vi.hoisted(() => ({ heldAutomaticUninstalls: vi.fn(async () => new Map()) }));
vi.mock('../softwareUninstallClaimHold', () => ({ heldAutomaticUninstalls }));

import { summarizeRemovals } from './summary';

const RUN_A = '11111111-1111-4111-8111-111111111111';
const RUN_B = '22222222-2222-4222-8222-222222222222';
const RUN_C = '33333333-3333-4333-8333-333333333333';
const auth = { orgCondition: () => undefined } as never;
const titles = Array.from({ length: 200 }, (_, i) => ({ name: `App ${i}`, ...(i % 2 ? { vendor: 'Example' } : {}) }));

describe('summarizeRemovals', () => {
  beforeEach(() => execute.mockReset());

  it('reads 200 titles in one grouped statement, one of automatic uninstalls and one rules read, and keys every title', async () => {
    execute.mockResolvedValue([]);
    const summary = await summarizeRemovals({ auth, allowedSiteIds: null, titles });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(Object.keys(summary)).toHaveLength(200);
    expect(summary[softwareRemovalTitleKey('App 1', 'Example')]).toEqual({
      activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null,
    });
    const { sql: text } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(text).toMatch(/GROUP BY/);
  });

  it('folds the grouped rows: counts of active runs, active runs only when every device is in the sites, recent failures of any run', async () => {
    execute
      .mockResolvedValueOnce([
        { idx: 0, run_id: RUN_A, run_status: 'running', target_status: 'queued', in_sites: 2, recent_in_sites: 0, all_in_sites: true },
        { idx: 0, run_id: RUN_A, run_status: 'running', target_status: 'failed', in_sites: 1, recent_in_sites: 1, all_in_sites: true },
        { idx: 0, run_id: RUN_B, run_status: 'running', target_status: 'queued', in_sites: 1, recent_in_sites: 0, all_in_sites: false },
        { idx: 1, run_id: RUN_B, run_status: 'completed', target_status: 'still_present', in_sites: 3, recent_in_sites: 2, all_in_sites: true },
        { idx: 1, run_id: RUN_B, run_status: 'stopped', target_status: 'uninstalled', in_sites: 4, recent_in_sites: 0, waiting_in_sites: 3, all_in_sites: true },
        { idx: 1, run_id: RUN_C, run_status: 'completed', target_status: 'uninstalled', in_sites: 5, recent_in_sites: 5, waiting_in_sites: 2, all_in_sites: true },
      ])
      .mockResolvedValueOnce([{ idx: 0, state: 'queued', n: 2 }, { idx: 0, state: 'failed', n: 1 }])
      // The queued commands, none of them held.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ idx: 1, active: true, enforced: true, gave_up: 2 }]);
    const summary = await summarizeRemovals({ auth, allowedSiteIds: ['site-1'], titles: titles.slice(0, 2) });
    expect(summary[softwareRemovalTitleKey('App 0')]).toEqual({
      activeRunIds: [RUN_A], counts: { queued: 3, failed: 1 }, stoppedCounts: {}, finishedCounts: {}, automatic: { queued: 2, failed: 1 },
      keepRemoving: false, recentFailures: 1, refusal: null,
    });
    expect(summary[softwareRemovalTitleKey('App 1', 'Example')]).toEqual({
      activeRunIds: [], counts: {}, stoppedCounts: { uninstalled: 3 }, finishedCounts: { uninstalled: 2 }, automatic: {}, keepRemoving: true, keepRemovingInactive: false, keepRemovingEnforced: true, keepRemovingGaveUp: 2, recentFailures: 2, refusal: null,
    });
  });

  it('counts the automatic uninstalls a maintenance window holds apart from the queued ones, with the end they share (#14841)', async () => {
    const queued = [
      { id: 'cmd-1', deviceId: RUN_A, type: 'software_uninstall', payload: {}, createdBy: null },
      { id: 'cmd-2', deviceId: RUN_B, type: 'software_uninstall', payload: {}, createdBy: null },
    ];
    const endsAt = new Date('2026-12-22T14:00:00Z');
    heldAutomaticUninstalls.mockResolvedValueOnce(new Map([['cmd-1', { endsAt }]]));
    execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ idx: 0, state: 'queued', n: 2 }])
      .mockResolvedValueOnce(queued)
      .mockResolvedValueOnce([{ idx: 0, state: 'queued', n: 1, until: null }, { idx: 0, state: 'waiting', n: 1, until: '2026-12-22T14:00:00.000Z' }])
      .mockResolvedValueOnce([]);
    const summary = await summarizeRemovals({ auth, allowedSiteIds: null, titles: titles.slice(0, 1) });
    expect(summary[softwareRemovalTitleKey('App 0')]).toMatchObject({
      automatic: { queued: 1, waiting: 1 }, automaticWaitingUntil: '2026-12-22T14:00:00.000Z',
    });
    expect(heldAutomaticUninstalls).toHaveBeenLastCalledWith(queued, { maxDevices: expect.any(Number) });
    const { params } = new PgDialect().sqlToQuery(execute.mock.calls[3]![0]);
    expect(params).toContain(JSON.stringify({ [RUN_A]: endsAt.toISOString() }));
  });

  it('when the window read fails, they stay counted as queued and the summary still answers (#14841)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    heldAutomaticUninstalls.mockRejectedValueOnce(new Error('no answer'));
    execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ idx: 0, state: 'queued', n: 2 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const summary = await summarizeRemovals({ auth, allowedSiteIds: null, titles: titles.slice(0, 1) });
    expect(summary[softwareRemovalTitleKey('App 0')]!.automatic).toEqual({ queued: 2 });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it('an empty site allowlist reads no run and no automatic uninstall, and counts nothing', async () => {
    execute.mockResolvedValueOnce([]);
    const summary = await summarizeRemovals({ auth, allowedSiteIds: [], titles: titles.slice(0, 1) });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(summary[softwareRemovalTitleKey('App 0')]!.counts).toEqual({});
  });
});
