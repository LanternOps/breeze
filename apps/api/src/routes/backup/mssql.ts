import { isPrivateCheckpoint, PRIVATE_CHECKPOINT } from '../../services/backupSeedProtection';
import { checkpointRestoreRefusal, type MssqlBackupChainsAnswer } from '@breeze/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { eq, and, getTableColumns, inArray } from 'drizzle-orm';
import { db } from '../../db';
import { pgErrorCode } from '../../utils/pgErrors';
import { captureException } from '../../services/sentry';
import { backupJobs, backupSnapshots, devices } from '../../db/schema';
import { ON_DEMAND_BACKUP_TARGETS } from '../../db/schema/backupConstants';
import {
  dbAccessContextFromAuth,
  requireMfa,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
} from '../../middleware/auth';
import { sqlInstances } from '../../db/schema/applicationBackup';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  executeCommandWithSystemPrecheck,
  CommandTypes,
} from '../../services/commandQueue';
import { PERMISSIONS } from '../../services/permissions';
import { dispatchTrackedDbRestore } from './dbRestoreJob';
import { gateRestoreCommand, restoreIntegrityResponse } from './restoreIntegrityGate';
import { isRestoreHelperUpdateRequiredError } from '../../services/backupRestoreGate';
import { isTenantInactiveRefusal, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';

import { restoreIntegrityConfirmationFields } from './schemas';
import { resolveScopedOrgId } from './helpers';
import { resolveAllBackupAssignedDevices, resolveBackupConfigForDevice, effectiveBackupModes } from '../../services/featureConfigResolver';
import {
  applyBackupCommandResultToJob,
  markBackupJobFailedIfInFlight,
} from '../../services/backupResultPersistence';
import {
  resolveBackupWriteCommandDestination,
  resolveBackupProviderConfig,
  resolveBackupDestinationError,
  type BackupWriteCommandDestination,
} from '../../services/backupProviderConfig';
import {
  backupReadCredentialPayload,
  backupWriteCredentialPayload,
} from '../../services/backupCommandCredentials';
import {
  authorizeRouteResilienceResources,
  resolveRouteAuthorizedDeviceIds,
} from './resilienceAuthorization';
import { executeWrite } from '../systemTools/deviceWrite';
import { auditUnsuccessful, BackupRefusedError, COMMAND_FAILED_CODE, commandNotSent, isUnanswered, refusedBackupReason, storeAfterDeviceWait } from './deviceWait';
import { listMssqlBackupChains, MSSQL_SNAPSHOTS_PER_CHAIN } from './mssqlChains';
import { parseAgentJsonStdout } from '../../services/agentCommandStdout';
import { readBackupResultPayload } from '../../services/backupResultPayload';
import { applyBackupStartedAck, isBackupQueuedAck, isBackupStartedAck, tryParseBackupResultPayload } from '../../services/backupProgress';
import { backupPublishLeaseExpiresAt } from '../../services/backupGcKnobs';
import { normalizeStorageIdentity } from '../../jobs/backupRetention';
import { isBackupHelperUpdateRequiredError } from '../../services/backupReadHelperGate';
import { isBackupWriteHelperUpdateRequiredError } from '../../services/backupWriteHelperGate';

export const mssqlRoutes = new Hono();

// ── Validation schemas ────────────────────────────────────────────

// Database and instance names: alphanumeric, underscore, hyphen, dot, space only.
// Prevents T-SQL injection via crafted identifiers.
const sqlIdentifierRegex = /^[a-zA-Z0-9_\-. ]+$/;

const deviceIdParamSchema = z.object({
  deviceId: z.string().guid(),
});

const snapshotIdParamSchema = z.object({
  snapshotId: z.string().guid(),
});

const mssqlBackupSchema = z.object({
  deviceId: z.string().guid(),
  instance: z.string().min(1).regex(sqlIdentifierRegex, 'Invalid instance name characters'),
  database: z.string().min(1).regex(sqlIdentifierRegex, 'Invalid database name characters'),
  backupType: z.enum(['full', 'differential', 'log']).default('full'),
});

const mssqlRestoreSchema = z.object({
  ...restoreIntegrityConfirmationFields,
  deviceId: z.string().guid(),
  snapshotId: z.string().guid(),
  instance: z.string().min(1).regex(sqlIdentifierRegex, 'Invalid instance name characters').optional(),
  targetDatabase: z.string().min(1).regex(sqlIdentifierRegex, 'Invalid database name characters'),
  noRecovery: z.boolean().default(false),
});

/** No answer in time says nothing about the outcome: the device may still finish the command. */
function deviceDidNotAnswer(c: Context, details: { backupJobId?: string } = {}) {
  // Never 502 or 504: the proxy in front replaces such answers with its own page,
  // and the code is lost (routes/systemTools/fileBrowserHelpers.ts).
  return c.json({ error: 'The device did not answer in time', code: 'command_timeout', ...details }, 503);
}

// ── GET /mssql/instances — list all discovered instances (org-wide) ──

mssqlRoutes.get('/mssql/instances', requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const authorizedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
  if (authorizedDeviceIds && authorizedDeviceIds.length === 0) {
    return c.json({ data: [] });
  }

  const instances = await db
    .select({
      ...getTableColumns(sqlInstances),
      deviceDisplayName: devices.displayName,
      deviceHostname: devices.hostname,
    })
    .from(sqlInstances)
    .leftJoin(devices, and(eq(devices.id, sqlInstances.deviceId), eq(devices.orgId, sqlInstances.orgId)))
    .where(and(
      eq(sqlInstances.orgId, orgId),
      authorizedDeviceIds ? inArray(sqlInstances.deviceId, authorizedDeviceIds) : undefined,
    ));

  return c.json({
    data: instances.map(({ deviceDisplayName, deviceHostname, ...instance }) => ({
      ...instance,
      deviceName: deviceDisplayName || deviceHostname || null,
    })),
  });
});

