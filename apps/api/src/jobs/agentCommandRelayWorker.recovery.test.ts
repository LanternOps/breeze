import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/instanceIdentity', () => ({ INSTANCE_ID: 'inst-1' }));

const workers: Array<{ name: string; close: ReturnType<typeof vi.fn> }> = [];
vi.mock('bullmq', () => ({
  Worker: vi.fn().mockImplementation(function (this: { name: string; close: unknown }, name: string) {
    this.name = name;
    this.close = vi.fn().mockResolvedValue(undefined);
    workers.push(this as never);
  }),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/workerReadinessRegistry', () => ({
  workerReadinessRegistry: { recordInitializationFailure: vi.fn() },
}));
vi.mock('../services/agentPresence', () => ({ readAgentPresence: vi.fn() }));
vi.mock('../routes/agentWs', () => ({ isAgentConnected: vi.fn(), writeCommandToLocalSocket: vi.fn() }));
vi.mock('../services/agentCommandRelay', () => ({
  agentCommandRelayQueueName: (id: string) => `agent-command-relay-${id}`,
  claimRelaySend: vi.fn(),
  markRelaySendComplete: vi.fn(),
  openRelayCommand: vi.fn(),
  writeRelayAck: vi.fn(),
}));
vi.mock('../services/agentCommandRelayShard', () => ({
  RELAY_SHARD_REFRESH_INTERVAL_MS: 10_000,
  RELAY_SHARD_SWEEP_INTERVAL_MS: 300_000,
  acquireRelayShard: vi.fn(),
  refreshRelayShard: vi.fn(),
  releaseRelayShard: vi.fn(),
  drainRelayQueue: vi.fn(),
  sweepDeadRelayShards: vi.fn(),
}));

import { Worker } from 'bullmq';
import { attachWorkerObservability } from './workerObservability';
import { workerReadinessRegistry } from '../services/workerReadinessRegistry';
import {
  acquireRelayShard,
  drainRelayQueue,
  refreshRelayShard,
  releaseRelayShard,
  sweepDeadRelayShards,
} from '../services/agentCommandRelayShard';
import {
  agentCommandRelayConsuming,
  initializeAgentCommandRelayWorker,
  RELAY_RECOVERY_CHECK_MS,
  RELAY_RECOVERY_MAX_BACKOFF_MS,
  shutdownAgentCommandRelayWorker,
  startAgentCommandRelayRecovery,
  stopAgentCommandRelayRecovery,
} from './agentCommandRelayWorker';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { metricsRegistry } from '../services/metricsRegistry';
import { AGENT_COMMAND_RELAY_CONSUMER_RUNNING_METRIC } from '../services/agentRelayMetrics';

// #14533 round 3: with slots configured, a relay consumer that is not running
// (its start failed, boot skipped it because Redis was down, or its shard was
// lost) is started again with bounded backoff, never on a shard another live
// consumer holds. Without slots nothing changes.

let redisUp = true;
const recoveryOptions = (overrides: Partial<Parameters<typeof startAgentCommandRelayRecovery>[0]> = {}) => ({
  slotsConfigured: true,
  relayRole: true,
  redisAvailable: () => redisUp,
  ...overrides,
});
const running = async (): Promise<number> => {
  const text = await metricsRegistry.getSingleMetricAsString(AGENT_COMMAND_RELAY_CONSUMER_RUNNING_METRIC);
  return Number(/ (\d+)$/m.exec(text)?.[1]);
};
const logged = (spy: ReturnType<typeof vi.spyOn>, text: string) =>
  spy.mock.calls.filter((call: unknown[]) => String(call[0]).includes(text)).length;

