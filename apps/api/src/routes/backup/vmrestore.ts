import { checkpointRestoreRefusal } from '@breeze/shared';
import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq, and, or, sql, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext } from '../../db';
import {
  backupSnapshots,
  restoreJobs,
  devices,
} from '../../db/schema';
import { requireMfa, requirePermission, requireScope } from '../../middleware/auth';
import { requireFeature } from '../../middleware/requireFeature';
import { notFoundResponse } from '../../middleware/notFoundResponse';
import { isFeatureVisible } from '../../services/featureMaturity';
import { writeRouteAudit } from '../../services/auditEvents';
import { recordBackupDispatchFailure } from '../../services/backupMetrics';
import { queueCommandForExecution, CommandTypes } from '../../services/commandQueue';
import { PERMISSIONS } from '../../services/permissions';
import { startRebuildEngineVmRestore } from '../../services/vmRestoreRebuildEngine';
import { snapshotVmRestoreRefusal } from '../../services/vmRestoreEligibility';
import { getUserEpochs } from '../../services/authEpochs';
import { isRestoreHelperUpdateRequiredError } from '../../services/backupRestoreGate';
import { isTenantInactiveRefusal, tenantInactiveRefusalResponse } from '../../services/tenantWorkEligibility';
import {
  checkRestoreIntegrityRequest,
  gateRestoreCommand,
  userCanStepUp,
  recordRequestAuthorization,
  restoreIntegrityResponse,
} from './restoreIntegrityGate';
import { resolveScopedOrgId } from './helpers';
import {
  snapshotIdParamSchema,
  bmrVmRestoreSchema,
  instantBootSchema,
} from './schemas';
import {
  authorizeRouteResilienceResources,
  resolveRouteAuthorizedDeviceIds,
} from './resilienceAuthorization';

export const vmRestoreRoutes = new Hono();

function runInOrg<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() =>
    withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      fn
    )
  );
}

type VmRestoreDispatchOptions = {
  restoreJobId: string;
  orgId: string;
  deviceId: string;
  commandType: typeof CommandTypes.VM_RESTORE_FROM_BACKUP | typeof CommandTypes.VM_INSTANT_BOOT;
  commandPayload: Record<string, unknown>;
  userId?: string | null;
  /** Reserved command id (a confirmed unattested restore's authorization is bound to it). */
  commandId?: string;
};

type VmRestoreDispatchResult = {
  commandId?: string;
  error?: string;
  /** Set when the device's organization or partner is not active. */
  refusal?: 'tenant_inactive';
  restoreJob?: typeof restoreJobs.$inferSelect;
};

function mapDispatchErrorStatus(error: string): number {
  return error.startsWith('Device is ') || isRestoreHelperUpdateRequiredError(error) ? 409 : 502;
}

function dispatchFailureReason(error: string): string {
  if (isRestoreHelperUpdateRequiredError(error)) return 'helper_update_required';
  return error.startsWith('Device is ') ? 'device_offline' : 'enqueue_failed';
}

async function markRestoreJobFailed(orgId: string, restoreJobId: string, error: string): Promise<void> {
  const now = new Date();
  await runInOrg(orgId, async () => {
    await db
      .update(restoreJobs)
      .set({
        status: 'failed',
        completedAt: now,
        updatedAt: now,
        targetConfig: sql`coalesce(${restoreJobs.targetConfig}, '{}'::jsonb) || jsonb_build_object('error', ${error}::text)`,
      })
      .where(eq(restoreJobs.id, restoreJobId));
  });
}

