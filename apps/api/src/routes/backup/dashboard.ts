import { readProviderBackups, readRestorePoints } from '../../services/backupRestorePoints';
import { unpromotedPartSql } from '../../services/backupSeedProtection';
import { intentionalSeedStop } from '../../services/backupSeedOutcome';
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { eq, and, sql, gte, inArray } from 'drizzle-orm';
import { db, withDbTransaction } from '../../db';
import {
  backupConfigs,
  backupJobs,
  backupSnapshots,
  sites,
  devices,
  IN_FLIGHT_BACKUP_JOB_STATUSES,
  RESTORABLE_BACKUP_JOB_STATUSES,
} from '../../db/schema';
import { canAccessSite, type UserPermissions } from '../../services/permissions';
import { type BackupAssignedDevice, resolveBackupConfigForDevice, resolveAllBackupAssignedDevices } from '../../services/featureConfigResolver';
import {
  backupJobHistoryOrderBy,
  compareBackupRunRecency,
  latestBackupRunOrderBy,
} from '../../services/backupJobOrdering';
import {
  classifyBackupFailureDetail,
  deriveBackupJobDataAccounting,
  isSkippedBackupMessage,
  type ActiveBackupJob,
} from '@breeze/shared';
import { backupJobColumns, backupJobWarning, isWaitingForDevice, getNextRun, loadJobResumedAt, loadJobWriterWaits, manualRunBlocker, resolveScopedOrgId } from './helpers';
import { loadActiveBackupSelections } from '../../services/backupJobCreation';
import { requireOrgReadOrOwnOrgRead } from '../../middleware/orgReadOrOwnOrgRead';
import { BACKUP_OWN_ORG_READ } from './ownOrgRead';
import { ATTENTION_MAX_ITEMS, readAttention } from './attentionItems';
import { deviceIdParamSchema, usageHistoryQuerySchema } from './schemas';
import {
  getFirstPartyCoverageForDevices,
  getProviderCoverageForDevices,
} from '../../services/backupHealthReadModel';
import { getStorageByProvider } from '../../services/backupStorageByProvider';
import { storedSnapshotBytesByProviderSince, sumStoredSnapshotBytes } from '../../services/backupStoredBytes';
import { backupFailureFields, HELPER_STOPPED } from '../../services/backupFailureSummary';
import { loadFinishForecasts, withoutDiscardNote } from '../../services/backupUnfinishedNotice';

export { withLargeBackupAttention } from './attentionItems';

export const dashboardRoutes = new Hono();

// failureCategory and its optional finer failureCause travel together (#11768).
function failureFields(job: { status: string; errorLog: string | null | undefined }) {
  const { category, cause } = classifyBackupFailureDetail(job);
  return {
    failureCategory: category,
    failureCause: cause,
    errorLog: cause === 'helper_stopped' ? HELPER_STOPPED.backup : job.errorLog ?? null,
    ...(cause === 'helper_stopped' ? { errorDetail: job.errorLog } : {}),
  };
}

async function resolveSiteAllowedDeviceIds(orgId: string, perms: UserPermissions | undefined): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  const orgDevices = await db.select({ id: devices.id, siteId: devices.siteId }).from(devices).where(eq(devices.orgId, orgId));
  return orgDevices.filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId)).map((d) => d.id);
}

/**
 * "Devices needing backup" — assigned devices with no fresh restore point from
 * EITHER source.
 *
 * Coverage is the OR of the two sources (spec D4): a customer whose servers are
 * protected by Cove is protected, full stop, and listing them here — under a
 * button that dispatches a first-party backup job — is exactly the false
 * negative this integration exists to remove. Both lookups go through the
 * unified read model so this panel, the overview bars, the portal and the
 * posture report cannot disagree about the word "covered".
 */
const OVERDUE_MAX_ITEMS = 20;
/** One request of /overdue-devices gives up to this many: every page works out the whole organization again. */
const OVERDUE_MAX_PAGE = 500;

/** The pages of /overdue-devices and of /attention-items. */
const overviewListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(OVERDUE_MAX_PAGE).default(OVERDUE_MAX_ITEMS),
  offset: z.coerce.number().int().min(0).default(0),
});

