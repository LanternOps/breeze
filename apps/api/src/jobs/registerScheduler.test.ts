import { describe, expect, it, vi } from 'vitest';
import type { Queue } from 'bullmq';
import { registerScheduler, removeLegacyRepeatables } from './registerScheduler';

describe('registerScheduler', () => {
  it('forwards the id, repeat options and job template once', async () => {
    const upsertJobScheduler = vi.fn().mockResolvedValue({});
    const daily = { pattern: '17 3 * * *', tz: 'UTC' };
    const job = { name: 'scan-orgs', data: { source: 'boot' }, opts: { removeOnComplete: { count: 10 } } };
    await registerScheduler({ upsertJobScheduler } as unknown as Queue, 'scan-orgs', daily, job);
    expect(upsertJobScheduler.mock.calls).toEqual([['scan-orgs', daily, job]]);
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
