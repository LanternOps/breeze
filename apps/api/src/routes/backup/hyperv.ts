import { checkpointRestoreRefusal } from '@breeze/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { eq, and, getTableColumns, inArray } from 'drizzle-orm';
import { db } from '../../db';
import { backupJobs, backupSnapshots, devices, hypervVms } from '../../db/schema';
import { ON_DEMAND_BACKUP_TARGETS } from '../../db/schema/backupConstants';
import {
  dbAccessContextFromAuth,
  requireMfa,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
} from '../../middleware/auth';
import { executeCommandWithSystemPrecheck, CommandTypes } from '../../services/commandQueue';
import { writeRouteAudit } from '../../services/auditEvents';
import { PERMISSIONS } from '../../services/permissions';
import { dispatchTrackedDbRestore } from './dbRestoreJob';
import { gateRestoreCommand, restoreIntegrityResponse } from './restoreIntegrityGate';
import { isRestoreHelperUpdateRequiredError } from '../../services/backupRestoreGate';
import { isTenantInactiveRefusal, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';

import { resolveScopedOrgId } from './helpers';
import { hypervCheckpointEnabledForOrg } from '../../services/backupHypervCheckpointFlag';
import {
  hypervMethodFromResolvedConfig,
  hypervMethodPayload,
  type HypervMethodFields,
  type HypervMethodPayload,
} from '../../services/hypervBackupMethod';
import { hypervRestoreRouting } from '../../services/hypervRestoreRouting';
import {
  resolveAllBackupAssignedDevices,
  resolveBackupConfigForDevice,
  effectiveBackupModes,
  hypervStagingDirFromSettings,
} from '../../services/featureConfigResolver';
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
  hypervBackupSchema,
  hypervRestoreSchema,
  hypervCheckpointSchema,
  hypervVmStateSchema,
} from './schemas';
import {
  authorizeRouteResilienceResources,
  resolveRouteAuthorizedDeviceIds,
} from './resilienceAuthorization';
import { executeWrite } from '../systemTools/deviceWrite';
import { auditUnsuccessful, BackupRefusedError, COMMAND_FAILED_CODE, commandNotSent, isUnanswered, refusedBackupReason, storeAfterDeviceWait } from './deviceWait';
import { captureException } from '../../services/sentry';
import { pgErrorCode } from '../../utils/pgErrors';
import { parseAgentJsonStdout } from '../../services/agentCommandStdout';
import { readBackupResultPayload } from '../../services/backupResultPayload';
import { applyBackupStartedAck, isBackupQueuedAck, isBackupStartedAck, tryParseBackupResultPayload } from '../../services/backupProgress';
import { backupPublishLeaseExpiresAt } from '../../services/backupGcKnobs';
import { normalizeStorageIdentity } from '../../jobs/backupRetention';
import { isBackupHelperUpdateRequiredError } from '../../services/backupReadHelperGate';
import {
  isBackupWriteHelperUpdateRequiredError,
  isHypervCheckpointHelperUpdateRequiredError,
  isHypervStagingHelperUpdateRequiredError,
} from '../../services/backupWriteHelperGate';

/** An on-demand request for the checkpoint method the rollout flag does not allow for the org (#13125 W07a). */
export const HYPERV_CHECKPOINT_DISABLED_ERROR = 'The checkpoint backup method is not enabled for this organization.';

const deviceIdParamSchema = z.object({
  deviceId: z.string().guid(),
});

const vmIdParamSchema = z.object({
  deviceId: z.string().guid(),
  vmId: z.string().guid(),
});

export const hypervRoutes = new Hono();

/** No answer in time says nothing about the outcome: the host may still finish the command. */
function hostDidNotAnswer(c: Context, details: { backupJobId?: string } = {}) {
  // Never 502 or 504: the proxy in front replaces such answers with its own page,
  // and the code is lost (routes/systemTools/fileBrowserHelpers.ts).
  return c.json({ error: 'The host did not answer in time', code: 'command_timeout', ...details }, 503);
}

// ── Helpers ─────────────────────────────────────────────────────────

// ── GET /hyperv/vms — List all Hyper-V VMs (org-wide) ──────────────

