import type { Baseline } from './types';

/**
 * The stored schedule of a baseline as the server runs it: one that does not say
 * whether it is on is on, and one without an interval runs once a day.
 */
export function storedSchedule({ scanSchedule }: Pick<Baseline, 'scanSchedule'>): { enabled: boolean; intervalHours: number; nextScanAt: string | null } {
  return {
    enabled: scanSchedule?.enabled !== false,
    intervalHours: scanSchedule?.intervalHours ?? 24,
    nextScanAt: scanSchedule?.nextScanAt ?? null,
  };
}
