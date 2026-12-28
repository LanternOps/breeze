/**
 * What this process registered as recurring jobs, so that a schedule Redis
 * loses can be noticed and registered again (`services/jobSchedulerLoss.ts`,
 * #13592).
 *
 * Both BullMQ forms go through `Queue`: `queue.add(..., { repeat })` and
 * `queue.upsertJobScheduler(...)`. Wrapping these two methods, and the two that
 * remove a schedule, covers every job file without a list to maintain and
 * without a change in the job files. A feature that is switched off or a worker
 * of another role registers nothing here, so nothing is expected of it.
 *
 * Wrapping library methods is a trade. `jobScheduleRecord.test.ts` fails when an
 * upgrade renames one of them. Jobs without `repeat` pass straight through.
 *
 * **Removed on purpose.** Another process still knows a schedule this one
 * removes: the previous version during a replacement, or the API process that
 * started a poll its worker ends. So a removal leaves a mark in Redis. During
 * startup the mark is `starting`, because the usual next step is to register the
 * same schedule again (which clears it) and because a process that dies between
 * the two has not decided anything. `finishStart()` makes the rest `final`.
 */
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';

/** A running process reads a new mark within a minute and remembers it. */
const REMOVAL_MARK_TTL_SECONDS = 24 * 60 * 60;

/** After so many a registration no longer keeps other removals in its queue undecided. */
const HOPELESS_REJECTIONS = 3;

export type RemovalMark = 'starting' | 'final';

export interface RecordedSchedule {
  /** The call that registered it, without the job data. */
  readonly id: string;
  readonly queue: Queue;
  /** For logs: the queue and the job name or scheduler id. */
  readonly label: string;
  /** Member of the queue's `repeat` set. Null until BullMQ answered a `queue.add` registration. */
  key: string | null;
  /** Pattern, interval and time zone, when they are not part of the key. */
  readonly definition: string | null;
  /** The call has not returned yet. */
  registering: boolean;
  /** Redis has taken it from this process at least once. */
  registered: boolean;
  /** Rejected registrations in a row. */
  rejections: number;
  /** Makes the same call again. `clearMark` ends a removal that another process did not finish. */
  register(clearMark: boolean): Promise<void>;
}

export interface ScheduleRecord {
  all(): RecordedSchedule[];
  has(schedule: RecordedSchedule): boolean;
  forget(schedule: RecordedSchedule): void;
  /** This process removed it at its start, and its registration has not succeeded since. */
  isRemovedHere(schedule: RecordedSchedule): boolean;
  /**
   * Startup is over: what it removed and did not register again is gone for good.
   * Undecided, and left for the next call, are the removals in a queue with a
   * registration that may still succeed, and with `failed` (some worker did not
   * get to register its jobs) those in a queue without any.
   */
  finishStart(redis: Redis, failed: boolean): Promise<void>;
}

type Method = (...args: unknown[]) => Promise<unknown>;
const METHODS = ['add', 'upsertJobScheduler', 'removeJobScheduler', 'removeRepeatableByKey'] as const;

type RepeatOptions = { pattern?: string; every?: number; tz?: string };

/** Redis key that holds the {@link RemovalMark} of a schedule. */
export function removalMarkKey(queueName: string, key: string): string {
  return `breeze:job-schedulers:removed:${queueName}:${key}`;
}

export function scheduleDefinition(repeat: RepeatOptions | Array<string | null>): string {
  const [pattern, every, tz] = Array.isArray(repeat) ? repeat : [repeat.pattern, repeat.every, repeat.tz];
  return JSON.stringify([pattern ?? '', String(every ?? ''), tz ?? '']);
}

/**
 * Wraps the class and returns what its queues register from now on. The default
 * comes from a static import, like the one in every job file: in the CommonJS
 * bundle an `import('bullmq')` would be BullMQ's other build, with another class.
 */