hypervRoutes.get('/vms', requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const deviceId = c.req.query('deviceId');
  const state = c.req.query('state');
  const authorizedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
  if (deviceId && authorizedDeviceIds && !authorizedDeviceIds.includes(deviceId)) {
    return c.json({ error: 'site_access_denied' }, 403);
  }
  if (authorizedDeviceIds && authorizedDeviceIds.length === 0) {
    return c.json({ vms: [], total: 0 });
  }

  // Named here and not only by discovery-targets, which leaves out a host
  // without a Hyper-V backup policy.
  const query = db
    .select({
      ...getTableColumns(hypervVms),
      deviceDisplayName: devices.displayName,
      deviceHostname: devices.hostname,
    })
    .from(hypervVms)
    .leftJoin(devices, and(eq(devices.id, hypervVms.deviceId), eq(devices.orgId, hypervVms.orgId)))
    .where(and(
      eq(hypervVms.orgId, orgId),
      authorizedDeviceIds ? inArray(hypervVms.deviceId, authorizedDeviceIds) : undefined,
    ));

  const rows = await query;

  let filtered = rows;
  if (deviceId) {
    filtered = filtered.filter((r) => r.deviceId === deviceId);
  }
  if (state) {
    filtered = filtered.filter((r) => r.state === state);
  }

  return c.json({
    vms: filtered.map(({ deviceDisplayName, deviceHostname, ...vm }) => ({
      ...vm,
      deviceName: deviceDisplayName || deviceHostname || null,
      deviceHostname: deviceHostname ?? null,
    })),
    total: filtered.length,
  });
});

// ── GET /hyperv/vms/:deviceId — VMs on a specific host ──────────────

hypervRoutes.get(
  '/vms/:deviceId',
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

    const vms = await db
      .select()
      .from(hypervVms)
      .where(
        and(eq(hypervVms.orgId, orgId), eq(hypervVms.deviceId, deviceId))
      );

    return c.json({ vms, total: vms.length });
  }
);

// ── GET /hyperv/checkpoint-availability — checkpoint method rollout ────────
// Answers whether the checkpoint backup method may be chosen for one
// organization the caller can access (#13125 W07a). Never part of the public
// /config route: during a canary the answer differs per organization. With no
// orgId an organization-scoped caller is answered for its own organization; a
// partner or system caller (a partner-level policy) gets true only when the
// flag is `on`.

const checkpointAvailabilityQuerySchema = z.object({
  orgId: z.string().guid().optional(),
});

hypervRoutes.get(
  '/checkpoint-availability',
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  zValidator('query', checkpointAvailabilityQuerySchema),
  (c) => {
    const auth = c.get('auth');
    if (!auth) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    const { orgId } = c.req.valid('query');
    if (orgId === undefined) {
      const ownOrgId = auth.scope === 'organization' ? resolveScopedOrgId(auth) : null;
      return c.json({ data: { available: hypervCheckpointEnabledForOrg(ownOrgId ?? null) } });
    }
    if (resolveScopedOrgId(auth, orgId) !== orgId) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }
    return c.json({ data: { available: hypervCheckpointEnabledForOrg(orgId) } });
  }
);

// ── GET /hyperv/discovery-targets — Hyper-V-protected Windows hosts ────────

