import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #14713: the restart a Run now asked for, decided after the first heartbeat that
// follows a reconnect. The reads behind it are pinned in results.test.ts.

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  reads: 0,
  /** Restart commands since the run ended. */
  asked: [] as unknown[],
  updates: [] as Array<Record<string, unknown>>,
  updateWheres: [] as unknown[],
}));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: () => {
      state.reads += 1;
      if (state.reads > 1) return Promise.resolve(state.asked);
      return Promise.resolve(state.row ? [state.row] : []);
    },
  };
  return {
    db: {
      execute: vi.fn(async () => []),
      select: vi.fn(() => chain),
      update: vi.fn(() => ({
        set: (values: Record<string, unknown>) => ({
          where: (condition: unknown) => {
            state.updates.push(values);
            state.updateWheres.push(condition);
            return Promise.resolve();
          },
        }),
      })),
    },
    withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  };
});
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../patchRebootHandler', () => ({
  resolveRebootPlan: vi.fn(async () => ({ delayMinutes: 30, deferral: { allowDeferral: true }, promptText: { title: 'Restart' } })),
  executeReboot: vi.fn(async () => ({ success: true, delayMinutes: 30 })),
}));

vi.mock('../../jobs/oemUpdatesWorker', () => ({ requestOemRebootDecision: vi.fn(async () => undefined) }));

import { requestOemRebootDecision } from '../../jobs/oemUpdatesWorker';
import { executeReboot } from '../patchRebootHandler';
import { captureException } from '../sentry';
import { decideRebootAfterHeartbeat, settleRebootWhenFinished } from './rebootWhenFinished';

const RUN = { commandId: 'command-1', deviceId: 'device-1', orgId: 'org-1' };
const STARTED = new Date('2027-01-20T01:20:00.000Z');
const BEAT = new Date('2027-01-20T01:55:00.000Z');

function storedResult(over: Record<string, unknown> = {}) {
  return {
    status: 'completed',
    stdout: JSON.stringify({
      lane: 'dell', outcome: 'success_reboot_required', toolVersion: '5.7.2', rawExitCode: 1, errorCode: null,
      rebootRequired: true, shutdownRequired: false, items: [], skippedCategories: [], takeover: 'not_attempted', ...over,
    }),
  };
}

function row(over: Record<string, unknown> = {}) {
  return {
    orgId: 'org-1',
    lane: 'dell',
    lastCommandId: 'command-1',
    rebootPendingSince: STARTED,
    result: storedResult(),
    createdAt: new Date(STARTED.getTime() - 2_000),
    executedAt: STARTED,
    completedAt: new Date('2027-01-20T01:53:00.000Z'),
    lastSeenAt: BEAT,
    // Restarted at 01:50.
    uptimeSeconds: 5 * 60,
    powerReportedAt: new Date(BEAT.getTime() + 40).toISOString(),
    ...over,
  };
}
const MONTH = 30 * 24 * 60 * 60;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: BEAT });
  state.row = row();
  state.reads = 0;
  state.asked = [];
  state.updates = [];
  state.updateWheres = [];
  vi.mocked(executeReboot).mockClear();
  vi.mocked(captureException).mockClear();
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('settleRebootWhenFinished', () => {
  it('the device restarted after the run started: the clock is cleared, and no restart is queued', async () => {
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(state.updates).toEqual([expect.objectContaining({ rebootRequired: false, rebootPendingSince: null })]);
    expect(executeReboot).not.toHaveBeenCalled();
  });

  it('clears only the run and the clock it read: one reporting since keeps its own', async () => {
    await settleRebootWhenFinished(RUN);
    const { sql, params } = new PgDialect().sqlToQuery(state.updateWheres[0] as SQL);
    expect(sql).toContain('"device_id" = ');
    expect(sql).toContain('"last_command_id" = ');
    expect(sql).toContain('"reboot_pending_since" = ');
    expect(params).toEqual(['device-1', 'command-1', STARTED.toISOString()]);
  });

  it('only the agent restarted: the restart the tech agreed to is queued', async () => {
    state.row = row({ uptimeSeconds: MONTH });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeReboot).mock.calls[0]![2]).toMatchObject({ expectedOrgId: 'org-1', source: 'oem_updates' });
    expect(state.updates).toEqual([]);
  });

  it('a restart was asked for since the run ended: not a second one', async () => {
    state.row = row({ uptimeSeconds: MONTH });
    state.asked = [{ id: 'restart-1' }];
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).not.toHaveBeenCalled();
  });

  it('too long after the run: no restart, and the device keeps waiting for one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.setSystemTime(new Date('2027-01-20T02:29:00.000Z'));
    state.row = row({ uptimeSeconds: MONTH });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
  });

  it('still no heartbeat since the reconnect: nothing is decided', async () => {
    state.row = row({ uptimeSeconds: MONTH, powerReportedAt: new Date(STARTED.getTime() + 60_000).toISOString() });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('no_heartbeat_yet');
    expect(executeReboot).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
  });

  it('a heartbeat from before the result decides nothing either: the restart may have come after it', async () => {
    const before = new Date('2027-01-20T01:47:00.000Z');
    state.row = row({ uptimeSeconds: MONTH, lastSeenAt: before, powerReportedAt: new Date(before.getTime() + 40).toISOString() });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('no_heartbeat_yet');
    expect(executeReboot).not.toHaveBeenCalled();
  });

  it('a run with no completion time is decided by a heartbeat since it started', async () => {
    state.row = row({ uptimeSeconds: MONTH, completedAt: null });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a newer run is current', { lastCommandId: 'command-2' }, true],
    ['the device moved to another organization', { orgId: 'org-2' }, true],
    ['the restart is already accounted for', { rebootPendingSince: null }, false],
  ])('%s: no restart and no write, and one still owed is logged', async (_name, over, logged) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    state.row = row({ uptimeSeconds: MONTH, ...over });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(logged ? 1 : 0);
  });

  it.each([
    ['the run was refused while a restart was pending', storedResult({ outcome: 'blocked_reboot_pending', errorCode: 'flash_guard_busy', rebootRequired: false })],
    ['the run was interrupted, and the clock is from an earlier run', storedResult({ outcome: 'interrupted', rebootRequired: false })],
    ['the run ended without a result', null],
    ['the result does not parse', { status: 'completed', stdout: 'not json' }],
    ['the result is for another vendor', storedResult({ lane: 'hp' })],
  ])('%s: no restart, and the device keeps waiting for one', async (_name, result) => {
    state.row = row({ uptimeSeconds: MONTH, result });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
  });

  it('a device that is gone: nothing', async () => {
    state.row = null;
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).not.toHaveBeenCalled();
  });
});

describe('decideRebootAfterHeartbeat', () => {
  it('hands the run to the worker', async () => {
    await decideRebootAfterHeartbeat(RUN);
    expect(requestOemRebootDecision).toHaveBeenCalledWith(RUN);
  });

  it('a failure is reported and not thrown: the result is already recorded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(requestOemRebootDecision).mockRejectedValueOnce(new Error('worker not loaded'));
    await expect(decideRebootAfterHeartbeat(RUN)).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalledTimes(1);
  });
});