export function recordSchedules(QueueClass: { prototype: Queue } = Queue): ScheduleRecord {
  const prototype = QueueClass.prototype as unknown as Record<(typeof METHODS)[number], Method>;
  const missing = METHODS.filter((name) => typeof prototype[name] !== 'function');
  if (missing.length > 0) throw new Error(`BullMQ Queue has no ${missing.join(', ')}`);
  const original = Object.fromEntries(METHODS.map((name) => [name, prototype[name]])) as typeof prototype;

  const schedules = new Map<string, RecordedSchedule>();
  /** Mark keys of what startup removed and did not register again so far. */
  const removedInStart = new Map<string, Queue>();
  let starting = true;

  const forget = (schedule: RecordedSchedule): void => {
    if (schedules.get(schedule.id) === schedule) schedules.delete(schedule.id);
  };

  /** Bookkeeping never fails the call it accompanies. */
  const mark = async (queue: Queue, key: string, removed: boolean): Promise<void> => {
    const markKey = removalMarkKey(queue.name, key);
    try {
      const redis = (await queue.client) as unknown as Redis;
      // `starting` is read here: finishStart() may have run while this waited for its connection.
      if (removed) await redis.set(markKey, (starting ? 'starting' : 'final') satisfies RemovalMark, 'EX', REMOVAL_MARK_TTL_SECONDS);
      else await redis.del(markKey);
    } catch (error) {
      console.warn(`[jobScheduleRecord] Could not record that ${queue.name}:${key} was ${removed ? 'removed' : 'registered'}:`, error);
    }
  };

  const register = (schedule: Omit<RecordedSchedule, 'registering' | 'registered' | 'rejections' | 'register'>, call: () => Promise<unknown>): Promise<unknown> => {
    // Recorded before the write: one that fails is then missing, not unknown.
    const entry: RecordedSchedule = {
      ...schedule,
      registering: false,
      registered: false,
      rejections: 0,
      register: async (clearMark) => void (await run(clearMark)),
    };
    const run = async (clearMark: boolean): Promise<unknown> => {
      entry.registering = true;
      try {
        const job = await call();
        if (!job) {
          // BullMQ answers so when the pattern has no run at all, and stores nothing.
          forget(entry);
          console.warn(`[jobScheduleRecord] ${entry.label} has no next run, so it is not scheduled`);
          return job;
        }
        entry.key ??= (job as { repeatJobKey?: string }).repeatJobKey ?? null;
        // The first success ends the removal that this process's own start made just before.
        if (entry.key !== null && (clearMark || !entry.registered)) {
          removedInStart.delete(removalMarkKey(entry.queue.name, entry.key));
          await mark(entry.queue, entry.key, false);
        }
        entry.registered = true;
        entry.rejections = 0;
        return job;
      } catch (error) {
        entry.rejections += 1;
        throw error;
      } finally {
        entry.registering = false;
      }
    };
    schedules.set(entry.id, entry);
    return run(true);
  };

  const remove = async (queue: Queue, key: string, call: () => Promise<unknown>): Promise<unknown> => {
    for (const schedule of schedules.values()) {
      if (schedule.queue.name === queue.name && schedule.key === key) schedules.delete(schedule.id);
    }
    if (starting) removedInStart.set(removalMarkKey(queue.name, key), queue);
    // Marked first, so no process finds the schedule gone without the reason.
    await mark(queue, key, true);
    return call();
  };

  prototype.add = function add(this: Queue, ...args) {
    const [name, , opts] = args as [string, unknown, { repeat?: RepeatOptions; jobId?: string } | undefined];
    if (!opts?.repeat) return original.add.apply(this, args);
    return register(
      {
        id: `${this.name} add ${name} ${opts.jobId ?? ''} ${JSON.stringify(opts.repeat)}`,
        queue: this,
        label: `${this.name}:${name}`,
        key: null,
        definition: null,
      },
      () => original.add.apply(this, args),
    );
  };
  prototype.upsertJobScheduler = function upsertJobScheduler(this: Queue, ...args) {
    const [id, repeat] = args as [string, RepeatOptions];
    return register(
      {
        id: `${this.name} scheduler ${id}`,
        queue: this,
        label: `${this.name}:${id}`,
        key: id,
        definition: scheduleDefinition(repeat),
      },
      () => original.upsertJobScheduler.apply(this, args),
    );
  };
  for (const name of ['removeJobScheduler', 'removeRepeatableByKey'] as const) {
    prototype[name] = function removeSchedule(this: Queue, ...args) {
      return remove(this, args[0] as string, () => original[name].apply(this, args));
    };
  }

  return {
    all: () => [...schedules.values()],
    has: (schedule) => schedules.get(schedule.id) === schedule,
    forget,
    isRemovedHere: ({ queue, key }) => key !== null && removedInStart.has(removalMarkKey(queue.name, key)),
    async finishStart(redis, failed): Promise<void> {
      starting = false;
      if (removedInStart.size === 0) return;
      const settled = new Set<string>();
      const pending = new Set<string>();
      const stillTried = new Set<string>();
      for (const { queue, key, registered, rejections } of schedules.values()) {
        (registered || rejections >= HOPELESS_REJECTIONS ? settled : pending).add(queue.name);
        if (!registered && key !== null) stillTried.add(removalMarkKey(queue.name, key));
      }
      const gone = [...removedInStart]
        .filter(([markKey, queue]) => !stillTried.has(markKey) && !pending.has(queue.name) && (!failed || settled.has(queue.name)))
        .map(([markKey]) => markKey);
      if (gone.length === 0) return;
      // XX: another process that registered it meanwhile deleted the mark, and has the last word.
      const marks = redis.pipeline();
      for (const markKey of gone) marks.set(markKey, 'final' satisfies RemovalMark, 'EX', REMOVAL_MARK_TTL_SECONDS, 'XX');
      for (const [error] of (await marks.exec()) ?? []) if (error) throw error;
      for (const markKey of gone) removedInStart.delete(markKey);
    },
  };
}
