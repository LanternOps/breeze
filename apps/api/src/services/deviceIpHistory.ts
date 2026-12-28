import { isIP } from 'node:net';
import { and, asc, eq, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransactionIfHeld } from '../db';
import { deviceIpHistory } from '../db/schema';
import { envInt } from '../utils/envInt';
import { checkAndConsumeIngestQuota, peekIngestQuota } from './ingestQuota';
import { getRedis } from './redis';

/**
 * Most active address rows one device keeps. A report names at most 100
 * entries in each list, so current + changed can name 200 addresses, and an
 * honest device's active set mirrors its current list (a heavily virtualised
 * host: tens of interfaces, an IPv4 and a few IPv6 addresses each). The extra
 * headroom absorbs removals the agent never reported (a lost state file).
 *
 * Past the limit the least recently seen rows that the report does not name
 * are deactivated: the newest report is the best account of what the device
 * has now, a row nobody has reported for longest is the likeliest to be stale,
 * and a deactivated row then ages out through the inactive-row retention job.
 */
export const DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT = 256;

/**
 * A report that changes nothing only refreshes `last_seen`, and only for rows
 * last seen at least this long ago, so a run of identical reports costs one
 * statement that usually writes nothing.
 */
export const IP_HISTORY_LAST_SEEN_REFRESH_MS = 30_000;

/**
 * Most new address rows one device adds in a UTC day. An honest agent adds a
 * row only when an address appears that is not already active, i.e. on a
 * network change: a laptop that roams, sleeps and reconnects its VPN all day
 * changes networks every few minutes at most, with an IPv4 address, a stable
 * and a temporary IPv6 address and a VPN address each time, about 1,200 rows.
 * The limit sits above that and far below what the request limits admit.
 *
 * At the limit a new address is recorded over the device's oldest inactive
 * row instead of adding one, so the current addresses stay right while the
 * device's total rows stop growing.
 */
export const IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY = envInt('IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY', 2_000);

const NEW_ROW_QUOTA_PREFIX = 'ip_history_new_rows';

/** Reports dated earlier than this are treated as dated now. */
const IP_HISTORY_MAX_REPORT_AGE_MS = 24 * 60 * 60 * 1000;

const ASSIGNMENT_TYPES = ['dhcp', 'static', 'vpn', 'link-local', 'unknown'] as const;
type AssignmentType = (typeof ASSIGNMENT_TYPES)[number];
type IpType = 'ipv4' | 'ipv6';

interface NormalizedDeviceIPHistoryEntry {
  interfaceName: string;
  ipAddress: string;
  ipType: IpType;
  assignmentType: AssignmentType;
  macAddress: string | null;
  subnetMask: string | null;
  gateway: string | null;
  dnsServers: string[];
}

export interface DeviceIPHistoryEntryInput {
  interfaceName: string;
  ipAddress: string;
  ipType?: string;
  assignmentType?: string;
  macAddress?: string | null;
  subnetMask?: string | null;
  gateway?: string | null;
  dnsServers?: string[] | null;
}

export interface DeviceIPHistoryUpdateInput {
  deviceId?: string;
  currentIPs?: DeviceIPHistoryEntryInput[];
  changedIPs?: DeviceIPHistoryEntryInput[];
  removedIPs?: DeviceIPHistoryEntryInput[];
  detectedAt?: string;
}

function clamp(value: string, maxLen: number): string {
  return value.slice(0, maxLen);
}

function normalizeOptionalString(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return clamp(trimmed, maxLen);
}

function normalizeIPAddress(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const withoutZone = trimmed.includes('%')
    ? trimmed.slice(0, Math.max(trimmed.indexOf('%'), 0))
    : trimmed;

  const parsed = isIP(withoutZone);
  if (parsed === 0) {
    console.debug(`[DeviceIpHistory] dropping invalid IP address: ${value}`);
    return null;
  }

  return parsed === 6 ? withoutZone.toLowerCase() : withoutZone;
}

function normalizeIpType(value: string | undefined, ipAddress: string): IpType {
  const inferred = isIP(ipAddress);
  if (inferred === 6) return 'ipv6';
  if (inferred === 4) return 'ipv4';
  return value?.trim().toLowerCase() === 'ipv6' ? 'ipv6' : 'ipv4';
}