async function dispatchVmRestoreCommand(options: VmRestoreDispatchOptions): Promise<VmRestoreDispatchResult> {
  const { restoreJobId, orgId, deviceId, commandType, commandPayload, userId, commandId } = options;
  const { command, error, refusal } = await runInOrg(orgId, () =>
    queueCommandForExecution(
      deviceId,
      commandType,
      commandPayload,
      { userId: userId ?? undefined, ...(commandId ? { commandId } : {}) },
    )
  );

  if (error) {
    recordBackupDispatchFailure('manual_restore', dispatchFailureReason(error));
    await markRestoreJobFailed(orgId, restoreJobId, error);
    return isTenantInactiveRefusal({ refusal }) ? { error, refusal: 'tenant_inactive' } : { error };
  }

  if (!command?.id) {
    const fallbackError = 'Restore command was queued without a command ID';
    recordBackupDispatchFailure('manual_restore', 'missing_command_id');
    await markRestoreJobFailed(orgId, restoreJobId, fallbackError);
    return { error: fallbackError };
  }

  const [updatedRestoreJob] = await runInOrg(orgId, async () =>
    db
      .update(restoreJobs)
      .set({
        commandId: command.id,
        status: command.status === 'sent' ? 'running' : 'pending',
        startedAt: command.status === 'sent' ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(restoreJobs.id, restoreJobId))
      .returning()
  );

  return { commandId: command.id, restoreJob: updatedRestoreJob };
}

// ── POST /backup/restore/as-vm — Trigger VM restore ────────────────
// (mounted under backupRoutes' own '/backup' prefix in ./index.ts —
// paths here must NOT repeat that prefix)

vmRestoreRoutes.post(
  '/restore/as-vm',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', bmrVmRestoreSchema),
  async (c) => {
    // The Hyper-V engine (restore a snapshot as a new VM) is a hidden feature (feature maturity
    // registry, backup_vm_restore_new). This route also serves the rebuild engine, so the check is
    // here rather than a route guard; the answer matches a path no route matches.
    if (c.req.valid('json').engine === 'hyperv' && !isFeatureVisible('backup_vm_restore_new')) {
      return notFoundResponse(c);
    }
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');

    // ── Rebuild engine (W05a; W06d): whole-machine snapshot → VHDX on a rebuild
    // host of the same platform, optionally a Hyper-V VM on a Windows host ──
    if (payload.engine === 'rebuild') {
      const authorization = await authorizeRouteResilienceResources(c, orgId, [
        { kind: 'snapshot', id: payload.snapshotId, role: 'source' },
        { kind: 'device', id: payload.rebuildHostDeviceId, role: 'target' },
      ], 'restore');
      if (!authorization.ok) return authorization.response;

      // Read in the request context: the engine's org-scoped transaction
      // below cannot see a partner-level technician's user row. The epochs
      // are needed only to consume a grant, and the factor state only when
      // there is no grant to consume (to tell enroll from step up). If a
      // presented grant turns out to be invalid, the gate looks the factor
      // state up itself and, if it cannot read it, asks for the step-up.
      const userEpochs = auth.user?.id && payload.stepUpGrant ? await getUserEpochs(auth.user.id) : undefined;
      const userMfaProtected = auth.user?.id && !payload.stepUpGrant ? await userCanStepUp(auth.user.id) : undefined;
      const result = await runInOrg(orgId, () =>
        startRebuildEngineVmRestore({
          orgId,
          snapshotId: payload.snapshotId,
          rebuildHostDeviceId: payload.rebuildHostDeviceId,
          outputPath: payload.outputPath,
          ...(payload.imageSizeGb !== undefined ? { imageSizeGb: payload.imageSizeGb } : {}),
          ...(payload.hyperv ? { hyperv: payload.hyperv } : {}),
          userId: auth.user?.id ?? null,
          requestUrl: c.req.url,
          // Integrity: the rebuild recovers the snapshot's own device. A
          // confirmed restore of a snapshot without a usable attestation is
          // authorized for the recovery, in this same transaction.
          integrity: async (snapshot) => {
            const request = {
              orgId,
              snapshotDbId: snapshot.id,
              targetDeviceId: snapshot.deviceId,
              commandType: CommandTypes.BARE_METAL_REBUILD,
              stepUpGrant: payload.stepUpGrant,
              confirmUnattestedRestore: payload.confirmUnattestedRestore,
              ...(userEpochs !== undefined ? { userEpochs } : {}),
              ...(userMfaProtected !== undefined ? { userMfaProtected } : {}),
              // The rebuild host runs the command.
              executingDeviceId: payload.rebuildHostDeviceId,
            };
            const check = await checkRestoreIntegrityRequest(c, request);
            if (!check.ok) return check;
            if (!check.authorizationReason) return { ok: true };
            const reason = check.authorizationReason;
            const confirmationMethod = check.confirmationMethod;
            return {
              ok: true,
              bindRecovery: (recoveryId: string) =>
                recordRequestAuthorization(c, request, reason, { recoveryId }, { inCurrentTransaction: true, confirmationMethod }),
            };
          },
        })
      );

      if (!result.ok) {
        if (isTenantInactiveRefusal(result)) return tenantInactiveRefusalResponse(c);
        if (result.body) return c.json(result.body, result.status);
        return c.json({
          error: result.error,
          ...(result.message ? { message: result.message } : {}),
          ...(result.details ? { details: result.details } : {}),
        }, result.status);
      }

      writeRouteAudit(c, {
        orgId,
        action: 'bmr.vm_restore.create',
        resourceType: 'restore_job',
        resourceId: result.jobId,
        details: {
          engine: 'rebuild',
          snapshotId: payload.snapshotId,
          rebuildHostDeviceId: payload.rebuildHostDeviceId,
          recoveryId: result.recoveryId,
          commandId: result.commandId,
          outputPath: payload.outputPath,
          identity: 'new',
          ...(payload.hyperv ? { hyperv: payload.hyperv } : {}),
        },
      });

      return c.json(
        { jobId: result.jobId, recoveryId: result.recoveryId, commandId: result.commandId, status: result.status },
        202
      );
    }

    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'snapshot', id: payload.snapshotId, role: 'source' },
      { kind: 'device', id: payload.targetDeviceId, role: 'target' },
    ], 'restore');
    if (!authorization.ok) return authorization.response;

    // Verify snapshot.
    const [snapshot] = await db
      .select()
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
    const refusal = await snapshotVmRestoreRefusal(snapshot, 'hyperv');
    if (refusal) return c.json(refusal, 400);

    // Verify target device.
    const [targetDevice] = await db
      .select({ id: devices.id, status: devices.status, siteId: devices.siteId })
      .from(devices)
      .where(
        and(eq(devices.id, payload.targetDeviceId), eq(devices.orgId, orgId))
      )
      .limit(1);

    if (!targetDevice) {
      return c.json({ error: 'Target device not found' }, 404);
    }
    if (snapshot.coverageKind === 'seed_checkpoint') {
      return c.json(checkpointRestoreRefusal(snapshot, 'full'), 409);
    }
    if (targetDevice.status !== 'online') {
      recordBackupDispatchFailure('manual_restore', 'device_offline');
      return c.json({ error: `Device is ${targetDevice.status}, cannot execute command` }, 409);
    }

    // Integrity (routes/backup/restoreIntegrityGate.ts): decided before the
    // restore job or command exists.
    const integrity = await gateRestoreCommand(c, {
      orgId,
      snapshotDbId: snapshot.id,
      targetDeviceId: payload.targetDeviceId,
      commandType: CommandTypes.VM_RESTORE_FROM_BACKUP,
      stepUpGrant: payload.stepUpGrant,
      confirmUnattestedRestore: payload.confirmUnattestedRestore,
      executingDeviceId: payload.targetDeviceId,
    });
    if (!integrity.ok) return restoreIntegrityResponse(c, integrity);

    // Create restore job.
    const [restoreJob] = await runInOrg(orgId, async () =>
      db
        .insert(restoreJobs)
        .values({
          orgId,
          snapshotId: snapshot.id,
          deviceId: payload.targetDeviceId,
          restoreType: 'full',
          status: 'pending',
          initiatedBy: auth.user?.id ?? null,
          targetConfig: {
            hypervisor: payload.hypervisor,
            vmName: payload.vmName,
            switchName: payload.switchName ?? null,
            vmSpecs: payload.vmSpecs ?? {},
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning()
    );

    if (!restoreJob) {
      return c.json({ error: 'Failed to create restore job', code: 'restore_job_not_created' }, 500);
    }

    // Dispatch command to target agent.
    const commandPayload = {
      restoreJobId: restoreJob.id,
      snapshotId: snapshot.snapshotId,
      vmName: payload.vmName,
      memoryMb: payload.vmSpecs?.memoryMb,
      cpuCount: payload.vmSpecs?.cpuCount,
      diskSizeGb: payload.vmSpecs?.diskSizeGb,
      switchName: payload.switchName,
    };

    let responseRow = restoreJob;
    let commandId: string | null = null;

    try {
      const dispatchResult = await dispatchVmRestoreCommand({
        restoreJobId: restoreJob.id,
        orgId,
        deviceId: payload.targetDeviceId,
        commandType: CommandTypes.VM_RESTORE_FROM_BACKUP,
        commandPayload,
        userId: auth.user?.id,
        ...(integrity.commandId ? { commandId: integrity.commandId } : {}),
      });

      if (dispatchResult.error) {
        if (isTenantInactiveRefusal(dispatchResult)) return tenantInactiveRefusalResponse(c);
        return c.json(
          { error: dispatchResult.error, code: 'dispatch_refused' },
          mapDispatchErrorStatus(dispatchResult.error) as any
        );
      }

      commandId = dispatchResult.commandId ?? null;
      if (dispatchResult.restoreJob) {
        responseRow = dispatchResult.restoreJob;
      }
    } catch (err) {
      // A fixed message: target_config is tenant-readable, the raw error goes to the log.
      const error = 'Failed to dispatch restore command to agent';
      console.error('[BMR] Failed to dispatch VM restore command:', err);
      recordBackupDispatchFailure('manual_restore', 'enqueue_failed');
      await markRestoreJobFailed(orgId, restoreJob.id, error);
      return c.json({ error }, 502);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.vm_restore.create',
      resourceType: 'restore_job',
      resourceId: restoreJob.id,
      details: {
        engine: 'hyperv',
        snapshotId: snapshot.id,
        targetDeviceId: payload.targetDeviceId,
        hypervisor: payload.hypervisor,
        vmName: payload.vmName,
      },
    });

    return c.json(
      {
        id: responseRow.id,
        status: responseRow.status,
        snapshotId: responseRow.snapshotId,
        deviceId: responseRow.deviceId,
        commandId: responseRow.commandId ?? commandId,
        createdAt: responseRow.createdAt.toISOString(),
      },
      201
    );
  }
);