type OverdueDevice = {
  id: string; name: string; siteName: string | null; lastBackup: string | null; seeding?: boolean;
  online: boolean;
  /** A job for a part of its backup is pending or running. */
  running: boolean;
  /** A manual run would start a backup on it now. */
  canStart: boolean;
};
/** Of all overdue devices: how many can start now, and why the others cannot (`blocked`: no usable backup configuration). */
type OverdueCounts = { ready: number; offline: number; running: number; blocked: number };
const OVERDUE_ORDER = ['ready', 'offline', 'running', 'blocked'] as const satisfies readonly (keyof OverdueCounts)[];

/**
 * In the order in which a run should take them: what can start now first, the
 * longest overdue first. So a second run reaches the devices after the first,
 * and devices that stay offline hold nobody up.
 */
async function resolveOverdueDevices(
  orgId: string,
  assigned: readonly BackupAssignedDevice[],
  { limit, offset }: { limit: number; offset: number } = { limit: OVERDUE_MAX_ITEMS, offset: 0 },
): Promise<{ devices: OverdueDevice[]; total: number; counts: OverdueCounts }> {
  const counts: OverdueCounts = { ready: 0, offline: 0, running: 0, blocked: 0 };
  if (assigned.length === 0) return { devices: [], total: 0, counts };
  const assignedIds = assigned.map((a) => a.deviceId);
  const firstParty = await getFirstPartyCoverageForDevices(orgId, assignedIds);
  const provider = await getProviderCoverageForDevices(orgId, assignedIds);
  const overdue = assigned.filter(({ deviceId }) => !firstParty.get(deviceId)?.covered && !provider.get(deviceId)?.covered);
  if (overdue.length === 0) return { devices: [], total: 0, counts };

  const deviceRows = await db
    .select({ id: devices.id, displayName: devices.displayName, hostname: devices.hostname, status: devices.status, backupVersion: devices.backupVersion, siteName: sites.name })
    .from(devices)
    .leftJoin(sites, eq(sites.id, devices.siteId))
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, overdue.map((a) => a.deviceId))));
  const deviceById = new Map(deviceRows.map((row) => [row.id, row]));
  const isActive = await loadActiveBackupSelections(orgId);

  const sorted = overdue.map((assignment) => {
    const id = assignment.deviceId;
    const device = deviceById.get(id);
    const blocker = manualRunBlocker(assignment, device ?? { status: 'offline', backupVersion: null }, isActive, 'some');
    const group: keyof OverdueCounts = blocker === null ? 'ready'
      : blocker === 'offline' ? 'offline'
        : blocker === 'already_running' ? 'running' : 'blocked';
    counts[group] += 1;
    const lastBackup = firstParty.get(id)?.lastSuccessAt ?? null;
    return {
      rank: OVERDUE_ORDER.indexOf(group),
      // A device without any backup is overdue the longest.
      since: lastBackup ? Date.parse(lastBackup) : 0,
      device: {
        id,
        name: device?.displayName ?? device?.hostname ?? id.slice(0, 8),
        siteName: device?.siteName ?? null,
        ...(firstParty.get(id)?.seeding ? { seeding: true } : {}),
        lastBackup,
        online: device?.status === 'online',
        running: group === 'running',
        canStart: group === 'ready',
      },
    };
  }).sort((a, b) => a.rank - b.rank || a.since - b.since || (a.device.id < b.device.id ? -1 : 1));
  return { devices: sorted.slice(offset, offset + limit).map((entry) => entry.device), total: overdue.length, counts };
}