hypervRoutes.get(
  '/discovery-targets',
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const authorizedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
    if (authorizedDeviceIds && authorizedDeviceIds.length === 0) {
      return c.json({ data: [] });
    }
    const assignedDevices = await resolveAllBackupAssignedDevices(orgId);
    const targetDeviceIds = assignedDevices
      .filter((entry) => entry.configId && effectiveBackupModes(entry).includes('hyperv'))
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

// ── POST /hyperv/discover/:deviceId — Trigger VM discovery ──────────

// This route, /checkpoints and /vm-state are registered in
// middleware/selfManagedDbContextRoutes.ts: they hold no request transaction
// while the host works (1 to 2 min). They check in one short context of the
// caller, wait with none held, and store in another.
hypervRoutes.post(
  '/discover/:deviceId',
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
      CommandTypes.HYPERV_DISCOVER,
      {},
      { userId: auth?.user?.id, timeoutMs: 60000, expectedOrgId: orgId },
      dbAccessContextFromAuth(auth),
    );

    if (isTenantInactiveRefusal(result)) {
      return tenantInactiveRefusalResponse(c);
    }
    const entry = { orgId, action: 'hyperv.discover', resourceType: 'device', resourceId: deviceId };
    auditUnsuccessful(c, result, entry);
    if (result.neverSent) return commandNotSent(c);
    if (isUnanswered(result)) return hostDidNotAnswer(c);
    if (result.status === 'failed') {
      return c.json(
        { error: result.error || 'Failed to discover Hyper-V VMs', code: COMMAND_FAILED_CODE },
        500
      );
    }

    // Parse discovered VMs and upsert into the database. D20-A: the manual
    // "parse once, unwrap again if it's still a string" here is exactly what
    // parseAgentJsonStdout does — replaced with the shared implementation so
    // every forwarded-helper route (mssql.ts too) tolerates a double-encoded
    // stdout from any agent still on a pre-D20-B build the same way.
    // `discovery` tells the caller what became of the result: an empty list is
    // also sent when the host's answer held no list at all.
    let discoveredVMs: any[] = [];
    let read = false;
    let isJson = true;
    try {
      if (result.stdout) {
        const parsed = parseAgentJsonStdout(result.stdout);
        read = Array.isArray(parsed) || parsed === null; // a nil list marshals to `null`
        discoveredVMs = Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      isJson = false;
    }

    // Also when there is nothing to store: the checks in it decide who sees the answer.
    try {
      const outcome = await storeAfterDeviceWait(c, auth, {
        orgId, deviceId, commandType: CommandTypes.HYPERV_DISCOVER, refs, operation: 'verify',
      }, async () => {
        for (const vm of discoveredVMs) {
          await db
            .insert(hypervVms)
            .values({
              orgId,
              deviceId,
              vmId: vm.id || '',
              vmName: vm.name || 'unknown',
              generation: vm.generation || 1,
              state: vm.state || 'unknown',
              vhdPaths: vm.vhdPaths || [],
              memoryMb: vm.memoryMb || null,
              processorCount: vm.processorCount || null,
              rctEnabled: vm.rctEnabled || false,
              hasPassthroughDisks: vm.hasPassthrough || false,
              checkpoints: vm.checkpoints || [],
              notes: vm.notes || null,
              lastDiscoveredAt: new Date(),
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [hypervVms.deviceId, hypervVms.vmId],
              set: {
                vmName: vm.name || 'unknown',
                generation: vm.generation || 1,
                state: vm.state || 'unknown',
                vhdPaths: vm.vhdPaths || [],
                memoryMb: vm.memoryMb || null,
                processorCount: vm.processorCount || null,
                rctEnabled: vm.rctEnabled || false,
                hasPassthroughDisks: vm.hasPassthrough || false,
                checkpoints: vm.checkpoints || [],
                notes: vm.notes || null,
                lastDiscoveredAt: new Date(),
                updatedAt: new Date(),
              },
            });
        }
      });
      if ('response' in outcome) return outcome.response;
    } catch (err) {
      // The host has answered: say that, and not that the discovery failed.
      // The code, not the error: its message carries query params.
      console.error('[backup:hyperv] discovery result not persisted', { deviceId, code: pgErrorCode(err) ?? (err instanceof Error ? err.name : 'unknown') });
      captureException(err);
      writeRouteAudit(c, { ...entry, result: 'failure', details: { code: 'result_not_saved' } });
      return c.json({
        error: 'The host answered, but its list of virtual machines could not be saved. Refresh it again.',
        code: 'result_not_saved',
      }, 503);
    }
    if (!isJson) {
      writeRouteAudit(c, { ...entry, details: { outcome: 'unreadable' } });
      return c.json({ data: result.stdout, discovery: { outcome: 'unreadable' } });
    }

    writeRouteAudit(c, { ...entry, details: { vmCount: discoveredVMs.length } });

    return c.json({
      vms: discoveredVMs,
      total: discoveredVMs.length,
      discovery: read ? { outcome: 'stored', found: discoveredVMs.length } : { outcome: 'unreadable' },
    });
  }
);

// ── POST /hyperv/backup — Trigger VM backup (export) ────────────────

