import type { JobSchedulerTemplateOptions, Queue } from 'bullmq';

export type SchedulerRepeat = { pattern: string; tz?: string } | { every: number };

/**
 * Registers a recurring job under a fixed id, which replaces an earlier version
 * of it in one step. `services/jobSchedulerLoss.ts` registers it again if Redis
 * loses it, as it does for every other way to register one.
 */
export async function registerScheduler(
  queue: Queue,
  id: string,
  repeat: SchedulerRepeat,
  job: { name: string; data: unknown; opts?: JobSchedulerTemplateOptions },
): Promise<void> {
  await queue.upsertJobScheduler(id, repeat, job);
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
