import { and, eq, inArray } from 'drizzle-orm';
import { db, withDbTransactionIfHeld, withSystemDbAccessContextIsolated } from '../../db';
import { reportBackupDbFallback } from './dbFallbackReport';
import { devices as devicesTable } from '../../db/schema';
import { resolveBackupConfigForDevice, type BackupAssignedDevice } from '../../services/featureConfigResolver';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_CRITICAL_TAGS = ['critical', 'tier0', 'tier1'];


function isUuid(value?: string | null): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function normalizeConfiguredTags(raw: string | undefined): Set<string> {
  const configured = raw
    ?.split(',')
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
  return new Set((configured && configured.length > 0 ? configured : DEFAULT_CRITICAL_TAGS));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hasCriticalMetadata(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;

  if (record.critical === true) return true;

  const normalized = [record.criticality, record.priority, record.tier]
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().toLowerCase());

  return normalized.some((entry) => entry === 'critical' || entry === 'tier0' || entry === 'tier1');
}

function hasCriticalPolicy(policy: Pick<BackupAssignedDevice, 'inlineSettings' | 'settings'>): boolean {
  return hasCriticalMetadata(policy.inlineSettings)
    || hasCriticalMetadata(policy.settings)
    || hasCriticalMetadata(policy.settings?.targets);
}

/**
 * A failed lookup answers "not critical", so a caller that reports a verdict passes
 * `onDbReadFailure` and must not treat that answer as known.
 */
export async function isCriticalBackupDevice(
  orgId: string,
  deviceId: string,
  onDbReadFailure?: () => void,
): Promise<boolean> {
  const criticalTags = normalizeConfiguredTags(process.env.BACKUP_CRITICAL_DEVICE_TAGS);

  if (isUuid(orgId) && isUuid(deviceId)) {
    try {
      const [device] = await withSystemDbAccessContextIsolated(() => db
        .select({ tags: devicesTable.tags })
        .from(devicesTable)
        .where(and(
          eq(devicesTable.id, deviceId),
          eq(devicesTable.orgId, orgId)
        ))
        .limit(1));

      if (device?.tags?.some((tag) => criticalTags.has(tag.trim().toLowerCase()))) {
        return true;
      }
    } catch (error) {
      reportBackupDbFallback('[backupVerification] Failed to read device tags for criticality', error);
      onDbReadFailure?.();
    }
  }

  try {
    const resolved = await withDbTransactionIfHeld(() => resolveBackupConfigForDevice(deviceId));
    return resolved ? hasCriticalPolicy(resolved) : false;
  } catch (error) {
    reportBackupDbFallback('[backupVerification] Failed to resolve backup criticality metadata', error);
    onDbReadFailure?.();
  }

  return false;
}

/**
 * `isCriticalBackupDevice` for many devices of one org. Tags are read once, and a
 * device in `assigned` is judged on the winning policy it already carries. Any other
 * device (decommissioned, or the assigned list could not be read) is resolved on its own.
 */
export async function findCriticalBackupDevices(
  orgId: string,
  deviceIds: readonly string[],
  assigned: readonly BackupAssignedDevice[],
  onDbReadFailure?: () => void,
): Promise<Set<string>> {
  const uniqueIds = new Set(deviceIds);
  const critical = new Set<string>();
  const criticalTags = normalizeConfiguredTags(process.env.BACKUP_CRITICAL_DEVICE_TAGS);
  const taggableIds = isUuid(orgId) ? [...uniqueIds].filter(isUuid) : [];

  if (taggableIds.length > 0) {
    try {
      const rows = await withSystemDbAccessContextIsolated(() => db
        .select({ id: devicesTable.id, tags: devicesTable.tags })
        .from(devicesTable)
        .where(and(
          eq(devicesTable.orgId, orgId),
          inArray(devicesTable.id, taggableIds)
        )));
      for (const row of rows) {
        if (row.tags?.some((tag) => criticalTags.has(tag.trim().toLowerCase()))) critical.add(row.id);
      }
    } catch (error) {
      reportBackupDbFallback('[backupVerification] Failed to read device tags for criticality', error);
      onDbReadFailure?.();
    }
  }

  const assignedById = new Map(assigned.map((device) => [device.deviceId, device]));
  for (const deviceId of uniqueIds) {
    if (critical.has(deviceId)) continue;
    const policy = assignedById.get(deviceId);
    if (policy ? hasCriticalPolicy(policy) : await isCriticalBackupDevice(orgId, deviceId, onDbReadFailure)) {
      critical.add(deviceId);
    }
  }
  return critical;
}