// Registered in middleware/selfManagedDbContextRoutes.ts: this handler runs
// with NO ambient request transaction. The backup job it creates must be
// COMMITTED before the command is dispatched — the helper's storage access is
// resolved when the command is delivered, on the delivery path's own
// connection, and a helper that reports brokered writes is only given a write
// session for a backup job that connection can see. Under the request
// transaction the job was invisible there, so the helper was sent the storage
// destination instead. The dispatch also waits on the device (up to 10 min)
// and must not hold a pooled connection while it does (#1105).
hypervRoutes.post(
  '/backup',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', hypervBackupSchema),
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
      | {
        backupJob: { id: string };
        configId: string;
        destination: BackupWriteCommandDestination;
        stagingDir: string | undefined;
        methodPayload: HypervMethodPayload | Record<string, never>;
      }
    > => {
      const authorization = await authorizeRouteResilienceResources(c, orgId, [
        { kind: 'device', id: payload.deviceId, role: 'source' },
      ], 'verify');
      if (!authorization.ok) return { response: authorization.response };

      const resolvedConfig = await resolveBackupConfigForDevice(payload.deviceId);
      if (!resolvedConfig?.configId) {
        return { response: c.json({ error: 'A provider-backed backup configuration is required on this device' }, 400) };
      }

      // Backup method (#13125 W07a): the request's, else the device policy's.
      // The crash-consistent permission only ever comes from a policy that
      // itself chose the checkpoint method.
      const policyMethod = hypervMethodFromResolvedConfig(resolvedConfig);
      const methodFields: HypervMethodFields = payload.method
        ? {
          method: payload.method,
          crashConsistentFallback: policyMethod.method === 'checkpoint' && policyMethod.crashConsistentFallback,
        }
        : policyMethod;
      if (payload.method === 'checkpoint' && !hypervCheckpointEnabledForOrg(orgId)) {
        return {
          response: c.json({ error: HYPERV_CHECKPOINT_DISABLED_ERROR, code: 'hyperv_checkpoint_disabled' }, 409),
        };
      }

      // D20b item A: the helper only builds a manager from the command payload
      // when it has no agent.yaml backup config (mgr == nil — the normal state
      // for every policy-managed device); without provider/providerConfig here
      // the helper fails every on-demand hyperv_backup with "backup not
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
          backupType: 'application',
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
      return {
        backupJob,
        configId: resolvedConfig.configId,
        destination,
        // The device policy's Hyper-V staging location (#13125 W03). The
        // request cannot override it.
        stagingDir: hypervStagingDirFromSettings(resolvedConfig.settings),
        methodPayload: hypervMethodPayload(methodFields, orgId),
      };
    });
    if ('response' in phase1) return phase1.response;
    const { backupJob, configId, destination, stagingDir, methodPayload } = phase1;

    // Phase 2 — dispatch the now-committed job, holding no context. The
    // precheck opens its own short one, so it is told which organization this
    // request authorized the device under.
    const result = await executeCommandWithSystemPrecheck(
      payload.deviceId,
      CommandTypes.HYPERV_BACKUP,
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
        vmName: payload.vmName,
        consistencyType: payload.consistencyType,
        ...(stagingDir ? { stagingDir } : {}),
        // Empty unless the checkpoint method applies and the flag allows the org.
        ...methodPayload,
      },
      { userId: auth?.user?.id, timeoutMs: 600000, expectedOrgId: orgId } // 10 min for large VMs
    );

    // Refused before a command row existed: the device's backup helper cannot
    // write through a storage session, cannot honour the policy's Hyper-V
    // staging location, or cannot run the checkpoint method. The job fails
    // with the same message the operator sees, and the answer is a conflict
    // the operator can act on.
    if (
      result.status === 'failed'
      && (
        isBackupWriteHelperUpdateRequiredError(result.error)
        || isHypervStagingHelperUpdateRequiredError(result.error)
        || isHypervCheckpointHelperUpdateRequiredError(result.error)
      )
    ) {
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(backupJob.id, result.error!));
      return c.json({ error: result.error, reason: 'helper_update_required' }, 409);
    }
    // Refused because the device's organization or partner is not active: the
    // job fails with the refusal message, as the helper-update branch does.
    if (isTenantInactiveRefusal(result)) {
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(backupJob.id, result.error!));
      return tenantInactiveRefusalResponse(c);
    }
    const auditDetails = {
      vmName: payload.vmName,
      consistencyType: payload.consistencyType,
      ...('backupMethod' in methodPayload ? { backupMethod: methodPayload.backupMethod } : {}),
    };
    // Never sent, and the command is closed: no result can come, so the job
    // fails now instead of holding up the next backup of the host.
    if (result.neverSent) {
      const error = 'The backup was never sent to the host, so it did not run';
      await withAuthDbAccessContext(auth, () => markBackupJobFailedIfInFlight(backupJob.id, error));
      writeRouteAudit(c, {
        orgId,
        action: 'hyperv.backup',
        resourceType: 'device',
        resourceId: payload.deviceId,
        result: 'failure',
        details: { ...auditDetails, backupJobId: backupJob.id, code: 'command_not_sent' },
      });
      return c.json({ error, code: 'command_not_sent', backupJobId: backupJob.id }, 503);
    }
    // No answer in time says nothing about the backup, so nothing is recorded
    // on the job: it stays open, and a late result of the host completes it
    // (services/commandResultHandlers.ts, handleProviderBackedBackupResult).
    if (result.status === 'timeout') {
      writeRouteAudit(c, {
        orgId,
        action: 'hyperv.backup',
        resourceType: 'device',
        resourceId: payload.deviceId,
        result: 'dispatched',
        details: { ...auditDetails, backupJobId: backupJob.id, code: 'command_timeout' },
      });
      return hostDidNotAnswer(c, { backupJobId: backupJob.id });
    }

    // Phase 3 — record the reply, each write in a short context of its own.
    let snapshotDbId: string | null = null;
    let providerSnapshotId: string | null = null;
    let parsedData: unknown = null;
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
        // Forwarded even though hyperv never reports `partial` today: this
        // schema now carries the agent's own status, and a path that parses it
        // but drops it is a trap the moment the provider learns to report one.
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
        error instanceof Error ? error.message : 'Failed to persist Hyper-V backup result',
      ));
      if (result.status === 'completed') {
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Failed to persist Hyper-V backup result',
            ...(error instanceof BackupRefusedError ? { code: COMMAND_FAILED_CODE } : {}),
          },
          500
        );
      }
    }

    if (result.status === 'failed') {
      return c.json(
        {
          error: result.error || 'Hyper-V backup failed',
          ...(isUnanswered(result) ? {} : { code: COMMAND_FAILED_CODE }),
        },
        500
      );
    }

    writeRouteAudit(c, {
      orgId,
      action: 'hyperv.backup',
      resourceType: 'device',
      resourceId: payload.deviceId,
      details: auditDetails,
    });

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

