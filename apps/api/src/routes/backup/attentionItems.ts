import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../../db';
import { backupConfigs, backupJobs, devices } from '../../db/schema';
import { laterCheckpointSql, unpromotedPartSql } from '../../services/backupSeedProtection';
import { intentionalSeedStop } from '../../services/backupSeedOutcome';
import { latestBackupRunWindowOrder } from '../../services/backupJobOrdering';
import {
  classifyBackupFailureDetail,
  splitReparseSkipNotice,
  stripInlineIndexDropNote,
  stripInternalTagPrefix,
  type BackupFailureCategory,
  type BackupFailureCause,
} from '@breeze/shared';
import { getLargeBackupAttention, getProviderAttentionItems } from '../../services/backupHealthReadModel';
import {
  DESTINATION_LOOKBACK_MS,
  classifyDestinationOutcome,
  currentDestinationIdentity,
  evaluateBackupDestination,
  type DestinationJobOutcome,
} from '../../services/backupDestinationHealth';
import { HELPER_STOPPED } from '../../services/backupFailureSummary';

// How many of a device's most-recent backup jobs we look at to decide
// whether it "needs attention" (last-job-failed + consecutive-failure count).
const ATTENTION_LOOKBACK_JOBS = 5;
/** So many entries the overview shows, and so many of a provider it reads. */
export const ATTENTION_MAX_ITEMS = 20;

type AttentionItem = {
  id: string;
  title: string;
  description: string;
  severity: 'warning' | 'critical';
  /** An entry about one device: the device, and its name as the title says it. */
  deviceId?: string;
  deviceName?: string;
};

// #11768: one item for a destination that is failing for several devices. The
// web localizes it from these structured fields; title/description are only the
// fallback the item shape requires.
type DestinationAttentionItem = AttentionItem & {
  kind: 'destination_failing';
  configId: string;
  destinationName: string;
  failureCategory: BackupFailureCategory;
  failureCause: BackupFailureCause | null;
  /** No single cause, but every device was refused or told the bucket is missing (#11781). */
  destinationRefusing?: true;
  failingDevices: number;
  totalDevices: number;
};

// #14633: a later backup in parts whose own last complete backup is old. The
// web localizes it; title/description are the fallback the item shape requires.
type LargeBackupAttentionItem = AttentionItem & {
  kind: 'large_backup_in_parts';
  deviceId: string;
  deviceName: string;
  stalled: boolean;
};

/**
 * Adds the devices whose overview row is held down by a large backup in parts.
 * One item per device: a device already listed for failed runs keeps that item,
 * raised to the severity of its row.
 */
export function withLargeBackupAttention(
  items: AttentionItemsResult['items'],
  largeBackups: Awaited<ReturnType<typeof getLargeBackupAttention>>,
): AttentionItemsResult['items'] {
  const out = [...items];
  for (const { deviceId, name, severity, stalled } of largeBackups) {
    const listed = out.findIndex((item) => item.id === `backup-failing-${deviceId}`);
    if (listed >= 0) {
      if (severity === 'critical') out[listed] = { ...out[listed]!, severity };
      continue;
    }
    const item: LargeBackupAttentionItem = {
      id: `backup-parts-${deviceId}`,
      kind: 'large_backup_in_parts',
      title: `${name}: large backup in parts`,
      description: stalled
        ? 'This backup stopped making progress in parts. Review the backup and resume it when ready.'
        : 'This backup has more changes than fit in one run. Its last complete backup is more than 48 hours old.',
      severity,
      deviceId,
      deviceName: name,
      stalled,
    };
    out.push(item);
  }
  return out;
}

/** One active destination's evidence, as the request's scope can see it. */
export type DestinationEvidence = {
  configId: string;
  name: string;
  currentStorageIdentity: string;
  jobs: DestinationJobOutcome[];
};

/**
 * #11772: the item is the shared evaluator's verdict
 * (services/backupDestinationHealth.ts), the same one the connection-health
 * `backup_destination` source notifies on, so the dashboard and the notice
 * cannot disagree. Counts cover only the devices the caller can see.
 */