dashboardRoutes.get(
  '/usage-history',
  requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ),
  zValidator('query', usageHistoryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { days = 14 } = c.req.valid('query');
    const today = new Date();
    const startDate = new Date(today);
    startDate.setUTCHours(0, 0, 0, 0);
    startDate.setUTCDate(startDate.getUTCDate() - (days - 1));

    // Stored bytes (#9631), not each snapshot's logical size. Snapshots
    // captured before the window form the starting level, so the series
    // ends at the same figure as Storage Used.
    // Same site narrowing as /dashboard's Storage Used: RLS does not see
    // the site axis, and the two figures must agree.
    const perms = c.get('permissions') as UserPermissions | undefined;
    const allowedDeviceIds = await resolveSiteAllowedDeviceIds(orgId, perms);
    const usageRows = allowedDeviceIds !== null && allowedDeviceIds.length === 0
      ? []
      : await storedSnapshotBytesByProviderSince(
          and(
            eq(backupSnapshots.orgId, orgId),
            allowedDeviceIds ? inArray(backupSnapshots.deviceId, allowedDeviceIds) : undefined
          ),
          startDate
        );

    const providers = new Set<string>();
    const baselineByProvider = new Map<string, number>();
    const dailyIncrements = new Map<string, Map<string, number>>();

    for (const row of usageRows) {
      const provider = row.provider ?? 'unknown';
      providers.add(provider);
      if (row.day === null) {
        baselineByProvider.set(provider, (baselineByProvider.get(provider) ?? 0) + row.bytes);
        continue;
      }
      const dayMap = dailyIncrements.get(row.day) ?? new Map<string, number>();
      dayMap.set(provider, (dayMap.get(provider) ?? 0) + row.bytes);
      dailyIncrements.set(row.day, dayMap);
    }

    const providerList = Array.from(providers);
    if (providerList.length === 0) providerList.push('local');
    const runningByProvider = new Map(
      providerList.map((p) => [p, baselineByProvider.get(p) ?? 0])
    );
    const points: Array<{
      timestamp: string;
      totalBytes: number;
      providers: Array<{ provider: string; bytes: number }>;
    }> = [];

    for (let offset = 0; offset < days; offset++) {
      const dayDate = new Date(startDate);
      dayDate.setUTCDate(startDate.getUTCDate() + offset);
      const dayKey = dayDate.toISOString().slice(0, 10);
      const incrementsForDay = dailyIncrements.get(dayKey);

      for (const provider of providerList) {
        const increment = incrementsForDay?.get(provider) ?? 0;
        runningByProvider.set(
          provider,
          (runningByProvider.get(provider) ?? 0) + increment
        );
      }

      const providerSeries = providerList.map((provider) => ({
        provider,
        bytes: runningByProvider.get(provider) ?? 0,
      }));
      const totalBytes = providerSeries.reduce(
        (sum, item) => sum + item.bytes,
        0
      );

      points.push({
        timestamp: dayDate.toISOString(),
        totalBytes,
        providers: providerSeries,
      });
    }

    return c.json({
      data: {
        days,
        start: startDate.toISOString(),
        end: today.toISOString(),
        providers: providerList,
        points,
      },
    });
  }
);

/**
 * Every overdue device, page by page: the list that /dashboard starts. A read
 * that fails is an error here, because an empty page would say that nothing is overdue.
 */
dashboardRoutes.get(
  '/overdue-devices',
  requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ),
  zValidator('query', overviewListQuerySchema),
  async (c) => {
    const orgId = resolveScopedOrgId(c.get('auth'), c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { limit, offset } = c.req.valid('query');
    const allowedDeviceIds = await resolveSiteAllowedDeviceIds(orgId, c.get('permissions') as UserPermissions | undefined);
    const assigned = await resolveAllBackupAssignedDevices(orgId);
    const { devices: data, total, counts } = await resolveOverdueDevices(
      orgId,
      allowedDeviceIds ? assigned.filter((a) => allowedDeviceIds.includes(a.deviceId)) : assigned,
      { limit, offset },
    );
    return c.json({ data, pagination: { limit, offset, total }, counts });
  },
);

/**
 * Every entry that needs attention, page by page: the list that /dashboard
 * starts. A read that fails is said in `attentionError`, as there: the entries
 * that could be worked out are given, and the total is then no exact number.
 */
dashboardRoutes.get(
  '/attention-items',
  requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ),
  zValidator('query', overviewListQuerySchema),
  async (c) => {
    const orgId = resolveScopedOrgId(c.get('auth'), c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { limit, offset } = c.req.valid('query');
    const allowedDeviceIds = await resolveSiteAllowedDeviceIds(orgId, c.get('permissions') as UserPermissions | undefined);
    // No limit of its own: the provider read stops by itself after a fixed number of rows.
    const attention = await readAttention(orgId, allowedDeviceIds, { providerLimit: Number.POSITIVE_INFINITY });
    return c.json({
      data: attention.items.slice(offset, offset + limit),
      pagination: { limit, offset, total: attention.items.length },
      attentionTotalIsMinimum: attention.totalIsMinimum || attention.scanStopped,
      attentionError: attention.error,
    });
  },
);