// ── POST /backup/restore/instant-boot — Trigger instant boot VM ───────

// Instant boot is a hidden feature (feature maturity registry, backup_instant_boot). This router is
// mounted at '/' of backupRoutes, so each route carries the gate inline (a use('*') would reach
// every /backup route).
vmRestoreRoutes.post(
  '/restore/instant-boot',
  requireFeature('backup_instant_boot'),
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', instantBootSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');

    const authorization = await authorizeRouteResilienceResources(c, orgId, [
      { kind: 'snapshot', id: payload.snapshotId, role: 'source' },
      { kind: 'device', id: payload.targetDeviceId, role: 'target' },
    ], 'restore');
    if (!authorization.ok) return authorization.response;

    // Verify snapshot.
    const [snapshot] = await db
      .select()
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
    const refusal = await snapshotVmRestoreRefusal(snapshot, 'hyperv');
    if (refusal) return c.json(refusal, 400);

    // Verify target device.
    const [targetDevice] = await db
      .select({ id: devices.id, status: devices.status, siteId: devices.siteId })
      .from(devices)
      .where(
        and(eq(devices.id, payload.targetDeviceId), eq(devices.orgId, orgId))
      )
      .limit(1);

    if (!targetDevice) {
      return c.json({ error: 'Target device not found' }, 404);
    }
    if (snapshot.coverageKind === 'seed_checkpoint') {
      return c.json(checkpointRestoreRefusal(snapshot, 'full'), 409);
    }
    if (targetDevice.status !== 'online') {
      recordBackupDispatchFailure('manual_restore', 'device_offline');
      return c.json({ error: `Device is ${targetDevice.status}, cannot execute command` }, 409);
    }

    // Integrity (routes/backup/restoreIntegrityGate.ts): decided before the
    // restore job or command exists.
    const integrity = await gateRestoreCommand(c, {
      orgId,
      snapshotDbId: snapshot.id,
      targetDeviceId: payload.targetDeviceId,
      commandType: CommandTypes.VM_INSTANT_BOOT,
      stepUpGrant: payload.stepUpGrant,
      confirmUnattestedRestore: payload.confirmUnattestedRestore,
      executingDeviceId: payload.targetDeviceId,
    });
    if (!integrity.ok) return restoreIntegrityResponse(c, integrity);

    // Create restore job.
    const [restoreJob] = await runInOrg(orgId, async () =>
      db
        .insert(restoreJobs)
        .values({
          orgId,
          snapshotId: snapshot.id,
          deviceId: payload.targetDeviceId,
          restoreType: 'full',
          status: 'pending',
          initiatedBy: auth.user?.id ?? null,
          targetConfig: {
            mode: 'instant_boot',
            vmName: payload.vmName,
            vmSpecs: payload.vmSpecs ?? {},
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning()
    );

    if (!restoreJob) {
      return c.json({ error: 'Failed to create restore job', code: 'restore_job_not_created' }, 500);
    }

    // Dispatch instant boot command to target agent.
    const commandPayload = {
      restoreJobId: restoreJob.id,
      snapshotId: snapshot.snapshotId,
      vmName: payload.vmName,
      memoryMb: payload.vmSpecs?.memoryMb,
      cpuCount: payload.vmSpecs?.cpuCount,
      diskSizeGb: payload.vmSpecs?.diskSizeGb,
    };

    let responseRow = restoreJob;
    let commandId: string | null = null;

    try {
      const dispatchResult = await dispatchVmRestoreCommand({
        restoreJobId: restoreJob.id,
        orgId,
        deviceId: payload.targetDeviceId,
        commandType: CommandTypes.VM_INSTANT_BOOT,
        commandPayload,
        userId: auth.user?.id,
        ...(integrity.commandId ? { commandId: integrity.commandId } : {}),
      });

      if (dispatchResult.error) {
        if (isTenantInactiveRefusal(dispatchResult)) return tenantInactiveRefusalResponse(c);
        return c.json(
          { error: dispatchResult.error, code: 'dispatch_refused' },
          mapDispatchErrorStatus(dispatchResult.error) as any
        );
      }

      commandId = dispatchResult.commandId ?? null;
      if (dispatchResult.restoreJob) {
        responseRow = dispatchResult.restoreJob;
      }
    } catch (err) {
      // A fixed message: target_config is tenant-readable, the raw error goes to the log.
      const error = 'Failed to dispatch instant boot command to agent';
      console.error('[BMR] Failed to dispatch instant boot command:', err);
      recordBackupDispatchFailure('manual_restore', 'enqueue_failed');
      await markRestoreJobFailed(orgId, restoreJob.id, error);
      return c.json({ error }, 502);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'bmr.instant_boot.create',
      resourceType: 'restore_job',
      resourceId: restoreJob.id,
      details: {
        snapshotId: snapshot.id,
        targetDeviceId: payload.targetDeviceId,
        vmName: payload.vmName,
      },
    });

    return c.json(
      {
        id: responseRow.id,
        status: responseRow.status,
        snapshotId: responseRow.snapshotId,
        deviceId: responseRow.deviceId,
        commandId: responseRow.commandId ?? commandId,
        createdAt: responseRow.createdAt.toISOString(),
      },
      201
    );
  }
);

