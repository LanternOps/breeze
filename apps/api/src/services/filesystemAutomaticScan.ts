/**
 * When an automatic disk scan of a nearly full device may start (#15467).
 *
 * One complete scan is enough while little changes, so inside the interval
 * only two things start another one: a scan whose chain of runs stopped at a
 * checkpoint is continued, and a complete scan is repeated when the used share of the volume
 * moved. `loadAutomaticScanFacts` reads everything the answer needs in ONE
 * statement, because it runs on heartbeats; `decideAutomaticScan` is pure.
 */
import { and, eq, sql } from 'drizzle-orm';
import { normalizeScanPath } from '@breeze/shared';
import { db } from '../db';
import {
  deviceCommands, deviceDisks, deviceFilesystemScanState, deviceFilesystemSnapshots, devices,
} from '../db/schema';
import { CommandTypes } from './commandTypes';

/** Automatic scans run beside the user's work; a scan a person starts keeps its own number. */
export const AUTOMATIC_SCAN_WORKERS = 2;

/** Change of a volume's used share, in points, from which its last full scan no longer describes it. */
export const FULL_RESCAN_DELTA_PERCENT = 3;

/**
 * Least time after the end of the last scan before a heartbeat continues a
 * chain that stopped, whatever the interval, or repeats a complete scan early.
 * The runs of a chain that goes on are not held back by it: the result of one
 * queues the next (`handleFilesystemAnalysisCommandResult`).
 */
export const EARLY_SCAN_MIN_QUIET_MS = 2 * 60 * 60 * 1000;

/** Age from which a checkpoint no longer describes the disk and is dropped. */
export const CHECKPOINT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type DiskUsage = { mountPoint: string; usedPercent: number | null };

/**
 * The used share of the scanned volume from the device's own `device_disks`
 * rows. No match means no figure: another disk's is never taken instead.
 */
export function volumeUsedPercent(osType: unknown, scanPath: string, disks: readonly DiskUsage[]): number | null {
  const disk = disks.find((row) => normalizeScanPath(osType, row.mountPoint) === scanPath);
  return typeof disk?.usedPercent === 'number' ? disk.usedPercent : null;
}

/**
 * How far two shares of 0 to 100 can be off after a `real` column each: such a
 * number is off by at most 2^-17 there, stored and printed.
 */
const REAL_COLUMN_TOLERANCE = 2 ** -16;

/** True when both figures exist and differ by `points` or more. */
function movedByAtLeast(current: number | null, baseline: number | null, points: number): boolean {
  if (current === null || baseline === null) return false;
  // 64.02 - 61.02 is a hair under 3 in floating point.
  return Math.abs(current - baseline) >= points - REAL_COLUMN_TOLERANCE;
}

export interface AutomaticScanFacts {
  /** Newest snapshot of the device, any volume. */
  lastSnapshotAt: Date | null;
  /** A scan of the device is waiting for it or running on it, any volume. */
  scanInFlight: boolean;
  /** When the newest scan command of the device was queued, any volume. */
  lastCommandAt: Date | null;
  /** When the last scan command of the device ended, any volume (queued, if it has no end). */
  lastCommandEndedAt: Date | null;
  /** The two newest scan commands of the scanned volume, newest first. */
  volumeRuns: Array<{ id: string; resumeAttempt: unknown }>;
  /**
   * Newest snapshot of the scanned volume. A result writes it together with the
   * checkpoint, so it is the checkpoint's age. The state row's updated_at is
   * not: queueing a scan moves it, also when that scan then fails.
   */
  volumeSnapshotAt: Date | null;
  hasCheckpoint: boolean;
  lastBaselineCompletedAt: Date | null;
  lastAppliedCommandId: string | null;
  lastDiskUsedPercent: number | null;
  disks: DiskUsage[];
}

export type AutomaticScanDecision =
  | { due: false }
  /** `resume`: continue from the stored checkpoint. Otherwise start at the root. */
  | { due: true; resume: boolean; resumeAttempt: number };

const NOT_DUE: AutomaticScanDecision = { due: false };