dashboardRoutes.get('/dashboard', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const perms = c.get('permissions') as UserPermissions | undefined;
  const allowedDeviceIds = await resolveSiteAllowedDeviceIds(orgId, perms);
  const noSiteAllowedDevices = allowedDeviceIds !== null && allowedDeviceIds.length === 0;
  const jobDeviceScope = allowedDeviceIds && allowedDeviceIds.length > 0
    ? inArray(backupJobs.deviceId, allowedDeviceIds)
    : undefined;
  const snapshotDeviceScope = allowedDeviceIds && allowedDeviceIds.length > 0
    ? inArray(backupSnapshots.deviceId, allowedDeviceIds)
    : undefined;

  // Run the required aggregation queries in parallel. A failure in any of them
  // is a 500. The optional reads that degrade instead run after this block.
  const [configCount, jobCount, { count: snapshotCount, deviceIds: devicesWithRestorePoint, firstBackupUnfinished }, last24hStats, storageStats, recentJobsRaw, storageProviders] =
    await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(backupConfigs)
        .where(eq(backupConfigs.orgId, orgId))
        .then((r) => r[0]?.count ?? 0),
      noSiteAllowedDevices ? Promise.resolve(0) : db
        .select({ count: sql<number>`count(*)::int` })
        .from(backupJobs)
        .where(and(eq(backupJobs.orgId, orgId), jobDeviceScope))
        .then((r) => r[0]?.count ?? 0),
      noSiteAllowedDevices ? Promise.resolve({ count: 0, deviceIds: [] as string[], firstBackupUnfinished: false }) : readRestorePoints(orgId, snapshotDeviceScope),
      noSiteAllowedDevices ? Promise.resolve({ completed: 0, completedWithErrors: 0, failed: 0, partial: 0, checkpointed: 0, running: 0, pending: 0 }) : db
        .select({
          completed: sql<number>`count(*) filter (where ${backupJobs.status} = 'completed')::int`,
          // #5396: restore points that missed files under the threshold. Own
          // counter so the web success rate counts them without greening them.
          completedWithErrors: sql<number>`count(*) filter (where ${backupJobs.status} = 'completed_with_errors')::int`,
          failed: sql<number>`count(*) filter (where ${backupJobs.status} = 'failed')::int`,
          // #3000: without its own counter a partial job vanishes from BOTH
          // sides of the dashboard's success-rate fraction, so a device whose
          // every run is partial reads as having no runs at all.
          checkpointed: sql<number>`count(*) filter (where ${backupJobs.status} = 'checkpointed')::int`,
          partial: sql<number>`count(*) filter (where ${backupJobs.status} = 'partial')::int`,
          running: sql<number>`count(*) filter (where ${backupJobs.status} = 'running')::int`,
          pending: sql<number>`count(*) filter (where ${backupJobs.status} = 'pending')::int`,
        })
        .from(backupJobs)
        .where(
          and(
            eq(backupJobs.orgId, orgId),
            gte(backupJobs.createdAt, dayAgo),
            sql`NOT ${intentionalSeedStop()}`,
            jobDeviceScope
          )
        )
        .then((r) => r[0] ?? { completed: 0, completedWithErrors: 0, failed: 0, partial: 0, checkpointed: 0, running: 0, pending: 0 }),
      // Stored bytes, not the sum of logical snapshot sizes (#9631).
      noSiteAllowedDevices
        ? Promise.resolve({ totalBytes: 0, count: 0 })
        : sumStoredSnapshotBytes(and(eq(backupSnapshots.orgId, orgId), snapshotDeviceScope)),
      noSiteAllowedDevices ? Promise.resolve([]) : db
        .select({
          job: backupJobColumns(),
          deviceName: devices.displayName,
          deviceHostname: devices.hostname,
          configName: backupConfigs.name,
        })
        .from(backupJobs)
        .leftJoin(devices, eq(backupJobs.deviceId, devices.id))
        .leftJoin(backupConfigs, eq(backupJobs.configId, backupConfigs.id))
        .where(and(eq(backupJobs.orgId, orgId), jobDeviceScope))
        // Activity feed, so created_at stays primary (a job queued seconds ago
        // belongs at the top) — but the order has to be TOTAL, or a
        // same-transaction fan-out reshuffles the top 5 between refreshes.
        .orderBy(...backupJobHistoryOrderBy)
        .limit(5),
      getStorageByProvider(orgId, allowedDeviceIds),
    ]);

  // Optional reads, each in a savepoint so a failure degrades the panel rather
  // than ending the request in a 500 (#11203). They must not join the
  // Promise.all above: every statement here shares one connection, so while a
  // failed savepoint waits for its rollback, a sibling's next statement lands
  // in the aborted transaction and fails on the outer scope.
  let assignedError = false;
  const assignedDevicesRaw = await withDbTransaction(() => resolveAllBackupAssignedDevices(orgId)).catch((err) => {
    console.error(`[BackupDashboard] Failed to resolve assigned devices:`, err instanceof Error ? err.message : err);
    assignedError = true;
    return [];
  });

  const assignedDevices = allowedDeviceIds
    ? assignedDevicesRaw.filter((a) => allowedDeviceIds.includes(a.deviceId))
    : assignedDevicesRaw;
  const recentJobs = allowedDeviceIds
    ? recentJobsRaw.filter((r) => allowedDeviceIds.includes(r.job.deviceId))
    : recentJobsRaw;

  // The overdue list and the provider's backups stand or fall with the provider's
  // alerts: `beside` is null when one of these reads failed.
  const attention = await readAttention(orgId, allowedDeviceIds, {
    providerLimit: ATTENTION_MAX_ITEMS,
    alongside: async () => ({
      overdue: await resolveOverdueDevices(orgId, assignedDevices),
      providerBackups: await readProviderBackups(orgId, allowedDeviceIds),
    }),
  });
  const providerError = attention.beside === null;
  const overdue = attention.beside?.overdue ?? { devices: [], total: 0 };
  const providerBackups = attention.beside?.providerBackups ?? { hasBackup: false, deviceIds: [] };

  // Protected means there is something to restore: a restore point here, or one
  // at the vendor, which counts even when no first-party policy is assigned to
  // the device (spec D4). A policy alone has stored nothing yet.
  const protectedDevices = new Set([...devicesWithRestorePoint, ...providerBackups.deviceIds]);

  // No device with a restore point, and nothing at a vendor either, which
  // may keep backups of machines and mailboxes that are no device here.
  const nothingBackedUp = !providerError && protectedDevices.size === 0 && !providerBackups.hasBackup;

  const latestJobs = recentJobs.map((r) => ({
    id: r.job.id,
    type: r.job.type,
    phaseFiles: r.job.phaseFiles ?? undefined,
    bytesProcessed: r.job.bytesProcessed ?? undefined,
    phase: r.job.phase ?? undefined,
    writerWaitUntil: r.job.writerWaitUntil ?? undefined,
    deviceId: r.job.deviceId,
    deviceName: r.deviceName ?? r.deviceHostname ?? null,
    configId: r.job.configId,
    configName: r.configName ?? null,
    laterSeries: r.job.laterSeries || undefined, partUnused: r.job.partUnused || undefined, autoRefusal: r.job.autoRefusal ?? undefined,
    ...(r.job.status === 'checkpointed' ? { coverageKind: 'seed_checkpoint' } : {}),
    status: r.job.status,
    startedAt: r.job.startedAt?.toISOString() ?? null,
    completedAt: r.job.completedAt?.toISOString() ?? null,
    createdAt: r.job.createdAt.toISOString(),
    totalSize: r.job.totalSize ?? null,
    errorCount: r.job.errorCount ?? null,
    warning: backupJobWarning(r.job),
    ...failureFields(r.job),
    dataAccounting: deriveBackupJobDataAccounting(r.job),
  }));

  return c.json({
    data: {
      totals: {
        configs: configCount,
        policies: assignedDevices.length,
        jobs: jobCount,
        snapshots: snapshotCount,
      },
      jobsLast24h: {
        completed: last24hStats.completed,
        completedWithErrors: last24hStats.completedWithErrors,
        failed: last24hStats.failed,
        // Must be serialized, not just counted: the web success-rate fraction
        // reads `partial` off this object, and omitting it here silently makes
        // that fix inert while every unit test still passes (#3000).
        ...(last24hStats.checkpointed ? { checkpointed: last24hStats.checkpointed } : {}),
        partial: last24hStats.partial,
        running: last24hStats.running,
        queued: last24hStats.pending,
      },
      storage: {
        totalBytes: Number(storageStats.totalBytes),
        snapshots: storageStats.count,
      },
      coverage: {
        protectedDevices: protectedDevices.size,
        nothingBackedUp,
        // Sent only then: the snapshots counted above hold a part of a first backup that is not finished yet.
        ...(nothingBackedUp && firstBackupUnfinished && { firstBackupUnfinished }),
      },
      latestJobs,
      // #2562: the Overview "Storage by Provider" panel read this key from the
      // start, but it was never sent, so the panel always showed its
      // "no storage providers configured" empty state.
      storageProviders,
      // NEW (D-13): the web has rendered this panel from an absent key since it
      // was written. Provider-covered devices are excluded — dispatching a
      // first-party job to a machine Cove already backed up is the false
      // negative this integration removes.
      overdueDevices: overdue.devices,
      overdueTotal: overdue.total,
      // Additive: true when the overdue list could not be worked out. An empty
      // list then means "unknown", not "nothing overdue".
      overdueError: providerError || assignedError,
      attentionItems: attention.items.slice(0, ATTENTION_MAX_ITEMS),
      attentionTotal: attention.items.length,
      // The provider read stops at its limit or gives up before the end, and a
      // failed read counts as none: there can be more behind each.
      attentionTotalIsMinimum: attention.totalIsMinimum || attention.scanStopped || assignedError,
      // Additive, backward-compatible degraded signal: true when the
      // attention-items sub-query failed and the list could not be computed.
      // The UI must treat this as "unknown", not "all clear". A failed assigned-
      // devices read counts: with none known, the overdue list is empty too.
      attentionError: attention.error || assignedError,
    },
  });
});

