import { describe, expect, it, vi } from 'vitest';
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
import { fetchWithAuth } from '@/stores/auth';
import { fetchRunDetail, toRunHistoryRun } from './automationRunData';

const skippedOf = (run: Record<string, unknown>) =>
  toRunHistoryRun({ id: 'run-1', triggeredBy: 'manual', ...run }, { id: 'a-1', name: 'Nightly' }).devicesSkipped;

/** The API stores no skipped count; the row shows one, so it is derived (#15407). */
describe('toRunHistoryRun — skipped devices', () => {
  it.each([
    ['every device skipped', { status: 'completed', devicesTargeted: 3, devicesSucceeded: 0, devicesFailed: 0 }, 3],
    ['some skipped', { status: 'completed', devicesTargeted: 3, devicesSucceeded: 2, devicesFailed: 0 }, 1],
    ['skipped beside failed', { status: 'partial', devicesTargeted: 4, devicesSucceeded: 1, devicesFailed: 1, devicesCancelled: 1 }, 1],
    ['none skipped', { status: 'completed', devicesTargeted: 2, devicesSucceeded: 2, devicesFailed: 0 }, 0],
    ['counts above the target', { status: 'completed', devicesTargeted: 1, devicesSucceeded: 2, devicesFailed: 0 }, 0],
  ])('%s', (_name, run, expected) => {
    expect(skippedOf(run)).toBe(expected);
  });

  // A run can be closed as failed before its devices were counted, and the API does
  // not say so: a failed run's remainder may never have started.
  it.each([
    ['closed without counts', { devicesTargeted: 50, devicesSucceeded: 0, devicesFailed: 0 }],
    ['closed after some failures were counted', { devicesTargeted: 50, devicesSucceeded: 0, devicesFailed: 2 }],
    ['every device failed', { devicesTargeted: 2, devicesSucceeded: 0, devicesFailed: 2 }],
  ])('a failed run claims no skipped devices: %s', (_name, counts) => {
    expect(skippedOf({ status: 'failed', ...counts })).toBe(0);
  });

  it.each(['running', 'cancelled', 'skipped'])('a %s run claims no skipped devices: the rest may be unfinished or never started', (status) => {
    expect(skippedOf({ status, devicesTargeted: 3, devicesSucceeded: 1, devicesFailed: 0 })).toBe(0);
  });
});

describe('fetchRunDetail: what a device row says', () => {
  const deviceStatus = async (status: string) => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({ deviceResults: [{ deviceId: 'd1', status }] })));
    return (await fetchRunDetail('run-1'))?.deviceResults[0]?.status;
  };

  it('a cancelled device is cancelled, not waiting', async () => {
    expect(await deviceStatus('cancelled')).toBe('cancelled');
  });

  it('a status this page does not know is still waiting', async () => {
    expect(await deviceStatus('something-new')).toBe('pending');
  });
});
