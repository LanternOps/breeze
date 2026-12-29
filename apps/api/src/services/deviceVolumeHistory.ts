import { normalizeScanPath } from '@breeze/shared';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { deviceVolumes, deviceVolumeUsageDaily } from '../db/schema';
import { safeErrorMessage } from './aiModels/safeDbError';
import type { DiskReport } from './inventoryChildSync';
import { isScannableVolume, MAX_VOLUMES_PER_DEVICE } from './filesystemVolumes';
import { captureException } from './sentry';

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

/** A full catalog drops a volume only when it has not been recorded for more than this many days. */
const CATALOG_EVICT_AFTER_DAYS = 30;
const DAY_MS = 86_400_000;

// A full catalog with a volume that keeps reporting would otherwise warn on
// every report (~96 a day). Warn once per device per UTC day per process.
const catalogFullWarnedOn = new Map<string, string>();
const MAX_CATALOG_FULL_WARNINGS_TRACKED = 10_000;

function warnCatalogFull(deviceId: string, today: string, skipped: number): void {
  if (catalogFullWarnedOn.get(deviceId) === today) return;
  if (catalogFullWarnedOn.size >= MAX_CATALOG_FULL_WARNINGS_TRACKED) catalogFullWarnedOn.clear();
  catalogFullWarnedOn.set(deviceId, today);
  console.warn(
    `[DeviceVolumeHistory] catalog full for device ${deviceId}: ${skipped} volume(s) not recorded`
    + ` (limit ${MAX_CATALOG_VOLUMES_PER_DEVICE})`,
  );
}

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

/** Postgres refuses NUL in text; such a string would fail the device's whole insert. */
const hasNul = (value: string | undefined) => typeof value === 'string' && value.includes('\u0000');

function trimmedOrNull(value: string | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}