// ── GET /mssql/instances/:deviceId — instances on a specific device ──

mssqlRoutes.get(
  '/mssql/instances/:deviceId',
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { deviceId } = c.req.valid('param');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'device', id: deviceId, role: 'source' },
    ], 'read');
    if (!authorization.ok) return authorization.response;

    const instances = await db
      .select()
      .from(sqlInstances)
      .where(
        and(
          eq(sqlInstances.orgId, orgId),
          eq(sqlInstances.deviceId, deviceId)
        )
      );

    return c.json({ data: instances });
  }
);

// ── GET /mssql/discovery-targets — MSSQL-protected Windows devices ──

mssqlRoutes.get(
  '/mssql/discovery-targets',
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const authorizedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
    const assignedDevices = await resolveAllBackupAssignedDevices(orgId);
    const targetDeviceIds = assignedDevices
      .filter((entry) => entry.configId && effectiveBackupModes(entry).includes('mssql'))
      .map((entry) => entry.deviceId);
    const visibleTargetDeviceIds = authorizedDeviceIds
      ? targetDeviceIds.filter((deviceId) => authorizedDeviceIds.includes(deviceId))
      : targetDeviceIds;

    if (visibleTargetDeviceIds.length === 0) {
      return c.json({ data: [] });
    }

    const rows = await db
      .select({
        id: devices.id,
        displayName: devices.displayName,
        hostname: devices.hostname,
        osType: devices.osType,
        status: devices.status,
      })
      .from(devices)
      .where(and(
        eq(devices.orgId, orgId),
        eq(devices.osType, 'windows'),
        inArray(devices.id, visibleTargetDeviceIds),
      ));

    const data = rows
      .sort((a, b) => {
        const left = (a.displayName ?? a.hostname ?? a.id).toLowerCase();
        const right = (b.displayName ?? b.hostname ?? b.id).toLowerCase();
        return left.localeCompare(right);
      })
      .map((row) => ({
        ...row,
        eligible: row.status === 'online',
      }));

    return c.json({ data });
  }
);

// ── POST /mssql/discover/:deviceId — trigger discovery on device ──

