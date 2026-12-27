/**
 * #13592: a process whose recurring jobs vanish from Redis notices each one and
 * registers it again. Real Redis and real BullMQ, because the fault is Redis
 * state that disappears under a live process.
 *
 * A "process" here is a subclass of `Queue` with its own record and detector, so
 * two versions can run side by side in one test.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue, type JobSchedulerTemplateOptions, type RepeatOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { registerScheduler, removeLegacyRepeatables } from '../../jobs/registerScheduler';
import { recordSchedules } from '../../services/jobScheduleRecord';
import { createJobSchedulerLossDetector } from '../../services/jobSchedulerLoss';
import { createReadinessEvaluator } from '../../services/readiness';
import { REDIS_CLIENT_BASE_OPTIONS } from '../../services/redis';
import { claimScheduleRestart, scheduleRestartKey } from '../../services/scheduleRestart';
import { createWorkerReadinessRegistry } from '../../services/workerReadinessRegistry';

const { captureMessage, captureException } = vi.hoisted(() => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureMessage,
  captureException,
}));

const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';
const MINUTE = { every: 60_000 };
const NIGHTLY = { pattern: '17 3 * * *', tz: 'America/Denver' };
const MINUTE_MS = 60_000;

let redis: Redis;
let closers: Array<() => Promise<unknown>>;
let consoleError: ReturnType<typeof vi.spyOn>;
let consoleWarn: ReturnType<typeof vi.spyOn>;
let queueName: string;

const lines = (spy: ReturnType<typeof vi.spyOn>): string[] =>
  spy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).filter((line: string) => line.includes('[jobSchedulerLoss]'));

async function startProcess(options: { leaveToOthersMs?: number; endProcess?: () => void; connection?: Redis } = {}) {
  const connection = options.connection ?? redis;
  const fault = { failing: false };
  class FaultyQueue extends Queue {
    override async upsertJobScheduler(id: string, repeat: Omit<RepeatOptions, 'key'>, job?: { name?: string; data?: unknown; opts?: JobSchedulerTemplateOptions }) {
      if (fault.failing) throw new Error('write refused');
      return super.upsertJobScheduler(id, repeat, job);
    }
  }
  class ProcessQueue extends FaultyQueue {}
  const schedules = recordSchedules(ProcessQueue);
  const registry = createWorkerReadinessRegistry();
  const detector = createJobSchedulerLossDetector({
    redis: connection, registry, schedules, confirmDelayMs: 50,
    leaveToOthersMs: options.leaveToOthersMs, endProcess: options.endProcess,
  });
  await detector.arm();
  const queue = new ProcessQueue(queueName, { connection });
  closers.push(async () => detector.stop(), () => queue.close());
  const readiness = createReadinessEvaluator({
    checkDb: async () => true,
    checkRedis: async () => true,
    workerRegistry: registry,
    workersInitialized: () => true,
    isShuttingDown: () => false,
    requireRedis: true,
    ttlMs: 0,
    probeTimeoutMs: 5_000,
  });
  return {
    queue,
    fault,
    /** What `start()` does without the timer. */
    async started() {
      await schedules.finishStart(connection);
      await detector.check();
    },
    check: () => detector.check(),
    ready: async () => (await readiness.get()).ready,
  };
}