export function decideAutomaticScan(
  facts: AutomaticScanFacts,
  options: { osType: unknown; scanPath: string; now: number; intervalMs: number; maxResumeRuns: number },
): AutomaticScanDecision {
  const { osType, scanPath, now, intervalMs, maxResumeRuns } = options;

  // Somebody's scan is queued or running: the agent runs one at a time, and a
  // new command would make that scan's result look superseded.
  if (facts.scanInFlight) return NOT_DUE;

  const resumable = facts.hasCheckpoint
    && facts.volumeSnapshotAt !== null
    && now - facts.volumeSnapshotAt.getTime() <= CHECKPOINT_MAX_AGE_MS;

  const lastStartMs = Math.max(facts.lastSnapshotAt?.getTime() ?? 0, facts.lastCommandAt?.getTime() ?? 0);
  const lastEndMs = Math.max(lastStartMs, facts.lastCommandEndedAt?.getTime() ?? 0);
  const quiet = now - lastEndMs >= EARLY_SCAN_MIN_QUIET_MS;
  if (now - lastStartMs > intervalMs) {
    // The interval is over: a scan is due whatever happened before, and a chain
    // that had used up its runs gets a new allowance. An interval can be as
    // short as five minutes; a continuation still waits, a new scan does not.
    if (resumable && !quiet) return NOT_DUE;
    return { due: true, resume: resumable, resumeAttempt: 0 };
  }

  if (!quiet) return NOT_DUE;

  // A run that failed, or completed without a usable result, leaves no snapshot
  // and does not become the applied command. One such run is tried again; after
  // two in a row the device waits for the interval, so a scan that always fails
  // is not repeated every two hours.
  if (!facts.volumeRuns.some((run) => run.id === facts.lastAppliedCommandId)) return NOT_DUE;

  if (facts.hasCheckpoint) {
    if (!resumable) return NOT_DUE;
    const lastAttempt = Math.max(0, Math.trunc(Number(facts.volumeRuns[0]?.resumeAttempt)) || 0);
    // The run limit is used up: wait for the interval.
    if (lastAttempt >= maxResumeRuns) return NOT_DUE;
    return { due: true, resume: true, resumeAttempt: lastAttempt + 1 };
  }

  // The stored figure and the current one both come from the volume's own
  // device_disks row. The heartbeat's percentage is not used: it can be computed
  // differently and can be of another volume.
  if (
    facts.lastBaselineCompletedAt !== null
    && movedByAtLeast(volumeUsedPercent(osType, scanPath, facts.disks), facts.lastDiskUsedPercent, FULL_RESCAN_DELTA_PERCENT)
  ) {
    return { due: true, resume: false, resumeAttempt: 0 };
  }
  return NOT_DUE;
}

/**
 * How a stored command can have written a volume that is `scanPath` in the
 * normal form. Commands of today carry the normal form, older ones what the
 * caller sent, or no path at all. `normalizeScanPath` decides, as it does for
 * the result: nothing else gets into the list. A scan written in a way that is
 * not in it (dot segments, mixed separators) is continued after the interval.
 */
export function scanPathSpellings(osType: unknown, scanPath: string): string[] {
  const slashed = scanPath.replaceAll('\\', '/');
  const forms = [scanPath, slashed].flatMap((path) => {
    const separator = path.includes('/') ? '/' : '\\';
    const base = path.replace(/[\\/]+$/, '');
    return ['', separator, separator + separator].map((end) => base + end);
  });
  const lowerDrive = forms.map((path) => path.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()));
  // '' stands for a command without a path.
  return [...new Set([...forms, ...lowerDrive, ''])].filter((path) => normalizeScanPath(osType, path) === scanPath);
}

// Written into the statement, not sent as a parameter: a prepared statement can
// get a plan for any value, which cannot use the index of this type's commands.
const SCAN_TYPE = sql.raw(`'${CommandTypes.FILESYSTEM_ANALYSIS}'`);

