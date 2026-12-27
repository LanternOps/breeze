import { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { recordSchedules, REMOVED_SCHEDULES_KEY } from './jobScheduleRecord';

/**
 * The behaviour against real Redis is in
 * `__tests__/integration/jobSchedulerLoss.integration.test.ts`.
 */
function setup() {
  const calls: string[] = [];
  const redis = {
    hset: vi.fn(async (_key: string, field: string, value: string) => void calls.push(`mark ${field} ${value}`)),
    hdel: vi.fn(async (_key: string, field: string) => void calls.push(`clear ${field}`)),
    expire: vi.fn(async () => 1),
  };
  class FakeQueue {
    name = 'sweeps';
    client = Promise.resolve(redis);
    async add(name: string, _data?: unknown, opts?: { repeat?: unknown }) {
      calls.push(`add ${name}`);
      return opts?.repeat ? { repeatJobKey: `key-of-${name}` } : {};
    }
    async upsertJobScheduler(id: string) {
      calls.push(`upsert ${id}`);
      return { repeatJobKey: id };
    }
    async removeJobScheduler(id: string) {
      calls.push(`remove ${id}`);
      return true;
    }
    async removeRepeatableByKey(key: string) {
      calls.push(`remove ${key}`);
      return true;
    }
  }
  const schedules = recordSchedules(FakeQueue as unknown as typeof Queue);
  return { calls, redis, schedules, queue: new FakeQueue() as unknown as Queue };
}

describe('recordSchedules', () => {
  it('finds every method it wraps on the installed BullMQ', () => {
    class OwnQueue extends Queue {}
    expect(() => recordSchedules(OwnQueue)).not.toThrow();
  });

  it('says so when BullMQ no longer has one of them', () => {
    class Renamed {
      add() {}
      upsertJobScheduler() {}
      removeJobScheduler() {}
    }
    expect(() => recordSchedules(Renamed as unknown as typeof Queue)).toThrow('removeRepeatableByKey');
  });

  it('passes a job without repeat straight through', async () => {
    const { calls, queue, schedules } = setup();
    await queue.add('one-time', {}, { jobId: 'a' });
    await queue.add('no-options', {});
    expect(calls).toEqual(['add one-time', 'add no-options']);
    expect(schedules.all()).toEqual([]);
  });

  it('records both ways to register, returns the job, and repeats the same call', async () => {
    const { calls, queue, schedules } = setup();
    const job = await queue.add('added', { a: 1 }, { repeat: { every: 1000 } });
    await queue.upsertJobScheduler('upserted', { pattern: '* * * * *' }, { name: 'job' });
    expect(job).toEqual({ repeatJobKey: 'key-of-added' });
    expect(schedules.all().map(({ key, label, definition }) => ({ key, label, definition }))).toEqual([
      { key: 'key-of-added', label: 'sweeps:added', definition: null },
      { key: 'upserted', label: 'sweeps:upserted', definition: '["* * * * *","",""]' },
    ]);
    calls.length = 0;
    for (const schedule of schedules.all()) await schedule.register();
    expect(calls.filter((call) => !call.startsWith('clear'))).toEqual(['add added', 'upsert upserted']);
    expect(schedules.all()).toHaveLength(2);
  });

  it('marks a removal before it happens, and makes it final once the process has started', async () => {
    const { calls, queue, redis, schedules } = setup();
    await queue.add('kept', {}, { repeat: { every: 1000 } });
    await queue.removeRepeatableByKey('key-of-kept');
    await queue.removeRepeatableByKey('dropped');
    expect(schedules.all()).toEqual([]);
    expect(calls.slice(-4)).toEqual(['mark sweeps:key-of-kept starting', 'remove key-of-kept', 'mark sweeps:dropped starting', 'remove dropped']);

    await queue.add('kept', {}, { repeat: { every: 1000 } });
    expect(calls.at(-1)).toBe('clear sweeps:key-of-kept');
    redis.hset.mockClear();
    await schedules.finishStart(redis as never);
    expect(redis.hset.mock.calls).toEqual([[REMOVED_SCHEDULES_KEY, { 'sweeps:dropped': 'final' }]]);

    await queue.removeJobScheduler('poll');
    expect(calls.slice(-2)).toEqual(['mark sweeps:poll final', 'remove poll']);
  });

  it('never fails the call because its own bookkeeping failed', async () => {
    const { queue, redis, schedules } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    redis.hset.mockRejectedValue(new Error('gone'));
    redis.hdel.mockRejectedValue(new Error('gone'));
    await expect(queue.add('added', {}, { repeat: { every: 1000 } })).resolves.toBeDefined();
    await expect(queue.removeRepeatableByKey('key-of-added')).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(schedules.all()).toEqual([]);
    warn.mockRestore();
  });

  it('keeps a schedule whose write failed, and rejects as BullMQ does', async () => {
    class Down {
      name = 'sweeps';
      async add() { throw new Error('connection lost'); }
      async upsertJobScheduler() { throw new Error('connection lost'); }
      async removeJobScheduler() { return true; }
      async removeRepeatableByKey() { return true; }
    }
    const schedules = recordSchedules(Down as unknown as typeof Queue);
    const queue = new Down() as unknown as Queue;
    await expect(queue.add('added', {}, { repeat: { every: 1000 } })).rejects.toThrow('connection lost');
    expect(schedules.all()).toMatchObject([{ key: null, registering: false }]);
  });
});