/** Everything Redis holds about the schedules of the test's queue, read without a recording queue. */
async function schedulesInRedis() {
  const reader = new Queue(queueName, { connection: redis, skipMetasUpdate: true });
  const entries = await reader.getJobSchedulers(0, -1, true);
  const delayed = await reader.getJobs(['delayed', 'waiting']);
  await reader.close();
  return {
    definitions: entries
      .map(({ key, name, pattern, tz, every, template }) => ({ key, name, pattern, tz, every, template }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    names: entries.map(({ name }) => name).sort(),
    next: Object.fromEntries(entries.map(({ name, next }) => [name, next])),
    /** Jobs waiting for their time, by schedule. */
    runs: delayed.map((job) => job.name).sort(),
  };
}

/** Drops one entry the way a lost write does, not through BullMQ's own removal. */
async function loseEntry(name: string): Promise<void> {
  const reader = new Queue(queueName, { connection: redis, skipMetasUpdate: true });
  const entry = (await reader.getJobSchedulers()).find((candidate) => candidate.name === name)!;
  await redis.zrem(reader.toKey('repeat'), entry.key);
  await redis.del(reader.toKey(`repeat:${entry.key}`));
  await loseNextRun(name, reader, entry);
  await reader.close();
}

async function loseNextRun(name: string, reader?: Queue, entry?: { key: string; next?: number }): Promise<void> {
  const queue = reader ?? new Queue(queueName, { connection: redis, skipMetasUpdate: true });
  const { key, next } = entry ?? (await queue.getJobSchedulers()).find((candidate) => candidate.name === name)!;
  await redis.zrem(queue.toKey('delayed'), `repeat:${key}:${next}`);
  await redis.del(queue.toKey(`repeat:${key}:${next}`));
  if (!reader) await queue.close();
}

beforeEach(() => {
  closers = [];
  queueName = `jsl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  captureMessage.mockClear();
  captureException.mockClear();
  redis = new Redis(REDIS_URL, { ...REDIS_CLIENT_BASE_OPTIONS, maxRetriesPerRequest: null });
});

afterEach(async () => {
  for (const close of closers) await close();
  await redis.quit();
  consoleError.mockRestore();
  consoleWarn.mockRestore();
});

describe('a schedule that Redis lost', () => {
  it('comes back alone, whichever way it was registered, and the others keep their next run', async () => {
    const { queue, started, check, ready } = await startProcess();
    await queue.add('added', { source: 'boot' }, { repeat: NIGHTLY, removeOnComplete: { count: 10 } });
    await queue.upsertJobScheduler('upserted-id', NIGHTLY, { name: 'upserted', data: { source: 'boot' } });
    await registerScheduler(queue, 'helped-id', MINUTE, { name: 'helped', data: {} });
    await started();
    const before = await schedulesInRedis();
    expect(before.names).toEqual(['added', 'helped', 'upserted']);

    for (const name of ['added', 'upserted']) {
      await loseEntry(name);
      expect((await schedulesInRedis()).names).not.toContain(name);
      await check();
      const after = await schedulesInRedis();
      expect(after.definitions).toEqual(before.definitions);
      expect(after.next).toEqual(before.next);
      expect(lines(consoleWarn).at(-1)).toContain(`registered 1 of 3 again, 0 still missing: ${queueName}:${name}`);
    }
    expect(await ready()).toBe(true);
    expect(lines(consoleError)).toEqual([]);
  });

  it('comes back after each flush, once each, with its next run, and says what else was lost', async () => {
    const { queue, started, check, ready } = await startProcess();
    await queue.add('added', { source: 'boot' }, { repeat: NIGHTLY });
    await queue.upsertJobScheduler('upserted', NIGHTLY, { name: 'upserted', data: {}, opts: { removeOnComplete: true } });
    await started();
    const before = await schedulesInRedis();

    for (let flush = 1; flush <= 2; flush += 1) {
      await redis.flushdb();
      await check();
      await check();
      const after = await schedulesInRedis();
      expect(after.definitions).toEqual(before.definitions);
      expect(after.runs).toEqual(['added', 'upserted']);
      expect(captureMessage).toHaveBeenCalledTimes(flush);
    }
    expect(await ready()).toBe(true);
    expect(lines(consoleWarn)).toHaveLength(2);
    expect(lines(consoleWarn)[0]).toContain('Redis lost its data, with the jobs that were waiting in it; registered 2 of 2 again');
    expect(captureMessage.mock.calls[0]![1]).toMatchObject({ eventCode: 'job_schedulers_restored' });
  });

  it('runs again when only the job for its next run was lost', async () => {
    const { queue, started, check } = await startProcess();
    await queue.add('added', {}, { repeat: NIGHTLY });
    await queue.upsertJobScheduler('upserted', NIGHTLY, { name: 'upserted', data: {} });
    await started();
    for (const name of ['added', 'upserted']) await loseNextRun(name);
    expect((await schedulesInRedis()).names).toEqual(['added', 'upserted']);
    expect((await schedulesInRedis()).runs).toEqual([]);

    await check();
    expect((await schedulesInRedis()).runs).toEqual(['added', 'upserted']);
    expect(lines(consoleWarn)).toHaveLength(1);
  });

  it('does not make up a cron run whose time passed meanwhile', async () => {
    const { queue, started, check } = await startProcess();
    await queue.add('added', {}, { repeat: { pattern: '* * * * *', tz: 'UTC' } });
    await queue.upsertJobScheduler('upserted', { pattern: '* * * * *', tz: 'UTC' }, { name: 'upserted', data: {} });
    await started();
    await redis.flushdb();
    const flushedAt = Date.now();
    await check();

    const { next } = await schedulesInRedis();
    expect(next.added).toBeGreaterThan(flushedAt);
    expect(next.upserted).toBeGreaterThan(flushedAt);
    expect(await queue.getWaitingCount()).toBe(0);
  });

  it('is registered on the next check when its first write failed', async () => {
    const { queue, fault, started, check } = await startProcess();
    fault.failing = true;
    await expect(queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} })).rejects.toThrow('write refused');
    fault.failing = false;
    await started();
    await check();
    expect((await schedulesInRedis()).names).toEqual(['nightly']);
  });

  it('is there once when two processes register it again at the same time', async () => {
    const processes = [await startProcess(), await startProcess()];
    for (const { queue } of processes) {
      await queue.add('added', {}, { repeat: MINUTE });
      await queue.upsertJobScheduler('upserted', MINUTE, { name: 'upserted', data: {} });
    }
    for (const { started } of processes) await started();

    await redis.flushdb();
    await Promise.all(processes.map(({ check }) => check()));
    const { names, runs } = await schedulesInRedis();
    expect(names).toEqual(['added', 'upserted']);
    expect(runs).toEqual(['added', 'upserted']);
  });
});

describe('a schedule that is meant to be gone', () => {
  it('stays gone when this process or another one removed it, after a flush too', async () => {
    const api = await startProcess();
    const worker = await startProcess();
    await api.started();
    await worker.started();
    await api.queue.upsertJobScheduler('poll-1', MINUTE, { name: 'poll-1', data: {} });
    await api.queue.upsertJobScheduler('poll-2', MINUTE, { name: 'poll-2', data: {} });
    await api.queue.removeJobScheduler('poll-1');
    await worker.queue.removeJobScheduler('poll-2');

    await api.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await redis.flushdb();
    await api.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    expect(lines(consoleWarn).filter((line) => !line.includes('registered 0'))).toEqual([]);
  });

  it.each([
    ['another time', 'sweep'],
    ['another name', 'sweep-v2'],
  ])('is not brought back by the previous version when the new one gave it %s', async (_what, name) => {
    const previous = await startProcess();
    await previous.queue.add('sweep', {}, { repeat: NIGHTLY });
    await previous.started();

    const next = await startProcess();
    for (const job of await next.queue.getRepeatableJobs()) await next.queue.removeRepeatableByKey(job.key);
    // The new version is still starting: the schedule is gone and nothing replaced it yet.
    await previous.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await next.queue.add(name, {}, { repeat: { pattern: '45 4 * * *', tz: 'UTC' } });
    await next.started();
    await previous.check();
    await next.check();
    expect((await schedulesInRedis()).definitions).toMatchObject([{ name, pattern: '45 4 * * *' }]);
    expect(lines(consoleWarn)).toEqual([]);

    await redis.flushdb();
    await previous.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await next.check();
    await previous.check();
    expect((await schedulesInRedis()).definitions).toMatchObject([{ name, pattern: '45 4 * * *' }]);
    expect(await previous.ready()).toBe(true);
  });

  it('keeps the time of the process that registered the same id last', async () => {
    const previous = await startProcess();
    await previous.queue.upsertJobScheduler('sweep', NIGHTLY, { name: 'sweep', data: {} });
    await previous.started();
    const next = await startProcess();
    await next.queue.upsertJobScheduler('sweep', { pattern: '45 4 * * *' }, { name: 'sweep', data: {} });
    await next.started();
    await previous.check();

    await redis.flushdb();
    await previous.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await next.check();
    await previous.check();
    expect((await schedulesInRedis()).definitions).toMatchObject([{ name: 'sweep', pattern: '45 4 * * *' }]);
  });

  it('comes back when it was removed once but registered again since, as after a rollback', async () => {
    const newer = await startProcess();
    await newer.started();
    await newer.queue.removeJobScheduler('sweep');
    const rolledBack = await startProcess();
    await rolledBack.queue.upsertJobScheduler('sweep', NIGHTLY, { name: 'sweep', data: {} });
    await rolledBack.started();
    await loseEntry('sweep');
    await rolledBack.check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
  });

  it('comes back when the process that was replacing it never finished its start', async () => {
    const running = await startProcess({ leaveToOthersMs: 300 });
    await running.queue.add('sweep', {}, { repeat: NIGHTLY });
    await running.started();
    const crashing = await startProcess();
    for (const job of await crashing.queue.getRepeatableJobs()) await crashing.queue.removeRepeatableByKey(job.key);

    await running.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await running.check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
  });

  it('is left alone while a process that starts replaces it', async () => {
    const running = await startProcess();
    await running.queue.add('sweep', {}, { repeat: NIGHTLY });
    await running.started();
    const starting = await startProcess();
    for (const job of await starting.queue.getRepeatableJobs()) await starting.queue.removeRepeatableByKey(job.key);
    const check = running.check();
    await starting.queue.add('sweep', {}, { repeat: NIGHTLY });
    await starting.started();
    await check;
    await running.check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
    expect(lines(consoleWarn)).toEqual([]);
  });

  it('is not expected of a queue whose worker was shut down', async () => {
    const { queue, started, check, ready } = await startProcess();
    await queue.add('sweep', {}, { repeat: NIGHTLY });
    await started();
    await queue.close();
    await redis.flushdb();
    await check();
    expect((await schedulesInRedis()).names).toEqual([]);
    expect(await ready()).toBe(true);
  });
});

describe('a schedule that cannot be registered again', () => {
  const register = async (process: Awaited<ReturnType<typeof startProcess>>): Promise<void> => {
    await process.queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    await process.started();
    process.fault.failing = true;
    await redis.flushdb();
  };

  it('fails readiness after three attempts, says so once, and is ready when it is back', async () => {
    const process = await startProcess();
    await register(process);
    await process.check();
    await process.check();
    expect(await process.ready()).toBe(true);
    await process.check();
    expect(await process.ready()).toBe(false);
    await process.check();
    await process.check();
    expect(lines(consoleError)).toHaveLength(1);
    expect(lines(consoleError)[0]).toContain(`${queueName}:nightly (write refused)`);
    expect(captureException).toHaveBeenCalledTimes(1);

    process.fault.failing = false;
    await process.check();
    expect(await process.ready()).toBe(true);
    expect((await schedulesInRedis()).names).toEqual(['nightly']);
    expect(lines(consoleWarn).at(-1)).toContain('ready');
  });

  it('counts attempts in a row only', async () => {
    const process = await startProcess();
    await register(process);
    for (let round = 0; round < 3; round += 1) {
      await process.check();
      await process.check();
      process.fault.failing = false;
      await process.check();
      process.fault.failing = true;
      await redis.flushdb();
    }
    expect(await process.ready()).toBe(true);
    expect(lines(consoleError)).toEqual([]);
  });

  it('ends a process that may end itself, once, after ten attempts', async () => {
    const endProcess = vi.fn();
    const process = await startProcess({ endProcess });
    await register(process);
    for (let attempt = 1; attempt < 10; attempt += 1) await process.check();
    expect(endProcess).not.toHaveBeenCalled();
    await process.check();
    await process.check();
    expect(endProcess).toHaveBeenCalledTimes(1);
  });

  it('never ends a process that did not allow it, nor one that used up its restarts', async () => {
    const endProcess = vi.fn();
    const server = await startProcess();
    await register(server);
    for (let attempt = 0; attempt < 12; attempt += 1) await server.check();
    expect(await server.ready()).toBe(false);

    const worker = await startProcess({ endProcess });
    await register(worker);
    const { hostname } = await import('node:os');
    await redis.hset(scheduleRestartKey(hostname()), { count: 3, lastAt: Date.now() - 23 * 60 * MINUTE_MS });
    for (let attempt = 0; attempt < 12; attempt += 1) await worker.check();
    expect(endProcess).not.toHaveBeenCalled();
    expect(await worker.ready()).toBe(false);
  });

  it('does not count checks while Redis is away', async () => {
    const connection = new Redis(REDIS_URL, { ...REDIS_CLIENT_BASE_OPTIONS, maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null });
    await new Promise((resolve) => connection.once('ready', resolve));
    const endProcess = vi.fn();
    const process = await startProcess({ connection, endProcess });
    await process.queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    await process.started();
    connection.disconnect();
    for (let attempt = 0; attempt < 12; attempt += 1) await process.check();
    expect(endProcess).not.toHaveBeenCalled();
    expect(await process.ready()).toBe(true);
    expect(lines(consoleError).every((line) => line.includes('Check failed'))).toBe(true);
  });
});

it('a process without schedules stays ready after a flush, and logs it once', async () => {
  const { started, check, ready } = await startProcess();
  await started();
  await redis.flushdb();
  await check();
  await check();
  expect(await ready()).toBe(true);
  expect(lines(consoleWarn)).toHaveLength(1);
  expect(captureMessage).not.toHaveBeenCalled();
});

describe('claimScheduleRestart', () => {
  const START = 1_800_000_000_000;
  const claim = async (now: number, host = 'worker-a'): Promise<boolean> => {
    const allowed = await claimScheduleRestart(redis, now, host);
    // The turn ends by itself after ten minutes of real time.
    await redis.del('breeze:job-schedulers:restart-turn');
    return allowed;
  };

  it('allows three restarts a day per host, each after a longer wait', async () => {
    expect(await claim(START)).toBe(true);
    expect(await claim(START + 29 * MINUTE_MS)).toBe(false);
    expect(await claim(START + 30 * MINUTE_MS)).toBe(true);
    expect(await claim(START + 149 * MINUTE_MS)).toBe(false);
    expect(await claim(START + 150 * MINUTE_MS)).toBe(true);
    expect(await claim(START + 20 * 60 * MINUTE_MS)).toBe(false);
    expect(await redis.ttl(scheduleRestartKey('worker-a'))).toBeGreaterThan(23 * 60 * 60);
    expect(await claim(START, 'worker-b')).toBe(true);
  });

  it('lets one process at a time end itself', async () => {
    expect(await claimScheduleRestart(redis, START, 'worker-a')).toBe(true);
    expect(await claimScheduleRestart(redis, START, 'worker-b')).toBe(false);
    expect(await redis.exists(scheduleRestartKey('worker-b'))).toBe(0);
  });

  it('refuses when Redis does not take the count', async () => {
    const readOnly = {
      hmget: async () => [null, null],
      set: async () => { throw new Error('OOM command not allowed'); },
    } as unknown as Redis;
    expect(await claimScheduleRestart(readOnly, START, 'worker-a')).toBe(false);
  });
});

it('removeLegacyRepeatables removes a queue.add repeatable and keeps a scheduler with the same job name', async () => {
  const { queue } = await startProcess();
  await queue.add('scan', {}, { repeat: MINUTE });
  await registerScheduler(queue, 'scan', MINUTE, { name: 'scan', data: {} });

  expect(await removeLegacyRepeatables(queue, ['scan'])).toBe(1);
  expect((await queue.getJobSchedulers()).map(({ key }) => key)).toEqual(['scan']);
  expect(await removeLegacyRepeatables(queue, ['scan'])).toBe(0);
});
