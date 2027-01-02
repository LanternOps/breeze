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
import { Queue, Worker, type JobSchedulerTemplateOptions, type RepeatOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { metricsRegistry } from '../../services/metricsRegistry';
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

const missingGauge = async (): Promise<number | undefined> =>
  (await metricsRegistry.getSingleMetric('breeze_job_schedules_missing')!.get()).values[0]?.value;

async function startProcess(options: { leaveToOthersMs?: number; confirmDelayMs?: number; endProcess?: () => void; connection?: Redis } = {}) {
  const connection = options.connection ?? redis;
  const fault = { failing: false };
  class FaultyQueue extends Queue {
    override async upsertJobScheduler(id: string, repeat: Omit<RepeatOptions, 'key'>, job?: { name?: string; data?: unknown; opts?: JobSchedulerTemplateOptions }) {
      if (fault.failing) throw new Error('write refused');
      return super.upsertJobScheduler(id, repeat, job);
    }

    override async add(...args: Parameters<Queue['add']>) {
      if (fault.failing) throw new Error('write refused');
      return super.add(...args);
    }
  }
  class ProcessQueue extends FaultyQueue {}
  const schedules = recordSchedules(ProcessQueue);
  const registry = createWorkerReadinessRegistry();
  const detector = createJobSchedulerLossDetector({
    redis: connection, registry, schedules, confirmDelayMs: options.confirmDelayMs ?? 50,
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
    /** Ends the start, with the first check that comes 30 s later in a real process. */
    async started(initFailed = false) {
      detector.start(initFailed);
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
async function loseEntry(name: string, options: { keepNextRun?: boolean } = {}): Promise<void> {
  const reader = new Queue(queueName, { connection: redis, skipMetasUpdate: true });
  const entry = (await reader.getJobSchedulers()).find((candidate) => candidate.name === name)!;
  await redis.zrem(reader.toKey('repeat'), entry.key);
  await redis.del(reader.toKey(`repeat:${entry.key}`));
  if (!options.keepNextRun) await loseNextRun(name, reader, entry);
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

  it('runs again when its next run is one that has already finished', async () => {
    const { queue, started, check } = await startProcess();
    await queue.upsertJobScheduler('upserted', MINUTE, { name: 'upserted', data: {} });
    await started();
    const [job] = await queue.getJobs(['waiting', 'delayed']);
    await redis.lrem(queue.toKey('wait'), 1, job!.id!);
    await redis.hset(queue.toKey(job!.id!), 'finishedOn', Date.now());
    await check();
    expect((await schedulesInRedis()).runs).toEqual(['upserted']);
    expect(lines(consoleWarn)).toHaveLength(1);
  });

  it('is found when Redis refuses the write that only serves the log', async () => {
    const connection = redis.duplicate({ commandTimeout: undefined });
    const process = await startProcess({ connection });
    await process.queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    await process.started();
    vi.spyOn(connection, 'expire').mockRejectedValue(new Error('READONLY You can\'t write against a read only replica.'));
    await loseEntry('nightly');
    await process.check();
    expect((await schedulesInRedis()).names).toEqual(['nightly']);
    closers.push(() => connection.quit());
  });

  it('is not missed in an entry from before BullMQ 5, whose key and job ids look different', async () => {
    const endProcess = vi.fn();
    const { queue, started, check, ready } = await startProcess({ endProcess });
    const oldKey = `sweep:::${NIGHTLY.tz}:${NIGHTLY.pattern}`;
    await redis.zadd(queue.toKey('repeat'), Date.now() + 3 * MINUTE_MS, oldKey);
    await queue.add('sweep', {}, { repeat: NIGHTLY });
    expect(await redis.zrange(queue.toKey('repeat'), 0, -1)).toEqual([oldKey]);
    await started();
    for (let attempt = 0; attempt < 12; attempt += 1) await check();
    expect(await ready()).toBe(true);
    expect(lines(consoleWarn)).toEqual([]);
    expect(endProcess).not.toHaveBeenCalled();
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

describe('a schedule whose entry alone was lost', () => {
  it.each([
    ['cron', { pattern: '17 3 * * *', tz: 'America/Denver' }],
    ['interval', { every: 60 * MINUTE_MS }],
  ])('comes back at once as a %s, with the same next run and only that one', async (_kind, repeat) => {
    const endProcess = vi.fn();
    const { queue, started, check, ready } = await startProcess({ endProcess });
    await queue.upsertJobScheduler('upserted', repeat, { name: 'upserted-job', data: { source: 'boot' }, opts: { removeOnComplete: true } });
    await queue.add('added', { source: 'boot' }, { repeat });
    // An interval runs once right after it was registered. Take that run, so that the next one waits for its time.
    const worker = new Worker(queueName, async () => undefined, { connection: redis });
    closers.push(() => worker.close());
    await vi.waitFor(async () => expect((await schedulesInRedis()).runs).toEqual(['added', 'upserted-job']));
    await vi.waitFor(async () => expect(await queue.getDelayedCount()).toBe(2));
    await started();
    const before = await schedulesInRedis();

    for (const name of ['upserted-job', 'added']) await loseEntry(name, { keepNextRun: true });
    expect((await schedulesInRedis()).names).toEqual([]);
    await check();
    const after = await schedulesInRedis();
    expect(after.definitions).toEqual(before.definitions);
    expect(after.next).toEqual(before.next);
    expect(after.runs).toEqual(['added', 'upserted-job']);
    expect(lines(consoleWarn)).toHaveLength(1);
    expect(await ready()).toBe(true);
  });

  it('comes back after its next run is over when that one is already running, and nobody is told that it fails', async () => {
    const endProcess = vi.fn();
    const { queue, started, check, ready } = await startProcess({ endProcess });
    await queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {}, opts: { removeOnComplete: true } });
    await started();
    await loseEntry('nightly', { keepNextRun: true });
    let finish = (): void => undefined;
    const running = new Promise<void>((resolve) => { finish = resolve; });
    const worker = new Worker(queueName, () => running, { connection: redis });
    closers.push(() => worker.close());
    const [job] = await queue.getJobs(['delayed']);
    await job!.promote();
    await vi.waitFor(async () => expect(await queue.getActiveCount()).toBe(1));

    for (let attempt = 0; attempt < 12; attempt += 1) await check();
    expect(await queue.getActiveCount()).toBe(1);
    expect(await ready()).toBe(true);
    expect(endProcess).not.toHaveBeenCalled();
    expect(lines(consoleError)).toEqual([]);

    finish();
    await vi.waitFor(async () => expect(await queue.getActiveCount()).toBe(0));
    await check();
    expect((await schedulesInRedis()).names).toEqual(['nightly']);
    expect((await schedulesInRedis()).runs).toEqual(['nightly']);
  });

  it.each(['is already running', 'is due in a moment'])('does not start a second run of an interval whose next run %s', async (state) => {
    const endProcess = vi.fn();
    const { queue, started, check, ready } = await startProcess({ endProcess });
    const interval = state === 'is already running' ? 60 * MINUTE_MS : 4_000;
    await queue.upsertJobScheduler('sweep', { every: interval }, { name: 'sweep', data: {}, opts: { removeOnComplete: true } });
    let finish = (): void => undefined;
    const running = new Promise<void>((resolve) => { finish = resolve; });
    const runs: string[] = [];
    const worker = new Worker(queueName, async (job) => {
      runs.push(job.id!);
      if (runs.length > 1 || interval > MINUTE_MS) await running;
    }, { connection: redis, concurrency: 5, autorun: false });
    closers.push(() => worker.close(), async () => finish());
    if (state === 'is already running') {
      // The entry is lost before the run starts, so that the run does not add a next one.
      await started();
      await loseEntry('sweep', { keepNextRun: true });
      void worker.run();
    } else {
      void worker.run();
      await vi.waitFor(async () => expect((await queue.getJobs(['delayed'])).map(({ name }) => name)).toEqual(['sweep']));
      await started();
      await loseEntry('sweep', { keepNextRun: true });
    }
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    for (let attempt = 0; attempt < 12; attempt += 1) await check();
    // The run that was due takes place. Nothing else does, before it or beside it.
    const expected = state === 'is already running' ? 1 : 2;
    await vi.waitFor(() => expect(runs).toHaveLength(expected), 10_000);
    for (let attempt = 0; attempt < 12; attempt += 1) await check();
    expect(runs).toHaveLength(expected);
    expect((await queue.getJobs(['delayed', 'waiting'])).map(({ name }) => name)).toEqual([]);
    expect(await ready()).toBe(true);
    expect(endProcess).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(async () => expect(await queue.getActiveCount()).toBe(0));
    await check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
  }, 30_000);

  it('comes back when a process finds only the next run at its start', async () => {
    const before = await startProcess();
    await before.queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    const { definitions } = await schedulesInRedis();
    await before.queue.close();
    await loseEntry('nightly', { keepNextRun: true });

    const { queue, started, check, ready } = await startProcess();
    await expect(queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} })).rejects.toThrow('already exists');
    await started(true);
    await check();
    expect((await schedulesInRedis()).definitions).toEqual(definitions);
    expect((await schedulesInRedis()).runs).toEqual(['nightly']);
    expect(await ready()).toBe(true);
  });

  it.each([
    ['far away', { every: 60 * MINUTE_MS }],
    ['near', { every: 20_000 }],
  ])('comes back when its next run (%s) is in no list any more, although its data is left', async (_when, repeat) => {
    const { queue, started, check } = await startProcess();
    await queue.upsertJobScheduler('sweep', repeat, { name: 'sweep', data: {}, opts: { removeOnComplete: true } });
    const worker = new Worker(queueName, async () => undefined, { connection: redis });
    await vi.waitFor(async () => expect(await queue.getDelayedCount()).toBe(1));
    await worker.close();
    await started();
    for (const lost of ['the next run only', 'its entry too']) {
      if (lost === 'its entry too') await loseEntry('sweep', { keepNextRun: true });
      await redis.del(queue.toKey('delayed'), queue.toKey('wait'));
      await check();
      expect((await schedulesInRedis()).names).toEqual(['sweep']);
      expect((await schedulesInRedis()).runs).toEqual(['sweep']);
    }
  });

  it.each(['a registration that is still to come', 'a lost description'])('keeps a run that already waits for a worker, with %s', async (what) => {
    const { queue, fault, started, check, ready } = await startProcess();
    await queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: { source: 'boot' }, opts: { removeOnComplete: true } });
    await started();
    const [job] = await queue.getJobs(['delayed']);
    if (what === 'a lost description') await redis.del(queue.toKey('repeat:nightly'));
    else {
      await loseEntry('nightly', { keepNextRun: true });
      fault.failing = true;
      await check();
      fault.failing = false;
    }
    await job!.promote();
    for (let attempt = 0; attempt < 12; attempt += 1) await check();
    expect(await queue.getJobState(job!.id!)).toBe('waiting');
    expect(await ready()).toBe(true);

    const runs: string[] = [];
    const worker = new Worker(queueName, async (run) => void runs.push(run.id!), { connection: redis });
    closers.push(() => worker.close());
    await vi.waitFor(async () => expect(await queue.getDelayedCount()).toBe(1));
    await check();
    expect(runs).toEqual([job!.id]);
    expect(await schedulesInRedis()).toMatchObject({ names: ['nightly'], runs: ['nightly'] });
    expect(await missingGauge()).toBe(0);
  });

  it('gets its real next run back while an earlier run waits for a retry', async () => {
    const { queue, started, check } = await startProcess();
    await queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    // Last night's run failed and waits an hour for its second attempt.
    const [next] = await queue.getJobs(['delayed']);
    const earlier = `repeat:nightly:${Date.now() - MINUTE_MS}`;
    await redis.copy(queue.toKey(next!.id!), queue.toKey(earlier));
    await redis.zadd(queue.toKey('delayed'), (Date.now() + 60 * MINUTE_MS) * 0x1000, earlier);
    await started();
    const before = await schedulesInRedis();
    await loseEntry('nightly', { keepNextRun: true });
    await check();
    const after = await schedulesInRedis();
    expect(after.next).toEqual(before.next);
    expect(after.runs).toEqual(['nightly', 'nightly']);
  });

  it('is registered on a later attempt when only its entry could be put back', async () => {
    const process = await startProcess();
    await process.queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {}, opts: { removeOnComplete: true } });
    await process.started();
    const before = await schedulesInRedis();
    await loseEntry('nightly', { keepNextRun: true });
    process.fault.failing = true;
    for (let attempt = 0; attempt < 3; attempt += 1) await process.check();
    expect(await missingGauge()).toBe(1);
    expect(await process.ready()).toBe(false);

    process.fault.failing = false;
    await process.check();
    expect(await schedulesInRedis()).toEqual(before);
    expect(await missingGauge()).toBe(0);
    expect(await process.ready()).toBe(true);
    expect(lines(consoleWarn)).toContainEqual(expect.stringContaining('registered 1 of 1 again'));
  });

  it('is not called registered when only its entry could be put back, and its next run still takes place', async () => {
    const { queue, fault, started, check } = await startProcess();
    await queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: { source: 'boot' } });
    await started();
    const before = await schedulesInRedis();
    await loseEntry('nightly', { keepNextRun: true });
    fault.failing = true;
    await check();
    expect(lines(consoleWarn)).toEqual([]);
    const after = await schedulesInRedis();
    expect(after.next).toEqual(before.next);
    expect(after.runs).toEqual(['nightly']);
    // It goes on from there: the run brings its data and adds the next one.
    const worker = new Worker(queueName, async (job) => job.data, { connection: redis });
    closers.push(() => worker.close());
    const [job] = await queue.getJobs(['delayed']);
    await job!.promote();
    await vi.waitFor(async () => expect((await schedulesInRedis()).next.nightly).toBeGreaterThan(before.next.nightly!));
    expect(await queue.getJobs(['delayed'])).toMatchObject([{ name: 'nightly', data: { source: 'boot' } }]);
  });

  it('is not put back by a process whose own version of it BullMQ rejects', async () => {
    const previous = await startProcess();
    await previous.queue.upsertJobScheduler('sweep', NIGHTLY, { name: 'sweep', data: {} });
    await previous.started();
    const next = await startProcess();
    await expect(next.queue.upsertJobScheduler('sweep', { pattern: '0 0 30 2 *' }, { name: 'sweep', data: {} })).rejects.toThrow();
    await loseEntry('sweep', { keepNextRun: true });
    await next.started(true);
    await next.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await previous.check();
    expect((await schedulesInRedis()).definitions).toMatchObject([{ name: 'sweep', pattern: NIGHTLY.pattern }]);
  });

  it('comes back when it still has an entry but lost its description', async () => {
    const { queue, started, check } = await startProcess();
    await queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    await started();
    const before = await schedulesInRedis();
    await redis.del(queue.toKey('repeat:nightly'));
    await check();
    expect(await schedulesInRedis()).toEqual(before);
  });
});