export function automaticScanFactsQuery(deviceId: string, osType: unknown, scanPath: string) {
  const spellings = sql.join(scanPathSpellings(osType, scanPath).map((path) => sql`${path}`), sql`, `);
  return db
    .select({
      lastSnapshotAt: sql<Date | null>`(
        SELECT max(s.captured_at) FROM ${deviceFilesystemSnapshots} s WHERE s.device_id = ${deviceId}
      )`.mapWith(deviceFilesystemSnapshots.capturedAt),
      volumeSnapshotAt: sql<Date | null>`(
        SELECT max(s.captured_at) FROM ${deviceFilesystemSnapshots} s
        WHERE s.device_id = ${deviceId} AND s.scan_path = ${scanPath}
      )`.mapWith(deviceFilesystemSnapshots.capturedAt),
      scanInFlight: sql<boolean>`scans.in_flight`,
      lastCommandAt: sql<Date | null>`scans.last_at`.mapWith(deviceCommands.createdAt),
      lastCommandEndedAt: sql<Date | null>`scans.last_ended_at`.mapWith(deviceCommands.createdAt),
      // The volume is in the key of the index, so scans of other volumes are
      // never read, however many there are: a continuation carries a long list
      // of folders. Two per spelling, then the two newest of these: every
      // spelling is one search in the index. The key holds 200 characters,
      // hence the second comparison.
      volumeRuns: sql<AutomaticScanFacts['volumeRuns']>`(
        SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'resumeAttempt', v.payload->'resumeAttempt')
          ORDER BY v.created_at DESC), '[]'::jsonb)
        FROM (
          SELECT r.id, r.payload, r.created_at
          FROM unnest(ARRAY[${spellings}]::text[]) AS spelling(path)
          CROSS JOIN LATERAL (
            SELECT c.id, c.payload, c.created_at FROM ${deviceCommands} c
            WHERE c.device_id = ${deviceId} AND c.type = ${SCAN_TYPE}
              AND left(coalesce(c.payload->>'path', ''), 200) = left(spelling.path, 200)
              AND coalesce(c.payload->>'path', '') = spelling.path
            ORDER BY c.created_at DESC LIMIT 2
          ) r
          ORDER BY r.created_at DESC LIMIT 2
        ) v
      )`,
      hasCheckpoint: sql<boolean>`CASE
        WHEN jsonb_typeof(${deviceFilesystemScanState.checkpoint}->'pendingDirs') = 'array'
        THEN jsonb_array_length(${deviceFilesystemScanState.checkpoint}->'pendingDirs') > 0
        ELSE false END`,
      lastBaselineCompletedAt: deviceFilesystemScanState.lastBaselineCompletedAt,
      lastAppliedCommandId: deviceFilesystemScanState.lastAppliedCommandId,
      lastDiskUsedPercent: deviceFilesystemScanState.lastDiskUsedPercent,
      disks: sql<DiskUsage[]>`(
        SELECT coalesce(jsonb_agg(jsonb_build_object('mountPoint', d.mount_point, 'usedPercent', d.used_percent)), '[]'::jsonb)
        FROM ${deviceDisks} d WHERE d.device_id = ${deviceId}
      )`,
    })
    .from(devices)
    .leftJoin(deviceFilesystemScanState, and(
      eq(deviceFilesystemScanState.deviceId, devices.id),
      eq(deviceFilesystemScanState.scanPath, scanPath),
    ))
    // One read of the device's scans, by the index of volumeRuns; no payload.
    .innerJoin(sql`LATERAL (
      SELECT coalesce(bool_or(c.status IN ('pending', 'sent')), false) AS in_flight,
        max(c.created_at) AS last_at,
        max(coalesce(c.completed_at, c.created_at)) AS last_ended_at
      FROM ${deviceCommands} c WHERE c.device_id = ${deviceId} AND c.type = ${SCAN_TYPE}
    ) scans`, sql`true`)
    .where(eq(devices.id, deviceId))
    .limit(1);
}

/** Null when the device row is gone. */
export async function loadAutomaticScanFacts(deviceId: string, osType: unknown, scanPath: string): Promise<AutomaticScanFacts | null> {
  const [row] = await automaticScanFactsQuery(deviceId, osType, scanPath);
  return row ?? null;
}