// This route and /mssql/verify are registered in
// middleware/selfManagedDbContextRoutes.ts: they hold no request transaction
// while the device works (1 to 2 min). They check in one short context of the
// caller, wait with none held, and discovery stores in another.

mssqlRoutes.post(
  '/mssql/discover/:deviceId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { deviceId } = c.req.valid('param');
    const refs = [{ kind: 'device', id: deviceId, role: 'target' }] as const;
    const authorization = await withAuthDbAccessContext(auth, () =>
      authorizeRouteResilienceResources(c, orgId, refs, 'verify'));
    if (!authorization.ok) return authorization.response;

    const result = await executeWrite(
      deviceId,
      CommandTypes.MSSQL_DISCOVER,
      {},
      { userId: auth?.user?.id, timeoutMs: 60000, expectedOrgId: orgId },
      dbAccessContextFromAuth(auth),
    );

    if (isTenantInactiveRefusal(result)) {
      return tenantInactiveRefusalResponse(c);
    }
    const entry = { orgId, action: 'mssql.discover', resourceType: 'device', resourceId: deviceId };
    auditUnsuccessful(c, result, entry);
    if (result.neverSent) return commandNotSent(c);
    if (isUnanswered(result)) return deviceDidNotAnswer(c);
    if (result.status === 'failed') {
      return c.json(
        { error: result.error || 'MSSQL discovery failed', code: COMMAND_FAILED_CODE },
        500
      );
    }

    // Parse discovery result and upsert instances. D20-A/F: parseAgentJsonStdout
    // tolerates a double-encoded stdout from any agent still on a pre-D20-B
    // build — a plain single JSON.parse would see the object TEXT as a
    // string, `data?.instances` would be undefined, and this upsert would
    // silently never run.
    //
    // D20b item C: execMSSQLDiscover (agent/cmd/breeze-backup/exec_hyperv.go)
    // marshals the bare []SQLInstance slice straight to stdout — there is no
    // `{"instances":[...]}` wrapper on the wire. `data?.instances` is always
    // undefined for an array (arrays have no `.instances` property), so this
    // upsert silently never ran and sql_instances stayed empty forever even
    // though GET /mssql/discover's own response (`c.json({ data })`) looked
    // correct — `data` was just echoed straight back. Accept EITHER shape:
    // the real bare-array one, and a possible future/legacy wrapped one.
    // `discovery` tells the caller what became of the result. `data` alone
    // cannot: it is also sent when nothing could be read or stored.
    let data: any = null;
    let instances: any[] | null = null;
    let isJson = true;
    try {
      data = result.stdout ? parseAgentJsonStdout(result.stdout) : null;
      instances = Array.isArray(data)
        ? data
        : Array.isArray(data?.instances)
          ? data.instances
          : result.stdout && data === null
            ? [] // a nil list marshals to `null`
            : null;
    } catch {
      isJson = false;
    }

    try {
      // Also when there is nothing to store: the checks in it decide who sees the answer.
      const outcome = await storeAfterDeviceWait(c, auth, {
        orgId, deviceId, commandType: CommandTypes.MSSQL_DISCOVER, refs, operation: 'verify',
      }, async () => {
        for (const inst of instances ?? []) {
          await db
            .insert(sqlInstances)
            .values({
              orgId,
              deviceId,
              instanceName: inst.name,
              version: inst.version || null,
              edition: inst.edition || null,
              port: inst.port || null,
              authType: inst.authType || 'windows',
              databases: inst.databases || [],
              status: inst.status || 'unknown',
              lastDiscoveredAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [sqlInstances.deviceId, sqlInstances.instanceName],
              set: {
                version: inst.version || null,
                edition: inst.edition || null,
                port: inst.port || null,
                authType: inst.authType || 'windows',
                databases: inst.databases || [],
                status: inst.status || 'unknown',
                lastDiscoveredAt: new Date(),
                updatedAt: new Date(),
              },
            });
        }
      });
      if ('response' in outcome) return outcome.response;
    } catch (err) {
      // The device has answered, so this is no failed discovery, but nothing of
      // its answer is stored: say so, or it reads as a success (#11203).
      // The code, not the error: its message carries query params.
      console.error('[backup:mssql] discovery result not persisted', { deviceId, code: pgErrorCode(err) ?? (err instanceof Error ? err.name : 'unknown') });
      captureException(err);
      writeRouteAudit(c, { ...entry, result: 'failure', details: { code: 'result_not_saved' } });
      return c.json({ data: null, discovery: { outcome: 'not_stored' } });
    }
    writeRouteAudit(c, {
      ...entry,
      result: 'success',
      details: instances ? { outcome: 'stored', instanceCount: instances.length } : { outcome: 'unreadable' },
    });
    if (!isJson) {
      console.error('[backup:mssql] discovery result not parsed', { deviceId });
      return c.json({ data: result.stdout, discovery: { outcome: 'unreadable' } });
    }
    return c.json({ data, discovery: instances ? { outcome: 'stored', found: instances.length } : { outcome: 'unreadable' } });
  }
);