// ── GET /backup/restore/instant-boot/active — Active instant boots ─────────

vmRestoreRoutes.get(
  '/restore/instant-boot/active',
  requireFeature('backup_instant_boot'),
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const allowedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
    if (allowedDeviceIds && allowedDeviceIds.length === 0) {
      return c.json([]);
    }

    const rows = await db
      .select({
        id: restoreJobs.id,
        status: restoreJobs.status,
        snapshotId: restoreJobs.snapshotId,
        deviceId: restoreJobs.deviceId,
        startedAt: restoreJobs.startedAt,
        completedAt: restoreJobs.completedAt,
        targetConfig: restoreJobs.targetConfig,
        hostDeviceName: devices.hostname,
        hostDeviceSiteId: devices.siteId,
      })
      .from(restoreJobs)
      .innerJoin(devices, eq(restoreJobs.deviceId, devices.id))
      .where(
        and(
          eq(restoreJobs.orgId, orgId),
          allowedDeviceIds ? inArray(restoreJobs.deviceId, allowedDeviceIds) : undefined,
          allowedDeviceIds
            ? sql`exists (
                select 1
                from ${backupSnapshots}
                where ${backupSnapshots.id} = ${restoreJobs.snapshotId}
                  and ${backupSnapshots.orgId} = ${restoreJobs.orgId}
                  and ${inArray(backupSnapshots.deviceId, allowedDeviceIds)}
              )`
            : undefined,
          sql`${restoreJobs.targetConfig} ->> 'mode' = 'instant_boot'`,
          or(
            sql`${restoreJobs.status} in ('pending', 'running')`,
            sql`${restoreJobs.status} = 'completed' and coalesce(${restoreJobs.targetConfig} -> 'result' ->> 'backgroundSyncActive', 'false') = 'true'`
          )
        )
      );

    return c.json(
      rows.map((row) => {
        const config = (row.targetConfig ?? {}) as {
          vmName?: string;
          result?: { syncProgress?: number | null; backgroundSyncActive?: boolean };
        };
        const backgroundSyncActive = config.result?.backgroundSyncActive === true;
        const status = backgroundSyncActive
          ? 'running'
          : row.status === 'pending'
            ? 'booting'
            : 'running';
        return {
          id: row.id,
          vmName: config.vmName ?? 'Instant Boot VM',
          status,
          hostDeviceId: row.deviceId,
          hostDeviceName: row.hostDeviceName,
          snapshotId: row.snapshotId,
          syncProgress: config.result?.syncProgress ?? null,
          startedAt: row.startedAt?.toISOString() ?? null,
          completedAt: row.completedAt?.toISOString() ?? null,
        };
      })
    );
  }
);

