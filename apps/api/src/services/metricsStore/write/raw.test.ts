import { beforeEach, describe, expect, it, vi } from 'vitest';

const { insert, values } = vi.hoisted(() => {
  const values = vi.fn(async () => undefined);
  return { values, insert: vi.fn(() => ({ values })) };
});
vi.mock('../../../db', () => ({ db: { insert } }));

import { deviceMetrics, deviceProcessSamples } from '../../../db/schema';
import { recordProcessSample, recordSample } from './raw';

const TIMESTAMP = new Date('2026-12-15T00:00:00Z');

describe('raw sample writers', () => {
  beforeEach(() => { insert.mockClear(); values.mockReset(); values.mockResolvedValue(undefined); });

  it('recordSample inserts the sample as given and names the table it wrote', async () => {
    const sample = {
      deviceId: 'd', orgId: 'o', timestamp: TIMESTAMP,
      cpuPercent: 1, ramPercent: 2, ramUsedMb: 3, diskPercent: 4, diskUsedGb: 5, diskReadBps: 6n,
    };
    await expect(recordSample(sample)).resolves.toEqual({ table: 'device_metrics', rows: 1 });
    expect(insert).toHaveBeenCalledExactlyOnceWith(deviceMetrics);
    expect(values).toHaveBeenCalledExactlyOnceWith(sample);
  });

  it('recordProcessSample inserts the sample as given and names the table it wrote', async () => {
    const sample = { deviceId: 'd', orgId: 'o', timestamp: TIMESTAMP, agentTimestamp: TIMESTAMP, topProcesses: [] };
    await expect(recordProcessSample(sample)).resolves.toEqual({ table: 'device_process_samples', rows: 1 });
    expect(insert).toHaveBeenCalledExactlyOnceWith(deviceProcessSamples);
    expect(values).toHaveBeenCalledExactlyOnceWith(sample);
  });

  // No catch here: the caller's transaction must fail with the insert.
  it.each([
    ['recordSample', () => recordSample({} as never)],
    ['recordProcessSample', () => recordProcessSample({} as never)],
  ])('%s lets a failed insert reach the caller', async (_name, write) => {
    values.mockRejectedValue(new Error('insert failed'));
    await expect(write()).rejects.toThrow('insert failed');
  });
});
