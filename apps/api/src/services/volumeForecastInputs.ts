/**
 * Disk space over time (#13090): what the forecast is fed (spec §6.5, §8.1, §8.4).
 *
 * Shared by the history route and the nightly stored-forecast job, so both
 * agree on which volume is the system drive, which volume of an APFS
 * container carries the container's forecast, and how legacy (pre-recording)
 * system-drive days join a forecast.
 *
 * The four exports here are pure. The legacy read from `metric_rollups`
 * (`loadLegacySystemDrivePoints`) joins this file in a later wave.
 */
import { osRootScanPath } from '@breeze/shared';
import { MIN_WEEKLY_DIFFS, weeklyRates, type ForecastInput, type ForecastPoint } from './volumeForecast';

const MACOS_DATA_VOLUME = '/System/Volumes/Data';

/**
 * The system drive (§6.5 "Which volume"): the first volume flagged
 * `isOsVolume`; where the flag is unknown, `/System/Volumes/Data` on macOS
 * (falling back to `/` on a single-volume Mac, plan call P6), else the volume
 * keyed `osRootScanPath(osType)` (`C:\` on Windows, `/` elsewhere).
 */
export function resolveSystemVolume<T extends { volumeKey: string; mountPoint: string; isOsVolume: boolean | null }>(
  volumes: readonly T[], osType: unknown,
): T | null {
  const flagged = volumes.find((v) => v.isOsVolume === true);
  if (flagged) return flagged;
  const byKey = (key: string) => volumes.find((v) => v.volumeKey === key) ?? null;
  if (osType === 'macos') return byKey(MACOS_DATA_VOLUME) ?? byKey('/');
  return byKey(osRootScanPath(osType));
}

const APFS_SLICE_RE = /^(?:\/dev\/)?(disk\d+)s\d+(?:s\d+)*$/;

/** The APFS container of a backing device as gopsutil reports it: `disk3s5`, `/dev/disk3s1s1` → `disk3`. */
export function apfsContainerOf(backingDevice: string | null): string | null {
  if (!backingDevice) return null;
  return APFS_SLICE_RE.exec(backingDevice)?.[1] ?? null;
}

/**
 * Volume id → the id of the volume that carries its forecast (§8.4). APFS
 * volumes in one container share one free-space number, so on macOS one
 * volume per container carries the forecast: the system volume if it is in
 * the container, else the shortest mount point (ties by volume key). Every
 * other volume carries its own.
 */
export function pickForecastCarriers<T extends { id: string; backingDevice: string | null; volumeKey: string; mountPoint: string; isOsVolume: boolean | null }>(
  volumes: readonly T[], osType: unknown,
): Map<string, string> {
  const carriers = new Map<string, string>();
  if (osType !== 'macos') {
    for (const v of volumes) carriers.set(v.id, v.id);
    return carriers;
  }

  const system = resolveSystemVolume(volumes, osType);
  const groups = new Map<string, T[]>();
  for (const v of volumes) {
    const container = apfsContainerOf(v.backingDevice);
    if (container === null) {
      carriers.set(v.id, v.id);
      continue;
    }
    const group = groups.get(container);
    if (group) group.push(v);
    else groups.set(container, [v]);
  }

  for (const group of groups.values()) {
    const carrier = (system && group.includes(system))
      ? system
      : group.reduce((best, v) => {
        if (v.mountPoint.length !== best.mountPoint.length) return v.mountPoint.length < best.mountPoint.length ? v : best;
        return v.volumeKey.localeCompare(best.volumeKey) < 0 ? v : best;
      });
    for (const v of group) carriers.set(v.id, carrier.id);
  }
  return carriers;
}

function byDay(a: ForecastPoint, b: ForecastPoint): number {
  return a.day < b.day ? -1 : a.day > b.day ? 1 : 0;
}

/**
 * A volume's forecast input (§8.1). Recorded rows always count. Legacy
 * system-drive days (§6.5) are added only while the recorded days give fewer
 * than `MIN_WEEKLY_DIFFS` weekly differences, and only for days before the
 * first recorded day; a legacy day's space in use is today's capacity minus
 * its estimated free space, and a legacy day that estimates more free space
 * than today's capacity is dropped.
 */
export function buildForecastInput(args: {
  recorded: ReadonlyArray<{ day: string; totalBytes: number; freeBytes: number }>;
  legacy: ReadonlyArray<{ day: string; freeBytes: number }>;
  totalBytes: number; freeBytes: number; today: string;
}): ForecastInput {
  const { totalBytes, freeBytes, today } = args;
  const points: ForecastPoint[] = args.recorded.map((r) => ({
    day: r.day,
    inUseBytes: r.totalBytes - r.freeBytes,
    estimated: false,
  }));

  if (weeklyRates(points, today).length < MIN_WEEKLY_DIFFS) {
    const firstRecorded = points.reduce<string | null>((min, p) => (min === null || p.day < min ? p.day : min), null);
    for (const l of args.legacy) {
      if (firstRecorded !== null && l.day >= firstRecorded) continue;
      // More estimated free space than today's capacity (a smaller replacement
      // disk, or an estimate that is off) would be negative space in use and
      // bend the pace. Dropped, not clamped: a zero would read as an observation.
      if (l.freeBytes > totalBytes) continue;
      points.push({ day: l.day, inUseBytes: totalBytes - l.freeBytes, estimated: true });
    }
  }

  return { points: points.sort(byDay), totalBytes, freeBytes, today };
}
