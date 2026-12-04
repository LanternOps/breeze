import { normalizeScanPath } from '@breeze/shared';
import type { DiskReport } from './inventoryChildSync';
import { isScannableVolume, MAX_VOLUMES_PER_DEVICE } from './filesystemVolumes';

/**
 * Per-volume disk history, recorded at ingest (disk space over time, #13090,
 * spec 6.3). The agent's disk report, already sent every 15 minutes, is folded
 * into one `device_volume_usage_daily` row per fixed local volume per UTC day,
 * keyed on the durable `device_volumes` catalog.
 */

/** A device holds at most this many catalog rows, so a host that churns mount names cannot grow the tables without bound. */
export const MAX_CATALOG_VOLUMES_PER_DEVICE = 64;

// Column widths in device_volumes (db/schema/deviceVolumes.ts). A value that
// does not fit is nonsense from the agent, and the volume is skipped rather
// than failing the whole report's insert.
const MAX_MOUNT_POINT_LENGTH = 255;
const MAX_FS_TYPE_LENGTH = 50;
const MAX_BACKING_DEVICE_LENGTH = 255;

export interface RecordableVolume {
  /** `normalizeScanPath(osType, mountPoint)`. */
  volumeKey: string;
  mountPoint: string;
  fsType: string | null;
  backingDevice: string | null;
  isOsVolume: boolean | null;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

/** The agent sends GiB as float64 computed from exact byte counts; this recovers the bytes. */
export function gbToBytes(gb: number): number {
  return Math.round(gb * 2 ** 30);
}

/** `YYYY-MM-DD` of the instant's UTC calendar day. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function trimmedOrNull(value: string | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}

function usableSizes(disk: DiskReport): boolean {
  const { totalGb, usedGb, freeGb } = disk;
  if (![totalGb, usedGb, freeGb].every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
  return totalGb > 0 && usedGb >= 0 && freeGb >= 0 && freeGb <= totalGb && usedGb <= totalGb;
}

/** Which of two volumes on one backing device represents it: the OS volume, else the shortest mount point. */
function preferredOnDevice(a: RecordableVolume, b: RecordableVolume): RecordableVolume {
  if ((a.isOsVolume === true) !== (b.isOsVolume === true)) return a.isOsVolume === true ? a : b;
  if (a.mountPoint.length !== b.mountPoint.length) return a.mountPoint.length < b.mountPoint.length ? a : b;
  return a.mountPoint.localeCompare(b.mountPoint) <= 0 ? a : b;
}

/**
 * The volumes of a disk report that get a history: fixed local volumes
 * (`isScannableVolume`) with usable figures, one per volume key, one per
 * non-empty backing device (a btrfs or bind-mount host can report hundreds of
 * mount points on one device), at most `MAX_VOLUMES_PER_DEVICE`, OS volume
 * first. Never throws on agent input: a volume it cannot use is skipped.
 */
export function selectRecordableVolumes(disks: readonly DiskReport[], osType: unknown): RecordableVolume[] {
  const byKey = new Map<string, RecordableVolume>();
  for (const disk of disks) {
    if (typeof disk.mountPoint !== 'string' || disk.mountPoint.length > MAX_MOUNT_POINT_LENGTH) continue;
    if (!usableSizes(disk)) continue;
    const fsType = trimmedOrNull(disk.fsType);
    const backingDevice = trimmedOrNull(disk.device);
    if (fsType !== null && fsType.length > MAX_FS_TYPE_LENGTH) continue;
    if (backingDevice !== null && backingDevice.length > MAX_BACKING_DEVICE_LENGTH) continue;
    if (!isScannableVolume(disk, osType)) continue;

    const volumeKey = normalizeScanPath(osType, disk.mountPoint);
    if (volumeKey.length === 0 || volumeKey.length > MAX_MOUNT_POINT_LENGTH) continue;
    // Two mount points that normalise onto one key (`C:\` and `c:/`) are one
    // volume. First wins, as in listFilesystemVolumes.
    if (byKey.has(volumeKey)) continue;
    byKey.set(volumeKey, {
      volumeKey,
      mountPoint: disk.mountPoint,
      fsType,
      backingDevice,
      isOsVolume: disk.isOsVolume ?? null,
      totalBytes: gbToBytes(disk.totalGb),
      usedBytes: gbToBytes(disk.usedGb),
      freeBytes: gbToBytes(disk.freeGb),
    });
  }

  const byDevice = new Map<string, RecordableVolume>();
  const unbacked: RecordableVolume[] = [];
  for (const volume of byKey.values()) {
    if (volume.backingDevice === null) {
      unbacked.push(volume);
      continue;
    }
    const held = byDevice.get(volume.backingDevice);
    byDevice.set(volume.backingDevice, held ? preferredOnDevice(held, volume) : volume);
  }

  return [...byDevice.values(), ...unbacked]
    .sort((a, b) => {
      const aOs = a.isOsVolume === true;
      const bOs = b.isOsVolume === true;
      if (aOs !== bOs) return aOs ? -1 : 1;
      return a.volumeKey.localeCompare(b.volumeKey);
    })
    .slice(0, MAX_VOLUMES_PER_DEVICE);
}
