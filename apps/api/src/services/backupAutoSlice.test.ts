import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resolveBackupConfigForDevice = vi.hoisted(() => vi.fn());
vi.mock('./featureConfigResolver', () => ({ resolveBackupConfigForDevice }));

import { nextSkippedRetry } from './backupAutoSlice';

const NOW = new Date('2027-01-10T12:00:00Z');
const ONE_DAY_LATER = '2027-01-11T12:00:00.000Z';
const job = { deviceId: 'device-1', configId: 'config-1', featureLinkId: 'link-1' };

describe('nextSkippedRetry', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['its next run', {}, '2027-01-11T02:00:00.000Z'],
    // A stored value of another type: no run can be computed.
    ['one day for a numeric time', { time: 200 }, ONE_DAY_LATER],
    ['one day for a numeric zone', { timezone: 7 }, ONE_DAY_LATER],
    ['one day for a numeric window', { windowStart: 600, windowEnd: '05:00' }, ONE_DAY_LATER],
    ['one day without a schedule', { frequency: undefined }, ONE_DAY_LATER],
  ])('waits for %s', async (_label, over, expected) => {
    resolveBackupConfigForDevice.mockResolvedValueOnce({
      featureLinkId: 'link-1', configId: 'config-1', resolvedTimezone: 'UTC',
      settings: { schedule: { frequency: 'daily', time: '02:00', ...over } },
    });
    expect((await nextSkippedRetry(job as never, NOW)).toISOString()).toBe(expected);
  });

  it('waits one day when the device has another policy now', async () => {
    resolveBackupConfigForDevice.mockResolvedValueOnce({ featureLinkId: 'link-2', configId: 'config-1', settings: null });
    expect((await nextSkippedRetry(job as never, NOW)).toISOString()).toBe(ONE_DAY_LATER);
  });
});
