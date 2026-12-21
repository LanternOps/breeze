import { beforeEach, describe, expect, it, vi } from 'vitest';

// #14713: the restart a Run now asked for, decided after the first heartbeat that
// follows a reconnect. The reads behind it are pinned in results.test.ts.

const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  updates: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(state.row ? [state.row] : []),
  };
  return {
    db: {
      select: vi.fn(() => chain),
      update: vi.fn(() => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            state.updates.push(values);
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

import { executeReboot } from '../patchRebootHandler';
import { settleRebootWhenFinished } from './rebootWhenFinished';

const RUN = { commandId: 'command-1', deviceId: 'device-1', orgId: 'org-1' };
const STARTED = new Date('2027-01-20T01:20:00.000Z');
const BEAT = new Date('2027-01-20T01:55:00.000Z');

function row(over: Record<string, unknown> = {}) {
  return {
    orgId: 'org-1',
    lastCommandId: 'command-1',
    rebootPendingSince: STARTED,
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
  state.row = row();
  state.updates = [];
  vi.mocked(executeReboot).mockClear();
});

describe('settleRebootWhenFinished', () => {
  it('the device restarted after the run started: the clock is cleared, and no restart is queued', async () => {
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(state.updates).toEqual([expect.objectContaining({ rebootRequired: false, rebootPendingSince: null })]);
    expect(executeReboot).not.toHaveBeenCalled();
  });

  it('only the agent restarted: the restart the tech agreed to is queued', async () => {
    state.row = row({ uptimeSeconds: MONTH });
    await expect(settleRebootWhenFinished(RUN)).resolves.toBe('settled');
    expect(executeReboot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeReboot).mock.calls[0]![2]).toMatchObject({ expectedOrgId: 'org-1', source: 'oem_updates' });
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

  it.each([
    ['a newer run is current', { lastCommandId: 'command-2' }],
    ['the restart is already accounted for', { rebootPendingSince: null }],
    ['the device moved to another organization', { orgId: 'org-2' }],
  ])('%s: no restart and no write', async (_name, over) => {
    state.row = row({ uptimeSeconds: MONTH, ...over });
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
