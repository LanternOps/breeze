import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sweep = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../routes/agentWsReconcile', () => ({ sweepReconcileConnections: sweep }));
const role = vi.hoisted(() => ({ value: 'api' }));
vi.mock('../config/env', () => ({ breezeRole: () => role.value }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

import { captureException } from '../services/sentry';
import {
  COMMAND_RECONCILE_SWEEP_INTERVAL_MS, runCommandReconcileSweep, startCommandReconcileSweep, stopCommandReconcileSweep,
} from './commandReconcileSweep';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('COMMAND_RECONCILE', 'on');
  role.value = 'api';
  sweep.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  stopCommandReconcileSweep();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('commandReconcileSweep (#14621)', () => {
  it('runs once a minute until it is stopped', async () => {
    startCommandReconcileSweep();
    startCommandReconcileSweep();
    await vi.advanceTimersByTimeAsync(2 * COMMAND_RECONCILE_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
    stopCommandReconcileSweep();
    await vi.advanceTimersByTimeAsync(2 * COMMAND_RECONCILE_SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('does nothing with the switch off', async () => {
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    await runCommandReconcileSweep();
    expect(sweep).not.toHaveBeenCalled();
  });

  it('is never started on the worker role, which holds no sockets', async () => {
    role.value = 'worker';
    startCommandReconcileSweep();
    await vi.advanceTimersByTimeAsync(COMMAND_RECONCILE_SWEEP_INTERVAL_MS);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('a pass that is still running is not joined by another, and one that fails is reported and does not stop the next', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail!: (err: Error) => void;
    sweep.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const first = runCommandReconcileSweep();
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
    await runCommandReconcileSweep();
    expect(sweep).toHaveBeenCalledTimes(1);
    fail(new Error('injected'));
    await first;
    expect(captureException).toHaveBeenCalledTimes(1);
    await runCommandReconcileSweep();
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});