export function resolveDestinationAttentionItems(
  destinations: readonly DestinationEvidence[],
  now: Date
): Array<DestinationAttentionItem & { lastFailureAt: string }> {
  const items: Array<DestinationAttentionItem & { lastFailureAt: string }> = [];
  for (const d of destinations) {
    const e = evaluateBackupDestination({ currentStorageIdentity: d.currentStorageIdentity, jobs: d.jobs, now });
    if (e.state !== 'broken' || !e.lastFailureAt) continue;
    const lastFailureAt = e.lastFailureAt.toISOString();
    items.push({
      id: `backup-destination-${d.configId}`,
      kind: 'destination_failing',
      title: `${d.name}: ${e.failingDevices} of ${e.totalDevices} devices failing`,
      description: `Last unsuccessful ${lastFailureAt}`,
      severity: 'critical',
      configId: d.configId,
      destinationName: d.name,
      failureCategory: 'storage',
      failureCause: e.cause,
      ...(e.refusing ? { destinationRefusing: true as const } : {}),
      failingDevices: e.failingDevices,
      totalDevices: e.totalDevices,
      lastFailureAt,
    });
  }
  return items;
}

const DESTINATION_TERMINAL_STATUSES = ['completed', 'failed', 'partial', 'completed_with_errors', 'cancelled'] as const;

/**
 * Terminal outcomes in the evaluator's lookback for the org's active
 * destinations, under the request's org and site scope, for the destinations
 * that can be broken (any destination fault in that evidence). Runs inside the
 * caller's savepoint.
 *
 * Each such config's current identity comes from a Drizzle select of the
 * sealed providerConfig column, which opens it the way every reader does (raw
 * SQL on provider_config would bypass that). Only configs with a fault are
 * opened, and only the derived identity is kept.
 */
async function loadDestinationEvidence(
  orgId: string,
  jobDeviceScope: ReturnType<typeof inArray> | undefined,
  allowedDeviceIds: string[] | null,
  now: Date
): Promise<DestinationEvidence[]> {
  const rows = await db
    .select({
      configId: backupJobs.configId,
      configName: backupConfigs.name,
      deviceId: backupJobs.deviceId,
      status: backupJobs.status,
      errorLog: backupJobs.errorLog,
      createdAt: backupJobs.createdAt,
      completedAt: backupJobs.completedAt,
      storageIdentity: backupJobs.storageIdentity,
    })
    .from(backupJobs)
    .innerJoin(backupConfigs, eq(backupJobs.configId, backupConfigs.id))
    .where(and(
      eq(backupJobs.orgId, orgId),
      eq(backupConfigs.orgId, orgId),
      eq(backupConfigs.isActive, true),
      gte(backupJobs.completedAt, new Date(now.getTime() - DESTINATION_LOOKBACK_MS)),
      inArray(backupJobs.status, [...DESTINATION_TERMINAL_STATUSES]),
      sql`NOT ${intentionalSeedStop()}`,
      jobDeviceScope,
    ));

  const byConfig = new Map<string, { name: string; jobs: DestinationJobOutcome[] }>();
  for (const row of rows) {
    if (allowedDeviceIds && !allowedDeviceIds.includes(row.deviceId)) continue;
    let d = byConfig.get(row.configId);
    if (!d) {
      d = { name: row.configName ?? row.configId.slice(0, 8), jobs: [] };
      byConfig.set(row.configId, d);
    }
    d.jobs.push({
      deviceId: row.deviceId,
      status: row.status,
      errorLog: row.errorLog,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
      storageIdentity: row.storageIdentity,
    });
  }

  // Without a destination fault in its evidence a config cannot be broken.
  const faulted = [...byConfig.keys()].filter((id) =>
    byConfig.get(id)!.jobs.some((j) => classifyDestinationOutcome(j).outcome === 'bad'));
  if (faulted.length === 0) return [];

  const configs = await db
    .select({ id: backupConfigs.id, provider: backupConfigs.provider, providerConfig: backupConfigs.providerConfig })
    .from(backupConfigs)
    .where(and(eq(backupConfigs.orgId, orgId), inArray(backupConfigs.id, faulted)));

  return configs.flatMap((c) => {
    const d = byConfig.get(c.id);
    if (!d) return [];
    return [{
      configId: c.id,
      name: d.name,
      currentStorageIdentity: currentDestinationIdentity(String(c.provider), c.providerConfig),
      jobs: d.jobs,
    }];
  });
}