type BackupJobRow = Omit<typeof backupJobs.$inferSelect, 'seedResult' | 'receivedResult'> & Pick<ActiveBackupJob, 'phase' | 'phaseFiles' | 'bytesProcessed' | 'writerWaitUntil'> & { writerPhase?: ActiveBackupJob['writerPhase'] | null; startedOver?: boolean };

function isInFlight(status: string): status is ActiveBackupJob['status'] {
  return (IN_FLIGHT_BACKUP_JOB_STATUSES as readonly string[]).includes(status);
}

/**
 * Running before pending (a pending job behind a running one is waiting its
 * turn on the device), then startedAt ascending (never-started last), then
 * createdAt ascending: the order the device works them in.
 */
function compareActiveJobs(a: BackupJobRow, b: BackupJobRow): number {
  if (a.status !== b.status) return a.status === 'running' ? -1 : 1;
  if (a.startedAt && b.startedAt) {
    const started = a.startedAt.getTime() - b.startedAt.getTime();
    if (started !== 0) return started;
  } else if (a.startedAt || b.startedAt) {
    return a.startedAt ? -1 : 1;
  }
  return a.createdAt.getTime() - b.createdAt.getTime();
}

/**
 * In-flight backups for the device page (#11027): what is running or queued
 * right now, with enough progress fields for the web to derive a phase, speed,
 * ETA and stall state.
 */
