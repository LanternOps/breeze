/**
 * What the next scan of a path reads: the whole of it, or only the largest
 * folders that earlier scans found. `POST /filesystem/scan` starts what this
 * says, and `GET /filesystem/volumes` says it before anyone starts a scan.
 */
import { readCheckpointPendingDirectories, readHotDirectories } from './filesystemAnalysis';
import { FULL_RESCAN_DELTA_PERCENT } from './filesystemAutomaticScan';

export type FilesystemScanStrategy = 'auto' | 'baseline' | 'incremental';

export interface FilesystemScanPlan {
  scanMode: 'baseline' | 'incremental';
  /** The only folders an incremental scan reads. */
  targetDirectories?: string[];
  /** What an earlier full scan left open; this one goes on from there. */
  checkpoint?: { pendingDirs: Array<{ path: string; depth: number }> };
}

const MAX_TARGET_DIRECTORIES = 12;

export function planFilesystemScan({ strategy, isVolumeRoot, usedPercent, scanState }: {
  strategy: FilesystemScanStrategy;
  /** Subdirectories are not roots: nothing stored speaks for them. */
  isVolumeRoot: boolean;
  /** Of this volume, never of the fullest disk. `null`: not known, so there is nothing to compare. */
  usedPercent: number | null;
  scanState: {
    lastBaselineCompletedAt: Date | null;
    lastDiskUsedPercent: number | null;
    checkpoint: unknown;
    hotDirectories: unknown;
  } | null | undefined;
}): FilesystemScanPlan {
  const pendingDirs = readCheckpointPendingDirectories(scanState?.checkpoint, 50_000);
  const baseline: FilesystemScanPlan = pendingDirs.length > 0
    ? { scanMode: 'baseline', checkpoint: { pendingDirs } }
    : { scanMode: 'baseline' };
  if (strategy === 'baseline') return baseline;
  if (strategy === 'auto') {
    if (!isVolumeRoot || pendingDirs.length > 0 || !scanState?.lastBaselineCompletedAt) return baseline;
    const before = scanState.lastDiskUsedPercent;
    if (usedPercent == null || before == null || Math.abs(usedPercent - before) > FULL_RESCAN_DELTA_PERCENT) return baseline;
  }
  const targetDirectories = readHotDirectories(scanState?.hotDirectories, MAX_TARGET_DIRECTORIES);
  return targetDirectories.length > 0 ? { scanMode: 'incremental', targetDirectories } : baseline;
}