// ── POST /mssql/backup — trigger MSSQL backup ──

// Registered in middleware/selfManagedDbContextRoutes.ts: this handler runs
// with NO ambient request transaction. The backup job it creates must be
// COMMITTED before the command is dispatched — the helper's storage access is
// resolved when the command is delivered, on the delivery path's own
// connection, and a helper that reports brokered writes is only given a write
// session for a backup job that connection can see. Under the request
// transaction the job was invisible there, so the helper was sent the storage
// destination instead. The dispatch also waits on the device (up to 10 min)
// and must not hold a pooled connection while it does (#1105).
mssqlRoutes.post(
  '/mssql/backup',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', mssqlBackupSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');

    // Phase 1 — authorize, resolve the destination and create the job. This
    // context commits when it returns, before anything is dispatched.
    const phase1 = await withAuthDbAccessContext(auth, async (): Promise<
      | { response: Response }
      | { backupJob: { id: string }; configId: string; destination: BackupWriteCommandDestination }
    > => {
      const authorization = await authorizeRouteResilienceResources(c, orgId, [
        { kind: 'device', id: payload.deviceId, role: 'source' },
      ], 'verify');
      if (!authorization.ok) return { response: authorization.response };

      const resolvedConfig = await resolveBackupConfigForDevice(payload.deviceId);
      if (!resolvedConfig?.configId) {
        return { response: c.json({ error: 'A provider-backed backup configuration is required on this device' }, 400) };
      }

      // D20b item A: the helper only builds a manager from the command payload
      // when it has no agent.yaml backup config (mgr == nil — the normal state
      // for every policy-managed device); without provider/providerConfig here
      // the helper fails every on-demand mssql_backup with "backup not
      // configured on this device", even though a provider-backed config
      // resolved just above. Same builder backupWorker.ts's
      // prepareBackupDispatchTargets uses for a profile-scheduled run.
      const destinationResult = await resolveBackupWriteCommandDestination(resolvedConfig.configId, orgId);
      if (!destinationResult.ok) {
        return {
          response: c.json(
            { error: destinationResult.message, reason: destinationResult.reason },
            destinationResult.reason === 'encryption_unsupported' ? 422 : 400
          ),
        };
      }
      const { destination } = destinationResult;

      const [backupJob] = await db
        .insert(backupJobs)
        .values({
          orgId,
          configId: resolvedConfig.configId,
          featureLinkId: resolvedConfig.featureLinkId,
          deviceId: payload.deviceId,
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
        .returning();

      if (!backupJob) {
        return { response: c.json({ error: 'Failed to create backup job', code: 'backup_job_not_created' }, 500) };
      }
      return { backupJob, configId: resolvedConfig.configId, destination };
    });
    if ('response' in phase1) return phase1.response;
    const { backupJob, configId, destination } = phase1;

    // Phase 2 — dispatch the now-committed job, holding no context. The
    // precheck opens its own short one, so it is told which organization this
    // request authorized the device under.
    const result = await executeCommandWithSystemPrecheck(
      payload.deviceId,
      CommandTypes.MSSQL_BACKUP,
      {
        // D20-E: lets agentWs.ts's processCommandResult (and
        // handleProviderBackedBackupResult) correlate the REAL terminal
        // result — which arrives as a second, unsolicited command_result
        // frame after a queue-admission ack — back to this backup_jobs row.
        jobId: backupJob.id,
        configId,
        // Provider + encryption plan + a reference: the destination itself is
        // resolved when the command is delivered, never stored on the row.
        ...backupWriteCredentialPayload(configId, orgId, destination),
        instance: payload.instance,
        database: payload.database,
        backupType: payload.backupType,
      },
      { userId: auth?.user?.id, timeoutMs: 600000, expectedOrgId: orgId }
    );

    // Refused before a command row existed: the device's backup helper cannot
    // write through a storage session. The job fails with the same message the
    // operator sees, and the answer is a conflict the operator can act on.
    if (result.status === 'failed' && isBackupWriteHelperUpdateRequiredError(result.error)) {
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(backupJob.id, result.error!));
      return c.json({ error: result.error, reason: 'helper_update_required' }, 409);
    }
    // Refused because the device's organization or partner is not active: the
    // job fails with the refusal message, as the helper-update branch does.
    if (isTenantInactiveRefusal(result)) {
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(backupJob.id, result.error!));
      return tenantInactiveRefusalResponse(c);
    }
    // Never sent, and the command is closed: no result can come, so the job
    // fails now instead of holding up the next backup of the device.
    if (result.neverSent) {
      const error = 'The backup was never sent to the device, so it did not run';
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(backupJob.id, error));
      writeRouteAudit(c, {
        orgId,
        action: 'mssql.backup',
        resourceType: 'device',
        resourceId: payload.deviceId,
        result: 'failure',
        details: {
          instance: payload.instance,
          database: payload.database,
          backupType: payload.backupType,
          backupJobId: backupJob.id,
          code: 'command_not_sent',
        },
      });
      return c.json({ error, code: 'command_not_sent', backupJobId: backupJob.id }, 503);
    }
    // No answer in time says nothing about the backup, so nothing is recorded
    // on the job: it stays open, and a late result of the device completes it
    // (services/commandResultHandlers.ts, handleProviderBackedBackupResult).
    if (result.status === 'timeout') {
      writeRouteAudit(c, {
        orgId,
        action: 'mssql.backup',
        resourceType: 'device',
        resourceId: payload.deviceId,
        result: 'dispatched',
        details: {
          instance: payload.instance,
          database: payload.database,
          backupType: payload.backupType,
          backupJobId: backupJob.id,
          code: 'command_timeout',
        },
      });
      return deviceDidNotAnswer(c, { backupJobId: backupJob.id });
    }

    // Phase 3 — record the reply, each write in a short context of its own.
    let parsedData: unknown = null;
    let snapshotDbId: string | null = null;
    let providerSnapshotId: string | null = null;
    try {
      // D20-A: tolerates a double-encoded stdout from an agent still on a
      // pre-D20-B build. Unreadable output is undefined, refused below.
      parsedData = tryParseBackupResultPayload(undefined, result.stdout);

      // D20-C: a queued/starting agent acks admission with
      // {"queued":true}/{"started":true} instead of the real outcome — that
      // is not a parse failure, and must not fail the job. Report it as still
      // running; the real result is applied later when it actually arrives
      // (agentWs.ts processCommandResult / handleProviderBackedBackupResult).
      if (isBackupQueuedAck(parsedData) || isBackupStartedAck(parsedData)) {
        const queued = isBackupQueuedAck(parsedData);
        await withAuthDbAccessContext(auth, () =>
          applyBackupStartedAck({ jobId: backupJob.id, deviceId: payload.deviceId, queued }));
        return c.json({
          data: { backupJobId: backupJob.id, status: 'running', queued },
        }, 202);
      }

      const read = readBackupResultPayload(result.status, parsedData, result.error);
      if (!read.ok) throw new BackupRefusedError(read.error);

      const persisted = await withAuthDbAccessContext(auth, () => applyBackupCommandResultToJob({
        jobId: backupJob.id,
        orgId,
        deviceId: payload.deviceId,
        resultStatus: result.status,
        // See the note on the hyperv path: forwarded now so the provider-backed
        // routes are not silently the odd ones out.
        agentStatus: read.data.status,
        result: {
          ...read.data,
          error: read.error,
        },
        // The reply to the command this route dispatched to this device.
        dispatchExpectationVerified: true,
      }));
      snapshotDbId = persisted.snapshotDbId;
      providerSnapshotId = persisted.providerSnapshotId;
      const refused = result.status === 'completed'
        ? await withAuthDbAccessContext(auth, () => refusedBackupReason(backupJob.id))
        : null;
      if (refused) throw new BackupRefusedError(refused);
    } catch (error) {
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(
        backupJob.id,
        error instanceof Error ? error.message : 'Failed to persist MSSQL backup result',
      ));
      if (result.status === 'completed') {
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Failed to persist MSSQL backup result',
            ...(error instanceof BackupRefusedError ? { code: COMMAND_FAILED_CODE } : {}),
          },
          500
        );
      }
    }

    if (result.status === 'failed') {
      return c.json({
        error: result.error || 'MSSQL backup failed',
        ...(isUnanswered(result) ? {} : { code: COMMAND_FAILED_CODE }),
      }, 500);
    }

    return c.json({
      data: {
        ...(parsedData && typeof parsedData === 'object' ? parsedData : { raw: result.stdout ?? null }),
        backupJobId: backupJob.id,
        snapshotDbId,
        snapshotId: providerSnapshotId,
      },
    });
  }
);