let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  workers.length = 0;
  redisUp = true;
  vi.mocked(acquireRelayShard).mockResolvedValue('acquired');
  vi.mocked(refreshRelayShard).mockResolvedValue('refreshed');
  vi.mocked(releaseRelayShard).mockResolvedValue(true);
  vi.mocked(drainRelayQueue).mockResolvedValue({ removed: true, acked: 0 });
  vi.mocked(sweepDeadRelayShards).mockResolvedValue({ suspects: new Set(), reaped: [] });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  await shutdownAgentCommandRelayWorker().catch(() => {});
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startAgentCommandRelayRecovery (#14533)', () => {
  it('a start that failed at boot is retried until the consumer runs, and readiness takes the new worker', async () => {
    vi.mocked(attachWorkerObservability).mockImplementationOnce(() => { throw new Error('attach failed'); });
    await expect(initializeAgentCommandRelayWorker()).rejects.toThrow('attach failed');
    expect(agentCommandRelayConsuming()).toBe(false);

    startAgentCommandRelayRecovery(recoveryOptions());
    await vi.advanceTimersByTimeAsync(0);
    expect(agentCommandRelayConsuming()).toBe(true);
    expect(await running()).toBe(1);
    expect(attachWorkerObservability).toHaveBeenLastCalledWith(workers.at(-1), 'agentCommandRelay', { replaceReadinessAttachment: true });
  });

  it('boot skipped the consumer while Redis was down: nothing starts until Redis is back, then it does without a restart', async () => {
    redisUp = false;
    startAgentCommandRelayRecovery(recoveryOptions());
    await vi.advanceTimersByTimeAsync(5 * RELAY_RECOVERY_CHECK_MS);
    expect(Worker).not.toHaveBeenCalled();
    expect(acquireRelayShard).not.toHaveBeenCalled();
    expect(await running()).toBe(0);

    redisUp = true;
    await vi.advanceTimersByTimeAsync(RELAY_RECOVERY_CHECK_MS);
    expect(agentCommandRelayConsuming()).toBe(true);
    expect(acquireRelayShard).toHaveBeenCalledTimes(1);
    expect(await running()).toBe(1);
  });

  it('a lost shard is claimed again under the ownership rules: never while another consumer holds it', async () => {
    vi.mocked(refreshRelayShard).mockResolvedValueOnce('lost');
    await initializeAgentCommandRelayWorker();
    startAgentCommandRelayRecovery(recoveryOptions());
    const firstToken = vi.mocked(acquireRelayShard).mock.calls[0]![1];

    // Another live consumer holds the key: the claim is refused (SET NX), no consumer starts.
    vi.mocked(acquireRelayShard).mockResolvedValue('held');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(workers[0]!.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RELAY_RECOVERY_CHECK_MS + 15_000);
    const refused = vi.mocked(acquireRelayShard).mock.calls.length - 1;
    expect(refused).toBeGreaterThanOrEqual(2);
    expect(Worker).toHaveBeenCalledTimes(1);
    expect(agentCommandRelayConsuming()).toBe(false);
    expect(await running()).toBe(0);
    // Its key is never released or refreshed by this process meanwhile.
    expect(releaseRelayShard).not.toHaveBeenCalled();
    expect(refreshRelayShard).toHaveBeenCalledTimes(1);

    // The key lapsed: this process takes it with a fresh token and consumes again.
    vi.mocked(acquireRelayShard).mockResolvedValue('acquired');
    await vi.advanceTimersByTimeAsync(RELAY_RECOVERY_MAX_BACKOFF_MS);
    expect(agentCommandRelayConsuming()).toBe(true);
    expect(Worker).toHaveBeenCalledTimes(2);
    const newToken = vi.mocked(acquireRelayShard).mock.calls.at(-1)![1];
    expect(newToken).not.toBe(firstToken);
    // The refresh loop runs again, with the new token.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.mocked(refreshRelayShard).mock.calls.at(-1)).toEqual(['inst-1', newToken]);
  });

  it('claims a lost shard again only after its old consumer has closed and been reported', async () => {
    vi.mocked(refreshRelayShard).mockResolvedValueOnce('lost');
    await initializeAgentCommandRelayWorker();
    let finishClose!: () => void;
    workers[0]!.close.mockImplementationOnce(() => new Promise<void>((resolve) => { finishClose = resolve; }));
    startAgentCommandRelayRecovery(recoveryOptions());

    await vi.advanceTimersByTimeAsync(10_000 + 3 * RELAY_RECOVERY_CHECK_MS);
    expect(acquireRelayShard, 'no claim while the old consumer is still closing').toHaveBeenCalledTimes(1);
    expect(Worker).toHaveBeenCalledTimes(1);

    finishClose();
    await vi.advanceTimersByTimeAsync(RELAY_RECOVERY_CHECK_MS);
    expect(agentCommandRelayConsuming()).toBe(true);
    expect(Worker).toHaveBeenCalledTimes(2);
    // The old consumer's failure was reported before the new worker attached, so it cannot mark it failed.
    expect(vi.mocked(workerReadinessRegistry.recordInitializationFailure).mock.invocationCallOrder.at(-1))
      .toBeLessThan(vi.mocked(attachWorkerObservability).mock.invocationCallOrder.at(-1)!);
  });

  it('backs off between attempts, doubling to a bound', async () => {
    vi.mocked(acquireRelayShard).mockResolvedValue('held');
    startAgentCommandRelayRecovery(recoveryOptions());
    const at: number[] = [];
    vi.mocked(acquireRelayShard).mockImplementation(async () => { at.push(Date.now()); return 'held'; });
    await vi.advanceTimersByTimeAsync(10 * RELAY_RECOVERY_MAX_BACKOFF_MS);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(gaps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(Math.max(...gaps)).toBe(RELAY_RECOVERY_MAX_BACKOFF_MS);
  });

  it('logs once per transition, not once per attempt', async () => {
    vi.mocked(acquireRelayShard).mockResolvedValue('held');
    startAgentCommandRelayRecovery(recoveryOptions());
    await vi.advanceTimersByTimeAsync(5 * RELAY_RECOVERY_MAX_BACKOFF_MS);
    expect(logged(warn, 'relay consumer is not running')).toBe(1);

    vi.mocked(acquireRelayShard).mockResolvedValue('acquired');
    await vi.advanceTimersByTimeAsync(RELAY_RECOVERY_MAX_BACKOFF_MS);
    expect(agentCommandRelayConsuming()).toBe(true);
    expect(logged(log, 'relay consumer is running again')).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * RELAY_RECOVERY_CHECK_MS);
    expect(logged(log, 'relay consumer is running again')).toBe(1);
    expect(logged(warn, 'relay consumer is not running')).toBe(1);
  });

  it('without slots (or on a worker-role process) nothing is retried: exactly as before', async () => {
    for (const overrides of [{ slotsConfigured: false }, { relayRole: false }]) {
      vi.mocked(refreshRelayShard).mockResolvedValueOnce('lost');
      await initializeAgentCommandRelayWorker();
      expect(startAgentCommandRelayRecovery(recoveryOptions(overrides))).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000 + 10 * RELAY_RECOVERY_MAX_BACKOFF_MS);
      expect(agentCommandRelayConsuming()).toBe(false);
      expect(acquireRelayShard).toHaveBeenCalledTimes(1);
      await shutdownAgentCommandRelayWorker();
      vi.mocked(acquireRelayShard).mockClear();
    }
  });

  it('stops at shutdown: no attempt after it', async () => {
    vi.mocked(acquireRelayShard).mockResolvedValue('held');
    startAgentCommandRelayRecovery(recoveryOptions());
    await vi.advanceTimersByTimeAsync(0);
    await shutdownAgentCommandRelayWorker();
    const calls = vi.mocked(acquireRelayShard).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * RELAY_RECOVERY_MAX_BACKOFF_MS);
    expect(vi.mocked(acquireRelayShard).mock.calls.length).toBe(calls);
    expect(await running()).toBe(0);
  });

  /**
   * Round 4: shutdown sets `shutdownInProgress` long before the relay worker is
   * shut down (a later phase). Recovery must not claim the shard or start a
   * consumer in between.
   */
  describe('once shutdown has begun', () => {
    it('a consumer that is down is neither claimed nor started, though recovery was not stopped yet', async () => {
      let shuttingDown = false;
      vi.mocked(acquireRelayShard).mockResolvedValue('held');
      startAgentCommandRelayRecovery(recoveryOptions({ shuttingDown: () => shuttingDown }));
      await vi.advanceTimersByTimeAsync(0);
      const claims = vi.mocked(acquireRelayShard).mock.calls.length;
      expect(claims).toBeGreaterThan(0);

      shuttingDown = true;
      vi.mocked(acquireRelayShard).mockResolvedValue('acquired');
      await vi.advanceTimersByTimeAsync(10 * RELAY_RECOVERY_MAX_BACKOFF_MS);
      expect(vi.mocked(acquireRelayShard).mock.calls.length).toBe(claims);
      expect(Worker).not.toHaveBeenCalled();
      expect(agentCommandRelayConsuming()).toBe(false);
    });

    it('shutdown that begins while the Redis check is in flight: no claim, no consumer', async () => {
      let shuttingDown = false;
      let answerRedis!: (up: boolean) => void;
      startAgentCommandRelayRecovery(recoveryOptions({
        shuttingDown: () => shuttingDown,
        redisAvailable: () => new Promise<boolean>((resolve) => { answerRedis = resolve; }),
      }));
      await vi.advanceTimersByTimeAsync(0);
      shuttingDown = true;
      answerRedis(true);
      await vi.advanceTimersByTimeAsync(10 * RELAY_RECOVERY_MAX_BACKOFF_MS);
      expect(acquireRelayShard).not.toHaveBeenCalled();
      expect(Worker).not.toHaveBeenCalled();
    });

    it('stopAgentCommandRelayRecovery, called as shutdown begins, ends attempts before the relay worker is shut down', async () => {
      vi.mocked(acquireRelayShard).mockResolvedValue('held');
      startAgentCommandRelayRecovery(recoveryOptions());
      await vi.advanceTimersByTimeAsync(0);
      const claims = vi.mocked(acquireRelayShard).mock.calls.length;
      const stopped = stopAgentCommandRelayRecovery();
      vi.mocked(acquireRelayShard).mockResolvedValue('acquired');
      await vi.advanceTimersByTimeAsync(10 * RELAY_RECOVERY_MAX_BACKOFF_MS);
      await stopped;
      expect(vi.mocked(acquireRelayShard).mock.calls.length).toBe(claims);
      expect(Worker).not.toHaveBeenCalled();
    });

    it('index.ts stops recovery in shutdownRuntime beside the other stop calls, and gives the tick the shutdown flag', () => {
      const indexSource = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf-8');
      const start = indexSource.indexOf('async function shutdownRuntime(');
      const shutdown = indexSource.slice(start, indexSource.indexOf('\n}\n', start));
      const stopAt = shutdown.indexOf('stopAgentCommandRelayRecovery()');
      expect(stopAt, 'shutdownRuntime stops relay recovery').toBeGreaterThan(-1);
      // Synchronously after the flag is set, before the first await of the shutdown.
      expect(stopAt).toBeGreaterThan(shutdown.indexOf('shutdownInProgress = true;'));
      expect(stopAt).toBeLessThan(shutdown.indexOf('await '));
      const startCall = indexSource.slice(indexSource.indexOf('startAgentCommandRelayRecovery({'));
      expect(startCall.slice(0, startCall.indexOf('});'))).toContain('shuttingDown: () => shutdownInProgress');
    });
  });
});