// Mirrors routes/backup/restore.ts and routes/backup/vmrestore.ts: a device
// that is offline is a routine, expected dispatch outcome for a
// reject-on-offline restore command, not an infra failure — surface it as
// 409 so callers/monitoring can distinguish it from a genuine enqueue error.
function mapDispatchErrorStatus(error: string): number {
  // Both are states of the target device the operator can act on, not
  // dispatch failures.
  return error.startsWith('Device is ')
    || isBackupHelperUpdateRequiredError(error)
    || isRestoreHelperUpdateRequiredError(error)
    || isHypervStagingHelperUpdateRequiredError(error)
    || isHypervCheckpointHelperUpdateRequiredError(error)
    ? 409
    : 502;
}

// ── POST /hyperv/restore — Trigger VM restore (import) ──────────────

hypervRoutes.post(
  '/restore',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', hypervRestoreSchema),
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
        deviceId: backupSnapshots.deviceId,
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

    // Either Hyper-V kind restores, whatever the checkpoint rollout flag says
    // (#13125 W07a); a checkpoint restore carries its kind for the helper gate.
    const routing = hypervRestoreRouting(snapshot, payload.deviceId);
    if (!routing.ok) {
      return c.json({ error: routing.error }, 400);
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

    // #6437: a real Hyper-V VM restore/import commonly runs well past 10
    // minutes — the same shape of long-running restore that #6415/PR #6434
    // gave a 24h ceiling to for whole-machine restores. `executeCommand`
    // blocks the HTTP request on `waitForCommandResult(commandId, timeoutMs)`
    // and terminalises the response as failed once `timeoutMs` elapses,
    // independent of and much shorter than that ceiling — so a healthy
    // restore was reported failed while the agent kept working. Dispatch
    // async instead (the same D20 queued-ack + job-correlation pattern PR
    // #5461 established for MSSQL_BACKUP/HYPERV_BACKUP): return as soon as
    // the command is queued and let the stale command reaper own the
    // deadline. The agent already reports its terminal result asynchronously
    // over the command-result WS path — nothing on the agent side needs to
    // change.
    // #6974: track the restore in a restore_jobs row (linked by command id) so
    // the terminal result is persisted by commandResultHandlers.hyperv_restore.
    // Integrity (routes/backup/restoreIntegrityGate.ts): decided before the
    // restore job or command exists.
    const integrity = await gateRestoreCommand(c, {
      orgId,
      snapshotDbId: snapshot.id,
      targetDeviceId: payload.deviceId,
      commandType: CommandTypes.HYPERV_RESTORE,
      stepUpGrant: payload.stepUpGrant,
      confirmUnattestedRestore: payload.confirmUnattestedRestore,
      executingDeviceId: payload.deviceId,
    });
    if (!integrity.ok) return restoreIntegrityResponse(c, integrity);

    // The restore stages on the TARGET host, so its policy's Hyper-V staging
    // location applies (#13125 W03); none when no backup policy governs it.
    const stagingDir = hypervStagingDirFromSettings((await resolveBackupConfigForDevice(payload.deviceId))?.settings);

    const queued = await dispatchTrackedDbRestore({
      ...(integrity.commandId ? { commandId: integrity.commandId } : {}),
      orgId,
      snapshotId: snapshot.id,
      deviceId: payload.deviceId,
      userId: auth?.user?.id,
      commandType: CommandTypes.HYPERV_RESTORE,
      engine: 'hyperv',
      targetConfig: { vmName: payload.vmName, generateNewId: payload.generateNewId },
      buildPayload: (restoreJobId) => ({
        restoreJobId,
        snapshotId: snapshot.providerSnapshotId,
        vmName: payload.vmName,
        generateNewId: payload.generateNewId,
        ...backupReadCredentialPayload(snapshot.configId!, orgId, backupProviderConfig.provider),
        ...(stagingDir ? { stagingDir } : {}),
        ...routing.kindPayload,
      }),
    });

    if (!queued.ok) {
      if (isTenantInactiveRefusal(queued)) return tenantInactiveRefusalResponse(c);
      return c.json({ error: queued.error }, mapDispatchErrorStatus(queued.error) as any);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'hyperv.restore',
      resourceType: 'device',
      resourceId: payload.deviceId,
      details: {
        snapshotId: snapshot.id,
        vmName: payload.vmName,
        commandId: queued.command.id,
        restoreJobId: queued.restoreJobId,
        ...(routing.kindPayload.backupKind ? { backupKind: routing.backupKind } : {}),
        ...(routing.warnings.length > 0 ? { warnings: routing.warnings } : {}),
      },
    });

    return c.json({
      data: {
        commandId: queued.command.id,
        restoreJobId: queued.restoreJobId,
        status: queued.command.status,
        deviceId: payload.deviceId,
        snapshotId: snapshot.id,
        vmName: payload.vmName,
        ...(routing.warnings.length > 0 ? { warnings: routing.warnings } : {}),
      },
    }, 202);
  }
);