// ── GET /mssql/chains — list backup chains (org-wide) ──

mssqlRoutes.get('/mssql/chains', requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const authorizedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
  if (authorizedDeviceIds && authorizedDeviceIds.length === 0) {
    return c.json({ data: [], snapshotsPerChain: MSSQL_SNAPSHOTS_PER_CHAIN } satisfies MssqlBackupChainsAnswer);
  }

  return c.json(await listMssqlBackupChains(orgId, authorizedDeviceIds));
});

// Mirrors routes/backup/restore.ts and routes/backup/vmrestore.ts: a device
// that is offline is a routine, expected dispatch outcome for a
// reject-on-offline restore command, not an infra failure — surface it as
// 409 so callers/monitoring can distinguish it from a genuine enqueue error.
function mapDispatchErrorStatus(error: string): number {
  // Both are states of the target device the operator can act on, not
  // dispatch failures.
  return error.startsWith('Device is ') || isBackupHelperUpdateRequiredError(error) || isRestoreHelperUpdateRequiredError(error)
    ? 409
    : 502;
}

// ── POST /mssql/restore — trigger MSSQL restore ──

mssqlRoutes.post(
  '/mssql/restore',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', mssqlRestoreSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');
    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'snapshot', id: payload.snapshotId, role: 'source' },
      { kind: 'device', id: payload.deviceId, role: 'target' },
    ], 'restore');
    if (!authorization.ok) return authorization.response;

    const [snapshot] = await db
      .select({
        id: backupSnapshots.id,
        coverageKind: backupSnapshots.coverageKind,
        providerSnapshotId: backupSnapshots.snapshotId,
        metadata: backupSnapshots.metadata,
        configId: backupSnapshots.configId,
      })
      .from(backupSnapshots)
      .where(
        and(
          eq(backupSnapshots.id, payload.snapshotId),
          eq(backupSnapshots.orgId, orgId)
        )
      )
      .limit(1);

    if (!snapshot) {
      return c.json({ error: 'Snapshot not found' }, 404);
    }
    if (snapshot.coverageKind === 'seed_checkpoint') {
      return c.json(checkpointRestoreRefusal(snapshot, 'full'), 409);
    }

    const metadata =
      snapshot.metadata && typeof snapshot.metadata === 'object' && !Array.isArray(snapshot.metadata)
        ? snapshot.metadata as Record<string, unknown>
        : {};
    if (metadata.backupKind !== 'mssql_database' && metadata.backupKind !== 'mssql_backup') {
      return c.json({ error: 'Snapshot is not an MSSQL backup artifact' }, 400);
    }

    const backupFileName =
      typeof metadata.backupFileName === 'string'
        ? metadata.backupFileName
        : typeof metadata.backupFile === 'string'
          ? String(metadata.backupFile).split('/').pop() ?? null
          : null;
    if (!backupFileName) {
      return c.json({ error: 'Snapshot is missing MSSQL backup file metadata' }, 400);
    }

    // D20b item D: the helper builds its read provider from the RESTORE
    // command's own payload (restoreProviderForCommand), the same way
    // backup_restore already does (routes/backup/restore.ts) — mirroring the
    // destination the BACKUP command wrote this snapshot to, not whatever the
    // device's CURRENT config happens to be.
    const backupProviderConfig = snapshot.configId
      ? await resolveBackupProviderConfig(snapshot.configId, orgId)
      : null;
    if (!backupProviderConfig) {
      const { reason, message } = resolveBackupDestinationError(snapshot.configId);
      return c.json({ error: message, reason }, 422);
    }

    // #6437: a real MSSQL restore commonly runs well past 10 minutes — the
    // same shape of long-running restore that #6415/PR #6434 gave a 24h
    // ceiling to for whole-machine restores. `executeCommand` blocks the HTTP
    // request on `waitForCommandResult(commandId, timeoutMs)` and terminalises
    // the response as failed once `timeoutMs` elapses, independent of and much
    // shorter than that ceiling — so a healthy restore was reported failed
    // while the agent kept working. Dispatch async instead (the same D20
    // queued-ack + job-correlation pattern PR #5461 established for
    // MSSQL_BACKUP/HYPERV_BACKUP): return as soon as the command is queued and
    // let the stale command reaper own the deadline. The agent already reports
    // its terminal result asynchronously over the command-result WS path —
    // nothing on the agent side needs to change.
    const instance =
      payload.instance
      ?? (
        typeof metadata.instance === 'string'
          ? metadata.instance
          : typeof metadata.instanceName === 'string'
            ? metadata.instanceName
            : 'MSSQLSERVER'
      );
    // #6974: track the restore in a restore_jobs row (linked by command id) so
    // the terminal result is persisted by commandResultHandlers.mssql_restore.
    // Integrity (routes/backup/restoreIntegrityGate.ts): decided before the
    // restore job or command exists.
    const integrity = await gateRestoreCommand(c, {
      orgId,
      snapshotDbId: snapshot.id,
      targetDeviceId: payload.deviceId,
      commandType: CommandTypes.MSSQL_RESTORE,
      stepUpGrant: payload.stepUpGrant,
      confirmUnattestedRestore: payload.confirmUnattestedRestore,
      executingDeviceId: payload.deviceId,
    });
    if (!integrity.ok) return restoreIntegrityResponse(c, integrity);

    const queued = await dispatchTrackedDbRestore({
      ...(integrity.commandId ? { commandId: integrity.commandId } : {}),
      orgId,
      snapshotId: snapshot.id,
      deviceId: payload.deviceId,
      userId: auth?.user?.id,
      commandType: CommandTypes.MSSQL_RESTORE,
      engine: 'mssql',
      targetConfig: { instance, targetDatabase: payload.targetDatabase, noRecovery: payload.noRecovery ?? false },
      buildPayload: (restoreJobId) => ({
        restoreJobId,
        instance,
        snapshotId: snapshot.providerSnapshotId,
        backupFileName,
        targetDatabase: payload.targetDatabase,
        noRecovery: payload.noRecovery,
        ...backupReadCredentialPayload(snapshot.configId!, orgId, backupProviderConfig.provider),
      }),
    });

    if (!queued.ok) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: queued.error }, mapDispatchErrorStatus(queued.error) as any);
    }

    return c.json({
      data: {
        commandId: queued.command.id,
        restoreJobId: queued.restoreJobId,
        status: queued.command.status,
        deviceId: payload.deviceId,
        snapshotId: snapshot.id,
        targetDatabase: payload.targetDatabase,
      },
    }, 202);
  }
);

