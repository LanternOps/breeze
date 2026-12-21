import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queue } from 'bullmq';

// A fresh module per test: its registrations live for the process.
let registerScheduler: typeof import('./registerScheduler').registerScheduler;
let removeLegacyRepeatables: typeof import('./registerScheduler').removeLegacyRepeatables;
let replaySchedulers: typeof import('./registerScheduler').replaySchedulers;
beforeEach(async () => {
  vi.resetModules();
  ({ registerScheduler, removeLegacyRepeatables, replaySchedulers } = await import('./registerScheduler'));
});

const DAILY = { pattern: '17 3 * * *', tz: 'UTC' };
const JOB = { name: 'scan-orgs', data: { source: 'boot' }, opts: { removeOnComplete: { count: 10 } } };

/** An in-memory queue: what it holds is what Redis would. */
function fakeQueue(name: string) {
  const schedulers = new Set<string>();
  const fake = {
    name,
    closing: undefined as Promise<void> | undefined,
    schedulers,
    upsertJobScheduler: vi.fn(async (id: string, ..._rest: unknown[]) => void schedulers.add(id)),
    getJobScheduler: vi.fn(async (id: string) => (schedulers.has(id) ? { key: id } : undefined)),
  };
  return { fake, queue: fake as unknown as Queue };
}

describe('registerScheduler', () => {
  it('forwards the id, repeat options and job template once', async () => {
    const { fake, queue } = fakeQueue('forwards');
    await registerScheduler(queue, 'scan-orgs', DAILY, JOB);
    expect(fake.upsertJobScheduler.mock.calls).toEqual([['scan-orgs', DAILY, JOB]]);
  });

  it('replays only the schedulers that are missing, with the latest registration', async () => {
    const { fake, queue } = fakeQueue('replays');
    await registerScheduler(queue, 'kept', DAILY, JOB);
    await registerScheduler(queue, 'lost', { every: 30_000 }, JOB);
    await registerScheduler(queue, 'lost', { every: 60_000 }, JOB);
    fake.schedulers.delete('lost');
    fake.upsertJobScheduler.mockClear();

    expect(await replaySchedulers()).toBe(1);
    expect(fake.upsertJobScheduler.mock.calls).toEqual([['lost', { every: 60_000 }, JOB]]);
  });

  it('replays a registration whose first write failed', async () => {
    const { fake, queue } = fakeQueue('write-failed');
    fake.upsertJobScheduler.mockRejectedValueOnce(new Error('connection lost'));
    await expect(registerScheduler(queue, 'scan-orgs', DAILY, JOB)).rejects.toThrow('connection lost');

    expect(await replaySchedulers()).toBe(1);
    expect(fake.schedulers).toContain('scan-orgs');
  });

  it('does not replay into a closed queue', async () => {
    const { fake, queue } = fakeQueue('closed');
    await registerScheduler(queue, 'scan-orgs', DAILY, JOB);
    fake.schedulers.clear();
    fake.closing = Promise.resolve();

    expect(await replaySchedulers()).toBe(0);
  });
});

describe('removeLegacyRepeatables', () => {
  it('removes only legacy entries with a matching name and returns the count', async () => {
    const removeRepeatableByKey = vi.fn().mockResolvedValue(true);
    const queue = {
      name: 'legacy',
      removeRepeatableByKey,
      getRepeatableJobs: vi.fn().mockResolvedValue([
        { key: '0123456789abcdef0123456789abcdef', name: 'scan-orgs' },
        { key: 'scan-orgs::::17 3 * * *', name: 'scan-orgs' },
        { key: 'scan-orgs', name: 'scan-orgs' },
        { key: 'fedcba9876543210fedcba9876543210', name: 'other' },
      ]),
    } as unknown as Queue;

    expect(await removeLegacyRepeatables(queue, ['scan-orgs'])).toBe(2);
    expect(removeRepeatableByKey.mock.calls).toEqual([
      ['0123456789abcdef0123456789abcdef'],
      ['scan-orgs::::17 3 * * *'],
    ]);
  });
});
