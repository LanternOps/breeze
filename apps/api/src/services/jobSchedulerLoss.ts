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
 * ten attempts a process that may end itself (role `worker`) does so, if a new
 * process with new connections would do better (`scheduleRestart.ts`). Both need
 * a schedule that Redis has taken from this process before. One that it never
 * took, for example an impossible pattern, is named in the log and tried again.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { ChainableCommander, Redis } from 'ioredis';
import { Counter, Gauge } from 'prom-client';
import { breezeRole } from '../config/env';
import {
  removalMarkKey,
  scheduleDefinition,
  type RecordedSchedule,
  type RemovalMark,
  type ScheduleRecord,
} from './jobScheduleRecord';
import { metricsRegistry } from './metricsRegistry';
import { getRedisConnection } from './redis';
import { claimScheduleRestart, type RestartAnswer } from './scheduleRestart';
import { captureException, captureMessage } from './sentry';
import { workerReadinessRegistry, type WorkerReadinessRegistry } from './workerReadinessRegistry';

const SENTINEL_TTL_SECONDS = 24 * 60 * 60;
const CHECK_INTERVAL_MS = 30_000;
const CONFIRM_DELAY_MS = 5_000;
const LEAVE_TO_OTHERS_MS = 10 * 60_000;
const FORGET_REMOVED_MS = 24 * 60 * 60_000;
/** A run further away than this must be waiting in the queue's `delayed` set. */
const NEXT_RUN_MARGIN_MS = 60_000;
/** A check that takes longer is reported: Redis does not answer. */
const SLOW_CHECK_MS = 3 * 60_000;
const UNDER_WAY_STATES = new Set<string>(['delayed', 'prioritized', 'waiting', 'waiting-children', 'active']);
/** BullMQ's ErrorCode SchedulerJobIdCollision and SchedulerJobSlotsBusy. */
const NEXT_RUN_EXISTS_CODES = new Set<unknown>([-10, -11]);
/** A waiting run this close is not replaced any more. */
const NEXT_RUN_IMMINENT_MS = 5_000;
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
  /** Its next run, as last read. */
  nextRunAt?: string;
  /** Its entry was there at the last look. */
  hasEntry?: boolean;
  /** Its entry was put back, and BullMQ has not taken the registration yet. */
  unfinished?: boolean;
  missingSince?: number;
  /** Failed attempts in a row, each while Redis answered. */
  attempts: number;
  error?: unknown;
}

/** A missing schedule this process registers, with the mark it was judged by. */
interface Own {
  schedule: RecordedSchedule;
  mark: RemovalMark | null;
}