function usableSizes(disk: DiskReport): boolean {
  const { totalGb, usedGb, freeGb } = disk;
  if (![totalGb, usedGb, freeGb].every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
  return totalGb > 0 && usedGb >= 0 && freeGb >= 0 && freeGb <= totalGb && usedGb <= totalGb
    // Exact as a JS number, and far inside bigint: a value past it (8 PiB) is
    // not a real disk, and would otherwise fail the whole device's insert.
    && gbToBytes(totalGb) <= Number.MAX_SAFE_INTEGER;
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
    if (hasNul(disk.mountPoint) || hasNul(disk.fsType) || hasNul(disk.device)) continue;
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

export interface RecordingDevice {
  id: string;
  orgId: string;
  osType: unknown;
}

interface CatalogEntry {
  id: string;
  orgId: string;
  deviceId: string;
  volumeKey: string;
  lastRecordedOn: string;
}

// Built on use, not at import: the agent inventory route imports this module,
// and suites that mock `db/schema` without these tables must still load it.
const catalogColumns = () => ({
  id: deviceVolumes.id,
  orgId: deviceVolumes.orgId,
  deviceId: deviceVolumes.deviceId,
  volumeKey: deviceVolumes.volumeKey,
  lastRecordedOn: deviceVolumes.lastRecordedOn,
});

function readCatalog(deviceId: string): Promise<CatalogEntry[]> {
  return db.select(catalogColumns()).from(deviceVolumes).where(eq(deviceVolumes.deviceId, deviceId));
}

/**
 * Record today's usage for each recordable volume of a disk report that has
 * no row for today yet (spec 6.3). Insert-only: the first report of the UTC
 * day wins, and on every later report of the day this is one indexed catalog
 * read and no write.
 *
 * Runs on the ambient `db`, so it joins the caller's transaction or savepoint,
 * and throws on a database error (`recordDeviceVolumeUsageIsolated` is the
 * wrapper that does not). Correctness does not depend on the caller holding
 * the per-device inventory lock: both inserts are `ON CONFLICT DO NOTHING` and
 * the catalog update is guarded by `last_recorded_on < today`, so a retried or
 * overlapping report writes nothing twice and raises nothing. The catalog
 * bound is exact only under that lock (the agent route holds it); two
 * unlocked writers could each add a row past it.
 *
 * `now` is the API's receipt time; "today" is its UTC day.
 */
export async function recordDeviceVolumeUsage(
  device: RecordingDevice,
  disks: readonly DiskReport[],
  now: Date,
): Promise<{ recorded: number; catalogFull: boolean }> {
  const volumes = selectRecordableVolumes(disks, device.osType);
  if (volumes.length === 0) return { recorded: 0, catalogFull: false };

  const today = utcDay(now);
  let catalog = await readCatalog(device.id);
  const byKey = new Map(catalog.map((row) => [row.volumeKey, row]));

  // `volumes` is OS volume first, so a full catalog admits the OS volume first.
  const unseen = volumes.filter((volume) => !byKey.has(volume.volumeKey));
  let catalogFull = false;
  const inserted = new Map<string, CatalogEntry>();
  if (unseen.length > 0) {
    let room = MAX_CATALOG_VOLUMES_PER_DEVICE - catalog.length;
    if (room < unseen.length) {
      // Make room only by dropping volumes unseen for more than 30 days, and
      // never one this report carries. Its history goes with it (FK cascade).
      const evictBefore = utcDay(new Date(Date.parse(`${today}T00:00:00Z`) - CATALOG_EVICT_AFTER_DAYS * DAY_MS));
      const reported = new Set(volumes.map((volume) => volume.volumeKey));
      const evictable = catalog
        .filter((row) => row.lastRecordedOn < evictBefore && !reported.has(row.volumeKey))
        .sort((a, b) => a.lastRecordedOn.localeCompare(b.lastRecordedOn) || a.id.localeCompare(b.id))
        .slice(0, unseen.length - Math.max(room, 0));
      if (evictable.length > 0) {
        const evicted = await db.delete(deviceVolumes)
          .where(and(
            eq(deviceVolumes.deviceId, device.id),
            inArray(deviceVolumes.id, evictable.map((row) => row.id)),
            lt(deviceVolumes.lastRecordedOn, evictBefore),
          ))
          .returning({ id: deviceVolumes.id });
        room += evicted.length;
      }
    }

    const admitted = unseen.slice(0, Math.max(room, 0));
    const skipped = unseen.length - admitted.length;
    if (skipped > 0) {
      catalogFull = true;
      warnCatalogFull(device.id, today, skipped);
    }

    if (admitted.length > 0) {
      const rows = await db.insert(deviceVolumes)
        .values(admitted.map((volume) => ({
          orgId: device.orgId,
          deviceId: device.id,
          volumeKey: volume.volumeKey,
          mountPoint: volume.mountPoint,
          fsType: volume.fsType,
          backingDevice: volume.backingDevice,
          isOsVolume: volume.isOsVolume,
          firstRecordedOn: today,
          lastRecordedOn: today,
          createdAt: now,
          updatedAt: now,
        })))
        .onConflictDoNothing({ target: [deviceVolumes.deviceId, deviceVolumes.volumeKey] })
        .returning(catalogColumns());
      for (const row of rows) inserted.set(row.volumeKey, row);
      if (rows.length < admitted.length) {
        // An overlapping report inserted the rest first. Re-read so its rows
        // (already recorded today) resolve to their ids and are left alone.
        catalog = await readCatalog(device.id);
        for (const row of catalog) if (!inserted.has(row.volumeKey)) byKey.set(row.volumeKey, row);
      }
    }
  }

  // Due: a volume inserted just now, or one whose catalog row was last
  // recorded before today (a later day, from a clock gone backwards, is not).
  const due: Array<{ volume: RecordableVolume; entry: CatalogEntry; isNew: boolean }> = [];
  for (const volume of volumes) {
    const fresh = inserted.get(volume.volumeKey);
    if (fresh) {
      due.push({ volume, entry: fresh, isNew: true });
      continue;
    }
    const entry = byKey.get(volume.volumeKey);
    if (entry && entry.lastRecordedOn < today) due.push({ volume, entry, isNew: false });
  }
  if (due.length === 0) return { recorded: 0, catalogFull };

  // Org and device come from the catalog row itself: the history row's volume
  // key (volume_id, device_id) refuses any other device's volume.
  const recordedRows = await db.insert(deviceVolumeUsageDaily)
    .values(due.map(({ volume, entry }) => ({
      orgId: entry.orgId,
      deviceId: entry.deviceId,
      volumeId: entry.id,
      sampleDay: today,
      observedAt: now,
      totalBytes: volume.totalBytes,
      usedBytes: volume.usedBytes,
      freeBytes: volume.freeBytes,
    })))
    .onConflictDoNothing({ target: [deviceVolumeUsageDaily.volumeId, deviceVolumeUsageDaily.sampleDay] })
    .returning({ volumeId: deviceVolumeUsageDaily.volumeId });

  const existing = due.filter((item) => !item.isNew);
  if (existing.length > 0) {
    const values = existing.map(({ volume, entry }) => sql`(${entry.id}::uuid, ${volume.mountPoint}::varchar,
      ${volume.fsType}::varchar, ${volume.backingDevice}::varchar, ${volume.isOsVolume}::boolean)`);
    // Guarded so an overlapping report, or a clock gone backwards, changes nothing.
    await db.execute(sql`UPDATE device_volumes AS d SET
        last_recorded_on = ${today}::date, mount_point = v.mount_point, fs_type = v.fs_type,
        backing_device = v.backing_device, is_os_volume = v.is_os_volume, updated_at = ${now.toISOString()}::timestamptz
      FROM (VALUES ${sql.join(values, sql`, `)}) AS v(id, mount_point, fs_type, backing_device, is_os_volume)
      WHERE d.id = v.id AND d.device_id = ${device.id}::uuid AND d.last_recorded_on < ${today}::date`);
  }

  return { recorded: recordedRows.length, catalogFull };
}

/**
 * `recordDeviceVolumeUsage` for the agent disk route. Never throws: recording
 * history must never fail the inventory report or roll back its `device_disks`
 * write (spec 6.3).
 *
 * The call runs in its own savepoint (`withDbTransaction`) with the catch
 * OUTSIDE it, so a failed statement rolls back only the recording and leaves
 * the request transaction usable. A catch inside the savepoint, or a raw
 * SAVEPOINT, would leave postgres.js holding the error and turn the route's
 * 200 into a 500 at commit (docs/agents/tenancy-rls.md, #11203). Callers must
 * await it in sequence, never beside sibling statements in a Promise.all.
 *
 * Must run inside a held DB context. The agent route runs in the request-long
 * org context, which still holds the per-device inventory lock the preceding
 * `syncDeviceDisks` took, so overlapping reports for one device record in turn.
 */
export async function recordDeviceVolumeUsageIsolated(
  device: RecordingDevice,
  disks: readonly DiskReport[],
  now: Date,
): Promise<void> {
  try {
    // Nothing recordable (an empty or network-only report): skip the
    // savepoint and its two round trips.
    if (selectRecordableVolumes(disks, device.osType).length === 0) return;
    await withDbTransaction(() => recordDeviceVolumeUsage(device, disks, now));
  } catch (err) {
    console.error(
      `[DeviceVolumeHistory] failed to record usage for device ${device.id}: ${safeErrorMessage(err)}`,
    );
    // Only allowlisted tags survive the Sentry scrubber; the fingerprint is
    // fixed literals so this site groups as one issue.
    captureException(err, undefined, { org_id: device.orgId }, {
      fingerprint: ['device-volume-history', 'record-failed'],
    });
  }
}
