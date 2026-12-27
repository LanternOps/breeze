/**
 * The check of the running servers on a real Redis (#15431, services/serverFeatures.ts):
 * real BullMQ workers with and without the name, and the note's times by the
 * clock of Redis. The feature and its queues are invented.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/serverFeatures.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { Queue, Worker, type WorkerOptions } from 'bullmq';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeInstanceRecord, instanceOwnerKey, registerInstance } from '../../services/instanceRegistry';
import { closeRedis, getBullMQConnection, getRedis, getRedisConnection } from '../../services/redis';
import { checkFeatureSupport, featureNoteReady, noteFeature, workerNameFor } from '../../services/serverFeatures';

const FEATURE = 'invented_feature';
const NAME = workerNameFor([FEATURE]);
const NOTE = `server-feature:${FEATURE}`;
const run = randomUUID().slice(0, 8);
const [ONE, TWO, MAYBE] = [`features-one-${run}`, `features-two-${run}`, `features-maybe-${run}`] as const;
const QUEUES = { atLeastOne: [ONE, TWO], ifAny: [MAYBE] };

const redis = () => getRedis()!;
const check = () => checkFeatureSupport(FEATURE, QUEUES);
const note = () => noteFeature(FEATURE, QUEUES);
const ready = () => featureNoteReady(FEATURE, QUEUES);
const nowMs = async () => { const [s, us] = await redis().time(); return Number(s) * 1000 + Math.floor(Number(us) / 1000); };
const times = async () => {
  const { since, checkedAt } = await redis().hgetall(NOTE);
  return { since: Number(since), checkedAt: Number(checkedAt) };
};
/** Make the note look `ms` older (or one of its times). */
const age = async (ms: number, ...fields: Array<'since' | 'checkedAt'>) => {
  for (const field of fields.length ? fields : ['since', 'checkedAt'] as const) await redis().hincrby(NOTE, field, -ms);
};

const workers: Worker[] = [];
async function startWorker(queue: string, name: string | undefined, processor = async () => {}, opts: Partial<WorkerOptions> = {}): Promise<Worker> {
  const worker = new Worker(queue, processor, { connection: getBullMQConnection(), ...opts, name });
  worker.on('error', () => {});
  workers.push(worker);
  await worker.waitUntilReady();
  return worker;
}

async function startApiProcess(record: Record<string, unknown> | string): Promise<string> {
  const id = randomUUID();
  await redis().set(instanceOwnerKey(id), typeof record === 'string' ? record : JSON.stringify(record), 'PX', 60_000);
  await registerInstance(id);
  return id;
}
const ownRecord = () => JSON.parse(encodeInstanceRecord('token')) as Record<string, unknown>;

/** The worker's blocking connection is named a moment after the worker is ready. */
const settles = (expected: unknown) => vi.waitFor(async () => expect(await check()).toEqual(expected), { timeout: 5_000, interval: 50 });

beforeEach(async () => {
  await startApiProcess({ ...ownRecord(), features: ['other', FEATURE] });
  await startWorker(ONE, NAME);
  await startWorker(TWO, workerNameFor(['other', FEATURE]));
  await settles({ ok: true });
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(workers.splice(0).map((worker) => worker.close(true)));
});
afterAll(() => closeRedis());

describe('who runs now', () => {
  it('one worker without the name on a queue is an old process, until it is gone', async () => {
    const old = await startWorker(ONE, undefined);
    await settles({ ok: false, reason: 'old_process' });
    await old.close();
    await settles({ ok: true });
    await startWorker(MAYBE, undefined);
    await settles({ ok: false, reason: 'old_process' });
  });

  it('a queue that must have a worker and has none is no_worker', async () => {
    await workers[1]!.close();
    await settles({ ok: false, reason: 'no_worker' });
  });

  it('a worker on another database number of the same Redis is not one of ours', async () => {
    const own = getRedisConnection().options;
    const other = { connection: { ...own, db: (own.db ?? 0) + 1 } };
    const listed = async (queue: string) => ((await redis().client('LIST')) as string).split('\n')
      .filter((line) => line.includes(` db=${other.connection.db} `) && line.includes(Buffer.from(queue).toString('base64'))).length;

    // An old one does not keep the answer at old_process.
    await startWorker(ONE, undefined, async () => {}, other);
    await vi.waitFor(async () => expect(await listed(ONE)).toBe(1), { timeout: 5_000, interval: 50 });
    expect(await check()).toEqual({ ok: true });

    // A named one does not stand in for a missing one.
    await startWorker(TWO, NAME, async () => {}, other);
    await vi.waitFor(async () => expect(await listed(TWO)).toBe(1), { timeout: 5_000, interval: 50 });
    await workers[1]!.close();
    await settles({ ok: false, reason: 'no_worker' });
  });

  it('one API process of another version is an old process', async () => {
    // This version names nothing yet, so its own record is one.
    const old = await startApiProcess(ownRecord());
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
    await redis().del(instanceOwnerKey(old));
    expect(await check()).toEqual({ ok: true });
    await startApiProcess(randomUUID());
    expect(await check()).toEqual({ ok: false, reason: 'old_process' });
  });

  it('no API process is no_process', async () => {
    await redis().flushdb();
    expect(await check()).toEqual({ ok: false, reason: 'no_process' });
  });

  it('a worker that is closing and still runs a job is not listed', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const started = vi.fn();
    const old = await startWorker(MAYBE, undefined, async () => { started(); await finished; });
    await settles({ ok: false, reason: 'old_process' });
    const queue = new Queue(MAYBE, { connection: getBullMQConnection() });
    let closed = false;
    try {
      await queue.add('job', {});
      await vi.waitFor(() => expect(started).toHaveBeenCalled(), { timeout: 5_000 });
      const closing = old.close().then(() => { closed = true; });
      await settles({ ok: true });
      expect(closed).toBe(false);
      expect(await queue.getActiveCount()).toBe(1);
      finish();
      await closing;
    } finally {
      finish();
      await queue.close();
    }
  });
});