// ── POST /mssql/verify/:snapshotId — RESTORE VERIFYONLY ──

mssqlRoutes.post(
  '/mssql/verify/:snapshotId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', snapshotIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { snapshotId } = c.req.valid('param');

    const checked = await withAuthDbAccessContext(auth, async (): Promise<
      { response: Response } | { deviceId: string; payload: Record<string, unknown> }
    > => {
      const authorization = await authorizeRouteResilienceResources(c, orgId, [
        { kind: 'snapshot', id: snapshotId, role: 'source' },
      ], 'verify');
      if (!authorization.ok) return { response: authorization.response };

      const [snapshot] = await db
        .select({
          id: backupSnapshots.id,
          deviceId: backupSnapshots.deviceId,
          providerSnapshotId: backupSnapshots.snapshotId,
          coverageKind: backupSnapshots.coverageKind,
          metadata: backupSnapshots.metadata,
          configId: backupSnapshots.configId,
        })
        .from(backupSnapshots)
        .where(
          and(
            eq(backupSnapshots.id, snapshotId),
            eq(backupSnapshots.orgId, orgId)
          )
        )
        .limit(1);

      if (!snapshot) {
        return { response: c.json({ error: 'Snapshot not found' }, 404) };
      }

      if (isPrivateCheckpoint(snapshot)) return { response: c.json(PRIVATE_CHECKPOINT, 409) };
      const metadata = (snapshot.metadata ?? {}) as Record<string, unknown>;
      if (metadata.backupKind !== 'mssql_database' && metadata.backupKind !== 'mssql_backup') {
        return { response: c.json({ error: 'Snapshot is not an MSSQL backup artifact' }, 400) };
      }
      const instance =
        (metadata.instance as string)
        || (metadata.instanceName as string)
        || 'MSSQLSERVER';
      const backupFileName =
        typeof metadata.backupFileName === 'string'
          ? metadata.backupFileName
          : typeof metadata.backupFile === 'string'
            ? String(metadata.backupFile).split('/').pop() ?? null
          : null;

      if (!backupFileName) {
        return { response: c.json(
          { error: 'Snapshot is missing MSSQL backup file metadata' },
          400
        ) };
      }

      // D20b item D (extended to verify, not just restore — same mgr==nil gap:
      // the helper's execMSSQLVerify resolves its read provider from mgr, and
      // stageMSSQLSnapshotArtifact fails "backup provider is required" without
      // one — this route never sent provider/providerConfig either).
      const backupProviderConfig = snapshot.configId
        ? await resolveBackupProviderConfig(snapshot.configId, orgId)
        : null;
      if (!backupProviderConfig) {
        const { reason, message } = resolveBackupDestinationError(snapshot.configId);
        return { response: c.json({ error: message, reason }, 422) };
      }
      return {
        deviceId: snapshot.deviceId,
        payload: {
          instance,
          snapshotId: snapshot.providerSnapshotId,
          backupFileName,
          ...backupReadCredentialPayload(snapshot.configId!, orgId, backupProviderConfig.provider),
        },
      };
    });
    if ('response' in checked) return checked.response;

    const result = await executeWrite(
      checked.deviceId,
      CommandTypes.MSSQL_VERIFY,
      checked.payload,
      { userId: auth?.user?.id, timeoutMs: 120000, expectedOrgId: orgId },
      dbAccessContextFromAuth(auth),
    );

    if (isTenantInactiveRefusal(result)) {
      return tenantInactiveRefusalResponse(c);
    }
    if (result.neverSent) return commandNotSent(c);
    if (isUnanswered(result)) return deviceDidNotAnswer(c);
    if (result.status === 'failed') {
      return isBackupHelperUpdateRequiredError(result.error)
        ? c.json({ error: result.error }, 409)
        : c.json({ error: result.error || 'MSSQL verify failed', code: COMMAND_FAILED_CODE }, 500);
    }

    try {
      const data = result.stdout ? parseAgentJsonStdout(result.stdout) : null;
      return c.json({ data });
    } catch {
      return c.json({ data: result.stdout });
    }
  }
);