function normalizeAssignmentType(value: string | undefined): AssignmentType {
  const normalized = value?.trim().toLowerCase();
  return (ASSIGNMENT_TYPES as readonly string[]).includes(normalized ?? '')
    ? (normalized as AssignmentType)
    : 'unknown';
}

function normalizeDnsServers(value: string[] | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => normalizeIPAddress(entry))
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, 8);
}

function normalizeEntry(entry: DeviceIPHistoryEntryInput | undefined): NormalizedDeviceIPHistoryEntry | null {
  if (!entry || typeof entry.interfaceName !== 'string' || typeof entry.ipAddress !== 'string') {
    return null;
  }

  const interfaceName = entry.interfaceName.trim();
  const ipAddress = normalizeIPAddress(entry.ipAddress);
  if (!interfaceName || !ipAddress) {
    return null;
  }

  return {
    interfaceName: clamp(interfaceName, 100),
    ipAddress: clamp(ipAddress, 45),
    ipType: normalizeIpType(entry.ipType, ipAddress),
    assignmentType: normalizeAssignmentType(entry.assignmentType),
    macAddress: normalizeOptionalString(entry.macAddress, 64),
    subnetMask: normalizeOptionalString(entry.subnetMask, 45),
    gateway: normalizeOptionalString(entry.gateway, 45),
    dnsServers: normalizeDnsServers(entry.dnsServers),
  };
}

function dedupeEntries(entries: DeviceIPHistoryEntryInput[] | undefined): NormalizedDeviceIPHistoryEntry[] {
  if (!entries || entries.length === 0) return [];

  const byKey = new Map<string, NormalizedDeviceIPHistoryEntry>();
  for (const entry of entries) {
    const normalized = normalizeEntry(entry);
    if (!normalized) continue;
    const key = `${normalized.interfaceName}|${normalized.ipAddress}|${normalized.ipType}`;
    byKey.set(key, normalized);
  }
  return Array.from(byKey.values());
}

/**
 * The report's own timestamp, never later than the server clock. It becomes
 * `first_seen`, `last_seen` and `deactivated_at`; a future `deactivated_at`
 * would keep an inactive row out of the retention job's reach.
 */
function parseDetectedAt(value: string | undefined): Date {
  const now = new Date();
  if (!value) return now;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    console.warn(`[DeviceIpHistory] invalid detectedAt timestamp: ${value.slice(0, 64)}`);
    return now;
  }
  if (parsed.getTime() > now.getTime() || parsed.getTime() < now.getTime() - IP_HISTORY_MAX_REPORT_AGE_MS) return now;
  return parsed;
}

/**
 * Whether this device may add new address rows today. Called by each door
 * before it opens its DB context (no Redis round trip inside a transaction).
 *
 * Fails closed: when the counter cannot be read the report is processed as
 * at the limit. That mode still records every current address (over the
 * device's oldest inactive rows), so an honest device loses only its oldest
 * inactive history during an outage, while socket heartbeats, whose frame
 * budget does not depend on Redis, cannot add rows without limit.
 */