// ── POST /hyperv/checkpoints/:deviceId/:vmId — Manage checkpoints ───

hypervRoutes.post(
  '/checkpoints/:deviceId/:vmId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', vmIdParamSchema),
  zValidator('json', hypervCheckpointSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { deviceId, vmId } = c.req.valid('param');
    const payload = c.req.valid('json');
    const checked = await withAuthDbAccessContext(auth, async (): Promise<{ response: Response } | { vmName: string }> => {
      const authorization = await authorizeRouteResilienceResources(c, orgId, [
        { kind: 'device', id: deviceId, role: 'target' },
        { kind: 'vm', id: vmId, role: 'source' },
      ], 'verify');
      if (!authorization.ok) return { response: authorization.response };

      // Look up the VM name from our records.
      const [vm] = await db
        .select({ vmName: hypervVms.vmName })
        .from(hypervVms)
        .where(
          and(
            eq(hypervVms.deviceId, deviceId),
            eq(hypervVms.id, vmId),
            eq(hypervVms.orgId, orgId)
          )
        )
        .limit(1);

      if (!vm) {
        return { response: c.json({ error: 'VM not found' }, 404) };
      }
      return { vmName: vm.vmName };
    });
    if ('response' in checked) return checked.response;
    const { vmName } = checked;

    const result = await executeWrite(
      deviceId,
      CommandTypes.HYPERV_CHECKPOINT,
      {
        vmName,
        action: payload.action,
        checkpointName: payload.checkpointName || '',
      },
      { userId: auth?.user?.id, timeoutMs: 120000, expectedOrgId: orgId },
      dbAccessContextFromAuth(auth),
    );

    if (isTenantInactiveRefusal(result)) {
      return tenantInactiveRefusalResponse(c);
    }
    const entry = {
      orgId,
      action: `hyperv.checkpoint.${payload.action}`,
      resourceType: 'hyperv_vm',
      resourceId: vmId,
      details: {
        deviceId,
        vmName,
        checkpointAction: payload.action,
        checkpointName: payload.checkpointName,
      },
    };
    auditUnsuccessful(c, result, entry);
    if (result.neverSent) return commandNotSent(c);
    if (isUnanswered(result)) return hostDidNotAnswer(c);
    if (result.status === 'failed') {
      return c.json(
        { error: result.error || 'Checkpoint operation failed', code: COMMAND_FAILED_CODE },
        500
      );
    }
    writeRouteAudit(c, entry);

    try {
      const data = result.stdout ? parseAgentJsonStdout(result.stdout) : null;
      return c.json({ data });
    } catch {
      return c.json({ data: result.stdout });
    }
  }
);

