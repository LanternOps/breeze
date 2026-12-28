/**
 * #12951 — the in-process half of the run stop: the signal the run loop polls
 * and the rule that decides when switching an agent off stops its runs. The
 * database half (the compare-and-set, the sweep, the route) is exercised
 * against real Postgres in aiAgentRunStop.integration.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentRunStatus } from '@breeze/shared';

// `readStopTarget` reads through db.select(...).from().where().limit(); each
// test queues the rows that read returns.
const selectRows = vi.hoisted(() => [] as Array<Array<Record<string, unknown>>>);
vi.mock('../../db', () => ({
  db: {
    select: () => {
      const chain = {
        from: () => chain,
        where: () => chain,
        limit: async () => selectRows.shift() ?? [],
      };
      return chain;
    },
  },
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  runAfterDbContextCommit: vi.fn(),
}));
vi.mock('./runService', () => ({ transitionRunStatus: vi.fn() }));
vi.mock('./effectivePolicy', () => ({ resolveEffectiveAgentSystem: vi.fn() }));
vi.mock('../eventBus', () => ({ publishEvent: vi.fn() }));
vi.mock('../auditService', () => ({ createAuditLog: vi.fn() }));

import { agentWasSwitchedOff } from './agentSwitchOff';
import { createRunStopSignal, stopAgentRun } from './runStop';
import { transitionRunStatus } from './runService';
import { publishEvent } from '../eventBus';

const RUN_ID = '00000000-0000-4000-8000-00000000a001';

function reader(statuses: Array<AiAgentRunStatus | null | Error>) {
  return vi.fn(async (): Promise<AiAgentRunStatus | null> => {
    const next = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    if (next instanceof Error) throw next;
    return next;
  });
}

describe('createRunStopSignal', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('stays live while the run row reads `running`', async () => {
    const onStop = vi.fn();
    const signal = createRunStopSignal(RUN_ID, onStop, reader(['running']));
    await expect(signal.check()).resolves.toBe('live');
    expect(signal.stopped).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('stops once the row has left `running` (a person cancelled it), and calls onStop exactly once', async () => {
    const onStop = vi.fn();
    const signal = createRunStopSignal(RUN_ID, onStop, reader(['running', 'cancelled']));
    await expect(signal.check()).resolves.toBe('live');
    await expect(signal.check()).resolves.toBe('stopped');
    await expect(signal.check()).resolves.toBe('stopped');
    expect(signal.stopped).toBe(true);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('treats any status other than `running` as no longer this loop\'s run (e.g. reaped as failed)', async () => {
    const onStop = vi.fn();
    const signal = createRunStopSignal(RUN_ID, onStop, reader(['failed']));
    await expect(signal.check()).resolves.toBe('stopped');
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('treats a vanished run row as stopped', async () => {
    const signal = createRunStopSignal(RUN_ID, vi.fn(), reader([null]));
    await expect(signal.check()).resolves.toBe('stopped');
  });

  it('reports `unknown` on a failed read and does not stop the run', async () => {
    const onStop = vi.fn();
    const signal = createRunStopSignal(RUN_ID, onStop, reader([new Error('connection reset')]));
    await expect(signal.check()).resolves.toBe('unknown');
    expect(signal.stopped).toBe(false);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('shares one read between concurrent checks', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn(async (): Promise<AiAgentRunStatus> => { await gate; return 'running'; });
    const signal = createRunStopSignal(RUN_ID, vi.fn(), read);
    const a = signal.check();
    const b = signal.check();
    release();
    await expect(Promise.all([a, b])).resolves.toEqual(['live', 'live']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a fresh check does its own read instead of joining one that began before the stop committed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let status: AiAgentRunStatus = 'running';
    let calls = 0;
    const read = vi.fn(async (): Promise<AiAgentRunStatus> => {
      calls += 1;
      if (calls === 1) { await gate; return 'running'; }
      return status;
    });
    const signal = createRunStopSignal(RUN_ID, vi.fn(), read);
    const shared = signal.check();
    status = 'cancelled';

    await expect(signal.check({ fresh: true })).resolves.toBe('stopped');
    release();
    await shared;
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('polls on an interval so a stop is noticed while the model is still thinking, and stops polling on dispose', async () => {
    vi.useFakeTimers();
    const onStop = vi.fn();
    const read = reader(['running', 'running', 'cancelled']);
    const signal = createRunStopSignal(RUN_ID, onStop, read);
    signal.startPolling(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(signal.stopped).toBe(true);
    signal.dispose();
    const callsAtDispose = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read.mock.calls.length).toBe(callsAtDispose);
  });
});

describe('agentWasSwitchedOff', () => {
  const live = { enabled: true, mode: 'shadow', disabledAt: null };

  it.each([
    ['switched off (enabled → false)', { ...live, enabled: false }],
    ['archived (disabledAt set)', { ...live, enabled: false, disabledAt: new Date() }],
    ["mode set to 'off'", { ...live, mode: 'off' }],
  ])('is true when %s', (_label, after) => {
    expect(agentWasSwitchedOff(live, after)).toBe(true);
  });

  it.each([
    ['a rename (still live)', live, { ...live }],
    ['a mode change between live modes', live, { ...live, mode: 'act' }],
    ['an edit to an agent that was already off', { ...live, enabled: false }, { ...live, enabled: false }],
    ['switching an agent on', { ...live, enabled: false }, live],
  ])('is false for %s', (_label, before, after) => {
    expect(agentWasSwitchedOff(before, after)).toBe(false);
  });
});

describe('stopAgentRun', () => {
  const ORG = '00000000-0000-4000-8000-00000000b001';
  const AGENT = '00000000-0000-4000-8000-00000000c001';
  const row = (status: AiAgentRunStatus) => [{ status, orgId: ORG, agentId: AGENT, deviceId: null }];

  afterEach(() => {
    selectRows.length = 0;
    vi.mocked(transitionRunStatus).mockReset();
    vi.mocked(publishEvent).mockReset();
  });

  it('re-reads and stops from the new status when a worker takes the queued run mid-stop', async () => {
    selectRows.push(row('queued'), row('running'));
    vi.mocked(transitionRunStatus).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await expect(stopAgentRun(RUN_ID, 'stopped_by_user')).resolves.toEqual({
      kind: 'stopped', from: 'running', orgId: ORG, agentId: AGENT,
    });
    const calls = vi.mocked(transitionRunStatus).mock.calls;
    expect(calls.map((c) => c[1])).toEqual(['queued', 'running']);
    // A running run's loop settles its compute at the measured usage; a queued one has none.
    expect(calls[0]![5]).toEqual({ leaveComputeReservation: false });
    expect(calls[1]![5]).toEqual({ leaveComputeReservation: true });
    expect(vi.mocked(publishEvent)).toHaveBeenCalledTimes(1);
  });

  it('answers not_live, publishing nothing, when the run finished during the stop', async () => {
    selectRows.push(row('running'), row('completed'));
    vi.mocked(transitionRunStatus).mockResolvedValueOnce(false);

    await expect(stopAgentRun(RUN_ID, 'stopped_by_user')).resolves.toEqual({ kind: 'not_live', status: 'completed' });
    expect(vi.mocked(publishEvent)).not.toHaveBeenCalled();
  });
});
