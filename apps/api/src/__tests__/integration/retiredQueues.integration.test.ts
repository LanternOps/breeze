/**
 * Queues that no code uses are emptied in small steps. Real Redis and BullMQ:
 * the point is what is left in Redis and that others are served meanwhile.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { RETIRED_QUEUES, cleanupRetiredQueues } from '../../jobs/retiredQueues';

const REDIS_URL = process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380';
const EVENTS = 'invoice-events';

describe('cleanupRetiredQueues', () => {
  let redis: Redis;
  let queues: Queue[];
  const open = (name: string): Queue => {
    const queue = new Queue(name, { connection: redis });
    queues.push(queue);
    return queue;
  };
  const keysOf = async (name: string): Promise<string[]> => (await redis.keys(`bull:${name}:*`)).sort();
  const fill = async (queue: Queue, count: number): Promise<void> => {
    for (let from = 0; from < count; from += 1000) {
      await queue.addBulk(Array.from({ length: Math.min(1000, count - from) }, (_, i) => ({ name: 'invoice.issued', data: { i: from + i } })));
    }
  };

  beforeEach(() => {
    queues = [];
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  });
  afterEach(async () => {
    for (const queue of queues) await queue.close();
    await redis.quit();
  });

  it('leaves nothing of any retired queue, and does not touch another one', async () => {
    for (const { name } of RETIRED_QUEUES) {
      const queue = open(name);
      await queue.add('waiting', {});
      await queue.add('delayed', {}, { delay: 60_000 });
      await queue.add('repeating', {}, { repeat: { every: 60_000 } });
    }
    const used = open('contract-events');
    await used.add('contract.activated', {});

    const result = await cleanupRetiredQueues();
    expect(result).toEqual(RETIRED_QUEUES.map(({ name }) => ({ queue: name, repeatablesRemoved: 1, jobsRemoved: 2 })));
    for (const { name } of RETIRED_QUEUES) expect(await keysOf(name)).toEqual([]);
    expect(await used.getWaitingCount()).toBe(1);

    expect(await cleanupRetiredQueues()).toEqual(RETIRED_QUEUES.map(({ name }) => ({ queue: name, repeatablesRemoved: 0, jobsRemoved: 0 })));
    for (const { name } of RETIRED_QUEUES) expect(await keysOf(name)).toEqual([]);
  });

  it('empties again what a process of the previous version wrote after that', async () => {
    const previousVersion = open(EVENTS);
    await previousVersion.add('invoice.issued', {});
    await cleanupRetiredQueues();
    await previousVersion.add('invoice.issued', {});
    await previousVersion.add('invoice.paid', {});
    const result = await cleanupRetiredQueues();
    expect(result).toContainEqual({ queue: EVENTS, repeatablesRemoved: 0, jobsRemoved: 2 });
    expect(await keysOf(EVENTS)).toEqual([]);
  });

  it('two processes may do it at the same time', async () => {
    await fill(open(EVENTS), 3000);
    const results = (await Promise.all([cleanupRetiredQueues(), cleanupRetiredQueues()])).flat();
    expect(results.filter(({ error }) => error)).toEqual([]);
    expect(await keysOf(EVENTS)).toEqual([]);
  });

  it('serves other clients while it empties a large queue', async () => {
    await fill(open(EVENTS), 20_000);
    const other = redis.duplicate({ commandTimeout: undefined });
    let done = false;
    let pings = 0;
    const cleanup = cleanupRetiredQueues().finally(() => { done = true; });
    while (!done) {
      await other.ping();
      pings += 1;
    }
    const result = await cleanup;
    await other.quit();
    expect(result).toContainEqual({ queue: EVENTS, repeatablesRemoved: 0, jobsRemoved: 20_000 });
    expect(await keysOf(EVENTS)).toEqual([]);
    // One call per 200 jobs: many answers in between. Emptied in one call, there would be about one.
    expect(pings).toBeGreaterThan(50);
  });
});