describe('the note', () => {
  it('has the time of Redis and expires after 10 minutes', async () => {
    const before = await nowMs();
    await note();
    const { since, checkedAt } = await times();
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(await nowMs());
    expect(checkedAt).toBe(since);
    const ttl = await redis().pttl(NOTE);
    expect(ttl).toBeGreaterThan(590_000);
    expect(ttl).toBeLessThanOrEqual(600_000);
  });

  it('keeps since while the check stays true', async () => {
    await note();
    await age(170_000);
    const { since } = await times();
    await note();
    const after = await times();
    expect(after.since).toBe(since);
    expect(after.checkedAt).toBeGreaterThanOrEqual(since + 170_000);
    expect(await ready()).toEqual({ ok: true });
  });

  it('a gap of more than 180 seconds starts since again', async () => {
    await note();
    await age(181_000);
    await note();
    const { since, checkedAt } = await times();
    expect(since).toBe(checkedAt);
    expect(await ready()).toEqual({ ok: false, reason: 'too_soon' });
  });

  it.each([['since', 'x'], ['checkedAt', 'x'], ['checkedAt', '99999999999999']])('a note with %s = %s starts again and is not ready', async (field, value) => {
    await note();
    await age(130_000, 'since');
    await redis().hset(NOTE, field, value);
    expect(await ready()).toEqual({ ok: false, reason: 'too_soon' });
    await note();
    const after = await times();
    expect(after.since).toBe(after.checkedAt);
    expect(Math.abs(after.since - await nowMs())).toBeLessThan(10_000);
  });

  it('a failed check deletes the note', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await note();
    expect(await redis().exists(NOTE)).toBe(1);
    await startApiProcess(ownRecord());
    await note();
    expect(await redis().exists(NOTE)).toBe(0);
    warn.mockRestore();
  });

  it('a note that could not be deleted does not keep its old since', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await note();
    await age(130_000, 'since');
    const old = await startApiProcess(ownRecord());
    const del = vi.spyOn(redis(), 'del').mockRejectedValueOnce(new Error('down'));
    await note();
    expect(del).toHaveBeenCalledWith(NOTE);
    del.mockRestore();
    expect(await redis().exists(NOTE)).toBe(1);

    await redis().del(instanceOwnerKey(old));
    await note();
    const { since, checkedAt } = await times();
    expect(since).toBe(checkedAt);
    expect(await ready()).toEqual({ ok: false, reason: 'too_soon' });
    warn.mockRestore();
  });

  it('is too_soon without a note, before 120 seconds, and with a checkedAt older than 180 seconds', async () => {
    const tooSoon = { ok: false, reason: 'too_soon' };
    expect(await ready()).toEqual(tooSoon);
    await note();
    await age(110_000, 'since');
    expect(await ready()).toEqual(tooSoon);
    await age(10_000, 'since');
    expect(await ready()).toEqual({ ok: true });
    await age(170_000);
    expect(await ready()).toEqual({ ok: true });
    await age(10_001);
    expect(await ready()).toEqual(tooSoon);
  });

  it('is not ready when the note is good and an old process runs now', async () => {
    await note();
    await age(130_000, 'since');
    expect(await ready()).toEqual({ ok: true });
    await startWorker(TWO, undefined);
    await vi.waitFor(async () => expect(await ready()).toEqual({ ok: false, reason: 'old_process' }), { timeout: 5_000, interval: 50 });
  });

  it('a process with a wrong clock gives the same answer', async () => {
    await note();
    await age(130_000, 'since');
    const { since } = await times();
    for (const wrong of ['2001-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(wrong) });
      expect(await ready()).toEqual({ ok: true });
      await note();
      expect((await times()).since).toBe(since);
      vi.useRealTimers();
    }
  });
});