// ── GET /backup/restore/as-vm/estimate/:snapshotId — VM estimate ────

vmRestoreRoutes.get('/restore/as-vm/estimate/:snapshotId', requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action), zValidator('param', snapshotIdParamSchema), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const snapshotId = c.req.valid('param').snapshotId;
  const authorization = await authorizeRouteResilienceResources(c, orgId, [
    { kind: 'snapshot', id: snapshotId, role: 'source' },
  ], 'read');
  if (!authorization.ok) return authorization.response;

  const [snapshot] = await db
    .select()
    .from(backupSnapshots)
    .where(
      and(
        eq(backupSnapshots.id, snapshotId),
        eq(backupSnapshots.orgId, orgId)
      )
    )
    .limit(1);

  if (!snapshot) {
    return c.json({ error: 'Snapshot not found' }, 404);
  }

  // Compute estimate from hardware profile or snapshot size.
  const hw = snapshot.hardwareProfile as {
    cpuCores?: number;
    totalMemoryMB?: number;
    disks?: { sizeBytes?: number }[];
  } | null;

  const snapshotSizeGB = Math.ceil((snapshot.size ?? 0) / (1024 * 1024 * 1024));

  const estimate = {
    memoryMb: hw?.totalMemoryMB ?? Math.max(2048, snapshotSizeGB * 2),
    cpuCount: hw?.cpuCores ?? 2,
    diskSizeGb: Math.max(
      snapshotSizeGB * 2,
      hw?.disks?.reduce(
        (sum, d) => sum + Math.ceil((d.sizeBytes ?? 0) / (1024 * 1024 * 1024)),
        0
      ) ?? 40
    ),
    platform: (snapshot.metadata as { platform?: string } | null)?.platform ?? 'unknown',
    osVersion:
      (snapshot.metadata as { osVersion?: string } | null)?.osVersion ?? 'unknown',
  };

  return c.json(estimate);
});