// ── POST /hyperv/vm-state/:deviceId/:vmId — Change VM power state ───

hypervRoutes.post(
  '/vm-state/:deviceId/:vmId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', vmIdParamSchema),
  zValidator('json', hypervVmStateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const { deviceId, vmId } = c.req.valid('param');
    const payload = c.req.valid('json');
    const checked = await withAuthDbAccessContext(auth, async (): Promise<{ response: Response } | { vmName: string }> => {
      const authorization = await authorizeRouteResilienceResources(c, orgId, [
        { kind: 'device', id: deviceId, role: 'target' },
        { kind: 'vm', id: vmId, role: 'source' },
      ], 'verify');
      if (!authorization.ok) return { response: authorization.response };

      // Look up the VM name.
      const [vm] = await db
        .select({ vmName: hypervVms.vmName })
        .from(hypervVms)
        .where(
          and(
            eq(hypervVms.deviceId, deviceId),
            eq(hypervVms.id, vmId),
            eq(hypervVms.orgId, orgId)
          )
        )
        .limit(1);

      if (!vm) {
        return { response: c.json({ error: 'VM not found' }, 404) };
      }
      return { vmName: vm.vmName };
    });
    if ('response' in checked) return checked.response;
    const { vmName } = checked;

    const result = await executeWrite(
      deviceId,
      CommandTypes.HYPERV_VM_STATE,
      {
        vmName,
        targetState: payload.state,
      },
      { userId: auth?.user?.id, timeoutMs: 60000, expectedOrgId: orgId },
      dbAccessContextFromAuth(auth),
    );

    if (isTenantInactiveRefusal(result)) {
      return tenantInactiveRefusalResponse(c);
    }
    const entry = {
      orgId,
      action: `hyperv.vm_state.${payload.state}`,
      resourceType: 'hyperv_vm',
      resourceId: vmId,
      details: {
        deviceId,
        vmName,
        targetState: payload.state,
      },
    };
    auditUnsuccessful(c, result, entry);
    if (result.neverSent) return commandNotSent(c);
    if (isUnanswered(result)) return hostDidNotAnswer(c);
    if (result.status === 'failed') {
      return c.json(
        { error: result.error || 'VM state change failed', code: COMMAND_FAILED_CODE },
        500
      );
    }
    writeRouteAudit(c, entry);

    try {
      const data = result.stdout ? parseAgentJsonStdout(result.stdout) : null;
      return c.json({ data });
    } catch {
      return c.json({ data: result.stdout });
    }
  }
);