async function loadActiveBackupJobs(jobs: BackupJobRow[]): Promise<ActiveBackupJob[]> {
  const active = jobs.filter((j) => isInFlight(j.status)).sort(compareActiveJobs);
  if (active.length === 0) return [];

  const resumedByJob = await loadJobResumedAt(active.map((j) => j.id));
  const waitByJob = await loadJobWriterWaits(active.filter((j) => j.status === 'running').map((j) => j.id));

  return active.map((j) => ({
    id: j.id,
    status: j.status as ActiveBackupJob['status'],
    seedSeriesId: j.seedSeriesId ?? null,
    backupMode: j.backupMode ?? null,
    backupType: j.backupType ?? null,
    createdAt: j.createdAt.toISOString(),
    startedAt: j.startedAt?.toISOString() ?? null,
    totalSize: j.totalSize ?? null,
    transferredSize: j.transferredSize ?? null,
    fileCount: j.fileCount ?? null,
    totalFiles: j.totalFiles ?? null,
    // #13805: a resumed run checks the data it already uploaded before it
    // moves a byte; these are its only progress while transferredSize is 0.
    verifiedSize: j.verifiedSize ?? null,
    verifiedFiles: j.verifiedFiles ?? null,
    lastProgressAt: j.lastProgressAt?.toISOString() ?? null,
    lastKeepaliveAt: j.lastKeepaliveAt?.toISOString() ?? null,
    waitingForDevice: isWaitingForDevice(j),
    resumedAt: resumedByJob.get(j.id)?.toISOString() ?? null,
    phaseFiles: j.phaseFiles ?? undefined,
    bytesProcessed: j.bytesProcessed ?? undefined,
    phase: j.phase ?? undefined,
    writerPhase: j.writerPhase ?? undefined,
    writerWaitUntil: j.writerWaitUntil ?? waitByJob.get(j.id)?.toISOString() ?? null,
    startedOver: j.startedOver || undefined,
  }));
}

