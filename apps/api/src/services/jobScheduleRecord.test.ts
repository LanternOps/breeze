import { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { recordSchedules } from './jobScheduleRecord';

/**
 * The behaviour against real Redis is in
 * `__tests__/integration/jobSchedulerLoss.integration.test.ts`.
 */
const FAULT = { hit(): void {} };
const FAILING_IDS = new Set<string>();

function setup() {
  const calls: string[] = [];
  const short = (key: string) => key.replace('breeze:job-schedulers:removed:', '');
  const set = vi.fn(async (key: string, value: string, ..._options: unknown[]) => void calls.push(`mark ${short(key)} ${value}`));
  const del = vi.fn(async (key: string) => void calls.push(`clear ${short(key)}`));
  const pipelined: unknown[][] = [];
  const pipeline = () => ({ set: (...args: unknown[]) => void pipelined.push(args), exec: async () => pipelined.map(() => [null, 'OK']) });
  const redis = { set, del, pipeline };
  class FakeQueue {
    name = 'sweeps';
    client = Promise.resolve(redis);
    async add(name: string, _data?: unknown, opts?: { repeat?: { pattern?: string } }) {
      FAULT.hit();
      calls.push(`add ${name}`);
      if (opts?.repeat?.pattern === 'never') return undefined;
      return opts?.repeat ? { repeatJobKey: `key-of-${name}` } : {};
    }
    async upsertJobScheduler(id: string) {
      if (FAILING_IDS.has(id)) throw new Error('connection lost');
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
  return { calls, pipelined, redis, schedules, queue: new FakeQueue() as unknown as Queue };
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
    for (const schedule of schedules.all()) await schedule.register(true);
    expect(calls.filter((call) => !call.startsWith('clear'))).toEqual(['add added', 'upsert upserted']);
    expect(schedules.all()).toHaveLength(2);

    calls.length = 0;
    await schedules.all()[0]!.register(false);
    expect(calls).toEqual(['add added']);
  });

  it('marks a removal before it happens, and makes it final once the process has started', async () => {
    const { calls, pipelined, queue, redis, schedules } = setup();
    await queue.add('kept', {}, { repeat: { every: 1000 } });
    await queue.removeRepeatableByKey('key-of-kept');
    await queue.removeRepeatableByKey('dropped');
    expect(schedules.all()).toEqual([]);
    expect(calls.slice(-4)).toEqual(['mark sweeps:key-of-kept starting', 'remove key-of-kept', 'mark sweeps:dropped starting', 'remove dropped']);

    await queue.add('kept', {}, { repeat: { every: 1000 } });
    expect(calls.at(-1)).toBe('clear sweeps:key-of-kept');
    await schedules.finishStart(redis as never, false);
    // XX: only while nobody registered it again.
    expect(pipelined).toEqual([['breeze:job-schedulers:removed:sweeps:dropped', 'final', 'EX', 86400, 'XX']]);

    await queue.removeJobScheduler('poll');
    expect(calls.slice(-2)).toEqual(['mark sweeps:poll final', 'remove poll']);
  });

  it('leaves a removal undecided when a worker failed and its queue registered nothing', async () => {
    const { pipelined, queue, redis, schedules } = setup();
    await queue.removeRepeatableByKey('dropped');
    await schedules.finishStart(redis as never, true);
    expect(pipelined).toEqual([]);
  });

  it('leaves a removal undecided until a failed registration in its queue has succeeded, which ends it', async () => {
    const { calls, pipelined, queue, redis, schedules } = setup();
    await queue.removeRepeatableByKey('key-of-kept');
    await queue.removeRepeatableByKey('dropped');
    const add = vi.spyOn(FAULT, 'hit').mockImplementationOnce(() => { throw new Error('connection lost'); });
    await expect(queue.add('kept', {}, { repeat: { every: 1000 } })).rejects.toThrow('connection lost');
    add.mockRestore();
    const [kept] = schedules.all();
    expect(kept).toMatchObject({ key: null, registered: false });
    // Also when its worker caught the error, so that nothing says the start failed.
    await schedules.finishStart(redis as never, false);
    expect(pipelined).toEqual([]);

    await kept!.register(false);
    expect(calls.at(-1)).toBe('clear sweeps:key-of-kept');
    expect(kept).toMatchObject({ key: 'key-of-kept', registered: true });
    await schedules.finishStart(redis as never, true);
    expect(pipelined.map(([markKey]) => markKey)).toEqual(['breeze:job-schedulers:removed:sweeps:dropped']);
    await schedules.finishStart(redis as never, true);
    expect(pipelined).toHaveLength(1);
  });

  it('decides the other removals in a queue after three failures of a registration that BullMQ rejects', async () => {
    const { pipelined, queue, redis, schedules } = setup();
    vi.spyOn(FAULT, 'hit').mockImplementation(() => { throw new Error('Invalid explicit day of month definition'); });
    await queue.removeRepeatableByKey('dropped');
    await expect(queue.add('impossible', {}, { repeat: { every: 1000 } })).rejects.toThrow();
    for (let failures = 1; failures <= 3; failures += 1) {
      await schedules.finishStart(redis as never, false);
      expect(pipelined).toHaveLength(failures < 3 ? 0 : 1);
      await expect(schedules.all()[0]!.register(false)).rejects.toThrow();
    }
    vi.mocked(FAULT.hit).mockRestore();
  });

  it('never marks as gone what it still tries to register under the same id', async () => {
    const { pipelined, queue, redis, schedules } = setup();
    await queue.removeJobScheduler('sweep');
    FAILING_IDS.add('sweep');
    await expect(queue.upsertJobScheduler('sweep', { every: 1000 })).rejects.toThrow();
    for (let failures = 1; failures < 5; failures += 1) await expect(schedules.all()[0]!.register(false)).rejects.toThrow();
    await schedules.finishStart(redis as never, false);
    expect(pipelined).toEqual([]);
    expect(schedules.isRemovedHere(schedules.all()[0]!)).toBe(true);
    FAILING_IDS.clear();
  });

  it('forgets a schedule for which BullMQ found no run', async () => {
    const { queue, schedules } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(queue.add('never', {}, { repeat: { pattern: 'never' } })).resolves.toBeUndefined();
    expect(schedules.all()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sweeps:never has no next run'));
    warn.mockRestore();
  });

  it('never fails the call because its own bookkeeping failed', async () => {
    const { queue, redis, schedules } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    redis.set.mockRejectedValue(new Error('gone'));
    redis.del.mockRejectedValue(new Error('gone'));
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
