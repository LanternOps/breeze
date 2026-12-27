/**
 * Notices recurring jobs that Redis lost and registers them again (#13592).
 *
 * A schedule lives only in Redis, and a worker registers it once, at its start.
 * If Redis loses it while the process keeps running (volume recreated,
 * FLUSHALL, failover to a replica that was behind), the job never runs again
 * although the worker is connected and looks healthy.
 *
 * Every 30 s a process looks up each schedule it registered itself
 * (`jobScheduleRecord.ts`). A schedule is missing when its entry is gone, or
 * when the entry has no job for the next run, which stops it just as well. It is
 * read once more after 5 s, because a process that starts removes a schedule
 * right before it adds it, and then registered by repeating the worker's own
 * call. BullMQ keeps one entry per key and one job per run time, so several
 * processes may do this at once.
 *
 * A run whose time passed while the schedule was missing is not made up: a cron
 * schedule continues at its next regular time and an interval within one
 * interval, as after a restart.
 *
 * Left to others:
 * - removed on purpose, by this or another process: never registered again;
 * - being replaced by a process that starts, or last registered by another
 *   process with another time: only after 10 minutes, in case that one is gone.
 *
 * When a schedule stays missing after three attempts while Redis answers, the
 * process stops being ready and says so once, until the schedule is back. After
 * ten attempts a process that may end itself (role `worker`) does, because a new
 * process registers everything with new connections (`scheduleRestart.ts`).
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { ChainableCommander, Redis } from 'ioredis';
import { Counter, Gauge } from 'prom-client';
import { breezeRole } from '../config/env';
import {
  REMOVED_SCHEDULES_KEY,
  scheduleDefinition,
  scheduleField,
  type RecordedSchedule,
  type RemovalMark,
  type ScheduleRecord,
} from './jobScheduleRecord';
import { metricsRegistry } from './metricsRegistry';
import { getRedisConnection } from './redis';
import { claimScheduleRestart } from './scheduleRestart';
import { captureException, captureMessage } from './sentry';
import { workerReadinessRegistry, type WorkerReadinessRegistry } from './workerReadinessRegistry';

const SENTINEL_TTL_SECONDS = 24 * 60 * 60;
const CHECK_INTERVAL_MS = 30_000;
const CONFIRM_DELAY_MS = 5_000;
const LEAVE_TO_OTHERS_MS = 10 * 60_000;
const FORGET_REMOVED_MS = 24 * 60 * 60_000;
/** A run further away than this must be waiting in the queue's `delayed` set. */
const NEXT_RUN_MARGIN_MS = 60_000;
const NOT_READY_ATTEMPTS = 3;
const RESTART_ATTEMPTS = 10;
const NAMES_PER_LINE = 20;
const READINESS_NAME = 'jobSchedulers';

const registeredGauge = new Gauge({
  name: 'breeze_job_schedules_registered',
  help: 'Recurring jobs this process registered and watches',
  registers: [metricsRegistry],
});
const missingGauge = new Gauge({
  name: 'breeze_job_schedules_missing',
  help: 'Recurring jobs this process registered that Redis did not have after the last check',
  registers: [metricsRegistry],
});
const restoredCounter = new Counter({
  name: 'breeze_job_schedules_restored_total',
  help: 'Recurring jobs this process registered again after Redis lost them',
  registers: [metricsRegistry],
});

class JobSchedulersLost extends Error {
  override name = 'JobSchedulersLost';
}

/** What this process knows about one schedule from earlier checks. */
interface Memory {
  /** Removed on purpose; when this process first saw that. */
  removedAt?: number;
  /** Redis last held another time for it than this process registered. */
  replaced: boolean;
  missingSince?: number;
  /** Failed attempts in a row, each while Redis answered. */
  attempts: number;
  error?: unknown;
}

const labels = (schedules: RecordedSchedule[]): string => {
  const names = schedules.slice(0, NAMES_PER_LINE).map(({ label }) => label).join(', ');
  return schedules.length > NAMES_PER_LINE ? `${names} and ${schedules.length - NAMES_PER_LINE} more` : names;
};

async function replies(pipeline: ChainableCommander): Promise<unknown[]> {
  return ((await pipeline.exec()) ?? []).map(([error, reply]) => {
    if (error) throw error;
    return reply;
  });
}