describe('a schedule that never worked', () => {
  // No year has this date, so BullMQ rejects it. `cronFromEnv` replaces an
  // operator schedule like this one before it gets here.
  const NO_SUCH_DATE = { pattern: '0 0 31 4,6 *' };
  // It ends months before its first run, so BullMQ takes it and finds no run.
  const DAY_MS = 24 * 60 * 60 * 1000;
  const firstRun = new Date(Date.now() + 180 * DAY_MS);
  const NEVER_RUNS = {
    pattern: `0 0 ${firstRun.getUTCDate()} ${firstRun.getUTCMonth() + 1} *`,
    endDate: new Date(Date.now() + DAY_MS),
  };

  it('fails its worker as before when BullMQ rejects it, and neither readiness nor the process', async () => {
    const endProcess = vi.fn();
    const { queue, started, check, ready } = await startProcess({ endProcess });
    await expect(queue.add('added', {}, { repeat: NO_SUCH_DATE })).rejects.toThrow();
    await expect(queue.upsertJobScheduler('upserted', NO_SUCH_DATE, { name: 'upserted', data: {} })).rejects.toThrow();
    await started(true);
    for (let attempt = 0; attempt < 14; attempt += 1) await check();
    expect(await ready()).toBe(true);
    expect(endProcess).not.toHaveBeenCalled();
    // Said once, because nothing else says it when the worker caught the error.
    expect(lines(consoleError)).toEqual([expect.stringContaining(`2 recurring job(s) could not be registered since this process started: ${queueName}:added, ${queueName}:upserted`)]);
  });

  it('is not expected when BullMQ takes it but finds no run for it', async () => {
    const endProcess = vi.fn();
    const { queue, started, check, ready } = await startProcess({ endProcess });
    await queue.add('added', {}, { repeat: NEVER_RUNS });
    await queue.upsertJobScheduler('upserted', NEVER_RUNS, { name: 'upserted', data: {} });
    await started();
    for (let attempt = 0; attempt < 14; attempt += 1) await check();
    expect(await ready()).toBe(true);
    expect(endProcess).not.toHaveBeenCalled();
    expect(await missingGauge()).toBe(0);
    expect(lines(consoleError)).toEqual([]);
  });

  it.each(['added', 'upserted'])('comes back a second time when it was only registered on a later attempt (%s)', async (form) => {
    const first = await startProcess();
    const register = (queue: Queue) => (form === 'added'
      ? queue.add('sweep', {}, { repeat: NIGHTLY })
      : queue.upsertJobScheduler('sweep', NIGHTLY, { name: 'sweep', data: {} }));
    await register(first.queue);
    await first.started();

    // The usual start: remove what is there, then add it. This time the add fails.
    const second = await startProcess();
    for (const job of await second.queue.getRepeatableJobs()) await second.queue.removeRepeatableByKey(job.key);
    second.fault.failing = true;
    await expect(register(second.queue)).rejects.toThrow('write refused');
    second.fault.failing = false;
    await second.started(true);
    expect((await schedulesInRedis()).names).toEqual(['sweep']);

    for (const process of [second, first]) {
      await process.check();
      await loseEntry('sweep');
      await process.check();
      expect((await schedulesInRedis()).names).toEqual(['sweep']);
    }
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

  it('comes back after ten minutes when the process that gave it another time is gone', async () => {
    const previous = await startProcess({ leaveToOthersMs: 300 });
    await previous.queue.upsertJobScheduler('sweep', NIGHTLY, { name: 'sweep', data: {} });
    await previous.started();
    const next = await startProcess();
    await next.queue.upsertJobScheduler('sweep', { pattern: '45 4 * * *' }, { name: 'sweep', data: {} });
    await previous.check();
    await redis.flushdb();
    await previous.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    expect(await missingGauge()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await previous.check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
    expect(await missingGauge()).toBe(0);
  });

  it('stays gone when a process that starts removes it while others are being registered again', async () => {
    const running = await startProcess();
    await running.queue.add('first', {}, { repeat: MINUTE });
    await running.queue.add('sweep', {}, { repeat: NIGHTLY });
    await running.started();
    const { key } = (await running.queue.getRepeatableJobs()).find(({ name }) => name === 'sweep')!;
    const starting = await startProcess();
    await redis.flushdb();
    // The mark lands between the decision about both and the turn of the second.
    const mget = redis.mget.bind(redis) as (...args: unknown[]) => Promise<Array<string | null>>;
    let reads = 0;
    const spy = vi.spyOn(redis, 'mget').mockImplementation((async (...args: unknown[]) => {
      reads += 1;
      if (reads === 3) await starting.queue.removeRepeatableByKey(key);
      return mget(...args);
    }) as never);
    await running.check();
    spy.mockRestore();
    await starting.started();
    await running.check();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect((await schedulesInRedis()).names).toEqual(['first']);
  });

  it('comes back when another process registered it while the one that removed it was still starting', async () => {
    const without = await startProcess();
    const withIt = await startProcess();
    await without.queue.removeJobScheduler('sweep');
    await withIt.queue.upsertJobScheduler('sweep', NIGHTLY, { name: 'sweep', data: {} });
    await without.started();
    await withIt.started();
    await loseEntry('sweep');
    await withIt.check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
  });

  it('comes back when the worker that was replacing it failed to start', async () => {
    const running = await startProcess({ leaveToOthersMs: 300 });
    await running.queue.add('sweep', {}, { repeat: NIGHTLY });
    await running.started();
    const failing = await startProcess();
    for (const job of await failing.queue.getRepeatableJobs()) await failing.queue.removeRepeatableByKey(job.key);
    await failing.started(true);

    await running.check();
    expect((await schedulesInRedis()).names).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await running.check();
    expect((await schedulesInRedis()).names).toEqual(['sweep']);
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
    const running = await startProcess({ confirmDelayMs: 1_000 });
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
    expect(await missingGauge()).toBe(1);

    process.fault.failing = false;
    await process.check();
    expect(await process.ready()).toBe(true);
    expect((await schedulesInRedis()).names).toEqual(['nightly']);
    expect(lines(consoleWarn).at(-1)).toContain('ready');
    expect(await missingGauge()).toBe(0);
  });

  it('names one that starts to fail while another one already does', async () => {
    const process = await startProcess();
    await process.queue.upsertJobScheduler('hourly', NIGHTLY, { name: 'hourly', data: {} });
    await process.queue.upsertJobScheduler('nightly', NIGHTLY, { name: 'nightly', data: {} });
    await process.started();
    process.fault.failing = true;
    await loseEntry('nightly');
    for (let attempt = 0; attempt < 3; attempt += 1) await process.check();
    await loseEntry('hourly');
    for (let attempt = 0; attempt < 4; attempt += 1) await process.check();
    expect(lines(consoleError)).toHaveLength(2);
    expect(lines(consoleError)[1]).toContain(`1 recurring job(s) do not run and could not be registered again: ${queueName}:hourly`);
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
    for (let attempt = 0; attempt < 14; attempt += 1) await worker.check();
    expect(endProcess).not.toHaveBeenCalled();
    expect(await worker.ready()).toBe(false);
    expect(lines(consoleWarn).filter((line) => line.includes('does not end itself'))).toEqual([
      expect.stringContaining('it already did three times in a day'),
    ]);
  });

  it('does not count an attempt during which Redis went away, and reports the outage once', async () => {
    const connection = redis.duplicate({ commandTimeout: undefined });
    closers.push(() => connection.quit());
    const endProcess = vi.fn();
    const process = await startProcess({ connection, endProcess });
    await register(process);
    // The schedule is missing and the write fails, and then the read that would confirm it fails too.
    const pipeline = connection.pipeline.bind(connection);
    let reads = 0;
    // Two reads that find it missing, twice two commands each, then the one after the attempt.
    const away = vi.spyOn(connection, 'pipeline').mockImplementation(() => {
      reads += 1;
      if (reads % 5 !== 0) return pipeline();
      return { zscore: () => undefined, hmget: () => undefined, exec: async () => { throw new Error('Connection is closed.'); } } as never;
    });
    for (let attempt = 0; attempt < 12; attempt += 1) await process.check();
    expect(endProcess).not.toHaveBeenCalled();
    expect(await process.ready()).toBe(true);
    expect(lines(consoleError)).toHaveLength(1);
    expect(lines(consoleError)[0]).toContain('Check failed');

    away.mockRestore();
    process.fault.failing = false;
    await process.check();
    expect((await schedulesInRedis()).names).toEqual(['nightly']);
    expect(lines(consoleWarn).at(-1)).toContain('Checks work again');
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
  const claim = async (now: number, host = 'worker-a') => {
    const answer = await claimScheduleRestart(redis, now, host);
    // The turn ends by itself after ten minutes of real time.
    await redis.del('breeze:job-schedulers:restart-turn');
    return answer;
  };

  it('allows three restarts a day per host, each after a longer wait', async () => {
    expect(await claim(START)).toBe('allowed');
    expect(await claim(START + 29 * MINUTE_MS)).toBe('the last one was too recent');
    expect(await claim(START + 30 * MINUTE_MS)).toBe('allowed');
    expect(await claim(START + 149 * MINUTE_MS)).toBe('the last one was too recent');
    expect(await claim(START + 150 * MINUTE_MS)).toBe('allowed');
    expect(await claim(START + 20 * 60 * MINUTE_MS)).toBe('it already did three times in a day');
    expect(await redis.ttl(scheduleRestartKey('worker-a'))).toBeGreaterThan(23 * 60 * 60);
    expect(await claim(START, 'worker-b')).toBe('allowed');
  });

  it('lets one process at a time end itself', async () => {
    expect(await claimScheduleRestart(redis, START, 'worker-a')).toBe('allowed');
    expect(await claimScheduleRestart(redis, START, 'worker-b')).toBe('another process just did');
    expect(await redis.exists(scheduleRestartKey('worker-b'))).toBe(0);
  });

  it('refuses when a new connection could not register a schedule either', async () => {
    await redis.call('ACL', 'SETUSER', 'no-scripts', 'on', '>pw', '~*', '&*', '+@all', '-eval', '-evalsha');
    const restricted = redis.duplicate({ username: 'no-scripts', password: 'pw', commandTimeout: undefined });
    expect(await claimScheduleRestart(restricted, START, 'worker-a')).toBe('Redis would refuse a new process too');
    expect(await redis.exists(scheduleRestartKey('worker-a'))).toBe(0);
    await restricted.quit();
    await redis.call('ACL', 'DELUSER', 'no-scripts');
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
