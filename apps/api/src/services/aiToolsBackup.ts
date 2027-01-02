import { unpromotedPartSql, isPrivateCheckpoint } from './backupSeedProtection';
/**
 * AI Backup & Disaster Recovery Tools
 *
 * 5 backup/DR tools for querying backup configs, checking health,
 * browsing snapshots, triggering on-demand backups, and restoring.
 * Each tool wraps existing DB schema with org-scoped isolation.
 */

import { backupJobWarning, backupRestartColumn, backupWarningColumn } from '../routes/backup/helpers';
import { intentionalSeedStop } from './backupSeedOutcome';
import { db, runOutsideDbContext, withDbAccessContext, withDbTransactionIfHeld } from '../db';
import { safeErrorMessage } from './aiModels/safeDbError';
import {
  backupConfigs,
  backupJobs,
  backupSnapshots,
  configPolicyFeatureLinks,
  configurationPolicies,
  configPolicyBackupSettings,
  restoreJobs,
  devices,
  RESTORABLE_BACKUP_JOB_STATUSES,
} from '../db/schema';
import { eq, and, desc, isNull, sql, gte, SQL } from 'drizzle-orm';
import { withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { CommandTypes } from './commandQueue';
import { aiQueueCommandForExecution } from './aiDispatch';
import { resolveBackupProviderConfig, resolveBackupDestinationError } from './backupProviderConfig';
import { backupReadCredentialPayload } from './backupCommandCredentials';
import { createManualBackupJobIfIdle } from './backupJobCreation';
import { backupDispatchErrorCode, enqueueBackupDispatch } from '../jobs/backupEnqueue';
import { deviceScopeCondition, deviceSiteDenied, resolveSiteAllowedDeviceIds } from './aiToolsSiteScope';
import { loadSnapshotWithSiteAccess } from './aiToolsBackupShared';
import { authorizeAiRestore } from './aiToolsRestoreAuthorization';
import { backupJobHistoryOrderBy, latestBackupRunOrderBy } from './backupJobOrdering';
import { selectedSnapshotPathError } from './backupSelectedPaths';
import { IndexQueryTimeoutError, resolveSelectedSnapshotPathsInDb } from './backupSnapshotBrowse';
import { inArray } from 'drizzle-orm';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { restoreIntegrityRefusalForActor } from './backupRestoreActorGate';
import { sumStoredSnapshotBytes } from './backupStoredBytes';
import { checkpointRestoreRefusal, isVolumeRootRestoreTarget, RESTORE_WOULD_OVERWRITE_ORIGINALS } from '@breeze/shared';
import { backupFailureFields } from './backupFailureSummary';
import { VOLUME_ROOT_TARGET_REFUSAL } from './aiToolSchemasBackup';
import {
  getProviderCoverageForDevices,
  listBackupHealthRows,
  summarizeBackupHealth,
} from './backupHealthReadModel';

// #11768: what an assistant needs to tell the user what to do about a failed
// job. The raw errorLog is replaced by the category, the optional finer cause
// and one redacted, truncated line, built by the same code the device Backup
// tab reads through the jobs route (#13805). The summary is untrusted agent
// text: it is fenced via RAW_TEXT_FIELDS_BY_TOOL in aiToolOutput.ts.
export function withFailureFields<T extends { status: string; errorLog?: string | null; agentRestarted?: boolean; warning?: string | null; seedResult?: unknown }>(
  job: T,
): Omit<T, 'agentRestarted' | 'errorLog' | 'seedResult' | 'warning'> & { warning?: string; coverageKind?: 'seed_checkpoint'; failureCategory: string | null; failureCause: string | null; failureSummary: string | null } {
  const { errorLog, seedResult, warning, agentRestarted, ...rest } = job;
  return {
    ...rest,
    warning: backupJobWarning({ status: job.status, seedResult, warning }),
    ...(job.status === 'checkpointed' ? { coverageKind: 'seed_checkpoint' as const } : {}),
    ...backupFailureFields({ status: job.status, errorLog, agentRestarted }),
  };
}


type BackupHandler = (input: Record<string, unknown>, auth: AuthContext) => Promise<string>;

// ============================================
// Helpers
// ============================================

function getOrgId(auth: AuthContext): string | null {
  return auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
}

function orgWhere(auth: AuthContext, orgIdCol: ReturnType<typeof sql.raw> | any): SQL | undefined {
  return auth.orgCondition(orgIdCol) ?? undefined;
}

/** Critical vendor rows listed in get_backup_status's org summary. */
const VENDOR_ATTENTION_LIMIT = 10;

const VENDOR_NOT_READ_NOTE = 'Vendor backups were not read: this caller has no accessible organizations.';
const VENDOR_READ_FAILED_NOTE = 'Vendor backups could not be read (error). Do not conclude there are none.';

/**
 * Third-party (vendor) backup health for get_backup_status's org summary,
 * from the unified backup read model's provider leg — the same rows Wisp
 * readiness counts when it says backups are watchable (#10404). Returns null
 * when the caller has no accessible org list (system scope, or none), so the
 * tool says it did not read vendors instead of implying there are none.
 */
async function vendorBackupSummary(auth: AuthContext) {
  const orgIds = auth.orgId ? [auth.orgId] : auth.accessibleOrgIds;
  if (!orgIds || orgIds.length === 0) return null;
  const scope = { orgIds };
  const summary = await summarizeBackupHealth(scope, { sources: ['provider'] });
  // Critical rows straight from the read model's health filter (it walks past
  // healthy rows in batches), one read across every org in scope.
  const attention = await listBackupHealthRows(scope, {
    sources: ['provider'],
    filter: { health: ['critical'] },
    page: { limit: VENDOR_ATTENTION_LIMIT },
  });
  return {
    endpoints: summary.endpoints,
    // Unlinked vendor devices and M365 accounts are counted here, not in
    // `endpoints`; an org protected only by those must not read as zero.
    providerOnly: summary.providerOnly,
    m365Accounts: summary.m365Accounts,
    byHealth: summary.byHealth,
    byStatus: summary.byStatus,
    // The Status card's counts: a `completed` device with no success in 48h is
    // `overdue` here, not `completed` (#12025).
    byStatusBucket: summary.byStatusBucket,
    byRecency: summary.byRecency,
    needsAttention: attention.rows.map((r) => ({
      orgName: r.orgName,
      name: r.name,
      status: r.status,
      lastSuccessAt: r.lastSuccessAt,
      errorsCount: r.errorsCount,
    })),
    needsAttentionTruncated: attention.nextCursor !== null,
  };
}

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing */
function safeHandler(toolName: string, fn: BackupHandler): BackupHandler {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      console.error(`[backup:${toolName}]`, message, err);
      return JSON.stringify({ error: 'Operation failed. Check server logs for details.' });
    }
  };
}

