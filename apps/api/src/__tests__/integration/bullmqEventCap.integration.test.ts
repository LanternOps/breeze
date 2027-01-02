/**
 * BullMQ keeps about 10,000 old events per queue in Redis, and Breeze reads none
 * of them. patches/bullmq@5.81.2.patch lowers the default to 1,000. Carry the
 * change over to the BullMQ 6 upgrade (#10016).
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Queue } from 'bullmq';
import { Queue as EsmQueue } from 'bullmq/dist/esm/classes/queue.js';
import { Redis } from 'ioredis';

const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';
const NAME = 'event-cap-test';

describe.each([['CommonJS', Queue], ['ES module', EsmQueue]])('the event cap of a BullMQ queue (%s build)', (_build, QueueClass) => {
  let redis: Redis;
  let queues: Queue[];
  const open = async (maxLen?: number): Promise<Queue> => {
    const queue = new QueueClass(NAME, { connection: redis, ...(maxLen && { streams: { events: { maxLen } } }) });
    queues.push(queue);
    await queue.waitUntilReady();
    return queue;
  };
  const cap = () => redis.hget(`bull:${NAME}:meta`, 'opts.maxLenEvents');
  const events = () => redis.xlen(`bull:${NAME}:events`);

  beforeEach(() => {
    queues = [];
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  });
  afterEach(async () => {
    await queues[0]?.obliterate({ force: true });
    for (const queue of queues) await queue.close();
    await redis.quit();
  });

  it('is 1,000 by default', async () => {
    await open();
    await expect.poll(cap).toBe('1000');
  });

  it('is the value a queue asks for', async () => {
    await open(5_000);
    await expect.poll(cap).toBe('5000');
  });

  it('shrinks a stream from before the change with the next job', async () => {
    const before = await open(10_000);
    await expect.poll(cap).toBe('10000');
    // Each job adds two events: added and waiting.
    await before.addBulk(Array.from({ length: 2_000 }, () => ({ name: 'job', data: {} })));
    expect(await events()).toBeGreaterThan(3_900);

    const after = await open();
    await expect.poll(cap).toBe('1000');
    expect(await events()).toBeGreaterThan(3_900);
    await after.add('job', {});
    // Redis trims whole nodes of 100 entries.
    expect(await events()).toBeLessThanOrEqual(1_100);
  });
});
