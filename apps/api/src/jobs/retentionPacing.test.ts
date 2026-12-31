/**
 * #14166 — pacing of the two per-device time-series sweeps (`device_metrics`,
 * `device_process_samples`): a pause between batches, a run time budget, the
 * env knobs, and proof that the paced defaults still remove rows faster than a
 * large fleet adds them.
 *
 * Time is faked, so a "batch" takes as long as the test says and the pauses
 * are counted, not waited for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { executeMock, openContexts, addMock, processors, captureMessageMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  openContexts: { count: 0 },
  addMock: vi.fn(),
  processors: new Map<string, (job: { data: Record<string, unknown> }) => Promise<any>>(),
  captureMessageMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = (...args: unknown[]) => addMock(...(args as []));
    getJobs = async () => [];
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => undefined;
    close = async () => undefined;
  },
  Worker: class {
    constructor(name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      processors.set(name, processor);
    }
    on = vi.fn();
    close = async () => undefined;
  },
  Job: class {},
}));
vi.mock('../db', () => ({
  db: { execute: (...args: unknown[]) => executeMock(...(args as [])) },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
    openContexts.count += 1;
    try {
      return await fn();
    } finally {
      openContexts.count -= 1;
    }
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
  captureMessage: (...args: unknown[]) => captureMessageMock(...(args as [])),
}));
vi.mock('../services/retentionMetrics', () => ({ recordRetentionRun: vi.fn() }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  __resetBacklogCaptureThrottle,
  parseBoundedIntEnv,
  pruneInCtidBatches,
  warnOnRetentionBacklog,
} from './retentionBatch';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Settle a promise while driving the fake clock. */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const settled = promise.finally(() => { done = true; });
  settled.catch(() => undefined);
  while (!done) await vi.advanceTimersToNextTimerAsync();
  return settled;
}

const prune = (over: Partial<Parameters<typeof pruneInCtidBatches>[0]> = {}) => pruneInCtidBatches({
  table: 'device_metrics', where: sql`true`, batchSize: 10, maxBatches: 100, label: 'test', ...over,
});

