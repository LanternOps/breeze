/**
 * Replacing a repeating job without a window in which Redis holds no schedule
 * (#14253): register first with `queue.upsertJobScheduler` under a fixed id
 * (it replaces the same id atomically), THEN drop every other entry, such as a
 * pre-upgrade `repeat` registration. Safe to run from several processes at once.
 *
 * The upsert stays in each job's own file so the schedule registry contract
 * (scheduleRegistry.contract.test.ts) can read its pattern.
 */
import type { Queue } from 'bullmq';

export async function removeSchedules(queue: Queue, matches: (key: string) => boolean): Promise<void> {
  for (const job of await queue.getRepeatableJobs()) {
    if (matches(job.key)) await queue.removeRepeatableByKey(job.key);
  }
}