async function markBackupJobDispatchFailed(jobId: string, error: string): Promise<void> {
  await db
    .update(backupJobs)
    .set({
      status: 'failed',
      completedAt: new Date(),
      updatedAt: new Date(),
      errorLog: error,
    })
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.status, 'pending'), isNull(backupJobs.dispatchClaimedAt)));
}

async function markRestoreJobFailed(restoreJobId: string, error: string): Promise<void> {
  await db
    .update(restoreJobs)
    .set({
      status: 'failed',
      completedAt: new Date(),
      updatedAt: new Date(),
      targetConfig: sql`coalesce(${restoreJobs.targetConfig}, '{}'::jsonb) || jsonb_build_object(
        'error', ${error}::text,
        'result', jsonb_build_object(
          'status', 'failed',
          'error', ${error}::text
        )
      )`,
    })
    .where(eq(restoreJobs.id, restoreJobId));
}

function toAiBackupJobResponse(row: typeof backupJobs.$inferSelect) {
  return {
    id: row.id,
    type: row.type,
    deviceId: row.deviceId,
    configId: row.configId,
    featureLinkId: row.featureLinkId ?? null,
    status: row.status,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    errorLog: row.errorLog ?? null,
    warning: backupJobWarning(row),
  };
}

function toAiRestoreJobResponse(row: typeof restoreJobs.$inferSelect) {
  return {
    id: row.id,
    snapshotId: row.snapshotId,
    deviceId: row.deviceId,
    restoreType: row.restoreType,
    selectedPaths: row.selectedPaths ?? [],
    status: row.status,
    targetPath: row.targetPath ?? null,
    targetConfig: row.targetConfig ?? null,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
    restoredSize: row.restoredSize ?? null,
    restoredFiles: row.restoredFiles ?? null,
    commandId: row.commandId ?? null,
  };
}

// ============================================
// Register all backup tools into the aiTools Map
// ============================================

