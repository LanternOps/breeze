import { isPrivateCheckpoint, PRIVATE_CHECKPOINT } from './backupSeedProtection';
/**
 * AI MSSQL Backup Tools
 *
 * 5 MSSQL-focused tools for listing discovered instances, reviewing backup
 * chain health, and dispatching backup / restore / verify operations.
 * Each tool wraps existing DB schema with org-scoped isolation.
 */

import { checkpointRestoreRefusal } from '@breeze/shared';
import { db } from '../db';
import {
  backupChains,
  backupConfigs,
  backupJobs,
  backupSnapshots,
  devices,
  sqlInstances,
} from '../db/schema';
import { ON_DEMAND_BACKUP_TARGETS } from '../db/schema/backupConstants';
import { eq, and, desc, inArray, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { CommandTypes } from './commandQueue';
import { aiQueueCommandForExecution } from './aiDispatch';
import { resolveBackupConfigForDevice } from './featureConfigResolver';
import { deviceSiteDenied, deviceIdSiteDenied, resolveSiteAllowedDeviceIds, runFrozenDeviceIds } from './aiToolsSiteScope';
import { loadSnapshotWithSiteAccess } from './aiToolsBackupShared';
import { authorizeAiRestore } from './aiToolsRestoreAuthorization';
import {
  resolveBackupWriteCommandDestination,
  resolveBackupProviderConfig,
  resolveBackupDestinationError,
} from './backupProviderConfig';
import { backupReadCredentialPayload, backupWriteCredentialPayload } from './backupCommandCredentials';
import { backupPublishLeaseExpiresAt } from './backupGcKnobs';
import { normalizeStorageIdentity } from '../jobs/backupRetention';
import { restoreIntegrityRefusalForActor } from './backupRestoreActorGate';
import { mssqlChainState } from './mssqlBackupChain';

function getOrgId(auth: AuthContext): string | null {
  return auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
}

type MssqlHandler = (input: Record<string, unknown>, auth: AuthContext) => Promise<string>;

const sqlIdentifierPattern = /^[a-zA-Z0-9_\-. ]+$/;

// ============================================
// Helpers
// ============================================

function orgWhere(auth: AuthContext, orgIdCol: ReturnType<typeof eq> | any): SQL | undefined {
  return auth.orgCondition(orgIdCol) ?? undefined;
}

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing */
function safeHandler(toolName: string, fn: MssqlHandler): MssqlHandler {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      console.error(`[mssql:${toolName}] ${err?.constructor?.name ?? 'Error'}:`, message, err);
      return JSON.stringify({ error: 'Operation failed. Check server logs for details.' });
    }
  };
}

function clampLimit(value: unknown, fallback = 25, max = 100): number {
  return Math.min(Math.max(1, Number(value) || fallback), max);
}

function isValidSqlIdentifier(value: unknown): value is string {
  return typeof value === 'string' && sqlIdentifierPattern.test(value) && value.trim().length > 0;
}

// ============================================
// Register all MSSQL tools into the aiTools Map
// ============================================

