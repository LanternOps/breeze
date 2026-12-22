import type { JobSchedulerTemplateOptions, Queue } from 'bullmq';

export type SchedulerRepeat = { pattern: string; tz?: string } | { every: number };

interface Registration {
  queue: Queue;
  id: string;
  repeat: SchedulerRepeat;
  job: { name: string; data: unknown; opts?: JobSchedulerTemplateOptions };
}

/** What this process registered, by queue and scheduler id, for `replaySchedulers`. */
const registrations = new Map<string, Registration>();

/**
 * Registers a recurring job for the life of the process. It is replayed if Redis
 * loses it (#13592), so do not use this for a scheduler that is removed at runtime.
 */
export async function registerScheduler(
  queue: Queue,
  id: string,
  repeat: SchedulerRepeat,
  job: Registration['job'],
): Promise<void> {
  // Recorded before the write, so a sibling rejecting in an init's Promise.all cannot hide it.
  registrations.set(`${queue.name}:${id}`, { queue, id, repeat, job });
  await queue.upsertJobScheduler(id, repeat, job);
}

/**
 * Writes back the registered schedulers that Redis no longer has, and returns how
 * many. One that exists is left alone: another process may hold a newer version.
 */
export async function replaySchedulers(): Promise<number> {
  let replayed = 0;
  for (const { queue, id, repeat, job } of registrations.values()) {
    if (queue.closing || (await queue.getJobScheduler(id))) continue;
    await queue.upsertJobScheduler(id, repeat, job);
    replayed += 1;
  }
  return replayed;
}

/** BullMQ 5 keys a legacy repeatable by `name:jobId:endDate:tz:pattern`, or by that string's MD5. */
const LEGACY_KEY = /^([0-9a-f]{32}|.*:.*:.*:.*:.*)$/;

/**
 * Removes the `queue.add(..., { repeat })` entries with these job names.
 * `getRepeatableJobs()` also lists job schedulers, which are kept.
 */
export async function removeLegacyRepeatables(queue: Queue, names: string[]): Promise<number> {
  const legacy = (await queue.getRepeatableJobs()).filter(
    ({ key, name }) => names.includes(name) && LEGACY_KEY.test(key),
  );
  for (const { key } of legacy) await queue.removeRepeatableByKey(key);
  if (legacy.length > 0) console.log(`[registerScheduler] Removed ${legacy.length} legacy repeatables from ${queue.name}`);
  return legacy.length;
}
