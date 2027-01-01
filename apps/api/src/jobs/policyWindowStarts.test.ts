/**
 * The order of the step and the text of each end. What it writes is
 * softwareDeploymentPolicyWindowStart.integration.test.ts, on a real database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  events: [] as string[],
  held: 0,
  rounds: [] as Array<Array<Record<string, unknown>>>,
  windows: undefined as (() => Map<string, unknown>) | undefined,
}));
vi.mock('node:timers/promises', () => ({
  setImmediate: async () => { state.events.push(state.held > 0 ? 'gave way inside a transaction' : 'gave way'); },
}));
vi.mock('../db', () => ({
  db: { execute: async () => { state.events.push('read'); return state.rounds.shift() ?? []; } },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    state.held += 1;
    try { return await fn(); } finally { state.held -= 1; }
  },
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/softwareDeploymentDeviceExit', () => ({ ENDED_BECAUSE: { moved_org: 'moved', decommissioned: 'decommissioned' } }));
vi.mock('../services/softwareDeploymentWaiting', () => ({ NOT_STARTED_IN_ITS_WINDOWS: 'not started' }));
vi.mock('../services/deviceWindows', () => ({
  readDeviceWindows: async (ids: string[]) => new Map(ids.map((id) => [id, null])),
}));
vi.mock('../services/policyWindowStart', () => ({
  databaseNow: async () => new Date(),
  findingOf: () => ({ found: 'open', opensAt: new Date(), closesAt: new Date() }),
  lockDueRows: async () => [],
  setNextChecks: async () => {},
  postpone: vi.fn(async () => {}),
  startDueDevices: async (deploymentId: string, devices: unknown[]) => {
    state.events.push(`${state.held > 0 ? 'inside a transaction: ' : ''}start ${deploymentId} ${devices.length}`);
    return { started: devices.length, ended: 0, waiting: 0 };
  },
}));

import { endOfWait, NO_WINDOW_REACHED, OPENS_AFTER_THE_WAIT, runPolicyWindowStep } from './policyWindowStarts';

const waits = {
  waitIsOver: false, wasQueued: false, hasWindow: false, opensTooLate: false, cancelRequested: false, decommissioned: false, moved: false,
};
const row = (id: string, deploymentId = 'one') => ({ id, deploymentId, deviceId: `device of ${id}`, attempt: 0, nextCheck: 't', waitUntil: 't', ...waits });

beforeEach(() => {
  state.events = [];
  state.rounds = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('the step', () => {
  it('other work runs between two batches, outside a transaction', async () => {
    state.rounds = [[row('a')], [row('b')], []];
    await runPolicyWindowStep({ limit: 1, between: async () => { state.events.push('between'); } });
    expect(state.events).toEqual([
      'read', 'start one 1', 'between', 'gave way', 'between',
      'read', 'start one 1', 'between', 'gave way', 'between',
      'read',
    ]);
  });

  it('starts at most 100 devices of one deployment in a transaction, and each deployment in its own', async () => {
    state.rounds = [[row('x', 'two'), ...Array.from({ length: 101 }, (_, i) => row(`a${i}`)), row('y', 'two')]];
    expect(await runPolicyWindowStep()).toEqual({ read: 103, started: 103, ended: 0 });
    expect(state.events).toEqual(['read', 'start two 2', 'start one 100', 'start one 1']);
  });
});

describe('a tick with more than its minute can hold', () => {
  it('begins no start and no round after 40 seconds; what is left stays due', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    state.rounds = [[row('a', 'one'), row('b', 'two'), row('c', 'three')], [row('d', 'four')]];
    const between = async () => { now += 20_000; };
    expect(await runPolicyWindowStep({ limit: 3, between })).toEqual({ read: 3, started: 2, ended: 0 });
    expect(state.events).toEqual(['read', 'start one 1', 'start two 1', 'gave way']);
    clock.mockRestore();
  });
});

describe('why a wait ends', () => {
  const over = { ...waits, waitIsOver: true };
  it.each([
    ['it waits on', waits, null],
    ['moved, before every other reason', { ...over, moved: true, decommissioned: true, wasQueued: true }, { status: 'cancelled', message: 'moved' }],
    ['decommissioned', { ...over, decommissioned: true, wasQueued: true }, { status: 'cancelled', message: 'decommissioned' }],
    ['a cancel was asked for', { ...waits, cancelRequested: true }, { status: 'cancelled', message: null }],
    ['queued once, before what the windows say', { ...over, wasQueued: true, opensTooLate: true, hasWindow: true }, { status: 'failed', message: 'not started' }],
    ['no window', over, { status: 'failed', message: NO_WINDOW_REACHED }],
    ['opens later', { ...over, hasWindow: true, opensTooLate: true }, { status: 'failed', message: OPENS_AFTER_THE_WAIT }],
    ['a window that was not used', { ...over, hasWindow: true }, { status: 'failed', message: 'not started' }],
  ])('%s', (_name, given, end) => {
    expect(endOfWait(given)).toEqual(end);
  });
});
