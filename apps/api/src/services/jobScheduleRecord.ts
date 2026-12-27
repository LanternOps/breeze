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

/** Hash: `<queue>:<key>` to a {@link RemovalMark}. */
export const REMOVED_SCHEDULES_KEY = 'breeze:job-schedulers:removed';
/** A running process reads a new mark within a minute and remembers it. */
const REMOVED_SCHEDULES_TTL_SECONDS = 24 * 60 * 60;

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
  /** Makes the same call again. */
  register(): Promise<void>;
}

export interface ScheduleRecord {
  all(): RecordedSchedule[];
  has(schedule: RecordedSchedule): boolean;
  forget(schedule: RecordedSchedule): void;
  /** Startup is over: what it removed and did not register again is gone for good. */
  finishStart(redis: Redis): Promise<void>;
}

type Method = (...args: unknown[]) => Promise<unknown>;
const METHODS = ['add', 'upsertJobScheduler', 'removeJobScheduler', 'removeRepeatableByKey'] as const;

type RepeatOptions = { pattern?: string; every?: number; tz?: string };

export function scheduleField(queueName: string, key: string): string {
  return `${queueName}:${key}`;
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
export function recordSchedules(QueueClass: typeof Queue = Queue): ScheduleRecord {
  const prototype = QueueClass.prototype as unknown as Record<(typeof METHODS)[number], Method>;
  const missing = METHODS.filter((name) => typeof prototype[name] !== 'function');
  if (missing.length > 0) throw new Error(`BullMQ Queue has no ${missing.join(', ')}`);
  const original = Object.fromEntries(METHODS.map((name) => [name, prototype[name]])) as typeof prototype;

  const schedules = new Map<string, RecordedSchedule>();
  /** Removed during startup and not registered again so far. */
  const removedInStart = new Set<string>();
  let starting = true;

  /** Bookkeeping never fails the call it accompanies. */
  const mark = async (queue: Queue, key: string, removed: boolean): Promise<void> => {
    const field = scheduleField(queue.name, key);
    try {
      const redis = (await queue.client) as unknown as Redis;
      if (removed) {
        // Read here: finishStart() may have run while this waited for its connection.
        await redis.hset(REMOVED_SCHEDULES_KEY, field, (starting ? 'starting' : 'final') satisfies RemovalMark);
        await redis.expire(REMOVED_SCHEDULES_KEY, REMOVED_SCHEDULES_TTL_SECONDS);
      } else {
        await redis.hdel(REMOVED_SCHEDULES_KEY, field);
      }
    } catch (error) {
      console.warn(`[jobScheduleRecord] Could not record that ${field} was ${removed ? 'removed' : 'registered'}:`, error);
    }
  };

  const register = (schedule: Omit<RecordedSchedule, 'registering' | 'register'>, call: () => Promise<unknown>): Promise<unknown> => {
    // Recorded before the write: one that fails is then missing, not unknown.
    const entry: RecordedSchedule = {
      ...schedule,
      registering: false,
      register: async () => void (await run()),
    };
    const run = async (): Promise<unknown> => {
      entry.registering = true;
      try {
        const job = await call();
        entry.key ??= (job as { repeatJobKey?: string } | undefined)?.repeatJobKey ?? null;
        if (entry.key !== null) {
          removedInStart.delete(scheduleField(entry.queue.name, entry.key));
          await mark(entry.queue, entry.key, false);
        }
        return job;
      } finally {
        entry.registering = false;
      }
    };
    schedules.set(entry.id, entry);
    return run();
  };

  const remove = async (queue: Queue, key: string, call: () => Promise<unknown>): Promise<unknown> => {
    for (const schedule of schedules.values()) {
      if (schedule.queue.name === queue.name && schedule.key === key) schedules.delete(schedule.id);
    }
    if (starting) removedInStart.add(scheduleField(queue.name, key));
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
    forget: (schedule) => {
      if (schedules.get(schedule.id) === schedule) schedules.delete(schedule.id);
    },
    async finishStart(redis): Promise<void> {
      starting = false;
      const gone = [...removedInStart];
      removedInStart.clear();
      if (gone.length === 0) return;
      await redis.hset(REMOVED_SCHEDULES_KEY, Object.fromEntries(gone.map((field) => [field, 'final' satisfies RemovalMark])));
      await redis.expire(REMOVED_SCHEDULES_KEY, REMOVED_SCHEDULES_TTL_SECONDS);
    },
  };
}