export function registerBackupTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. query_backups — List configs, jobs, policies
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup configurations, jobs, policies, first backup progress, stalled seeding and outstanding files',
    deviceArgs: ['deviceId'],
    selfManagedDbContext: ['list_seed_outstanding'],
    definition: {
      name: 'query_backups',
      description: 'Query backups: list_configs, list_jobs, list_policies. list_seed_series: first backups and stalls; empty means no first backup in progress, check list_jobs or get_backup_status. list_seed_outstanding: files left out, by seriesId, or no checkpoint yet. truncated: partial list. pathsClipped: cut paths',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['list_configs', 'list_jobs', 'list_policies', 'list_seed_series', 'list_seed_outstanding'],
            description: 'The query action to perform',
          },
          status: {
            type: 'string',
            enum: ['pending', 'running', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'partial'],
            description: 'Filter jobs by status. Omit to include seed checkpoints, which cover listed files only.',
          },
          deviceId: { type: 'string', description: 'Filter by device UUID' },
          orgId: { type: 'string', description: 'Organization UUID for seed reads when scope spans organizations' },
          seriesId: { type: 'string', description: 'Required for list_seed_outstanding. Use id from list_seed_series.' },
          configId: { type: 'string', description: 'Filter by backup config UUID' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('query_backups', async (input, auth) => {
      const action = input.action as string;
      const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);

      if (action === 'list_seed_series' || action === 'list_seed_outstanding') {
        const { querySeedSeries } = await import('./aiToolsBackupSeed');
        return querySeedSeries(input, auth, limit);
      }

      if (action === 'list_configs') {
        const conditions: SQL[] = [];
        const oc = orgWhere(auth, backupConfigs.orgId);
        if (oc) conditions.push(oc);

        const rows = await db.select({
          id: backupConfigs.id,
          name: backupConfigs.name,
          type: backupConfigs.type,
          provider: backupConfigs.provider,
          isActive: backupConfigs.isActive,
          createdAt: backupConfigs.createdAt,
        }).from(backupConfigs)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(backupConfigs.createdAt))
          .limit(limit);

        return JSON.stringify({ configs: rows, showing: rows.length });
      }

      if (action === 'list_jobs') {
        const conditions: SQL[] = [];
        const oc = orgWhere(auth, backupJobs.orgId);
        if (oc) conditions.push(oc);
        if (typeof input.status === 'string') conditions.push(eq(backupJobs.status, input.status as any));
        if (typeof input.deviceId === 'string') conditions.push(eq(backupJobs.deviceId, input.deviceId as string));
        if (typeof input.configId === 'string') conditions.push(eq(backupJobs.configId, input.configId as string));

        // Site axis (app-layer only; RLS does NOT enforce it). backupJobs are
        // device-keyed; a site-restricted caller may only see jobs for devices
        // in their allowed sites. Narrow to that set (query_vaults pattern).
        // Exact-device axis first: it is independent of the org lookup below and
        // of `allowedSiteIds`, which a device-less analysis run does not carry
        // (#6086 finding 9b). Without this, such a run read every sibling
        // device's backup jobs.
        const jobDeviceCond = deviceScopeCondition(auth, backupJobs.deviceId);
        if (jobDeviceCond) conditions.push(jobDeviceCond);

        const orgId = getOrgId(auth);
        // Fail closed: a site-restricted caller whose org never
        // resolves must not fall through to an unfiltered query.
        if ((auth.allowedSiteIds || auth.allowedDeviceIds) && !orgId) {
          return JSON.stringify({ jobs: [], showing: 0 });
        }
        if ((auth.allowedSiteIds || auth.allowedDeviceIds) && orgId) {
          const allowed = await resolveSiteAllowedDeviceIds(orgId, auth);
          if (!allowed || allowed.length === 0) {
            return JSON.stringify({ jobs: [], showing: 0 });
          }
          if (typeof input.deviceId === 'string' && !allowed.includes(input.deviceId)) {
            return JSON.stringify({ jobs: [], showing: 0 });
          }
          conditions.push(inArray(backupJobs.deviceId, allowed));
        }

        const rows = await db.select({
          id: backupJobs.id,
          configId: backupJobs.configId,
          configName: backupConfigs.name,
          deviceId: backupJobs.deviceId,
          hostname: devices.hostname,
          status: backupJobs.status,
          type: backupJobs.type,
          startedAt: backupJobs.startedAt,
          completedAt: backupJobs.completedAt,
          totalSize: backupJobs.totalSize,
          transferredSize: backupJobs.transferredSize,
          fileCount: backupJobs.fileCount,
          errorCount: backupJobs.errorCount,
          errorLog: backupJobs.errorLog,
          agentRestarted: backupRestartColumn(),
          warning: backupWarningColumn(),
        }).from(backupJobs)
          .leftJoin(devices, eq(backupJobs.deviceId, devices.id))
          .leftJoin(backupConfigs, eq(backupJobs.configId, backupConfigs.id))
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          // Was `desc(startedAt)`, which in Postgres means NULLS **FIRST** — so
          // every queued job floated above the real runs and, under `limit`,
          // pushed them out of the answer entirely.
          .orderBy(...backupJobHistoryOrderBy)
          .limit(limit);

        return JSON.stringify({ jobs: rows.map(withFailureFields), showing: rows.length });
      }

      if (action === 'list_policies') {
        const orgId = getOrgId(auth);
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });

        const links = await db
          .select({
            featureLinkId: configPolicyFeatureLinks.id,
            configId: configPolicyFeatureLinks.featurePolicyId,
            policyName: configurationPolicies.name,
            schedule: configPolicyBackupSettings.schedule,
            retention: configPolicyBackupSettings.retention,
          })
          .from(configPolicyFeatureLinks)
          .innerJoin(configurationPolicies, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
          .leftJoin(configPolicyBackupSettings, eq(configPolicyBackupSettings.featureLinkId, configPolicyFeatureLinks.id))
          .where(
            and(
              eq(configPolicyFeatureLinks.featureType, 'backup'),
              eq(configurationPolicies.orgId, orgId),
              eq(configurationPolicies.status, 'active')
            )
          )
          .limit(limit);

        const policies = links.map((link) => ({
          featureLinkId: link.featureLinkId,
          configId: link.configId,
          name: link.policyName,
          schedule: link.schedule,
          retention: link.retention,
        }));

        return JSON.stringify({ policies, showing: policies.length });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 2. get_backup_status — Health summary
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup health, recent jobs and storage summary for a device or organization',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_backup_status',
      description: 'Get backup health summary for a device or the entire organization, covering Breeze backups and synced third-party backup vendors.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Device UUID (omit for org-level summary)' },
        },
        required: [],
      },
    },
    handler: safeHandler('get_backup_status', async (input, auth) => {
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

      // The org-level branch below aggregates configs, jobs and snapshot storage
      // across the WHOLE org. `backup_configs` has no device column at all, so
      // those aggregates cannot be attributed to a device set and cannot be
      // narrowed — a scope-restricted caller must name a device instead of
      // receiving fleet-wide totals (#6086 finding 9a). Gated on EITHER axis:
      // a device-less analysis run carries `allowedDeviceIds` with no
      // `allowedSiteIds`.
      if (typeof input.deviceId !== 'string'
        && (auth.allowedDeviceIds || auth.allowedSiteIds)) {
        return JSON.stringify({
          error: 'A deviceId is required: org-wide backup totals cannot be attributed to individual devices, and your access is limited to specific devices or sites.',
        });
      }

      if (typeof input.deviceId === 'string') {
        const deviceId = input.deviceId as string;

        // Verify device access
        const deviceConditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
        const dc = orgWhere(auth, devices.orgId);
        if (dc) deviceConditions.push(dc);
        const [device] = await db.select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId }).from(devices)
          .where(and(...deviceConditions)).limit(1);
        if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
        // Site axis (app-layer only; RLS does NOT enforce it).
        if (deviceSiteDenied(auth, device.siteId, device.id)) return JSON.stringify({ error: 'Device not found or access denied' });

        // Latest backup job for device
        const jobOrgCond = orgWhere(auth, backupJobs.orgId);
        const [latestJob] = await db.select({
          id: backupJobs.id,
          status: backupJobs.status,
          startedAt: backupJobs.startedAt,
          completedAt: backupJobs.completedAt,
          totalSize: backupJobs.totalSize,
          errorCount: backupJobs.errorCount,
          errorLog: backupJobs.errorLog,
          agentRestarted: backupRestartColumn(),
          warning: backupWarningColumn(),
        }).from(backupJobs)
          .where(and(eq(backupJobs.deviceId, deviceId), sql`NOT ${intentionalSeedStop()}`, ...(jobOrgCond ? [jobOrgCond] : [])))
          // Same defect as the device Backup tab, mirrored: `desc(startedAt)` is
          // NULLS FIRST in Postgres, so with limit(1) a single queued job made
          // this tool report "latest backup: pending" for a device that had just
          // finished (or just failed) a real run.
          .orderBy(...latestBackupRunOrderBy)
          .limit(1);

        // Last successful backup time
        const [lastSuccess] = await db.select({
          completedAt: backupJobs.completedAt,
        }).from(backupJobs)
          .where(and(
            eq(backupJobs.deviceId, deviceId),
            sql`not ${unpromotedPartSql()}`,
            inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES),
            ...(jobOrgCond ? [jobOrgCond] : []),
          ))
          .orderBy(desc(backupJobs.completedAt))
          .limit(1);

        // Total snapshot count and STORED size — an incremental counts the
        // bytes it uploaded, not its full logical size (#9631).
        const snapOrgCond = orgWhere(auth, backupSnapshots.orgId);
        const snapshotStats = await sumStoredSnapshotBytes(
          and(eq(backupSnapshots.deviceId, deviceId), ...(snapOrgCond ? [snapOrgCond] : [])),
        );

        // Third-party backup coverage for this device (#10404). The device
        // passed the org and site checks above, so its own org is the scope.
        // A vendor read failure must not discard the Breeze job data above.
        let vendorBackup: { covered: boolean; health: string } | null = null;
        let vendorBackupNote: string | undefined;
        try {
          vendorBackup = (await getProviderCoverageForDevices(device.orgId, [deviceId])).get(deviceId) ?? null;
        } catch (err) {
          console.error('[backup:get_backup_status] vendor coverage read failed', { deviceId }, err);
          vendorBackupNote = VENDOR_READ_FAILED_NOTE;
        }

        return JSON.stringify({
          deviceId,
          latestJob: latestJob ? withFailureFields(latestJob) : null,
          lastSuccessfulBackup: lastSuccess?.completedAt ?? null,
          snapshotCount: snapshotStats.count,
          totalBackupSize: snapshotStats.totalBytes,
          // null = no vendor backup linked to this device.
          vendorBackup,
          ...(vendorBackupNote ? { vendorBackupNote } : {}),
        });
      }

      // Org-level summary
      const conditions: SQL[] = [];
      const oc = orgWhere(auth, backupConfigs.orgId);
      if (oc) conditions.push(oc);

      // Total and active configs
      const [configStats] = await db.select({
        total: sql<number>`count(*)`,
        active: sql<number>`count(*) filter (where ${backupConfigs.isActive} = true)`,
      }).from(backupConfigs)
        .where(conditions.length > 0 ? and(...conditions) : undefined);

      // Jobs by status in last 7 days
      const jobConditions: SQL[] = [gte(backupJobs.createdAt, sevenDaysAgo), sql`NOT ${intentionalSeedStop()}`];
      const jc = orgWhere(auth, backupJobs.orgId);
      if (jc) jobConditions.push(jc);

      const [jobStats] = await db.select({
        total: sql<number>`count(*)`,
        pending: sql<number>`count(*) filter (where ${backupJobs.status} = 'pending')`,
        running: sql<number>`count(*) filter (where ${backupJobs.status} = 'running')`,
        completed: sql<number>`count(*) filter (where ${backupJobs.status} = 'completed')`,
        completedWithErrors: sql<number>`count(*) filter (where ${backupJobs.status} = 'completed_with_errors')`,
        failed: sql<number>`count(*) filter (where ${backupJobs.status} = 'failed')`,
        cancelled: sql<number>`count(*) filter (where ${backupJobs.status} = 'cancelled')`,
        checkpointed: sql<number>`count(*) filter (where ${backupJobs.status} = 'checkpointed')`,
        partial: sql<number>`count(*) filter (where ${backupJobs.status} = 'partial')`,
      }).from(backupJobs)
        .where(and(...jobConditions));

      // Total snapshot storage
      const snapshotConditions: SQL[] = [];
      const sc = orgWhere(auth, backupSnapshots.orgId);
      if (sc) snapshotConditions.push(sc);

      // Stored bytes, not the sum of logical snapshot sizes (#9631).
      const storageStats = await sumStoredSnapshotBytes(
        snapshotConditions.length > 0 ? and(...snapshotConditions) : undefined,
      );

      // A vendor read failure must not discard the Breeze-native data above.
      let vendorBackups: Awaited<ReturnType<typeof vendorBackupSummary>> = null;
      let vendorBackupsNote: string | undefined;
      try {
        vendorBackups = await vendorBackupSummary(auth);
        if (!vendorBackups) vendorBackupsNote = VENDOR_NOT_READ_NOTE;
      } catch (err) {
        console.error('[backup:get_backup_status] vendor backup summary failed', { orgId: auth.orgId }, err);
        vendorBackupsNote = VENDOR_READ_FAILED_NOTE;
      }

      return JSON.stringify({
        configs: {
          total: configStats?.total ?? 0,
          active: configStats?.active ?? 0,
        },
        jobsLast7Days: jobStats ?? {},
        storage: {
          snapshotCount: storageStats.count,
          totalBytes: storageStats.totalBytes,
        },
        // Third-party backup vendors (e.g. Cove) synced into Breeze (#10404).
        vendorBackups,
        ...(vendorBackupsNote ? { vendorBackupsNote } : {}),
      });
    }),
  });

  // ============================================
  // 3. browse_snapshots — List snapshots for a device
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup snapshots, available restore points for one device',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'browse_snapshots',
      description: 'Browse available backup snapshots for a device.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Device UUID (required)' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: ['deviceId'],
      },
    },
    handler: safeHandler('browse_snapshots', async (input, auth) => {
      const deviceId = input.deviceId as string;
      if (!deviceId) return JSON.stringify({ error: 'deviceId is required' });

      // Verify device access
      const deviceConditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
      const dc = orgWhere(auth, devices.orgId);
      if (dc) deviceConditions.push(dc);
      const [device] = await db.select({ id: devices.id, hostname: devices.hostname, siteId: devices.siteId })
        .from(devices)
        .where(and(...deviceConditions))
        .limit(1);
      if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
      if (deviceSiteDenied(auth, device.siteId, device.id)) return JSON.stringify({ error: 'Device not found or access denied' });

      const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
      const snapshotOrgCond = orgWhere(auth, backupSnapshots.orgId);

      const rows = await db.select({
        id: backupSnapshots.id,
        jobId: backupSnapshots.jobId,
        snapshotId: backupSnapshots.snapshotId,
        label: backupSnapshots.label,
        timestamp: backupSnapshots.timestamp,
        size: backupSnapshots.size,
        fileCount: backupSnapshots.fileCount,
        isIncremental: backupSnapshots.isIncremental,
        parentSnapshotId: backupSnapshots.parentSnapshotId,
        expiresAt: backupSnapshots.expiresAt,
        metadata: backupSnapshots.metadata,
        coverageKind: backupSnapshots.coverageKind,
        seedPromotedAt: backupSnapshots.seedPromotedAt,
        seedDroppedAt: backupSnapshots.seedDroppedAt,
        fileIndexStatus: backupSnapshots.fileIndexStatus,
        jobStatus: backupJobs.status,
      }).from(backupSnapshots)
        .leftJoin(backupJobs, eq(backupSnapshots.jobId, backupJobs.id))
        .where(and(
          eq(backupSnapshots.deviceId, deviceId),
          sql`not ${isPrivateCheckpoint()}`,
          ...(snapshotOrgCond ? [snapshotOrgCond] : []),
        ))
        .orderBy(desc(backupSnapshots.timestamp))
        .limit(limit);

      return JSON.stringify({
        deviceId,
        hostname: device.hostname,
        snapshots: rows.map(({ coverageKind, seedPromotedAt, seedDroppedAt, fileIndexStatus, ...row }) =>
          coverageKind === 'seed_checkpoint'
            ? { ...row, coverageKind, restoreScope: checkpointRestoreRefusal({ seedPromotedAt, seedDroppedAt, fileIndexStatus }, 'selective')
              ? 'not ready' : 'listed files only' }
            : row),
        showing: rows.length,
      });
    }),
  });

  // ============================================
  // 4. trigger_backup — On-demand backup
  // ============================================

  registerTool({
    tier: 3,
    domain: 'backup',
    searchHint: 'on-demand backup job for a device using a backup configuration',
    deviceArgs: ['deviceId'],
    selfManagedDbContext: true,
    definition: {
      name: 'trigger_backup',
      description: 'Initiate an on-demand backup job for a device.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Device UUID (required)' },
          configId: { type: 'string', description: 'Backup config UUID (required)' },
        },
        required: ['deviceId', 'configId'],
      },
    },
    handler: safeHandler('trigger_backup', async (input, auth) => {
      const deviceId = input.deviceId as string;
      const configId = input.configId as string;
      if (!deviceId || !configId) return JSON.stringify({ error: 'deviceId and configId are required' });

      const access = await withAuthDbAccessContext(auth, async () => {
        // Verify device access
        const deviceConditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
        const dc = orgWhere(auth, devices.orgId);
        if (dc) deviceConditions.push(dc);
        const [device] = await db.select({ id: devices.id, orgId: devices.orgId, status: devices.status, siteId: devices.siteId }).from(devices)
          .where(and(...deviceConditions)).limit(1);
        if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
        if (deviceSiteDenied(auth, device.siteId, device.id)) return JSON.stringify({ error: 'Device not found or access denied' });
        if (device.status !== 'online') {
          return JSON.stringify({ error: `Device is ${device.status}, cannot execute backup` });
        }
        // The job belongs to the DEVICE's org. `accessibleOrgIds[0]` was an
        // arbitrary customer org for a multi-org partner caller (#6667).
        const orgId = device.orgId;

        // Verify config belongs to the device's org
        const configConditions: SQL[] = [eq(backupConfigs.id, configId)];
        const cc = orgWhere(auth, backupConfigs.orgId);
        if (cc) configConditions.push(cc);
        const [config] = await db.select({ id: backupConfigs.id, orgId: backupConfigs.orgId, name: backupConfigs.name })
          .from(backupConfigs)
          .where(and(...configConditions))
          .limit(1);
        if (!config || config.orgId !== orgId) return JSON.stringify({ error: 'Backup config not found or access denied' });
        return { orgId, config };
      });
      if (typeof access === 'string') return access;
      const { orgId, config } = access;

      // #6597: create the row in its OWN transaction that commits before the
      // dispatch is enqueued below. Escaping the ambient context does not close
      // the tool's outer transaction; it opens a short one scoped to the
      // device's org (already verified above), which the backup worker can see
      // the moment it picks the dispatch up. Created in the ambient
      // transaction, the row was invisible to the worker until the tool call
      // finished, and the job was stranded `pending` until the stale reaper
      // failed it with "Backup dispatch never completed".
      const result = await runOutsideDbContext(() => withDbAccessContext(
        { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
        () => createManualBackupJobIfIdle({
          orgId,
          configId,
          featureLinkId: null,
          deviceId,
        }),
      ));

      if (!result) {
        return JSON.stringify({ error: 'Failed to create backup job' });
      }

      if (!result.created) {
        return JSON.stringify({
          success: true,
          jobId: result.job.id,
          status: result.job.status,
          job: toAiBackupJobResponse(result.job),
          created: false,
          message: 'A backup job is already pending or running for this device',
        });
      }

      // The job committed independently. Await the queue acknowledgement
      // even for older callers that still wrap the tool in a transaction.
      try {
        await runOutsideDbContext(() => enqueueBackupDispatch(result.job.id, configId, orgId, deviceId));
      } catch (err) {
        const error = 'Breeze could not confirm that the backup was queued. Check the job status before retrying.';
        console.error(`[aiToolsBackup] Could not confirm dispatch for backup ${result.job.id}.`, err);
        await runOutsideDbContext(() => withDbAccessContext(
          { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
          () => markBackupJobDispatchFailed(result.job.id, `Breeze could not confirm that the backup was queued (${backupDispatchErrorCode(err)}). Check the job status before retrying.`),
        ));
        return JSON.stringify({ jobId: result.job.id, error });
      }

      return JSON.stringify({
        success: true,
        created: true,
        jobId: result.job.id,
        status: result.job.status,
        job: toAiBackupJobResponse(result.job),
        configName: config.name,
        deviceId,
        message: `On-demand backup job queued for config "${config.name}"`,
      });
    }),
  });

  // ============================================
  // 5. restore_snapshot — Restore from snapshot
  // ============================================

  registerTool({
    tier: 3,
    domain: 'backup',
    searchHint: 'backup snapshot recovery, full or selected file paths to a target device',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'restore_snapshot',
      description: 'Restore a backup snapshot to a device.',
      input_schema: {
        type: 'object' as const,
        properties: {
          snapshotId: { type: 'string', description: 'Snapshot UUID (required)' },
          deviceId: { type: 'string', description: 'Target device UUID (required)' },
          targetPath: { type: 'string', maxLength: 4096, description: 'Destination folder (optional; a volume root such as C:\\ or / is refused). Omit for a staging folder on the device, not the original locations' },
          selectedPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Specific paths to restore (optional, omit for full restore)',
          },
        },
        required: ['snapshotId', 'deviceId'],
      },
    },
    handler: safeHandler('restore_snapshot', async (input, auth) => {
      const snapshotId = input.snapshotId as string;
      const deviceId = input.deviceId as string;
      if (!snapshotId || !deviceId) return JSON.stringify({ error: 'snapshotId and deviceId are required' });
      // #12638: a volume-root target writes every file from that volume
      // back over its original. This tool cannot confirm that; a person
      // can, from the Restore wizard. (The input schema refuses it first,
      // before an approval is asked for; this keeps the handler safe alone.)
      // What only macOS reads as a root is decided once the device is known (#12747).
      const isRootTarget = (osType: string) => typeof input.targetPath === 'string' && isVolumeRootRestoreTarget(input.targetPath, osType);
      const rootTargetRefusal = JSON.stringify({ error: VOLUME_ROOT_TARGET_REFUSAL, code: RESTORE_WOULD_OVERWRITE_ORIGINALS });
      if (isRootTarget('linux')) return rootTargetRefusal;

      // Verify device access
      const deviceConditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
      const dc = orgWhere(auth, devices.orgId);
      if (dc) deviceConditions.push(dc);
      const [device] = await db.select({
        id: devices.id, orgId: devices.orgId, siteId: devices.siteId, osType: devices.osType,
      }).from(devices)
        .where(and(...deviceConditions)).limit(1);
      if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
      if (deviceSiteDenied(auth, device.siteId, device.id)) return JSON.stringify({ error: 'Device not found or access denied' });
      if (isRootTarget(device.osType)) return rootTargetRefusal;
      // The restore job belongs to the target DEVICE's org, not
      // `accessibleOrgIds[0]` (#6667).
      const orgId = device.orgId;

      // Verify the snapshot under the caller's org AND site scope: the source
      // snapshot's device must be within the caller's site scope, not just the
      // restore target (shared provider namespace → cross-site restore else).
      const snapshotResult = await loadSnapshotWithSiteAccess(auth, snapshotId);
      if ('error' in snapshotResult) return JSON.stringify({ error: snapshotResult.error });
      const snapshot = snapshotResult.snapshot;
      // Same-org restore only, as in routes/backup/restore.ts: restoring one
      // tenant's data onto another tenant's device is a cross-tenant write.
      if (snapshot.orgId !== orgId) {
        return JSON.stringify({ error: 'Snapshot and target device must belong to the same organization' });
      }
      // Same resilience check as the route: a restore onto a device at a
      // different site than the backup source needs backup:cross_site_restore.
      const restoreAuthorization = await authorizeAiRestore(auth, { snapshot, targetDeviceId: deviceId });
      if (!restoreAuthorization.ok) {
        return JSON.stringify({ error: restoreAuthorization.error, ...(restoreAuthorization.code ? { code: restoreAuthorization.code } : {}) });
      }

      // Determine restore type based on selectedPaths
      const selectedPaths = Array.isArray(input.selectedPaths) ? input.selectedPaths as string[] : undefined;
      const restoreType = selectedPaths && selectedPaths.length > 0 ? 'selective' : 'full';

      if (snapshot.coverageKind === 'seed_checkpoint') {
        const refusal = checkpointRestoreRefusal(snapshot, restoreType);
        if (refusal) return JSON.stringify(refusal);
      }

      let resolvedSelectedPaths: string[] = [];
      if (restoreType === 'selective') {
        // Map each selection (possibly in the browse tree's forward-slash
        // form) back to the stored original the agent matches against, and
        // each folder to its stored-form prefix (#11026).
        let resolution: Awaited<ReturnType<typeof resolveSelectedSnapshotPathsInDb>>;
        try {
          resolution = await resolveSelectedSnapshotPathsInDb(snapshot.id, selectedPaths ?? []);
        } catch (err) {
          if (err instanceof IndexQueryTimeoutError) {
            return JSON.stringify({ error: 'Resolving the selected files took too long. Try again in a moment, or select fewer folders.', code: 'index_query_timeout' });
          }
          throw err;
        }
        if (!resolution.ok && resolution.reason === 'no_readable_index') {
          return JSON.stringify({ error: 'Selective restore is unavailable for snapshots without indexed files' });
        }
        if (!resolution.ok) {
          return JSON.stringify({ error: selectedSnapshotPathError(resolution) });
        }
        resolvedSelectedPaths = resolution.paths;
      }

      const deviceOrgCond = orgWhere(auth, devices.orgId);
      const [targetDevice] = await db
        .select({ id: devices.id, status: devices.status })
        .from(devices)
        .where(and(eq(devices.id, deviceId), notParkedDeviceCondition(), ...(deviceOrgCond ? [deviceOrgCond] : [])))
        .limit(1);
      if (!targetDevice) return JSON.stringify({ error: 'Target device not found or access denied' });
      if (targetDevice.status !== 'online') {
        return JSON.stringify({ error: `Device is ${targetDevice.status}, cannot execute command` });
      }

      // The agent needs the same provider + providerConfig the BACKUP command
      // used to write this snapshot, so it can build a storage provider to
      // read it back. Fail loudly rather than dispatch a config-less restore.
      const backupProviderConfig = snapshot.configId
        ? await resolveBackupProviderConfig(snapshot.configId, orgId)
        : null;
      if (!backupProviderConfig) {
        // Legacy snapshot (null configId) predates destination tracking and
        // can't be auto-restored — surface a distinct, non-misleading message
        // rather than a generic "not found" (and never a current-config
        // fallback, which could read the wrong destination).
        const { reason, message } = resolveBackupDestinationError(snapshot.configId);
        return JSON.stringify({ error: message, reason });
      }

      // Integrity: an AI agent can only restore an attested snapshot
      // (services/backupRestoreActorGate.ts); delivery enforces it again.
      const integrityRefusal = await restoreIntegrityRefusalForActor({
        snapshotDbId: snapshot.id,
        targetDeviceId: deviceId,
        commandType: CommandTypes.BACKUP_RESTORE,
        actor: 'ai_agent',
      });
      if (integrityRefusal) return JSON.stringify({ error: integrityRefusal.message, code: integrityRefusal.code });

      // Insert restore job
      const [restoreJob] = await db.insert(restoreJobs).values({
        orgId,
        snapshotId,
        deviceId,
        restoreType,
        targetPath: (input.targetPath as string) ?? null,
        selectedPaths: resolvedSelectedPaths,
        status: 'pending',
        initiatedBy: auth.user?.id ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).returning();

      if (!restoreJob) return JSON.stringify({ error: 'Failed to create restore job' });

      try {
        // One savepoint: the catch below marks the job failed on this same
        // transaction, and a failed link must not leave a queued command (#11225).
        const dispatched = await withDbTransactionIfHeld(async () => {
          const { command, error } = await aiQueueCommandForExecution(
            auth,
            'restore_snapshot',
            restoreJob.deviceId,
            CommandTypes.BACKUP_RESTORE,
            {
              restoreJobId: restoreJob.id,
              snapshotId: snapshot.providerSnapshotId,
              targetPath: restoreJob.targetPath ?? '',
              selectedPaths: resolvedSelectedPaths,
              // A reference only: resolved when the command is delivered.
              ...backupReadCredentialPayload(snapshot.configId!, orgId, backupProviderConfig.provider),
            },
            { userId: auth.user?.id ?? undefined }
          );

          if (error) return { refused: error };
          if (!command?.id) return { refused: 'Restore command was queued without a command ID' };

          const now = new Date();
          const [updatedRestoreJob] = await db
            .update(restoreJobs)
            .set({
              commandId: command.id,
              status: command.status === 'sent' ? 'running' : restoreJob.status,
              startedAt: command.status === 'sent' ? now : restoreJob.startedAt,
              updatedAt: now,
            })
            .where(eq(restoreJobs.id, restoreJob.id))
            .returning();
          return { refused: undefined, command, updatedRestoreJob };
        });

        if (dispatched.refused !== undefined) {
          await markRestoreJobFailed(restoreJob.id, dispatched.refused);
          return JSON.stringify({ error: dispatched.refused });
        }
        const { command, updatedRestoreJob } = dispatched;

        return JSON.stringify({
          success: true,
          restoreJobId: updatedRestoreJob?.id ?? restoreJob.id,
          restoreJob: toAiRestoreJobResponse(updatedRestoreJob ?? restoreJob),
          commandId: command.id,
          status: updatedRestoreJob?.status ?? restoreJob.status,
          restoreType,
          snapshotId: snapshot.providerSnapshotId,
          deviceId,
          message: `Restore job created (${restoreType} restore from snapshot ${snapshot.providerSnapshotId})`,
        });
      } catch (err) {
        // A fixed message: target_config is tenant- and model-readable, the raw
        // error goes to the log.
        const error = 'Failed to dispatch restore command to agent';
        console.error('[aiToolsBackup] Failed to dispatch restore:', safeErrorMessage(err));
        await markRestoreJobFailed(restoreJob.id, error);
        return JSON.stringify({ error });
      }
    }),
  });

}