const labels = (schedules: RecordedSchedule[]): string => {
  const names = schedules.slice(0, NAMES_PER_LINE).map(({ label }) => label).join(', ');
  return schedules.length > NAMES_PER_LINE ? `${names} and ${schedules.length - NAMES_PER_LINE} more` : names;
};

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null | undefined)?.code;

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
  let timer: NodeJS.Timeout | undefined;
  let checking: Promise<void> | null = null;
  let checkingSince = 0;
  /** Set by `start()`: tells the other processes what this version removed. */
  let finishStart: (() => Promise<void>) | null = null;
  // Said once each, so that a long outage is not a line every 30 s.
  let notReadyFor = new Set<string>();
  const neverRegistered = new Set<string>();
  let checksFail = false;
  let restartRefusal: RestartAnswer | null = null;

  const memoryOf = (schedule: RecordedSchedule): Memory => {
    let memory = memories.get(schedule);
    if (!memory) memories.set(schedule, (memory = { replaced: false, attempts: 0 }));
    return memory;
  };

  const causeOf = (schedule: RecordedSchedule): string => {
    const { error } = memoryOf(schedule);
    return error ? ` (${error instanceof Error ? error.message : String(error)})` : '';
  };

  const arm = async (): Promise<void> => {
    await redis.set(sentinelKey, '1', 'EX', SENTINEL_TTL_SECONDS);
    armed = true;
  };

  /**
   * Only for the log: the look-up finds every missing schedule by itself. So a
   * Redis that answers reads and refuses this write must not stop the look-up.
   * A sentinel that was never written proves nothing by being absent.
   */
  const lostItsData = async (): Promise<boolean> => {
    let lost = false;
    try {
      if (armed && (await redis.expire(sentinelKey, SENTINEL_TTL_SECONDS))) return false;
      lost = armed;
      armed = false;
      await arm();
    } catch {
      // The look-up fails too if Redis is away, and is the one that reports it.
    }
    return lost;
  };

  /** A closed queue belongs to a worker that was shut down. */
  const watched = (schedule: RecordedSchedule): boolean =>
    schedules.has(schedule) && !schedule.registering && !schedule.queue.closing;

  /** Whether a run is in one of the queue's lists. Its data alone can be left over, and never runs. */
  const isUnderWay = async ({ queue, key }: RecordedSchedule, runAt: string): Promise<boolean> =>
    UNDER_WAY_STATES.has(await queue.getJobState(`repeat:${key}:${runAt}`));

  const findMissing = async (candidates: RecordedSchedule[]): Promise<RecordedSchedule[]> => {
    const keyed = candidates.filter(({ key }) => key !== null);
    const entries = redis.pipeline();
    for (const { queue, key } of keyed) {
      entries.zscore(queue.toKey('repeat'), key!);
      entries.hmget(queue.toKey(`repeat:${key}`), 'pattern', 'every', 'tz');
    }
    const found = await replies(entries);

    const present: RecordedSchedule[] = [];
    const nextRuns = redis.pipeline();
    const withNextRun: Array<{ schedule: RecordedSchedule; nextRunAt: string }> = [];
    keyed.forEach((schedule, index) => {
      const nextRunAt = found[index * 2] as string | null;
      const { queue, key, definition } = schedule;
      const stored = found[index * 2 + 1] as Array<string | null>;
      memoryOf(schedule).hasEntry = nextRunAt !== null;
      if (nextRunAt !== null) memoryOf(schedule).nextRunAt = nextRunAt;
      // A job scheduler cannot go on without its description either.
      if (nextRunAt === null || (definition !== null && stored.every((value) => value === null))) return;
      const memory = memoryOf(schedule);
      memory.replaced = definition !== null && definition !== scheduleDefinition(stored);
      // With another time, another process has registered it since.
      if (memory.unfinished && !memory.replaced) return;
      // An entry from before BullMQ 5 names its jobs differently.
      if (definition === null && key!.includes(':')) return void present.push(schedule);
      const nextRun = `repeat:${key}:${nextRunAt}`;
      nextRuns.hmget(queue.toKey(nextRun), 'timestamp', 'finishedOn');
      nextRuns.zscore(queue.toKey('delayed'), nextRun);
      withNextRun.push({ schedule, nextRunAt });
    });
    const jobs = await replies(nextRuns);
    for (const [index, { schedule, nextRunAt }] of withNextRun.entries()) {
      const [addedAt, finishedAt] = jobs[index * 2] as Array<string | null>;
      // BullMQ moves the entry on when it starts a run, so a finished one is not the next.
      if (addedAt === null || finishedAt !== null) continue;
      const waitsForItsTime = jobs[index * 2 + 1] !== null;
      const isFarAway = Number(nextRunAt) > Date.now() + NEXT_RUN_MARGIN_MS;
      if (waitsForItsTime || (!isFarAway && (await isUnderWay(schedule, nextRunAt)))) present.push(schedule);
    }

    for (const schedule of present) {
      const { replaced, nextRunAt } = memoryOf(schedule);
      memories.set(schedule, { replaced, nextRunAt, attempts: 0 });
    }
    const isPresent = new Set(present);
    return candidates.filter((schedule) => !isPresent.has(schedule));
  };

  const readMarks = async (missing: RecordedSchedule[]): Promise<Array<RemovalMark | null>> =>
    (await redis.mget(missing.map(({ queue, key }) => removalMarkKey(queue.name, key ?? '')))) as Array<RemovalMark | null>;

  /** Splits what is missing by whose turn it is to register it. */
  const assign = async (missing: RecordedSchedule[]): Promise<{ own: Own[]; others: RecordedSchedule[] }> => {
    const own: Own[] = [];
    const others: RecordedSchedule[] = [];
    if (missing.length === 0) return { own, others };
    const marks = await readMarks(missing);
    const now = Date.now();
    missing.forEach((schedule, index) => {
      const mark = marks[index] ?? null;
      const memory = memoryOf(schedule);
      if (mark === 'final') memory.removedAt ??= now;
      if (memory.removedAt !== undefined) {
        if (now - memory.removedAt > FORGET_REMOVED_MS) schedules.forget(schedule);
        return;
      }
      memory.missingSince ??= now;
      const someoneElses = (mark === 'starting' && !schedules.isRemovedHere(schedule)) || memory.replaced;
      if (someoneElses && now - memory.missingSince < leaveToOthersMs) others.push(schedule);
      else own.push({ schedule, mark });
    });
    return { own, others };
  };

  /**
   * When only the entry of a job scheduler was lost, its next run is still there,
   * and registering would go wrong in one of two ways: BullMQ refuses a pattern
   * ("job ID already exists") until that run is over, and gives an interval a
   * second run at once. So for a run that waits for its time, the entry is first
   * put back as BullMQ wrote it. Registering then replaces entry and run in one
   * BullMQ script, for the same time. A run that is due or under way is left
   * alone: until it is over, an interval is not registered, nor is a scheduler
   * whose entry still points at it, because BullMQ would drop a run that waits.
   * `queue.add` needs none of this, because it keeps a job that exists.
   */
  const prepare = async (schedule: RecordedSchedule): Promise<'ready' | 'next run exists'> => {
    const { queue, key, definition } = schedule;
    if (definition === null) return 'ready';
    const [pattern, every, tz] = JSON.parse(definition) as string[];
    const prefix = `repeat:${key}:`;
    // The latest: an earlier run that waits for a retry looks the same.
    let waitingUntil: number | undefined;
    let cursor = '0';
    do {
      const [next, page] = await redis.zscan(
        queue.toKey('delayed'), cursor, 'MATCH', `${prefix.replace(/[\\*?[\]]/g, '\\$&')}*`, 'COUNT', 1000,
      );
      cursor = next;
      // Members and scores alternate.
      for (let index = 0; index < page.length; index += 2) {
        const runAt = page[index]!.slice(prefix.length);
        if (/^\d+$/.test(runAt)) waitingUntil = Math.max(waitingUntil ?? 0, Number(runAt));
      }
    } while (cursor !== '0');

    const memory = memoryOf(schedule);
    const runAt = waitingUntil?.toString() ?? memory.nextRunAt;
    if (runAt === undefined) return 'ready';
    const waitsForItsTime = waitingUntil !== undefined && waitingUntil > Date.now() + NEXT_RUN_IMMINENT_MS;
    if (waitsForItsTime) {
      // A pattern that BullMQ never accepted from this process belongs to another version.
      if (!every && !schedule.registered && !NEXT_RUN_EXISTS_CODES.has(codeOf(memory.error))) return 'ready';
    } else if (!(every || memory.hasEntry) || !(await isUnderWay(schedule, runAt))) {
      // Without an entry BullMQ leaves this run alone and adds the one after it.
      return 'ready';
    }

    const [name, data] = await redis.hmget(queue.toKey(`${prefix}${runAt}`), 'name', 'data');
    if (!name) return 'ready';
    const descriptionKey = queue.toKey(`repeat:${key}`);
    const description = Object.fromEntries(
      Object.entries({ name, data, ic: '1', pattern, every, tz }).filter(([, value]) => value),
    );
    if (waitsForItsTime) {
      memory.unfinished = true;
      await replies(redis.multi().zadd(queue.toKey('repeat'), 'NX', runAt, key!).hset(descriptionKey, description));
      return 'ready';
    }
    // The run adds the next one itself, if it finds its entry and the description.
    if (memory.hasEntry && !(await redis.exists(descriptionKey))) await redis.hset(descriptionKey, description);
    return 'next run exists';
  };

  /** Rejects when Redis stops answering, and then no attempt counts. */
  const registerAgain = async (own: Own[]): Promise<{ restored: RecordedSchedule[]; still: RecordedSchedule[] }> => {
    const tried: RecordedSchedule[] = [];
    /** Not registered, for the reason that its next run exists. That is no failure. */
    const waiting = new Set<RecordedSchedule>();
    for (const { schedule, mark } of own) {
      if (stopped) break;
      // After a flush this loop takes a while, and a process that starts may
      // remove a schedule meanwhile. The next check then decides again.
      if (!watched(schedule) || (await readMarks([schedule]))[0] !== mark) continue;
      tried.push(schedule);
      try {
        if ((await prepare(schedule)) === 'ready') {
          await schedule.register(mark !== null);
          memoryOf(schedule).unfinished = false;
        } else waiting.add(schedule);
      } catch (error) {
        memoryOf(schedule).error = error;
        if (NEXT_RUN_EXISTS_CODES.has(codeOf(error))) waiting.add(schedule);
      }
    }
    const left = tried.filter(watched);
    const still = await findMissing(left);
    for (const schedule of still) if (!waiting.has(schedule)) memoryOf(schedule).attempts += 1;
    return { restored: left.filter((schedule) => !still.includes(schedule)), still };
  };

  /**
   * Redis has never taken these from this process, for example because of an
   * impossible pattern in an environment variable. As before, that fails the
   * start of their worker and nothing else: a new process would not do better.
   */
  const reportNeverRegistered = (failing: RecordedSchedule[]): void => {
    const added = failing.filter(({ id }) => !neverRegistered.has(id));
    if (added.length === 0) return;
    for (const { id } of added) neverRegistered.add(id);
    console.error(
      `[CRITICAL] [jobSchedulerLoss] ${added.length} recurring job(s) could not be registered since this process started: ${labels(added)}${causeOf(added[0]!)}`,
    );
  };

  const reportReadiness = (failing: RecordedSchedule[]): void => {
    const added = failing.filter(({ id }) => !notReadyFor.has(id));
    const wasReady = notReadyFor.size === 0;
    notReadyFor = new Set(failing.map(({ id }) => id));
    if (failing.length === 0 && !wasReady) {
      registry.report(READINESS_NAME, null);
      console.warn('[jobSchedulerLoss] This process has no failing recurring job any more and is ready again');
    }
    if (added.length === 0) return;
    const error = new JobSchedulersLost(
      `${added.length} recurring job(s) do not run and could not be registered again: ${labels(added)}`
      + `${causeOf(added[0]!)}. Still trying every ${CHECK_INTERVAL_MS / 1000} s;`
      + ` if this stays, restart the ${breezeRole()} process ${process.pid} on ${hostname()}`,
      { cause: memoryOf(added[0]!).error },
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
    // A refused write is tried again on the next check, and does not stop this one.
    await finishStart?.().catch(() => undefined);
    const flushed = await lostItsData();
    const all = schedules.all().filter(watched);
    let missing = await findMissing(all);
    if (missing.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, confirmDelayMs).unref());
      if (stopped) return;
      missing = await findMissing(missing.filter(watched));
    }
    const { own, others } = await assign(missing);
    const { restored, still } = await registerAgain(own);
    if (stopped) return;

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
    const failing = still.filter((schedule) => memoryOf(schedule).attempts >= NOT_READY_ATTEMPTS);
    reportNeverRegistered(failing.filter(({ registered }) => !registered));
    reportReadiness(failing.filter(({ registered }) => registered));

    const hopeless = failing.filter((schedule) => schedule.registered && memoryOf(schedule).attempts >= RESTART_ATTEMPTS);
    if (!endProcess || hopeless.length === 0) return;
    const answer = await claimScheduleRestart(redis);
    if (stopped) return;
    if (answer !== 'allowed') {
      if (answer !== restartRefusal) console.warn(`[jobSchedulerLoss] This process does not end itself: ${answer}`);
      restartRefusal = answer;
      return;
    }
    stop();
    console.error(`[jobSchedulerLoss] Ending this process so that its supervisor starts a new one: ${labels(hopeless)}`);
    endProcess();
  };

  return {
    arm,
    stop,
    /** Runs one check at a time. A Redis error is not a loss; the next check decides. */
    check(): Promise<void> {
      if (stopped) return Promise.resolve();
      if (checking) {
        // Commands wait for a Redis that is away, so one check can take as long as the outage.
        if (!checksFail && Date.now() - checkingSince > SLOW_CHECK_MS) {
          checksFail = true;
          console.error('[jobSchedulerLoss] Redis has not answered a check for minutes; recurring jobs are not watched until it does');
        }
        return checking;
      }
      checkingSince = Date.now();
      checking = check()
        .then(() => {
          if (checksFail) console.warn('[jobSchedulerLoss] Checks work again');
          checksFail = false;
        }, (error) => {
          if (!checksFail) console.error('[jobSchedulerLoss] Check failed, and is repeated without another line until it works:', error);
          checksFail = true;
        })
        .finally(() => {
          checking = null;
        });
      return checking;
    },
    /**
     * Checks every 30 s from now on. Call after the worker inits have settled,
     * and say whether one of them failed. The first check also ends the start, so
     * that a worker started right after the others still counts as part of it.
     */
    start(initFailed: boolean): void {
      finishStart = () => schedules.finishStart(redis, initFailed);
      timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS).unref();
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
