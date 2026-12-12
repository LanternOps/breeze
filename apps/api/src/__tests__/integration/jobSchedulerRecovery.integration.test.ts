/**
 * #13592: job schedulers come back after Redis loses its data, without a
 * restart. Real Redis, because the bug is Redis state disappearing under a
 * live process; a mocked queue cannot lose it.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { REDIS_CLIENT_BASE_OPTIONS } from '../../services/redis';
import {
  checkJobSchedulers,
  recordSchedulersDuring,
  startJobSchedulerRecovery,
  stopJobSchedulerRecovery,
} from '../../services/jobSchedulerRecovery';

const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';
const EVERY = { every: 60_000 };

describe('job scheduler recovery', () => {
  let redis: Redis;
  let queue: Queue;

  const pendingJobs = () => queue.getJobCountByTypes('waiting', 'delayed', 'prioritized');
  const schedulerKeys = async (q = queue) => (await q.getJobSchedulers()).map((s) => s.key).sort();

  beforeEach(() => {
    redis = new Redis(REDIS_URL, { ...REDIS_CLIENT_BASE_OPTIONS, maxRetriesPerRequest: null });
    startJobSchedulerRecovery(redis);
    queue = new Queue(`jsr-${Date.now()}`, { connection: redis });
  });

  afterEach(async () => {
    stopJobSchedulerRecovery();
    await queue.close();
    await redis.quit();
  });

  it('re-registers both scheduler styles after FLUSHDB and leaves removed ones out', async () => {
    let release!: () => void;
    let late!: Promise<unknown>;
    const { legacy, legacyRemoved } = await recordSchedulersDuring(async () => {
      // Started in scope but runs after it closes, like a worker's processor.
      late = new Promise<void>((resolve) => (release = resolve)).then(() => queue.upsertJobScheduler('late', EVERY));
      const legacy = await queue.add('legacy', { n: 1 }, { repeat: EVERY });
      await queue.upsertJobScheduler('modern', EVERY, { name: 'modern', data: { n: 2 } });
      await queue.upsertJobScheduler('removed', EVERY);
      const legacyRemoved = await queue.add('legacy-removed', {}, { repeat: { every: 120_000 } });
      return { legacy, legacyRemoved };
    });
    // Removed outside the recording scope, as another code path would.
    await queue.removeJobScheduler('removed');
    await queue.removeRepeatableByKey(legacyRemoved.repeatJobKey!);
    // Registered outside the scope, like a scheduler a route creates for one run.
    await queue.upsertJobScheduler('unrecorded', EVERY);
    release();
    await late;
    // An update outside the scope replaces the recorded registration.
    await queue.upsertJobScheduler('modern', EVERY, { name: 'modern', data: { n: 3 } });

    const expected = [legacy.repeatJobKey!, 'modern'].sort();
    expect(await schedulerKeys()).toEqual([...expected, 'late', 'unrecorded'].sort());

    await redis.flushdb();
    expect(await schedulerKeys()).toEqual([]);

    await checkJobSchedulers();
    expect(await schedulerKeys()).toEqual(expected);
    expect((await queue.getJobScheduler('modern'))?.template?.data).toEqual({ n: 3 });
    // One next run per scheduler, so the recurring work resumes.
    expect(await pendingJobs()).toBe(2);
  });

  it('does not re-register the schedulers of a closed queue', async () => {
    const closed = new Queue(`jsr-closed-${Date.now()}`, { connection: redis });
    await recordSchedulersDuring(async () => {
      await closed.upsertJobScheduler('gone', EVERY);
      await queue.upsertJobScheduler('kept', EVERY);
    });
    await closed.close();

    await redis.flushdb();
    await checkJobSchedulers();

    expect(await schedulerKeys()).toEqual(['kept']);
    expect(await redis.keys(`bull:${closed.name}:*`)).toEqual([]);
  });

  it('skips the replay of a check in flight once recovery stops', async () => {
    await recordSchedulersDuring(() => queue.upsertJobScheduler('stopped', EVERY));
    await redis.flushdb();

    const check = checkJobSchedulers();
    stopJobSchedulerRecovery();
    await check;

    expect(await schedulerKeys()).toEqual([]);
  });
});