export function registerMssqlTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. query_mssql_instances — List discovered SQL instances
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'Microsoft SQL Server instances and database inventory by device or discovery status',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'query_mssql_instances',
      description: 'List discovered SQL Server instances and their databases for the accessible organization scope.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Filter to a specific device UUID' },
          status: { type: 'string', description: 'Filter by instance discovery status' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: [],
      },
    },
    handler: safeHandler('query_mssql_instances', async (input, auth) => {
      const conditions: SQL[] = [];
      const oc = orgWhere(auth, sqlInstances.orgId);
      if (oc) conditions.push(oc);
      if (typeof input.deviceId === 'string') conditions.push(eq(sqlInstances.deviceId, input.deviceId));
      if (typeof input.status === 'string') conditions.push(eq(sqlInstances.status, input.status));

      // Site axis: narrow to devices in the caller's allowed sites.
      const instOrgId = getOrgId(auth);
      // EITHER axis narrows: a device-LESS analysis run carries `allowedDeviceIds`
      // and no site axis, so an `&&`-gated check no-ops and the list reads
      // org-wide (#6096 RC3). Without a resolvable org there is no device scan to
      // do — fall back to the frozen device set rather than skipping narrowing.
      if (auth.allowedSiteIds || auth.allowedDeviceIds) {
        const allowed = instOrgId
          ? await resolveSiteAllowedDeviceIds(instOrgId, auth)
          : runFrozenDeviceIds(auth);
        if (!allowed || allowed.length === 0) return JSON.stringify({ instances: [], showing: 0 });
        if (typeof input.deviceId === 'string' && !allowed.includes(input.deviceId)) return JSON.stringify({ instances: [], showing: 0 });
        conditions.push(inArray(sqlInstances.deviceId, allowed));
      }

      const limit = clampLimit(input.limit);
      const rows = await db
        .select({
          id: sqlInstances.id,
          deviceId: sqlInstances.deviceId,
          hostname: devices.hostname,
          instanceName: sqlInstances.instanceName,
          version: sqlInstances.version,
          edition: sqlInstances.edition,
          port: sqlInstances.port,
          authType: sqlInstances.authType,
          status: sqlInstances.status,
          databases: sqlInstances.databases,
          lastDiscoveredAt: sqlInstances.lastDiscoveredAt,
          createdAt: sqlInstances.createdAt,
          updatedAt: sqlInstances.updatedAt,
        })
        .from(sqlInstances)
        .leftJoin(devices, eq(sqlInstances.deviceId, devices.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(sqlInstances.updatedAt))
        .limit(limit);

      const instances = rows.map((row) => ({
        ...row,
        databases: Array.isArray(row.databases) ? row.databases : [],
        databaseCount: Array.isArray(row.databases) ? row.databases.length : 0,
      }));

      return JSON.stringify({ instances, showing: instances.length });
    }),
  });

  // ============================================
  // 2. get_mssql_backup_status — Chain health per database
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'Microsoft SQL Server backup chains, active chain metadata and latest full database snapshots',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_mssql_backup_status',
      description: 'Get MSSQL backup chain status by database, with the latest full snapshot. A broken chain does not mean backups fail. On database_backup_lsn_mismatch later differentials do not build on the stored full; logs are unaffected; a new full starts a new chain.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Filter to a specific device UUID' },
          database: { type: 'string', description: 'Filter to a specific target database name' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: [],
      },
    },
    handler: safeHandler('get_mssql_backup_status', async (input, auth) => {
      const conditions: SQL[] = [eq(backupChains.chainType, 'mssql')];
      const oc = orgWhere(auth, backupChains.orgId);
      if (oc) conditions.push(oc);
      if (typeof input.deviceId === 'string') conditions.push(eq(backupChains.deviceId, input.deviceId));
      if (typeof input.database === 'string') conditions.push(eq(backupChains.targetName, input.database));

      // Site axis: narrow to devices in the caller's allowed sites.
      const chainOrgId = getOrgId(auth);
      // EITHER axis narrows: a device-LESS analysis run carries `allowedDeviceIds`
      // and no site axis, so an `&&`-gated check no-ops and the list reads
      // org-wide (#6096 RC3). Without a resolvable org there is no device scan to
      // do — fall back to the frozen device set rather than skipping narrowing.
      if (auth.allowedSiteIds || auth.allowedDeviceIds) {
        const allowed = chainOrgId
          ? await resolveSiteAllowedDeviceIds(chainOrgId, auth)
          : runFrozenDeviceIds(auth);
        if (!allowed || allowed.length === 0) return JSON.stringify({ chains: [], showing: 0 });
        if (typeof input.deviceId === 'string' && !allowed.includes(input.deviceId)) return JSON.stringify({ chains: [], showing: 0 });
        conditions.push(inArray(backupChains.deviceId, allowed));
      }

      const limit = clampLimit(input.limit);
      const rows = await db
        .select({
          id: backupChains.id,
          deviceId: backupChains.deviceId,
          hostname: devices.hostname,
          configId: backupChains.configId,
          configName: backupConfigs.name,
          targetName: backupChains.targetName,
          targetId: backupChains.targetId,
          isActive: backupChains.isActive,
          fullSnapshotId: backupChains.fullSnapshotId,
          fullSnapshotLabel: backupSnapshots.label,
          fullSnapshotTimestamp: backupSnapshots.timestamp,
          chainMetadata: backupChains.chainMetadata,
          createdAt: backupChains.createdAt,
          updatedAt: backupChains.updatedAt,
        })
        .from(backupChains)
        .leftJoin(devices, eq(backupChains.deviceId, devices.id))
        .leftJoin(backupConfigs, eq(backupChains.configId, backupConfigs.id))
        .leftJoin(backupSnapshots, eq(backupChains.fullSnapshotId, backupSnapshots.id))
        .where(and(...conditions))
        .orderBy(desc(backupChains.updatedAt))
        .limit(limit);

      const chains = rows.map((row) => {
        const state = mssqlChainState(row);
        // The stored state can be older than the loss of the full backup.
        const metadata: Record<string, unknown> = { ...(row.chainMetadata as Record<string, unknown> | null), ...state };
        return {
          id: row.id,
          deviceId: row.deviceId,
          hostname: row.hostname,
          configId: row.configId,
          configName: row.configName,
          database: row.targetName,
          targetId: row.targetId,
          isActive: row.isActive,
          chainHealth: state.health,
          continuity: state.continuity,
          lastBackupAt:
            typeof metadata.lastBackupAt === 'string'
              ? metadata.lastBackupAt
              : row.fullSnapshotTimestamp,
          fullSnapshot: row.fullSnapshotId
            ? {
                id: row.fullSnapshotId,
                label: row.fullSnapshotLabel,
                timestamp: row.fullSnapshotTimestamp,
              }
            : null,
          metadata,
          updatedAt: row.updatedAt,
        };
      });

      return JSON.stringify({ chains, showing: chains.length });
    }),
  });

  // ============================================
  // 3. trigger_mssql_backup — Queue MSSQL backup command
  // ============================================

  registerTool({
    tier: 3,
    domain: 'backup',
    searchHint: 'Microsoft SQL Server database backup: full, differential, transaction log',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'trigger_mssql_backup',
      description: 'Dispatch an MSSQL backup command to a device for a specific instance and database.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Device UUID (required)' },
          instance: { type: 'string', description: 'SQL instance name (required)' },
          database: { type: 'string', description: 'Database name (required)' },
          backupType: {
            type: 'string',
            enum: ['full', 'differential', 'log'],
            description: 'Backup type to run',
          },
        },
        required: ['deviceId', 'instance', 'database'],
      },
    },
    handler: safeHandler('trigger_mssql_backup', async (input, auth) => {
      const deviceId = input.deviceId as string;
      const instance = input.instance as string;
      const database = input.database as string;
      const backupType = (input.backupType as string) ?? 'full';

      if (!deviceId || !instance || !database) {
        return JSON.stringify({ error: 'deviceId, instance, and database are required' });
      }
      if (!isValidSqlIdentifier(instance) || !isValidSqlIdentifier(database)) {
        return JSON.stringify({ error: 'instance and database contain invalid characters' });
      }

      const deviceConditions: SQL[] = [eq(devices.id, deviceId)];
      const dc = orgWhere(auth, devices.orgId);
      if (dc) deviceConditions.push(dc);
      const [device] = await db
        .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId })
        .from(devices)
        .where(and(...deviceConditions))
        .limit(1);
      if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
      // Site axis (app-layer only; RLS does NOT enforce it).
      if (deviceSiteDenied(auth, device.siteId, device.id)) return JSON.stringify({ error: 'Device not found or access denied' });

      const resolvedConfig = await resolveBackupConfigForDevice(deviceId);
      if (!resolvedConfig?.configId) {
        return JSON.stringify({ error: 'A provider-backed backup configuration is required on this device' });
      }

      // D20b follow-up: the helper only builds a manager from the command
      // payload when it has no agent.yaml backup config (mgr == nil — the
      // normal state for every policy-managed device); without
      // provider/providerConfig here the helper fails every AI-dispatched
      // mssql_backup with "backup not configured on this device", exactly
      // like the REST route did before D20b item A.
      const destinationResult = await resolveBackupWriteCommandDestination(resolvedConfig.configId, device.orgId);
      if (!destinationResult.ok) {
        return JSON.stringify({ error: destinationResult.message });
      }
      const { destination } = destinationResult;

      const [backupJob] = await db
        .insert(backupJobs)
        .values({
          orgId: device.orgId,
          configId: resolvedConfig.configId,
          featureLinkId: resolvedConfig.featureLinkId,
          deviceId,
          status: 'pending',
          type: 'manual',
          backupType: 'database',
          modeTargets: ON_DEMAND_BACKUP_TARGETS,
          // Stamped at creation, as the backup worker does at dispatch: the snapshot
          // persisted from this job copies it, and restores of that snapshot are
          // only served through a storage session when it is present.
          storageIdentity: normalizeStorageIdentity(destination.provider, destination.providerConfig),
          publishLeaseExpiresAt: backupPublishLeaseExpiresAt(new Date()),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning({ id: backupJobs.id });

      const { command, error } = await aiQueueCommandForExecution(
        auth,
        'trigger_mssql_backup',
        deviceId,
        CommandTypes.MSSQL_BACKUP,
        {
          // The agent attests the snapshot only when the payload carries
          // `jobId`; `backupJobId` stays for the stale-command reaper.
          jobId: backupJob?.id,
          backupJobId: backupJob?.id,
          configId: resolvedConfig.configId,
          // A reference only: resolved when the command is delivered.
          ...backupWriteCredentialPayload(resolvedConfig.configId, device.orgId, destination),
          instance,
          database,
          backupType,
        },
        { userId: auth.user?.id }
      );

      if (error) {
        if (backupJob?.id) {
          await db
            .update(backupJobs)
            .set({
              status: 'failed',
              completedAt: new Date(),
              updatedAt: new Date(),
              errorLog: error,
            })
            .where(eq(backupJobs.id, backupJob.id));
        }
        return JSON.stringify({ error });
      }

      return JSON.stringify({
        success: true,
        commandId: command?.id,
        backupJobId: backupJob?.id,
        status: command?.status,
        deviceId,
        instance,
        database,
        backupType,
      });
    }),
  });

  // ============================================
  // 4. restore_mssql_database — Queue MSSQL restore command
  // ============================================

  registerTool({
    tier: 3,
    domain: 'backup',
    searchHint: 'Microsoft SQL Server database recovery from a backup snapshot to a target database',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'restore_mssql_database',
      description: 'Dispatch an MSSQL restore command to a device.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Device UUID (required)' },
          snapshotId: { type: 'string', description: 'Backup snapshot UUID (required)' },
          instance: { type: 'string', description: 'Optional SQL instance name override' },
          targetDatabase: { type: 'string', description: 'Target database name (required)' },
          noRecovery: { type: 'boolean', description: 'Leave database in restoring state after restore' },
        },
        required: ['deviceId', 'snapshotId', 'targetDatabase'],
      },
    },
    handler: safeHandler('restore_mssql_database', async (input, auth) => {
      const deviceId = input.deviceId as string;
      const snapshotId = input.snapshotId as string;
      const targetDatabase = input.targetDatabase as string;

      if (!deviceId || !snapshotId || !targetDatabase) {
        return JSON.stringify({ error: 'deviceId, snapshotId, and targetDatabase are required' });
      }
      const instanceOverride =
        typeof input.instance === 'string' ? input.instance : '';
      if (
        (instanceOverride && !isValidSqlIdentifier(instanceOverride))
        || !isValidSqlIdentifier(targetDatabase)
      ) {
        return JSON.stringify({ error: 'instance and targetDatabase contain invalid characters' });
      }

      const deviceConditions: SQL[] = [eq(devices.id, deviceId)];
      const dc = orgWhere(auth, devices.orgId);
      if (dc) deviceConditions.push(dc);
      const [device] = await db
        .select({ id: devices.id, siteId: devices.siteId })
        .from(devices)
        .where(and(...deviceConditions))
        .limit(1);
      if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
      if (deviceSiteDenied(auth, device.siteId, device.id)) return JSON.stringify({ error: 'Device not found or access denied' });

      // Load the snapshot under the caller's org AND site scope: the source
      // snapshot must be within the caller's site scope, not just the target
      // device (shared provider namespace → cross-site restore otherwise).
      const snapshotResult = await loadSnapshotWithSiteAccess(auth, snapshotId);
      if ('error' in snapshotResult) return JSON.stringify({ error: snapshotResult.error });
      const snapshot = snapshotResult.snapshot;
      // The target must be in the snapshot's org (a multi-org caller can reach
      // both), and a target at another site than the backup source needs
      // backup:cross_site_restore — the same check as POST /backup/mssql/restore.
      const restoreAuthorization = await authorizeAiRestore(auth, { snapshot, targetDeviceId: deviceId });
      if (!restoreAuthorization.ok) {
        return JSON.stringify({ error: restoreAuthorization.error, ...(restoreAuthorization.code ? { code: restoreAuthorization.code } : {}) });
      }
      if (snapshot.coverageKind === 'seed_checkpoint') {
        return JSON.stringify(checkpointRestoreRefusal(snapshot, 'full'));
      }

      const metadata =
        snapshot.metadata && typeof snapshot.metadata === 'object' && !Array.isArray(snapshot.metadata)
          ? snapshot.metadata as Record<string, unknown>
          : {};
      if (metadata.backupKind !== 'mssql_database' && metadata.backupKind !== 'mssql_backup') {
        return JSON.stringify({ error: 'Snapshot is not an MSSQL backup artifact' });
      }
      const backupFileName =
        typeof metadata.backupFileName === 'string'
          ? metadata.backupFileName
          : typeof metadata.backupFile === 'string'
            ? String(metadata.backupFile).split('/').pop() ?? ''
          : '';
      if (!backupFileName) {
        return JSON.stringify({ error: 'Snapshot is missing MSSQL backup file metadata' });
      }

      // D20b follow-up: the helper builds its read provider from THIS
      // command's own payload (restoreProviderForCommand), the same way the
      // REST /mssql/restore route does — mirroring the destination the
      // BACKUP command wrote this snapshot to, not whatever the device's
      // CURRENT config happens to be.
      const backupProviderConfig = snapshot.configId
        ? await resolveBackupProviderConfig(snapshot.configId, snapshot.orgId)
        : null;
      if (!backupProviderConfig) {
        const { message } = resolveBackupDestinationError(snapshot.configId);
        return JSON.stringify({ error: message });
      }

      // Integrity: an AI agent can only restore an attested snapshot.
      const integrityRefusal = await restoreIntegrityRefusalForActor({
        snapshotDbId: snapshot.id,
        targetDeviceId: deviceId,
        commandType: CommandTypes.MSSQL_RESTORE,
        actor: 'ai_agent',
      });
      if (integrityRefusal) return JSON.stringify({ error: integrityRefusal.message, code: integrityRefusal.code });

      const { command, error } = await aiQueueCommandForExecution(
        auth,
        'restore_mssql_database',
        deviceId,
        CommandTypes.MSSQL_RESTORE,
        {
          instance:
            instanceOverride
            || (
              typeof metadata.instance === 'string'
                ? metadata.instance
                : typeof metadata.instanceName === 'string'
                  ? metadata.instanceName
                  : 'MSSQLSERVER'
            ),
          snapshotId: snapshot.providerSnapshotId,
          backupFileName,
          targetDatabase,
          noRecovery: Boolean(input.noRecovery),
          ...backupReadCredentialPayload(snapshot.configId!, snapshot.orgId, backupProviderConfig.provider),
        },
        { userId: auth.user?.id }
      );

      if (error) return JSON.stringify({ error });

      return JSON.stringify({
        success: true,
        commandId: command?.id,
        status: command?.status,
        deviceId,
        snapshotId: snapshot.id,
        providerSnapshotId: snapshot.providerSnapshotId,
        targetDatabase,
      });
    }),
  });

  // ============================================
  // 5. verify_mssql_backup — Queue verify command
  // ============================================

  registerTool({
    // W03 (#6757): tier 3 supervised — queues MSSQL_VERIFY on the device.
    tier: 3,
    domain: 'backup',
    searchHint: 'Microsoft SQL Server backup snapshot verification',
    definition: {
      name: 'verify_mssql_backup',
      description: 'Dispatch an MSSQL backup verification command for a provider-backed MSSQL snapshot.',
      input_schema: {
        type: 'object' as const,
        properties: {
          snapshotId: { type: 'string', description: 'Backup snapshot UUID to verify (required)' },
          instance: { type: 'string', description: 'Optional SQL instance name override' },
        },
        required: ['snapshotId'],
      },
    },
    handler: safeHandler('verify_mssql_backup', async (input, auth) => {
      const snapshotId = input.snapshotId as string;
      if (!snapshotId) return JSON.stringify({ error: 'snapshotId is required' });
      const instanceOverride =
        typeof input.instance === 'string' ? input.instance : '';
      if (instanceOverride && !isValidSqlIdentifier(instanceOverride)) {
        return JSON.stringify({ error: 'instance contains invalid characters' });
      }

      const snapshotConditions: SQL[] = [eq(backupSnapshots.id, snapshotId)];
      const sc = orgWhere(auth, backupSnapshots.orgId);
      if (sc) snapshotConditions.push(sc);
      const [snapshot] = await db
        .select({
          id: backupSnapshots.id,
          orgId: backupSnapshots.orgId,
          deviceId: backupSnapshots.deviceId,
          providerSnapshotId: backupSnapshots.snapshotId,
          coverageKind: backupSnapshots.coverageKind,
          metadata: backupSnapshots.metadata,
          configId: backupSnapshots.configId,
        })
        .from(backupSnapshots)
        .where(and(...snapshotConditions))
        .limit(1);
      if (!snapshot) return JSON.stringify({ error: 'Snapshot not found or access denied' });
      // Site axis: the snapshot resolves to a device; deny if it's in a site
      // outside a restricted caller's allowlist (RLS does NOT enforce site).
      if (await deviceIdSiteDenied(auth, snapshot.deviceId)) {
        return JSON.stringify({ error: 'Snapshot not found or access denied' });
      }

      if (isPrivateCheckpoint(snapshot)) return JSON.stringify(PRIVATE_CHECKPOINT);
      const metadata =
        snapshot.metadata && typeof snapshot.metadata === 'object' && !Array.isArray(snapshot.metadata)
          ? snapshot.metadata as Record<string, unknown>
          : {};
      if (metadata.backupKind !== 'mssql_database' && metadata.backupKind !== 'mssql_backup') {
        return JSON.stringify({ error: 'Snapshot is not an MSSQL backup artifact' });
      }
      const backupFileName =
        typeof metadata.backupFileName === 'string'
          ? metadata.backupFileName
          : typeof metadata.backupFile === 'string'
            ? String(metadata.backupFile).split('/').pop() ?? ''
          : '';
      if (!backupFileName) {
        return JSON.stringify({ error: 'Snapshot is missing MSSQL backup file metadata' });
      }

      // D20b follow-up: execMSSQLVerify's stageMSSQLSnapshotArtifact also
      // requires a provider — same mgr==nil gap as restore.
      const backupProviderConfig = snapshot.configId
        ? await resolveBackupProviderConfig(snapshot.configId, snapshot.orgId)
        : null;
      if (!backupProviderConfig) {
        const { message } = resolveBackupDestinationError(snapshot.configId);
        return JSON.stringify({ error: message });
      }

      const { command, error } = await aiQueueCommandForExecution(
        auth,
        'verify_mssql_backup',
        snapshot.deviceId,
        CommandTypes.MSSQL_VERIFY,
        {
          instance:
            instanceOverride
            || (
              typeof metadata.instance === 'string'
                ? metadata.instance
                : typeof metadata.instanceName === 'string'
                  ? metadata.instanceName
                  : 'MSSQLSERVER'
            ),
          snapshotId: snapshot.providerSnapshotId,
          backupFileName,
          ...backupReadCredentialPayload(snapshot.configId!, snapshot.orgId, backupProviderConfig.provider),
        },
        { userId: auth.user?.id }
      );

      if (error) return JSON.stringify({ error });

      return JSON.stringify({
        success: true,
        commandId: command?.id,
        status: command?.status,
        deviceId: snapshot.deviceId,
        snapshotId: snapshot.id,
        providerSnapshotId: snapshot.providerSnapshotId,
      });
    }),
  });
}