// Result of an attention-items computation. `error: true` means we could NOT
// compute the list (transient DB failure), which is meaningfully different from
// an empty list (genuinely no failing devices). Surfacing this lets the UI show
// a degraded/error state instead of implying an all-clear — F11's whole purpose
// is surfacing failures, so a swallowed error must never render as "healthy".
/** All of them: the caller cuts the list once every source is in it. */
// A device whose latest runs gave no whole backup. The web localizes it from
// these fields; title/description are the fallback the item shape requires.
type FailingBackupAttentionItem = AttentionItem & {
  kind: 'backup_failing';
  problem: 'failed' | 'partial' | 'file_errors' | 'failures' | 'unsuccessful';
  deviceId: string;
  deviceName: string;
  failures: number;
  reason: string | null;
  at: string;
};

type AttentionItemsResult = { items: Array<AttentionItem | FailingBackupAttentionItem | DestinationAttentionItem | LargeBackupAttentionItem>; error: boolean };

// Terminal job statuses that mean "this device did NOT get a good backup".
// `partial` belongs here alongside `failed` (#3000): a run that stored a
// fraction of its data is not a success, and before this it was reported with
// the same green status as a clean run, so nothing keyed on job status ever
// fired for it. `cancelled` is deliberately absent — that one is a user action,
// not a fault.
const NEEDS_ATTENTION_JOB_STATUSES: ReadonlySet<string> = new Set(['failed', 'partial']);