export function createJobSchedulerLossDetector(options: {
  redis: Redis;
  registry: WorkerReadinessRegistry;
  schedules: ScheduleRecord;
  confirmDelayMs?: number;
  leaveToOthersMs?: number;
  /** Ends the process in the normal way. Only for a process that serves nothing else. */
  endProcess?: () => void;
}) {
  const {
    redis, registry, schedules, endProcess,
    confirmDelayMs = CONFIRM_DELAY_MS, leaveToOthersMs = LEAVE_TO_OTHERS_MS,
  } = options;
  const sentinelKey = `breeze:job-schedulers:sentinel:${randomUUID()}`;
  const memories = new WeakMap<RecordedSchedule, Memory>();
  let armed = false;
  let stopped = false;
  let notReady = false;
  let timer: NodeJS.Timeout | undefined;
  let checking: Promise<void> | null = null;

  const memoryOf = (schedule: RecordedSchedule): Memory => {
    let memory = memories.get(schedule);
    if (!memory) memories.set(schedule, (memory = { replaced: false, attempts: 0 }));
    return memory;
  };

  const arm = async (): Promise<void> => {
    await redis.set(sentinelKey, '1', 'EX', SENTINEL_TTL_SECONDS);
    armed = true;
  };

  /** A sentinel that was never written proves nothing by being absent. */
  const lostItsData = async (): Promise<boolean> => {
    if (armed && (await redis.expire(sentinelKey, SENTINEL_TTL_SECONDS))) return false;
    const lost = armed;
    await arm();
    return lost;
  };

  /** A closed queue belongs to a worker that was shut down. */
  const watched = (schedule: RecordedSchedule): boolean =>
    schedules.has(schedule) && !schedule.registering && !schedule.queue.closing;

  const findMissing = async (candidates: RecordedSchedule[]): Promise<RecordedSchedule[]> => {
    const keyed = candidates.filter(({ key }) => key !== null);
    const entries = redis.pipeline();
    for (const { queue, key } of keyed) {
      entries.zscore(queue.toKey('repeat'), key!);
      entries.hmget(queue.toKey(`repeat:${key}`), 'pattern', 'every', 'tz');
    }
    const found = await replies(entries);

    const present: RecordedSchedule[] = [];
    const withNextRun: RecordedSchedule[] = [];
    const nextRuns = redis.pipeline();
    keyed.forEach((schedule, index) => {
      const nextRunAt = found[index * 2] as string | null;
      if (nextRunAt === null) return;
      const { queue, key, definition } = schedule;
      memoryOf(schedule).replaced =
        definition !== null && definition !== scheduleDefinition(found[index * 2 + 1] as Array<string | null>);
      // An entry from before BullMQ 5 names its jobs differently.
      if (definition === null && key!.includes(':')) return void present.push(schedule);
      withNextRun.push(schedule);
      const jobId = `repeat:${key}:${nextRunAt}`;
      if (Number(nextRunAt) > Date.now() + NEXT_RUN_MARGIN_MS) nextRuns.zscore(queue.toKey('delayed'), jobId);
      else nextRuns.exists(queue.toKey(jobId));
    });
    const jobs = await replies(nextRuns);
    present.push(...withNextRun.filter((_, index) => jobs[index] !== null && jobs[index] !== 0));

    for (const schedule of present) {
      memories.set(schedule, { replaced: memoryOf(schedule).replaced, attempts: 0 });
    }
    const isPresent = new Set(present);
    return candidates.filter((schedule) => !isPresent.has(schedule));
  };

  /** Splits what is missing by whose turn it is to register it. */
  const assign = async (missing: RecordedSchedule[]): Promise<{ own: RecordedSchedule[]; others: RecordedSchedule[] }> => {
    const own: RecordedSchedule[] = [];
    const others: RecordedSchedule[] = [];
    if (missing.length === 0) return { own, others };
    const marks = (await redis.hmget(
      REMOVED_SCHEDULES_KEY,
      ...missing.map(({ queue, key }) => scheduleField(queue.name, key ?? '')),
    )) as Array<RemovalMark | null>;
    const now = Date.now();
    missing.forEach((schedule, index) => {
      const memory = memoryOf(schedule);
      if (marks[index] === 'final') memory.removedAt ??= now;
      if (memory.removedAt !== undefined) {
        if (now - memory.removedAt > FORGET_REMOVED_MS) schedules.forget(schedule);
        return;
      }
      memory.missingSince ??= now;
      const someoneElses = marks[index] === 'starting' || memory.replaced;
      (someoneElses && now - memory.missingSince < leaveToOthersMs ? others : own).push(schedule);
    });
    return { own, others };
  };

  /** Returns those that are still missing. Rejects when Redis stops answering. */
  const registerAgain = async (missing: RecordedSchedule[]): Promise<RecordedSchedule[]> => {
    for (const schedule of missing) {
      if (stopped) return [];
      try {
        await schedule.register();
      } catch (error) {
        memoryOf(schedule).error = error;
      }
    }
    const still = await findMissing(missing);
    for (const schedule of still) memoryOf(schedule).attempts += 1;
    return still;
  };

  const reportReadiness = (failing: RecordedSchedule[]): void => {
    if (failing.length > 0 === notReady) return;
    notReady = failing.length > 0;
    if (!notReady) {
      registry.report(READINESS_NAME, null);
      console.warn('[jobSchedulerLoss] All recurring jobs are registered again; this process is ready');
      return;
    }
    const cause = memoryOf(failing[0]!).error;
    const error = new JobSchedulersLost(
      `${failing.length} recurring job(s) do not run and could not be registered again: ${labels(failing)}`
      + `${cause ? ` (${cause instanceof Error ? cause.message : String(cause)})` : ''}. Still trying every ${CHECK_INTERVAL_MS / 1000} s;`
      + ` if this stays, restart the ${breezeRole()} process ${process.pid} on ${hostname()}`,
      { cause },
    );
    registry.report(READINESS_NAME, error);
    console.error('[CRITICAL] [jobSchedulerLoss]', error.message);
    captureException(error);
  };

  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };

  const check = async (): Promise<void> => {
    const flushed = await lostItsData();
    const all = schedules.all().filter(watched);
    let missing = await findMissing(all);
    if (missing.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, confirmDelayMs).unref());
      if (stopped) return;
      missing = await findMissing(missing.filter(watched));
    }
    const { own, others } = await assign(missing);
    const still = await registerAgain(own);
    if (stopped) return;

    const restored = own.filter((schedule) => !still.includes(schedule));
    registeredGauge.set(all.length);
    missingGauge.set(still.length + others.length);
    if (flushed || restored.length > 0) {
      restoredCounter.inc(restored.length);
      const what = flushed ? 'Redis lost its data, with the jobs that were waiting in it' : 'Redis lost recurring jobs';
      const message = `[jobSchedulerLoss] ${what}; registered ${restored.length} of ${all.length} again, ${still.length + others.length} still missing${restored.length > 0 ? `: ${labels(restored)}` : ''}`;
      console.warn(message);
      if (all.length > 0) {
        captureMessage(message, { eventCode: 'job_schedulers_restored', fingerprint: ['jobSchedulerLoss', 'restored'] });
      }
    }
    reportReadiness(still.filter((schedule) => memoryOf(schedule).attempts >= NOT_READY_ATTEMPTS));

    if (!endProcess || !still.some((schedule) => memoryOf(schedule).attempts >= RESTART_ATTEMPTS)) return;
    if (!(await claimScheduleRestart(redis)) || stopped) return;
    stop();
    console.error(`[jobSchedulerLoss] Ending this process so that its supervisor starts a new one: ${labels(still)}`);
    endProcess();
  };

  return {
    arm,
    stop,
    /** Runs one check at a time. A Redis error is not a loss; the next check decides. */
    check(): Promise<void> {
      if (stopped) return Promise.resolve();
      checking ??= check()
        .catch((error) => console.error('[jobSchedulerLoss] Check failed:', error))
        .finally(() => {
          checking = null;
        });
      return checking;
    },
    /** Checks now and every 30 s. Call after the worker inits have settled. */
    start(): void {
      timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS).unref();
      void schedules.finishStart(redis)
        .catch((error) => console.error('[jobSchedulerLoss] Could not record removed schedules:', error))
        .then(() => this.check());
    },
  };
}

export type JobSchedulerLossDetector = ReturnType<typeof createJobSchedulerLossDetector>;

/**
 * Creates this process's detector and writes its sentinel. Not awaited: ioredis
 * keeps call order on the shared connection, so the SET still reaches Redis
 * before the schedules registered next, and a slow Redis never gates boot.
 */
export function armJobSchedulerLossDetector(schedules: ScheduleRecord, endProcess?: () => void): JobSchedulerLossDetector {
  const detector = createJobSchedulerLossDetector({
    redis: getRedisConnection(),
    registry: workerReadinessRegistry,
    schedules,
    endProcess,
  });
  detector.arm().catch((error) => console.error('[jobSchedulerLoss] Could not write the sentinel:', error));
  return detector;
}