dashboardRoutes.get('/status/:deviceId', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), zValidator('param', deviceIdParamSchema), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const deviceId = c.req.valid('param').deviceId;

  const [device] = await db
    .select({ id: devices.id, siteId: devices.siteId })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
    .limit(1);

  if (!device) {
    return c.json({ error: 'Device not found' }, 404);
  }

  // Site-scope gate: `requirePermission` populated `permissions` in context;
  // enforce `allowedSiteIds` here since RLS does not defend the site axis.
  // Mirrors the SP2 launch-readiness sweep (PR #864/#868).
  const userPerms = c.get('permissions') as UserPermissions | undefined;
  if (userPerms?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(userPerms, device.siteId))) {
    return c.json({ error: 'Access to this site denied' }, 403);
  }

  // Resolve backup config via configuration policy system
  const resolved = await resolveBackupConfigForDevice(deviceId);

  // Get recent jobs for this device, most-recent RUN first.
  //
  // `created_at` is only the insert timestamp: the profile fan-out writes a
  // whole occurrence's jobs in one transaction, so they share it exactly and
  // `ORDER BY created_at DESC` is not a total order. QA hit that tie and the
  // planner handed back the OLDER run, which silently hid the VSS Status panel
  // (it renders only when the chosen lastJob carries vss_metadata).
  const jobRows = await db
    .select({...backupJobColumns(), unpromotedPart: unpromotedPartSql()})
    .from(backupJobs)
    .where(
      and(eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId), sql`NOT ${intentionalSeedStop()}`)
    )
    .orderBy(...latestBackupRunOrderBy);

  // This one array answers three questions below (last job / last success /
  // last failure), so recency is applied once here through the comparator that
  // mirrors latestBackupRunOrderBy — the three answers can't drift apart, and
  // the rule is unit-testable without a live planner.
  const jobs = jobRows.map(withoutDiscardNote).sort(compareBackupRunRecency);

  const lastJob = jobs[0] ?? null;
  // A partial run counts here for the same reason it counts for RPO: it left a
  // real restore point. Reporting "last successful backup: never" for a device
  // that demonstrably has a snapshot would be a worse lie than the one #3000
  // set out to fix. Its degraded-ness is carried by the job's own status.
  const lastSuccess =
    jobs.find((j) => !j.unpromotedPart && (RESTORABLE_BACKUP_JOB_STATUSES as readonly string[]).includes(j.status)) ?? null;
  const lastFailure =
    jobs.find((j) => j.status === 'failed') ?? null;
  const lastFailureDetail = lastFailure ? classifyBackupFailureDetail(lastFailure) : null;
  // #13805: the tab's "Last backup" chip reports the newest run that ENDED,
  // whatever its outcome — except a skipped scheduled occurrence (#13538), a
  // `cancelled` row for a backup that never ran. lastJob keeps its meaning
  // (newest job of any status, a running one included) for its other readers.
  // lastSuccess and lastFailure need no such filter: a skipped row is
  // `cancelled`, which neither of them counts.
  const lastFinishedJob =
    jobs.find((j) => !isInFlight(j.status) && !isSkippedBackupMessage(j.status, j.errorLog)) ?? null;

  const activeJobs = await loadActiveBackupJobs(jobs);
  const lastJobForecast = lastJob ? (await loadFinishForecasts([lastJob])).get(lastJob.id) : undefined;
  const runningLastJob = lastJob?.status === 'running' ? activeJobs.find((job) => job.id === lastJob.id) : undefined;

  return c.json({
    data: {
      deviceId,
      protected: Boolean(resolved),
      featureLinkId: resolved?.featureLinkId ?? null,
      configId: resolved?.configId ?? null,
      timezone: resolved?.resolvedTimezone ?? null,
      lastJob: lastJob
        ? {
            id: lastJob.id,
            laterSeries: lastJob.laterSeries || undefined, partUnused: lastJob.partUnused || undefined, autoRefusal: lastJob.autoRefusal ?? undefined,
            ...(lastJob.status === 'checkpointed' ? { coverageKind: 'seed_checkpoint' } : {}),
            status: lastJob.status,
            phaseFiles: runningLastJob?.phaseFiles ?? undefined,
            bytesProcessed: runningLastJob?.bytesProcessed ?? undefined,
            phase: runningLastJob?.phase,
            writerWaitUntil: runningLastJob?.writerWaitUntil,
            startedOver: lastJob.startedOver || undefined,
            finishForecast: lastJobForecast,
            createdAt: lastJob.createdAt.toISOString(),
            completedAt: lastJob.completedAt?.toISOString() ?? null,
            // #3027: the device tab's VSS panel keys off this. Bounded and
            // secret-redacted at write time (sanitizeVssMetadata), and only
            // ever present on Windows runs that actually started a VSS
            // session — null on every other run, which is why the panel is
            // hidden rather than shown empty.
            vssMetadata: lastJob.vssMetadata ?? null,
            // #3027: the companion channel, and the ONLY one that exists for
            // the worst VSS outcome — when the shadow copy could not be created
            // at all there is no vssMetadata to send, so the degradation rides
            // the run's warning text (error_log on older rows). Without this the device
            // tab showed a clean, green backup for a run that read every file
            // off the live volume. Already secret-redacted at write time.
            warning: backupJobWarning(lastJob),
            ...failureFields(lastJob),
            dataAccounting: deriveBackupJobDataAccounting(lastJob),
          }
        : null,
      lastFinishedJob: lastFinishedJob
        ? {
            id: lastFinishedJob.id,
            laterSeries: lastFinishedJob.laterSeries || undefined, partUnused: lastFinishedJob.partUnused || undefined, autoRefusal: lastFinishedJob.autoRefusal ?? undefined,
            ...(lastFinishedJob.status === 'checkpointed' ? { coverageKind: 'seed_checkpoint' } : {}),
            status: lastFinishedJob.status,
            startedAt: lastFinishedJob.startedAt?.toISOString() ?? null,
            completedAt: lastFinishedJob.completedAt?.toISOString() ?? null,
            ...backupFailureFields(lastFinishedJob),
          }
        : null,
      lastSuccessAt: lastSuccess?.completedAt?.toISOString() ?? null,
      lastFailureAt: lastFailure?.completedAt?.toISOString() ?? null,
      lastFailureError: lastFailureDetail?.cause === 'helper_stopped' ? HELPER_STOPPED.backup : lastFailure?.errorLog ?? null,
      ...(lastFailureDetail?.cause === 'helper_stopped' ? { lastFailureDetail: lastFailure?.errorLog } : {}),
      lastFailureCategory: lastFailureDetail?.category ?? null,
      lastFailureCause: lastFailureDetail?.cause ?? null,
      nextScheduledAt: (() => {
        // Prefer normalized settings; fall back to inline_settings on the feature link
        const schedule = (resolved?.settings?.schedule ?? resolved?.inlineSettings) as Record<string, unknown> | null;
        if (!schedule) return null;
        // Normalized settings use { frequency, time }; inline uses { scheduleFrequency, scheduleTime }
        const frequency = (schedule.frequency ?? schedule.scheduleFrequency) as string | undefined;
        const time = (schedule.time ?? schedule.scheduleTime) as string | undefined;
        if (typeof frequency !== 'string' || typeof time !== 'string') return null;
        try {
          return getNextRun({ ...schedule, frequency, time } as any, resolved?.resolvedTimezone);
        } catch {
          return null; // A stored value of another type: the scheduler skips it too.
        }
      })(),
      activeJobs,
    },
  });
});