// A device needs attention when its most-recently created backup job
// failed. Severity escalates to 'critical' once the two most recent jobs
// both failed (a single blip stays 'warning'). This is intentionally
// data-driven from real backup_jobs rows, scoped the same way the rest of
// this route scopes org/site access (see jobDeviceScope / allowedDeviceIds).
async function resolveAttentionItems(
  orgId: string,
  jobDeviceScope: ReturnType<typeof inArray> | undefined,
  allowedDeviceIds: string[] | null,
  noSiteAllowedDevices: boolean
): Promise<AttentionItemsResult> {
  if (noSiteAllowedDevices) return { items: [], error: false };

  try {
    const rankedJobs = db
      .select({
        deviceId: backupJobs.deviceId,
        status: backupJobs.status,
        errorLog: backupJobs.errorLog,
        completedAt: backupJobs.completedAt,
        createdAt: backupJobs.createdAt,
        configId: backupJobs.configId,
        // rn=1 must be the device's most recent RUN, not the most recently
        // inserted row — see backupJobOrdering. Ordering this window by
        // created_at alone let a queued job (or the loser of a same-transaction
        // fan-out tie) take rn=1 and mask the failed run underneath it, so the
        // device never showed up in attention items at all.
        rn: sql<number>`row_number() over (partition by ${backupJobs.deviceId} order by ${latestBackupRunWindowOrder})`.as('rn'),
      })
      .from(backupJobs)
      .where(and(eq(backupJobs.orgId, orgId), jobDeviceScope, sql`NOT ${intentionalSeedStop()} AND NOT ${laterCheckpointSql()} AND NOT ${unpromotedPartSql()}`))
      .as('ranked_backup_jobs_for_attention');

    // The savepoint is what lets the catch below work: a failure of this read
    // would otherwise be rethrown when the request transaction ends (#11203).
    const rows = await withDbTransaction(async () => db
      .select({
        deviceId: rankedJobs.deviceId,
        status: rankedJobs.status,
        errorLog: rankedJobs.errorLog,
        completedAt: rankedJobs.completedAt,
        createdAt: rankedJobs.createdAt,
        rn: rankedJobs.rn,
        configId: rankedJobs.configId,
        configName: backupConfigs.name,
        deviceName: devices.displayName,
        deviceHostname: devices.hostname,
      })
      .from(rankedJobs)
      .leftJoin(devices, eq(rankedJobs.deviceId, devices.id))
      .leftJoin(backupConfigs, eq(rankedJobs.configId, backupConfigs.id))
      .where(lte(rankedJobs.rn, ATTENTION_LOOKBACK_JOBS))
      .orderBy(rankedJobs.deviceId, rankedJobs.rn));

    const scopedRows = allowedDeviceIds
      ? rows.filter((row) => allowedDeviceIds.includes(row.deviceId))
      : rows;

    const byDevice = new Map<string, typeof scopedRows>();
    for (const row of scopedRows) {
      const list = byDevice.get(row.deviceId) ?? [];
      list.push(row);
      byDevice.set(row.deviceId, list);
    }

    const items: Array<FailingBackupAttentionItem & { lastFailureAt: string }> = [];
    for (const [deviceId, jobs] of byDevice) {
      const sorted = [...jobs].sort((a, b) => a.rn - b.rn);
      const latest = sorted[0];
      // #3000: `partial` counts as needing attention. A device whose latest run
      // stored a sliver of its data is exactly the case the issue reported as
      // invisible — it is not a success, and a dashboard that only surfaces
      // hard failures never mentions it.
      if (!latest) continue;

      // #5396: a latest run that missed files under the threshold is a
      // restore point, so it is never part of a failure streak — but the
      // operator must still see it. Its own single warning item.
      if (latest.status === 'completed_with_errors') {
        const deviceName = latest.deviceName ?? latest.deviceHostname ?? deviceId.slice(0, 8);
        const lastFailureAt = (latest.completedAt ?? latest.createdAt).toISOString();
        const fileErrors = stripInlineIndexDropNote(latest.errorLog).warning;
        items.push({
          id: `backup-failing-${deviceId}`,
          kind: 'backup_failing',
          problem: 'file_errors',
          deviceId,
          deviceName,
          failures: 1,
          reason: fileErrors || null,
          at: lastFailureAt,
          title: `${deviceName}: latest backup completed with file errors`,
          description: [fileErrors, `Completed ${lastFailureAt}`].filter(Boolean).join(' · '),
          severity: 'warning',
          lastFailureAt,
        });
        continue;
      }

      if (!NEEDS_ATTENTION_JOB_STATUSES.has(latest.status)) continue;

      let consecutiveFailures = 0;
      let reason: string | null = null;
      // Wording only: a run of `partial` jobs is not a run of "failures", so
      // the copy has to soften when any of the counted jobs was partial.
      let sawPartial = false;
      for (const job of sorted) {
        if (!NEEDS_ATTENTION_JOB_STATUSES.has(job.status)) break;
        consecutiveFailures += 1;
        if (job.status === 'partial') sawPartial = true;
        // #9543: the agent's skipped-reparse-point note is informational, so
        // it is never the reason a device needs attention.
        // #11026: nor is a historic note that a file list did not fit in the
        // result: the list was not lost.
        if (!reason && job.errorLog) {
          reason = classifyBackupFailureDetail(job).cause === 'helper_stopped'
            ? HELPER_STOPPED.backup
            : splitReparseSkipNotice(stripInlineIndexDropNote(stripInternalTagPrefix(job.errorLog)).warning).diagnostic;
        }
      }

      const deviceName = latest.deviceName ?? latest.deviceHostname ?? deviceId.slice(0, 8);
      const lastFailureAt = (latest.completedAt ?? latest.createdAt).toISOString();
      const singularTitle =
        latest.status === 'partial'
          ? `${deviceName}: latest backup only partially completed`
          : `${deviceName}: latest backup failed`;

      items.push({
        id: `backup-failing-${deviceId}`,
        kind: 'backup_failing',
        problem: consecutiveFailures > 1
          ? sawPartial ? 'unsuccessful' : 'failures'
          : latest.status === 'partial' ? 'partial' : 'failed',
        deviceId,
        deviceName,
        failures: consecutiveFailures,
        reason: reason || null,
        at: lastFailureAt,
        title:
          consecutiveFailures > 1
            ? sawPartial
              ? `${deviceName}: ${consecutiveFailures} consecutive unsuccessful backups`
              : `${deviceName}: ${consecutiveFailures} consecutive backup failures`
            : singularTitle,
        description: [reason, `Last unsuccessful ${lastFailureAt}`].filter(Boolean).join(' · '),
        // `critical` requires a real failure in the streak: two consecutive
        // partial runs are two consecutive restore points, degraded but usable,
        // and escalating them like two hard failures would dilute the signal.
        severity: consecutiveFailures >= 2 && !sawPartial ? 'critical' : 'warning',
        lastFailureAt,
      });
    }

    items.sort((a, b) => new Date(b.lastFailureAt).getTime() - new Date(a.lastFailureAt).getTime());
    // #11768: a destination failing for several devices outranks the per-device
    // items it explains; those stay, after it.
    // #11772: the destination items come from their own read. If it fails, the
    // per-device items above still stand; the list is flagged as degraded so
    // the UI does not present it as complete.
    const now = new Date();
    let destinationItems: Array<DestinationAttentionItem & { lastFailureAt: string }> = [];
    let destinationError = false;
    try {
      const evidence = await withDbTransaction(() => loadDestinationEvidence(orgId, jobDeviceScope, allowedDeviceIds, now));
      destinationItems = resolveDestinationAttentionItems(evidence, now)
        // The id last: pages of one list must agree on the order.
        .sort((a, b) => b.failingDevices - a.failingDevices || (a.configId < b.configId ? -1 : 1));
    } catch (err) {
      console.error(`[BackupDashboard] Failed to resolve destination attention items for org ${orgId}:`, err instanceof Error ? err.message : err);
      destinationError = true;
    }
    return {
      items: [...destinationItems, ...items]
        .map(({ lastFailureAt: _lastFailureAt, ...item }) => item),
      error: destinationError,
    };
  } catch (err) {
    console.error('[BackupDashboard] Failed to resolve attention items:', err instanceof Error ? err.message : err);
    // Do NOT 500 the whole dashboard for one failed sub-query, but signal the
    // degraded state so the UI does not render an all-clear it can't vouch for.
    return { items: [], error: true };
  }
}

