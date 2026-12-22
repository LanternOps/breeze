/**
 * #14253: re-registering a sweeper's schedule (every API boot does) must never
 * leave Redis without it. Real Redis; the queue is wrapped so the schedule list
 * is read after every queue call the registration makes.
 */
import './setup';
import { Queue } from 'bullmq';
import { afterEach, describe, expect, it } from 'vitest';
import { getBullMQConnection } from '../../services/redis';
import { scheduleAiTranscriptSweeper } from '../../jobs/aiTranscriptSweeper';
import { scheduleSoftwareUploadSessionCleanup } from '../../jobs/softwareUploadSessionCleanup';
import { scheduleRemovedDevicePurge } from '../../jobs/removedDevicePurge';

const CASES = [
  ['aiTranscriptSweeper', 'ai-transcript-sweeper', scheduleAiTranscriptSweeper],
  ['the upload reaper', 'software-upload-session-cleanup', scheduleSoftwareUploadSessionCleanup],
  ['removedDevicePurge', 'purge', scheduleRemovedDevicePurge],
] as const;

const queues: Queue[] = [];
afterEach(async () => {
  for (const queue of queues.splice(0)) {
    await queue.obliterate({ force: true });
    await queue.close();
  }
});

function open(name: string) {
  const queue = new Queue(`stable-schedule-test-${name.replace(/\W/g, '-')}`, { connection: getBullMQConnection() });
  queues.push(queue);
  return queue;
}

/** The queue, recording how many schedules exist after each call on it. */
function observed(queue: Queue, counts: number[]): Queue {
  return new Proxy(queue, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        counts.push((await target.getRepeatableJobs()).length);
        return result;
      };
    },
  });
}

describe('stable schedule registration (#14253)', () => {
  it.each(CASES)('a schedule re-registration leaves no window without the schedule: %s', async (label, jobName, schedule) => {
    const queue = open(label);
    await schedule(queue);
    const counts: number[] = [];
    await schedule(observed(queue, counts));
    expect(counts.length).toBeGreaterThan(0);
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(1);
    const after = await queue.getRepeatableJobs();
    expect(after.map((j) => j.name)).toEqual([jobName]);
  });

  it.each(CASES)('replaces the pre-upgrade repeatable entry without a gap: %s', async (label, jobName, schedule) => {
    const queue = open(label);
    await queue.add(jobName, {}, { jobId: 'legacy', repeat: { pattern: '1 1 * * *' } });
    const counts: number[] = [];
    await schedule(observed(queue, counts));
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(1);
    expect(await queue.getRepeatableJobs()).toHaveLength(1);
    expect(await queue.getDelayed()).toHaveLength(1);
  });

  it.each(CASES)('a registration interrupted before the legacy entry is removed converges on the next boot: %s', async (label, jobName, schedule) => {
    const queue = open(label);
    await queue.add(jobName, {}, { jobId: 'legacy', repeat: { pattern: '1 1 * * *' } });
    const interrupted = new Proxy(queue, {
      get(target, prop) {
        if (prop === 'removeRepeatableByKey') return async () => { throw new Error('process died'); };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(schedule(interrupted)).rejects.toThrow('process died');
    expect(await queue.getRepeatableJobs()).toHaveLength(2);
    await schedule(queue);
    expect(await queue.getRepeatableJobs()).toHaveLength(1);
    expect(await queue.getDelayed()).toHaveLength(1);
  });

  it('removes the schedule when the upload cleanup is disabled', async () => {
    const queue = open('disabled');
    await scheduleSoftwareUploadSessionCleanup(queue);
    process.env.SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED = 'false';
    try {
      await scheduleSoftwareUploadSessionCleanup(queue);
    } finally {
      delete process.env.SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED;
    }
    expect(await queue.getRepeatableJobs()).toHaveLength(0);
  });
});
