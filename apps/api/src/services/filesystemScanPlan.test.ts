import { describe, expect, it } from 'vitest';
import { planFilesystemScan } from './filesystemScanPlan';

const done = { lastBaselineCompletedAt: new Date('2026-09-01T00:00:00Z'), lastDiskUsedPercent: 50, checkpoint: {}, hotDirectories: ['C:\\Users', 'C:\\Windows'] };
const plan = (over: Record<string, unknown> = {}, args: Partial<Parameters<typeof planFilesystemScan>[0]> = {}) =>
  planFilesystemScan({ strategy: 'auto', isVolumeRoot: true, usedPercent: 51, scanState: { ...done, ...over }, ...args });

describe('planFilesystemScan', () => {
  it('auto reads only the largest folders of a volume that was read whole and has hardly changed', () => {
    expect(plan()).toEqual({ scanMode: 'incremental', targetDirectories: ['C:\\Users', 'C:\\Windows'] });
    expect(plan({ hotDirectories: Array.from({ length: 24 }, (_, i) => `D:\\${i}`) }).targetDirectories).toHaveLength(12);
  });

  it.each([
    ['it was never read whole', { lastBaselineCompletedAt: null }, {}],
    ['its use changed', { lastDiskUsedPercent: 40 }, {}],
    ['its use is not known', {}, { usedPercent: null }],
    ['no largest folders are known', { hotDirectories: [] }, {}],
    ['the path is no volume', {}, { isVolumeRoot: false }],
    ['a full scan is asked for', {}, { strategy: 'baseline' as const }],
  ])('reads everything when %s', (_name, state, args) => {
    expect(plan(state, args)).toEqual({ scanMode: 'baseline' });
  });

  it('continues a full scan that stopped, also when a full scan is asked for', () => {
    const checkpoint = { pendingDirs: [{ path: 'C:\\x', depth: 1 }] };
    const expected = { scanMode: 'baseline', checkpoint };
    expect(plan({ checkpoint })).toEqual(expected);
    expect(plan({ checkpoint }, { strategy: 'baseline' })).toEqual(expected);
  });

  it('incremental reads the largest folders without a look at the rest, and everything when there are none', () => {
    expect(plan({ lastDiskUsedPercent: 1 }, { strategy: 'incremental' }).scanMode).toBe('incremental');
    expect(plan({ hotDirectories: [] }, { strategy: 'incremental' })).toEqual({ scanMode: 'baseline' });
  });

  it('reads everything of a volume without any state', () => {
    expect(planFilesystemScan({ strategy: 'auto', isVolumeRoot: true, usedPercent: 51, scanState: null })).toEqual({ scanMode: 'baseline' });
  });
});