/**
 * Everything that needs attention, in its order: the one list behind the box of
 * the overview and behind GET /backup/attention-items. Callers cut it.
 *
 * `providerLimit` bounds the entries of a provider, which come last, so a
 * smaller limit gives a shorter list and never another order.
 *
 * `alongside` holds reads of the caller that stand or fall with the provider
 * reads, in the same savepoint; `beside` is null when any of them failed.
 */
export async function readAttention<T = null>(
  orgId: string,
  allowedDeviceIds: string[] | null,
  { providerLimit, alongside }: { providerLimit: number; alongside?: () => Promise<T> },
): Promise<{
  items: AttentionItemsResult['items'];
  /** A read failed: the list is not known to be whole, and an empty one says nothing. */
  error: boolean;
  /** There can be more entries than these: a read failed or stopped at `providerLimit`. */
  totalIsMinimum: boolean;
  /** The provider read gave up before its last row. */
  scanStopped: boolean;
  beside: T | null;
}> {
  const noSiteAllowedDevices = allowedDeviceIds !== null && allowedDeviceIds.length === 0;
  const jobDeviceScope = allowedDeviceIds && allowedDeviceIds.length > 0
    ? inArray(backupJobs.deviceId, allowedDeviceIds)
    : undefined;
  const attention = await resolveAttentionItems(orgId, jobDeviceScope, allowedDeviceIds, noSiteAllowedDevices);

  // One try/catch and one savepoint for the whole block, all or nothing: a
  // transient failure here must degrade the panel, not 500 the dashboard — and
  // must SAY it degraded, so the UI never renders "no devices need backup" it
  // cannot vouch for. There is one flag for all the reads, so partial results
  // have nothing to report them with.
  let beside: T | null = null;
  let providerItems: AttentionItem[] = [];
  let largeBackups: Awaited<ReturnType<typeof getLargeBackupAttention>> = [];
  let scanStopped = false;
  let providerError = false;
  try {
    // In sequence, not Promise.all: a read still running when a sibling fails
    // would carry on after the savepoint has rolled back.
    [beside, providerItems, largeBackups] = await withDbTransaction(async () => [
      alongside ? await alongside() : null,
      noSiteAllowedDevices
        ? []
        : await getProviderAttentionItems(orgId, {
            allowedDeviceIds,
            limit: providerLimit,
            onScanStopped: () => { scanStopped = true; },
          }),
      await getLargeBackupAttention(orgId, { allowedDeviceIds }),
    ] as const);
  } catch (err) {
    console.error('[BackupDashboard] provider coverage failed:', err instanceof Error ? err.message : err);
    providerError = true;
  }

  const error = attention.error || providerError;
  return {
    items: [...withLargeBackupAttention(attention.items, largeBackups), ...providerItems],
    error,
    totalIsMinimum: error || providerItems.length >= providerLimit,
    scanStopped,
    beside,
  };
}