// Every sweep test re-imports its module, which can be slow on a loaded host.
vi.setConfig({ testTimeout: 30_000 });

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  vi.useFakeTimers();
  processors.clear();
  openContexts.count = 0;
  __resetBacklogCaptureThrottle();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('pause between batches', () => {
  it('waits between batches with no transaction open, and not after the last one', async () => {
    const startedAt: number[] = [];
    const openDuringPause: number[] = [];
    executeMock.mockImplementation(async () => {
      startedAt.push(Date.now());
      // Halfway into the pause that follows this batch.
      setTimeout(() => openDuringPause.push(openContexts.count), 250);
      return { rowCount: startedAt.length < 3 ? 10 : 4 };
    });
    const t0 = Date.now();

    const result = await drive(prune({ pauseMs: 500 }));

    expect(startedAt.map((t) => t - t0)).toEqual([0, 500, 1000]);
    expect(openDuringPause.slice(0, 2)).toEqual([0, 0]);
    expect(Date.now() - t0).toBe(1000);
    expect(result).toEqual({ deleted: 24, batches: 3, hasMore: false });
  });

  it('does not wait after the batch that reaches the cap', async () => {
    executeMock.mockResolvedValue({ rowCount: 10 });
    const t0 = Date.now();

    const result = await drive(prune({ pauseMs: 500, maxBatches: 2 }));

    expect(Date.now() - t0).toBe(500);
    expect(result).toEqual({ deleted: 20, batches: 2, hasMore: true });
  });

  it('runs back to back when no pause is asked for', async () => {
    executeMock.mockResolvedValueOnce({ rowCount: 10 }).mockResolvedValueOnce({ rowCount: 0 });
    const t0 = Date.now();
    await prune();
    expect(Date.now()).toBe(t0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('run time budget', () => {
  it('ends the run before a batch that would start past the budget, and reports the rest as left', async () => {
    executeMock.mockImplementation(async () => { await sleep(400); return { rowCount: 10 }; });

    // Batches start at 0, 500, 1000; the next would start at 1500.
    const result = await drive(prune({ pauseMs: 100, maxRunMs: 1500 }));

    expect(result).toEqual({ deleted: 30, batches: 3, hasMore: true, stoppedBy: 'time_budget', avgBatchMs: 400 });
  });

  it('always runs one batch, so a budget smaller than a batch still makes progress', async () => {
    executeMock.mockImplementation(async () => { await sleep(9_000); return { rowCount: 10 }; });
    const result = await drive(prune({ pauseMs: 100, maxRunMs: 1_000 }));
    expect(result).toMatchObject({ deleted: 10, batches: 1, hasMore: true, stoppedBy: 'time_budget' });
  });

  it('does not report a backlog when the batch that used the budget drained the table', async () => {
    executeMock.mockImplementation(async () => { await sleep(9_000); return { rowCount: 3 }; });
    const result = await drive(prune({ maxRunMs: 1_000 }));
    expect(result).toEqual({ deleted: 3, batches: 1, hasMore: false });
  });

  it('warns that the time budget, not the batch cap, stopped the run', () => {
    warnOnRetentionBacklog('[T]', 'device_metrics', { deleted: 30, batches: 3, hasMore: true, stoppedBy: 'time_budget', avgBatchMs: 24_000 });
    const message = String(warnSpy.mock.calls[0]?.[0]);
    expect(message).toContain('time budget');
    expect(message).not.toContain('batch cap');
    // Slow batches and a long pause need different fixes; the number tells them apart.
    expect(message).toContain('24000 ms');
    expect(captureMessageMock).toHaveBeenCalledTimes(1);
  });

  it.each([{ pauseMs: -1 }, { pauseMs: Number.NaN }, { maxRunMs: 0 }, { maxRunMs: Number.NaN }])(
    'rejects %o before any query', async (bad) => {
      await expect(prune(bad)).rejects.toThrow(/pauseMs|maxRunMs/);
      expect(executeMock).not.toHaveBeenCalled();
    },
  );
});

describe('stopping for shutdown', () => {
  it('cuts the pause short and leaves the rest, without reporting a backlog', async () => {
    executeMock.mockResolvedValue({ rowCount: 10 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1_200);
    const t0 = Date.now();

    const result = await drive(prune({ pauseMs: 1_000, signal: stop.signal }));

    expect(Date.now() - t0).toBe(1_200);
    expect(result).toEqual({ deleted: 20, batches: 2, hasMore: true, stoppedBy: 'shutdown' });
    expect(vi.getTimerCount()).toBe(0);
    warnOnRetentionBacklog('[T]', 'device_metrics', result);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureMessageMock).not.toHaveBeenCalled();
    // The only trace of rows left behind on purpose.
    expect(vi.mocked(console.log).mock.calls.flat().join(' ')).toMatch(/device_metrics.*shut/);
  });

  it('does not start the pause when the abort arrives during a batch', async () => {
    const stop = new AbortController();
    executeMock.mockImplementation(async () => { stop.abort(); return { rowCount: 10 }; });
    const t0 = Date.now();

    const result = await drive(prune({ pauseMs: 60_000, signal: stop.signal }));

    expect(Date.now()).toBe(t0);
    expect(result).toMatchObject({ batches: 1, stoppedBy: 'shutdown' });
  });
});

describe('parseBoundedIntEnv', () => {
  const NAME = 'DEVICE_METRICS_RETENTION_BATCH_PAUSE_MS';
  const read = (raw: string | undefined, min = 0) => {
    if (raw !== undefined) vi.stubEnv(NAME, raw);
    return parseBoundedIntEnv('[T]', NAME, 1_000, { min, max: 60_000 });
  };

  it.each([['0', 0], ['250', 250], [' 250 ', 250]])('reads %o as %d', (raw, expected) => {
    expect(read(raw)).toBe(expected);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '  '])('uses the default silently for %o', (raw) => {
    expect(read(raw)).toBe(1_000);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  // parseInt would read 1e4 as 1 and 10k as 10: a job that deletes next to nothing.
  it.each(['-5', 'fast', '1.5', '5s', 'NaN', '1e4', '10k', '10_000'])('uses the default and warns for %o', (raw) => {
    expect(read(raw)).toBe(1_000);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain(NAME);
  });

  it('uses the default and warns below the minimum', () => {
    expect(read('0', 1)).toBe(1_000);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('lowers a value above the maximum, and says so', () => {
    expect(read('99999999999')).toBe(60_000);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

type Sweep = {
  name: string;
  queue: string;
  envPrefix: string;
  /** Rows one device adds a day at the agent's default interval. */
  rowsPerDevicePerDay: number;
  /**
   * Seconds per batch on a starved database. From the field report in #13031:
   * 25 process-sample and 15 device-metrics batches in one 10-minute window,
   * so at most 600/25 = 24 s and 600/15 = 40 s each.
   */
  slowBatchMs: number;
  /** Batches that fit in one run at `slowBatchMs`: the run's time budget. */
  slowBatchesPerRun: number;
  load: () => Promise<{ create: () => unknown; shutdown: () => Promise<void> }>;
};

const SWEEPS: Sweep[] = [
  {
    name: 'device metrics',
    queue: 'device-metrics-retention',
    envPrefix: 'DEVICE_METRICS_RETENTION',
    rowsPerDevicePerDay: 1_440, // one a minute
    slowBatchMs: 40_000,
    slowBatchesPerRun: 44, // 30 min / 41 s, rounded up
    load: async () => {
      const m = await import('./deviceMetricsRetention');
      return { create: m.createDeviceMetricsRetentionWorker, shutdown: m.shutdownDeviceMetricsRetention };
    },
  },
  {
    name: 'process samples',
    queue: 'process-sample-retention',
    envPrefix: 'PROCESS_SAMPLE_RETENTION',
    rowsPerDevicePerDay: 480, // one every 180 s
    slowBatchMs: 24_000,
    slowBatchesPerRun: 144, // 60 min / 25 s
    load: async () => {
      const m = await import('./processSampleRetention');
      return { create: m.createProcessSampleRetentionWorker, shutdown: m.shutdownProcessSampleRetention };
    },
  },
];

describe.each(SWEEPS)('$name sweep', (sweep) => {
  async function processor() {
    (await sweep.load()).create();
    return processors.get(sweep.queue)!;
  }

  it('reads its batch size, batch cap and pause from the environment', async () => {
    vi.stubEnv(`${sweep.envPrefix}_BATCH_SIZE`, '500');
    vi.stubEnv(`${sweep.envPrefix}_MAX_BATCHES`, '3');
    vi.stubEnv(`${sweep.envPrefix}_BATCH_PAUSE_MS`, '7000');
    const run = await processor();
    executeMock.mockResolvedValue({ rowCount: 500 });
    const t0 = Date.now();

    const result = await drive(run({ data: {} }));

    expect(result).toMatchObject({ deleted: 1_500, batches: 3, hasMore: true });
    expect(Date.now() - t0).toBe(14_000);
    expect(new PgDialect().sqlToQuery(executeMock.mock.calls[0]![0]).params).toContain(500);
  });

  it('falls back to the defaults on unusable values', async () => {
    vi.stubEnv(`${sweep.envPrefix}_BATCH_SIZE`, '1e4');
    vi.stubEnv(`${sweep.envPrefix}_MAX_BATCHES`, 'lots');
    vi.stubEnv(`${sweep.envPrefix}_BATCH_PAUSE_MS`, '-1');
    const run = await processor();
    executeMock.mockResolvedValue({ rowCount: 10_000 });
    const t0 = Date.now();

    const result = await drive(run({ data: {} }));

    expect(result).toMatchObject({ deleted: 10_000_000, batches: 1_000, hasMore: true });
    expect(Date.now() - t0).toBe(999 * 1_000);
    expect(new PgDialect().sqlToQuery(executeMock.mock.calls[0]![0]).params).toContain(10_000);
  });

  it('stops between batches when the worker shuts down', async () => {
    const { create, shutdown } = await sweep.load();
    create();
    executeMock.mockResolvedValue({ rowCount: 10_000 });
    const t0 = Date.now();
    const run = processors.get(sweep.queue)!({ data: {} });
    setTimeout(() => void shutdown(), 2_500);

    const result = await drive(run);

    expect(Date.now() - t0).toBe(2_500);
    expect(result).toMatchObject({ batches: 3, hasMore: true });
    // Device metrics leaves a follow-up in Redis for the next process to run.
    // Process samples has no chain: the next nightly run continues.
    expect(addMock).toHaveBeenCalledTimes(sweep.queue === 'device-metrics-retention' ? 1 : 0);
  });

  it('ends a slow run at its time budget', async () => {
    const run = await processor();
    executeMock.mockImplementation(async () => { await sleep(sweep.slowBatchMs); return { rowCount: 10_000 }; });

    const result = await drive(run({ data: {} }));

    expect(result).toMatchObject({ batches: sweep.slowBatchesPerRun, hasMore: true });
  });

  // The statement that decides which rows go. Frozen from the version before
  // pacing: a change here changes what is deleted.
  it('issues the same DELETE, with the same cutoff, as before pacing', async () => {
    vi.setSystemTime(new Date('2026-12-15T00:03:00.000Z'));
    const run = await processor();
    executeMock.mockResolvedValue({ rowCount: 0 });
    await drive(run({ data: {} }));

    const { sql: text, params } = new PgDialect().sqlToQuery(executeMock.mock.calls[0]![0]);
    const table = sweep.queue === 'device-metrics-retention' ? 'device_metrics' : 'device_process_samples';
    const cutoff = sweep.queue === 'device-metrics-retention' ? '2026-11-15T00:03:00.000Z' : '2026-12-08T00:03:00.000Z';
    expect(text.replace(/\s+/g, ' ').trim()).toBe(
      `DELETE FROM ${table} WHERE ctid IN ( SELECT ctid FROM ${table} WHERE "timestamp" < $1 LIMIT $2 )`,
    );
    expect(params).toEqual([cutoff, 10_000]);
  });

  /**
   * One day of runs at the defaults against a table with `backlog` expired
   * rows: the scheduled run plus any follow-up runs it chains, stopping when
   * the next scheduled run is due.
   */
  async function oneDay(backlog: number, batchMs: number) {
    const run = await processor();
    let left = backlog;
    executeMock.mockImplementation(async () => {
      await sleep(batchMs);
      const n = Math.min(10_000, left);
      left -= n;
      return { rowCount: n };
    });
    const t0 = Date.now();
    let runs = 0;
    let next: { data: Record<string, unknown>; delay: number } | null = { data: {}, delay: 0 };
    while (next && Date.now() - t0 + next.delay < DAY_MS) {
      vi.setSystemTime(Date.now() + next.delay);
      addMock.mockClear();
      await drive(run({ data: next.data }));
      runs += 1;
      const queued = addMock.mock.calls[0] as [string, Record<string, unknown>, { delay: number }] | undefined;
      next = queued ? { data: queued[1], delay: queued[2].delay } : null;
    }
    return { removed: backlog - left, left, runs, elapsedMs: Date.now() - t0 };
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  const FLEET = 2_200;
  const dailyRows = FLEET * sweep.rowsPerDevicePerDay;

  it('clears an ordinary day for 2,200 devices in one run', async () => {
    const day = await oneDay(dailyRows, 40);
    expect(day).toMatchObject({ left: 0, runs: 1 });
  });

  it('clears an ordinary day for 10,000 devices within the day', async () => {
    const day = await oneDay(10_000 * sweep.rowsPerDevicePerDay, 40);
    expect(day.left).toBe(0);
  });

  // A week of unpruned rows on top of the day's own.
  it('removes a 7-day backlog for 2,200 devices faster than it grows', async () => {
    const day = await oneDay(dailyRows * 8, 40);
    expect(day.removed).toBeGreaterThan(dailyRows * 2);
  });

  it('still removes more than a day adds when every batch is as slow as the field report', async () => {
    const day = await oneDay(dailyRows * 8, sweep.slowBatchMs);
    expect(day.removed).toBeGreaterThan(dailyRows * 1.2);
    expect(day.elapsedMs).toBeLessThan(DAY_MS);
  });
});