export async function checkIpHistoryNewRowBudget(deviceId: string): Promise<boolean> {
  const peek = await peekIngestQuota({
    redis: getRedis(),
    prefix: NEW_ROW_QUOTA_PREFIX,
    scope: 'device',
    id: deviceId,
    maxRows: IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY,
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
  if (peek.checked && !peek.allowed) {
    console.warn(
      `[IPHistory] device ${deviceId} reached its daily limit of ${IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY} new address rows; ` +
      'new addresses replace its oldest inactive rows until the next UTC day',
    );
  }
  return peek.checked && peek.allowed;
}

/** Charges rows actually inserted. Called after the door's DB context ends. */
export async function recordIpHistoryNewRows(deviceId: string, rows: number): Promise<void> {
  if (rows <= 0) return;
  await checkAndConsumeIngestQuota({
    redis: getRedis(),
    prefix: NEW_ROW_QUOTA_PREFIX,
    scope: 'device',
    id: deviceId,
    rows,
    bytes: 0,
    maxRows: IP_HISTORY_MAX_NEW_ROWS_PER_DEVICE_PER_DAY,
    maxBytes: Number.MAX_SAFE_INTEGER,
  });
}

/**
 * The common report: nothing changed or removed, only the addresses still
 * held. Refreshes `last_seen` for those that are active and were last seen at
 * least IP_HISTORY_LAST_SEEN_REFRESH_MS ago, without reading the active set
 * or taking the per-device lock. Returns false when the device has no active row
 * at all, so the caller seeds it from the report.
 */
async function refreshCurrentAddresses(
  deviceId: string,
  currentIPs: NormalizedDeviceIPHistoryEntry[],
  detectedAt: Date,
): Promise<boolean> {
  const keyConditions = buildOrCondition(currentIPs.map((current) =>
    and(
      eq(deviceIpHistory.interfaceName, current.interfaceName),
      eq(deviceIpHistory.ipAddress, current.ipAddress),
      eq(deviceIpHistory.ipType, current.ipType),
    )!
  ));
  const touched = await db
    .update(deviceIpHistory)
    .set({ lastSeen: detectedAt, updatedAt: detectedAt })
    .where(and(
      eq(deviceIpHistory.deviceId, deviceId),
      eq(deviceIpHistory.isActive, true),
      lt(deviceIpHistory.lastSeen, new Date(detectedAt.getTime() - IP_HISTORY_LAST_SEEN_REFRESH_MS)),
      keyConditions,
    ))
    .returning({ id: deviceIpHistory.id });
  if (touched.length > 0) return true;

  const [anyActive] = await db
    .select({ id: deviceIpHistory.id })
    .from(deviceIpHistory)
    .where(and(eq(deviceIpHistory.deviceId, deviceId), eq(deviceIpHistory.isActive, true)))
    .limit(1);
  return Boolean(anyActive);
}

function exactKey(entry: Pick<NormalizedDeviceIPHistoryEntry, 'interfaceName' | 'ipAddress' | 'ipType'>): string {
  return `${entry.interfaceName}|${entry.ipAddress}|${entry.ipType}`;
}

function buildOrCondition(conditions: SQL[]): SQL | undefined {
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return or(...conditions);
}

export interface DeviceIPHistoryUpdateOptions {
  /**
   * From checkIpHistoryNewRowBudget. False (the default) records new
   * addresses over the device's oldest inactive rows first and inserts only
   * when none is left, so the device's rows stay bounded.
   */
  newRowsAllowed?: boolean;
}

export async function processDeviceIPHistoryUpdate(
  deviceId: string,
  orgId: string,
  update: DeviceIPHistoryUpdateInput,
  options: DeviceIPHistoryUpdateOptions = {},
): Promise<{ insertedRows: number }> {
  const removedIPs = dedupeEntries(update.removedIPs);
  let changedIPs = dedupeEntries(update.changedIPs);
  const currentIPs = dedupeEntries(update.currentIPs);
  let insertedRows = 0;

  if (removedIPs.length === 0 && changedIPs.length === 0 && currentIPs.length === 0) {
    return { insertedRows };
  }

  const detectedAt = parseDetectedAt(update.detectedAt);

  try {
  // Callers catch this function's failure while they hold a request or agent
  // transaction, so every statement here, the refresh included, runs in one
  // savepoint: a failure stops there instead of aborting the caller's work.
  await withDbTransactionIfHeld(async () => {
  if (removedIPs.length === 0 && changedIPs.length === 0) {
    if (await refreshCurrentAddresses(deviceId, currentIPs, detectedAt)) return;
  }

  await db.transaction(async (tx) => {
    // One writer per device at a time, so concurrent reports (socket and
    // HTTP, or two replicas) cannot each pass the active-row limit check.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`device_ip_history:${deviceId}`}, 0))`);

    // Bounded by DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT (plus one report's worth).
    const activeRows: Array<{ id: string; interfaceName: string; ipAddress: string; ipType: string; lastSeen?: Date | null }> = await tx
      .select({
        id: deviceIpHistory.id,
        interfaceName: deviceIpHistory.interfaceName,
        ipAddress: deviceIpHistory.ipAddress,
        ipType: deviceIpHistory.ipType,
        lastSeen: deviceIpHistory.lastSeen,
      })
      .from(deviceIpHistory)
      .where(
        and(
          eq(deviceIpHistory.deviceId, deviceId),
          eq(deviceIpHistory.isActive, true)
        )
      );

    const activeByExactKey = new Map<string, { id: string; interfaceName: string; ipAddress: string; ipType: string }>();

    for (const row of activeRows) {
      const key = `${row.interfaceName}|${row.ipAddress}|${row.ipType}`;
      activeByExactKey.set(key, row);
    }

    // Bootstrap: if the DB has no active records but the agent reports currentIPs,
    // treat all currentIPs as new so initial records get seeded.
    // Seeding takes no budget check (the door checks only reports that
    // name changes), so it always reuses inactive rows first.
    let newRowsAllowed = options.newRowsAllowed === true;
    if (activeByExactKey.size === 0 && currentIPs.length > 0 && changedIPs.length === 0) {
      console.log(`[IPHistory] Bootstrap: seeding ${currentIPs.length} initial IP record(s) for device ${deviceId}`);
      changedIPs = currentIPs;
      newRowsAllowed = false;
    }

    const deactivateIds = new Set<string>();

    for (const removed of removedIPs) {
      const existing = activeByExactKey.get(exactKey(removed));
      if (existing) {
        deactivateIds.add(existing.id);
      }
    }

    const existingChanged: Array<{ id: string; entry: NormalizedDeviceIPHistoryEntry }> = [];
    const newChanged: NormalizedDeviceIPHistoryEntry[] = [];

    for (const changed of changedIPs) {
      const existing = activeByExactKey.get(exactKey(changed));
      if (existing) {
        existingChanged.push({ id: existing.id, entry: changed });
        continue;
      }

      newChanged.push(changed);
    }

    // Over the daily new-row limit: the oldest inactive rows (read before
    // this report deactivates anything) take the new addresses instead of
    // new rows. With none left, rows are inserted: the device then has no
    // inactive rows, so its rows are bounded by the active limit plus what
    // this report deactivates.
    let reusable: Array<{ id: string }> = [];
    if (!newRowsAllowed && newChanged.length > 0) {
      reusable = await tx
        .select({ id: deviceIpHistory.id })
        .from(deviceIpHistory)
        .where(and(eq(deviceIpHistory.deviceId, deviceId), eq(deviceIpHistory.isActive, false)))
        .orderBy(asc(deviceIpHistory.deactivatedAt), asc(deviceIpHistory.id))
        .limit(newChanged.length)
        // The oldest inactive rows are exactly what the retention job deletes,
        // and it does not take the per-device lock: hold these until commit.
        .for('update');
    }

    // Active-row limit: make room by deactivating the least recently seen
    // rows this report does not name. The report names at most 200 addresses,
    // well under the limit, so its own entries always fit.
    const evictIds: string[] = [];
    const activeAfter = activeRows.length - deactivateIds.size + newChanged.length;
    if (activeAfter > DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT) {
      const reported = new Set([...currentIPs, ...changedIPs].map(exactKey));
      const candidates = activeRows
        .filter((row) => !deactivateIds.has(row.id) && !reported.has(`${row.interfaceName}|${row.ipAddress}|${row.ipType}`))
        .sort((a, b) => {
          const byLastSeen = (a.lastSeen?.getTime() ?? 0) - (b.lastSeen?.getTime() ?? 0);
          return byLastSeen !== 0 ? byLastSeen : a.id.localeCompare(b.id);
        });
      for (const row of candidates.slice(0, activeAfter - DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT)) {
        evictIds.push(row.id);
      }
      console.warn(
        `[IPHistory] device ${deviceId} reached ${DEVICE_IP_HISTORY_ACTIVE_ROW_LIMIT} active addresses; ` +
        `deactivating ${evictIds.length} least recently seen`,
      );
    }

    if (evictIds.length > 0) {
      // Not seen now, so last_seen stays as it was.
      await tx
        .update(deviceIpHistory)
        .set({
          isActive: false,
          deactivatedAt: detectedAt,
          updatedAt: detectedAt,
        })
        .where(
          and(
            eq(deviceIpHistory.deviceId, deviceId),
            inArray(deviceIpHistory.id, evictIds)
          )
        );
    }

    if (deactivateIds.size > 0) {
      const ids = Array.from(deactivateIds);
      await tx
        .update(deviceIpHistory)
        .set({
          isActive: false,
          deactivatedAt: detectedAt,
          lastSeen: detectedAt,
          updatedAt: detectedAt,
        })
        .where(
          and(
            eq(deviceIpHistory.deviceId, deviceId),
            inArray(deviceIpHistory.id, ids)
          )
        );
    }

    for (const item of existingChanged) {
      await tx
        .update(deviceIpHistory)
        .set({
          assignmentType: item.entry.assignmentType,
          macAddress: item.entry.macAddress,
          subnetMask: item.entry.subnetMask,
          gateway: item.entry.gateway,
          dnsServers: item.entry.dnsServers,
          lastSeen: detectedAt,
          updatedAt: detectedAt,
        })
        .where(eq(deviceIpHistory.id, item.id));
    }

    const reused = newChanged.slice(0, reusable.length);
    // A reuse candidate that is gone by its update (deleted before the lock
    // was taken) records its entry as a new row instead of dropping it.
    const notReused: NormalizedDeviceIPHistoryEntry[] = [];
    for (const [i, entry] of reused.entries()) {
      const [matched] = await tx
        .update(deviceIpHistory)
        .set({
          interfaceName: entry.interfaceName,
          ipAddress: entry.ipAddress,
          ipType: entry.ipType,
          assignmentType: entry.assignmentType,
          macAddress: entry.macAddress,
          subnetMask: entry.subnetMask,
          gateway: entry.gateway,
          dnsServers: entry.dnsServers,
          firstSeen: detectedAt,
          lastSeen: detectedAt,
          isActive: true,
          deactivatedAt: null,
          updatedAt: detectedAt,
        })
        .where(and(eq(deviceIpHistory.id, reusable[i]!.id), eq(deviceIpHistory.deviceId, deviceId)))
        .returning({ id: deviceIpHistory.id });
      if (!matched) notReused.push(entry);
    }

    const toInsert = [...notReused, ...newChanged.slice(reusable.length)];
    if (toInsert.length > 0) {
      await tx.insert(deviceIpHistory).values(
        toInsert.map((entry) => ({
          deviceId,
          orgId,
          interfaceName: entry.interfaceName,
          ipAddress: entry.ipAddress,
          ipType: entry.ipType,
          assignmentType: entry.assignmentType,
          macAddress: entry.macAddress,
          subnetMask: entry.subnetMask,
          gateway: entry.gateway,
          dnsServers: entry.dnsServers,
          firstSeen: detectedAt,
          lastSeen: detectedAt,
          isActive: true,
          updatedAt: detectedAt,
        }))
      );
      insertedRows = toInsert.length;
    }

    const currentConditions: SQL[] = currentIPs.map((current) =>
      and(
        eq(deviceIpHistory.deviceId, deviceId),
        eq(deviceIpHistory.interfaceName, current.interfaceName),
        eq(deviceIpHistory.ipAddress, current.ipAddress),
        eq(deviceIpHistory.ipType, current.ipType),
        eq(deviceIpHistory.isActive, true)
      )!
    );

    const currentWhere = buildOrCondition(currentConditions);
    if (currentWhere) {
      await tx
        .update(deviceIpHistory)
        .set({
          lastSeen: detectedAt,
          updatedAt: detectedAt,
        })
        .where(currentWhere);
    }
  });
  });
  } catch (err) {
    const errorCode = (err as Record<string, unknown>)?.code ?? 'UNKNOWN';
    console.error(
      `[DeviceIpHistory] Transaction failed for device=${deviceId} org=${orgId} ` +
      `(changed=${changedIPs.length} removed=${removedIPs.length} current=${currentIPs.length} dbError=${errorCode})`,
      err
    );
    throw err;
  }
  return { insertedRows };
}
