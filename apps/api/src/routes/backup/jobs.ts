import { clearBackupWriterPhase } from '../../services/backupWriterPhase';
import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq, and, gte, lte, sql, inArray } from 'drizzle-orm';
import { db } from '../../db';
import { backupJobs, backupConfigs, devices } from '../../db/schema';
import { requireMfa, requirePermission, requireScope, withAuthDbAccessContext } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { createManualBackupJobIfIdle, deviceHelperQueues } from '../../services/backupJobCreation';
import { removeQueuedBackupDispatch } from '../../jobs/backupEnqueue';
import { recordBackupDispatchFailure } from '../../services/backupMetrics';
import { resolveBackupConfigForDevice, resolveAllBackupAssignedDevices } from '../../services/featureConfigResolver';
import { queueBackupStopCommand } from '../../services/commandQueue';
import { canAccessSite, PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { backupJobColumns, backupJobWarning, loadJobResumedAt, loadJobWriterWaits, resolveScopedOrgId } from './helpers';
import { requireOrgReadOrOwnOrgRead } from '../../middleware/orgReadOrOwnOrgRead';
import { BACKUP_OWN_ORG_READ } from './ownOrgRead';
import { backupJobHistoryOrderBy } from '../../services/backupJobOrdering';
import { idParamSchema, deviceIdParamSchema, jobListSchema } from './schemas';
import { deriveBackupJobDataAccounting } from '@breeze/shared';
import { backupFailureFields } from '../../services/backupFailureSummary';

// Legacy `?status=` spellings this API has always accepted, mapped to the real
// backup_status enum values. See the note at the use site in the list route.
const BACKUP_JOB_STATUS_ALIASES: Record<string, string> = {
  queued: 'pending',
  canceled: 'cancelled',
};

export const jobsRoutes = new Hono();

function canAccessDeviceSite(device: { siteId?: string | null }, permissions: UserPermissions | undefined): boolean {
  if (!permissions?.allowedSiteIds) return true;
  return typeof device.siteId === 'string' && canAccessSite(permissions, device.siteId);
}

async function canAccessDeviceIdSite(orgId: string, deviceId: string, permissions: UserPermissions | undefined): Promise<boolean> {
  if (!permissions?.allowedSiteIds) return true;
  const [device] = await db
    .select({ siteId: devices.siteId })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
    .limit(1);
  return Boolean(device && canAccessDeviceSite(device, permissions));
}

async function resolveSiteAllowedDeviceIds(orgId: string, perms: UserPermissions | undefined): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  const orgDevices = await db.select({ id: devices.id, siteId: devices.siteId }).from(devices).where(eq(devices.orgId, orgId));
  return orgDevices.filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId)).map((d) => d.id);
}

/**
 * The org's backup-assigned devices this caller may see, with their status.
 * `resolveAllBackupAssignedDevices` is org-wide, so run-all and its preview
 * apply the site ceiling here, before deriving any count: filtering only the
 * online subset would put every other site's device into `offline`.
 */
async function loadSiteVisibleAssignedDevices(
  orgId: string,
  deviceIds: string[],
  permissions: UserPermissions | undefined,
): Promise<Array<{ id: string; status: string }>> {
  const rows = await db
    .select({ id: devices.id, siteId: devices.siteId, status: devices.status })
    .from(devices)
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, deviceIds)));
  return rows.filter((device) => canAccessDeviceSite(device, permissions));
}

async function markBackupJobDispatchFailed(jobId: string, error: string) {
  const now = new Date();
  await db
    .update(backupJobs)
    .set({
      status: 'failed',
      completedAt: now,
      updatedAt: now,
      errorLog: error,
    })
    .where(eq(backupJobs.id, jobId));
}

jobsRoutes.get('/jobs', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), zValidator('query', jobListSchema), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const query = c.req.valid('query');
  const deviceFilter = query.deviceId ?? query.device;
  const perms = c.get('permissions') as UserPermissions | undefined;

  const conditions = [eq(backupJobs.orgId, orgId)];

  if (query.status) {
    // jobListSchema still accepts two legacy misspellings. They are NOT
    // backup_status members, so passing one straight through makes Postgres
    // raise `invalid input value for enum backup_status` — a 500 on what is
    // really a client mistake. Map them to the real values instead.
    const status = BACKUP_JOB_STATUS_ALIASES[query.status] ?? query.status;
    conditions.push(eq(backupJobs.status, status as any));
  }

  if (deviceFilter) {
    conditions.push(eq(backupJobs.deviceId, deviceFilter));
  }

  if (perms?.allowedSiteIds) {
    const allowedDeviceIds = await resolveSiteAllowedDeviceIds(orgId, perms);
    if (deviceFilter && !allowedDeviceIds!.includes(deviceFilter)) {
      return c.json({ error: 'Device not found or access denied' }, 403);
    }
    if (!allowedDeviceIds || allowedDeviceIds.length === 0) {
      return c.json({ data: [] });
    }
    conditions.push(inArray(backupJobs.deviceId, allowedDeviceIds));
  }

  if (query.from) {
    const fromDate = new Date(query.from);
    if (!Number.isNaN(fromDate.getTime())) {
      conditions.push(gte(backupJobs.createdAt, fromDate));
    }
  }

  if (query.to) {
    const toDate = new Date(query.to);
    if (!Number.isNaN(toDate.getTime())) {
      conditions.push(lte(backupJobs.createdAt, toDate));
    }
  }

  if (query.date) {
    const datePrefix = query.date.slice(0, 10);
    conditions.push(
      sql`${backupJobs.createdAt}::date = ${datePrefix}::date`
    );
  }

  const rows = await db
    .select({
      job: backupJobColumns(),
      deviceName: devices.displayName,
      deviceHostname: devices.hostname,
      siteId: devices.siteId,
      configName: backupConfigs.name,
    })
    .from(backupJobs)
    .leftJoin(devices, eq(backupJobs.deviceId, devices.id))
    .leftJoin(backupConfigs, eq(backupJobs.configId, backupConfigs.id))
    .where(and(...conditions))
    // History list: created_at stays primary because the ?from/?to/?date
    // filters above are all on created_at, and a just-queued job must not sink
    // to the bottom of the operator's list. started_at + id only make the order
    // total, so a same-transaction profile fan-out stops reshuffling between
    // requests. See services/backupJobOrdering.
    .orderBy(...backupJobHistoryOrderBy);

  const writerWaits = await loadJobWriterWaits(rows.filter((r) => r.job.status === 'running').map((r) => r.job.id));
  return c.json({
    data: rows.map((r) => ({
      ...toJobResponse(r.job),
      deviceName: r.deviceName ?? r.deviceHostname ?? null,
      configName: r.configName ?? null,
      writerWaitUntil: r.job.writerWaitUntil ?? writerWaits.get(r.job.id)?.toISOString() ?? null,
    })),
  });
});

jobsRoutes.get('/jobs/:id', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), zValidator('param', idParamSchema), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const jobId = c.req.valid('param').id;
  const [row] = await db
    .select({
      job: backupJobColumns(),
      deviceName: devices.displayName,
      deviceHostname: devices.hostname,
      siteId: devices.siteId,
      configName: backupConfigs.name,
    })
    .from(backupJobs)
    .leftJoin(devices, eq(backupJobs.deviceId, devices.id))
    .leftJoin(backupConfigs, eq(backupJobs.configId, backupConfigs.id))
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, orgId)))
    .limit(1);

  if (!row) {
    return c.json({ error: 'Job not found' }, 404);
  }
  if (!canAccessDeviceSite({ siteId: row.siteId }, c.get('permissions') as UserPermissions | undefined)) {
    return c.json({ error: 'Device not found or access denied' }, 403);
  }
  const resumedAt = await loadJobResumedAt([row.job.id]);
  const writerWaits = await loadJobWriterWaits(row.job.status === 'running' ? [row.job.id] : []);
  return c.json({
    ...toJobResponse(row.job),
    deviceName: row.deviceName ?? row.deviceHostname ?? null,
    configName: row.configName ?? null,
    resumedAt: resumedAt.get(row.job.id)?.toISOString() ?? null,
    writerWaitUntil: row.job.writerWaitUntil ?? writerWaits.get(row.job.id)?.toISOString() ?? null,
  });
});

type BackupJobRow = typeof backupJobs.$inferSelect;

// #6597 — `POST /jobs/run/:deviceId` and `POST /jobs/run-all` are registered in
// middleware/selfManagedDbContextRoutes.ts: they run with NO ambient request
// transaction and open their own short contexts. The backup worker reads a job
// row on its own connection the moment its dispatch is enqueued, so a row
// created inside the request transaction was invisible to it until the
// response finished. The worker then resolved the job as a pathless file
// backup, "failed" a row it could not see (a 0-row UPDATE), and the row that
// committed a moment later sat `pending` until the stale reaper failed it with
// "Backup dispatch never completed" (before #6197: "backup_run payload has no
// paths", #6001). Rows are therefore created and COMMITTED in one context and
// only then enqueued from a second one.
jobsRoutes.post(
  '/jobs/run/:deviceId',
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

  const deviceId = c.req.valid('param').deviceId;
  const permissions = c.get('permissions') as UserPermissions | undefined;

  // Phase 1 — resolve and create the job rows. This context COMMITS when it
  // returns, before anything is enqueued below.
  const phase1 = await withAuthDbAccessContext(auth, async (): Promise<
    | { response: Response }
    | { createdJobs: BackupJobRow[]; seedNotDue: boolean; configId: string; featureLinkId: string | null }
  > => {
    const [targetDevice] = await db
      .select({ id: devices.id, status: devices.status, siteId: devices.siteId })
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
      .limit(1);

    if (!targetDevice) {
      return { response: c.json({ error: 'Device not found' }, 404) };
    }
    if (!canAccessDeviceSite(targetDevice, permissions)) {
      return { response: c.json({ error: 'Access to this site denied' }, 403) };
    }

    if (targetDevice.status !== 'online') {
      recordBackupDispatchFailure('manual_backup', 'device_offline');
      return { response: c.json({ error: `Device is ${targetDevice.status}, cannot execute backup` }, 409) };
    }

    // Resolve backup config via configuration policy system
    const resolved = await resolveBackupConfigForDevice(deviceId);
    let configId = resolved?.configId ?? null;
    const featureLinkId = resolved?.featureLinkId ?? null;

    // Broken profile link — refuse loudly. Falling through to the legacy fallback
    // below would run a single empty file job and report success, so the tech
    // would believe the server was backed up.
    if (resolved?.selectionError) {
      console.error(
        `[BackupJobs] Manual run for device ${deviceId} (link ${resolved.featureLinkId}): ${resolved.selectionError}`
      );
      return {
        response: c.json(
          { error: 'The backup profile linked to this device\'s policy has no usable data sources. Fix the profile before running a backup.' },
          400
        ),
      };
    }

    if (resolved && !configId) {
      return { response: c.json({ error: 'Backup policy assigned but no backup config linked. Update the configuration policy.' }, 400) };
    }

    // Only fallback if NO policy assignment at all
    if (!configId) {
      const [fallbackConfig] = await db
        .select({ id: backupConfigs.id })
        .from(backupConfigs)
        .where(eq(backupConfigs.orgId, orgId))
        .limit(1);
      configId = fallbackConfig?.id ?? null;
    }

    if (!configId) {
      return { response: c.json({ error: 'No backup config available' }, 400) };
    }

    // Profile fan-out: one manual job per enabled selection (idle-checked per
    // device+mode). Legacy custom links create a single NULL-mode job as before.
    const specs = resolved?.selectionSpecs ?? [undefined];
    const createdJobs: BackupJobRow[] = [];
    let seedNotDue = false;

    const helperQueues = await deviceHelperQueues(deviceId);
    for (const spec of specs) {
      const result = await createManualBackupJobIfIdle({
        orgId,
        configId,
        featureLinkId,
        deviceId,
        helperQueues,
        reportSeedNotDue: true,
        ...(spec ? { backupMode: spec.backupMode, modeTargets: spec.targets } : {}),
      });
      if (!result) {
        // A job row that is created but never enqueued sits `pending` forever,
        // and its device+mode idle check then blocks every future manual run of
        // that mode. Fail the rows this fan-out already created.
        const error = 'Failed to create backup job';
        for (const job of createdJobs) {
          await markBackupJobDispatchFailed(job.id, error);
        }
        return { response: c.json({ error }, 500) };
      }
      if ('reason' in result) {
        seedNotDue = true;
      } else if (result.created) {
        createdJobs.push(result.job);
      }
    }

    if (!seedNotDue && createdJobs.length === 0) {
      return { response: c.json({ error: 'A backup job is already pending or running for this device' }, 409) };
    }

    return { createdJobs, configId, featureLinkId, seedNotDue };
  });

  if ('response' in phase1) return phase1.response;
  const { createdJobs, configId, featureLinkId, seedNotDue } = phase1;
  const notDueResponse = () => c.json({
    code: 'seed_not_due',
    error: 'A backup seed series is not due for its next slice.',
    jobIds: createdJobs.map(job => job.id),
  }, 409);
  if (createdJobs.length === 0) return notDueResponse();

  // Phase 2 — enqueue BullMQ dispatch for each now-committed job. The Redis
  // call runs OUTSIDE any DB context (it needs none, and inside one it holds a
  // pooled connection across network I/O — #7213); only the failure-marking
  // writes below open a context.
  const { enqueueBackupDispatch } = await import('../../jobs/backupWorker');
  let enqueueFailure: { jobId: string; error: string; strandedFrom: number } | null = null;
  for (const [index, row] of createdJobs.entries()) {
    try {
      await enqueueBackupDispatch(row.id, row.configId, orgId, deviceId);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Failed to enqueue backup dispatch';
      console.error('[BackupJobs] Failed to enqueue dispatch:', err);
      recordBackupDispatchFailure('manual_backup', 'enqueue_failed');
      // This job and every one after it in the fan-out never reached the queue.
      enqueueFailure = { jobId: row.id, error, strandedFrom: index };
      break;
    }
  }
  if (enqueueFailure) {
    const failure = enqueueFailure;
    await withAuthDbAccessContext(auth, async () => {
      for (const stranded of createdJobs.slice(failure.strandedFrom)) {
        // One failed write must not leave the remaining jobs `pending`, or
        // mask the enqueue error the caller is about to receive.
        try {
          await markBackupJobDispatchFailed(stranded.id, failure.error);
        } catch (markErr) {
          console.error('[BackupJobs] Failed to mark job dispatch-failed:', { jobId: stranded.id }, markErr);
        }
      }
    });
  }

  if (enqueueFailure) {
    writeRouteAudit(c, {
      orgId,
      action: 'backup.job.run',
      resourceType: 'backup_job',
      resourceId: enqueueFailure.jobId,
      details: { deviceId, configId, featureLinkId, error: enqueueFailure.error },
      result: 'failure',
    });
    return c.json({ error: enqueueFailure.error }, 502);
  }

  const row = createdJobs[0]!;
  writeRouteAudit(c, {
    orgId,
    action: 'backup.job.run',
    resourceType: 'backup_job',
    resourceId: row.id,
    details: { deviceId, configId, featureLinkId, jobCount: createdJobs.length },
  });

  // Siblings must be committed, enqueued and audited before reporting the conflict.
  if (seedNotDue) return notDueResponse();
  return c.json(
    {
      ...toJobResponse(row),
      jobs: createdJobs.map((job) => toJobResponse(job)),
      jobCount: createdJobs.length,
    },
    201
  );
});

jobsRoutes.get('/jobs/run-all/preview', requireOrgReadOrOwnOrgRead(BACKUP_OWN_ORG_READ), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const assigned = await resolveAllBackupAssignedDevices(orgId);
  const deviceIds = new Set(assigned.filter((a) => a.configId).map((a) => a.deviceId));

  if (deviceIds.size === 0) {
    return c.json({ data: { deviceCount: 0, deviceIds: [], alreadyRunning: 0 } });
  }

  const visibleDevices = await loadSiteVisibleAssignedDevices(
    orgId,
    Array.from(deviceIds),
    c.get('permissions') as UserPermissions | undefined,
  );
  const visibleDeviceIds = visibleDevices.map((device) => device.id);
  const onlineDeviceIds = new Set(
    visibleDevices.filter((device) => device.status === 'online').map((device) => device.id)
  );

  // Check which devices already have a running/pending job
  const activeJobs = await db
    .select({ deviceId: backupJobs.deviceId })
    .from(backupJobs)
    .where(
      and(
        eq(backupJobs.orgId, orgId),
        sql`${backupJobs.status} IN ('running', 'pending')`
      )
    );
  const activeDeviceIds = new Set(activeJobs.map((j) => j.deviceId));

  const eligibleIds = visibleDeviceIds.filter((id) => onlineDeviceIds.has(id) && !activeDeviceIds.has(id));
  const offlineDeviceIds = visibleDeviceIds.filter((id) => !onlineDeviceIds.has(id));
  const alreadyRunningDeviceIds = visibleDeviceIds.filter((id) => onlineDeviceIds.has(id) && activeDeviceIds.has(id));

  return c.json({
    data: {
      deviceCount: eligibleIds.length,
      deviceIds: eligibleIds,
      alreadyRunning: alreadyRunningDeviceIds.length,
      offline: offlineDeviceIds.length,
    },
  });
});

jobsRoutes.post(
  '/jobs/run-all',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const permissions = c.get('permissions') as UserPermissions | undefined;
  const created: string[] = [];
  const skippedOffline: string[] = [];
  const skippedRunning: string[] = [];
  // Broken profile link, or no backup config could be resolved at all — same
  // "refuse loudly" contract as POST /jobs/run/:deviceId. These devices get
  // NO job (an empty job would report success while protecting nothing). Each
  // entry carries a `reason` so an operator can tell WHY from the response
  // alone (the single-device path distinguishes these; run-all used to fold
  // them into one opaque bucket).
  const skippedBrokenProfile: Array<{ deviceId: string; reason: 'broken_profile' | 'no_config' }> = [];
  const failed: string[] = [];
  // Job creation returned null (DB error or lost idle-check race). Distinct
  // from skippedRunning ("benign, already pending") and from created — a device
  // with ANY spec that failed to create surfaces here so the failure is visible
  // in the response body, not laundered into "already running" or hidden behind
  // a sibling spec that did create. `modes` lists which selections failed.
  const failedToCreate: Array<{ deviceId: string; modes: string[] }> = [];
  // Every job created in phase 1, awaiting dispatch in phase 2.
  const toDispatch: Array<{ job: BackupJobRow; configId: string; deviceId: string }> = [];

  // Phase 1 — resolve every device and create its job rows. This context
  // COMMITS when it returns, before any dispatch is enqueued (#6597 — see the
  // note above POST /jobs/run/:deviceId).
  const noPolicies = await withAuthDbAccessContext(auth, async (): Promise<boolean> => {
    const assigned = await resolveAllBackupAssignedDevices(orgId);
    const deviceConfigMap = new Map(
      assigned.filter((a) => a.configId).map((a) => [a.deviceId, { configId: a.configId!, featureLinkId: a.featureLinkId }])
    );

    if (deviceConfigMap.size === 0) return true;

    // Only devices inside the caller's sites are run or counted: an assigned
    // device in another site is neither started nor reported as skipped.
    const visibleDevices = await loadSiteVisibleAssignedDevices(orgId, Array.from(deviceConfigMap.keys()), permissions);
    if (visibleDevices.length === 0) return true;
    const onlineDeviceIds = new Set(
      visibleDevices.filter((device) => device.status === 'online').map((device) => device.id)
    );

    for (const { id: deviceId } of visibleDevices) {
      const { configId: fallbackConfigId, featureLinkId: fallbackFeatureLinkId } = deviceConfigMap.get(deviceId)!;
      if (!onlineDeviceIds.has(deviceId)) {
        recordBackupDispatchFailure('manual_backup', 'device_offline');
        skippedOffline.push(deviceId);
        continue;
      }

      // Resolve backup config + selection specs via the same configuration
      // policy resolver the single-device run endpoint uses. deviceConfigMap's
      // configId/featureLinkId come from resolveAllBackupAssignedDevices (used
      // to build the eligible-device set above) and don't apply device role/OS
      // targeting filters, so resolveBackupConfigForDevice is the source of
      // truth here — its configId/featureLinkId/specs are used when available,
      // falling back to the map's values only if the resolver itself returns
      // nothing for this device.
      const resolved = await resolveBackupConfigForDevice(deviceId);

      // Broken profile link — refuse loudly. Falling through to the legacy
      // fallback would run a single empty file job and report success, so the
      // tech would believe the device was backed up.
      if (resolved?.selectionError) {
        console.error(
          `[BackupJobs] Run-all for device ${deviceId} (link ${resolved.featureLinkId}): ${resolved.selectionError}`
        );
        recordBackupDispatchFailure('manual_backup', 'selection_error');
        skippedBrokenProfile.push({ deviceId, reason: 'broken_profile' });
        continue;
      }

      const configId = resolved?.configId ?? fallbackConfigId;
      const featureLinkId = resolved?.featureLinkId ?? fallbackFeatureLinkId;

      if (!configId) {
        console.error(`[BackupJobs] Run-all for device ${deviceId}: no backup config could be resolved`);
        recordBackupDispatchFailure('manual_backup', 'no_config');
        skippedBrokenProfile.push({ deviceId, reason: 'no_config' });
        continue;
      }

      // Profile fan-out: one manual job per enabled selection (idle-checked per
      // device+mode), mirroring POST /jobs/run/:deviceId. Legacy custom links
      // create a single NULL-mode job as before.
      const specs = resolved?.selectionSpecs ?? [undefined];
      let deviceJobCount = 0;
      // Selections whose job creation returned null (DB error / lost idle race).
      const failedModes: string[] = [];

      const helperQueues = await deviceHelperQueues(deviceId);
      for (const spec of specs) {
        const result = await createManualBackupJobIfIdle({
          orgId,
          configId,
          featureLinkId,
          deviceId,
          helperQueues,
          ...(spec ? { backupMode: spec.backupMode, modeTargets: spec.targets } : {}),
        });
        if (!result) {
          console.error(`[BackupJobs] Run-all: failed to create backup job for device ${deviceId}`);
          recordBackupDispatchFailure('manual_backup', 'create_failed');
          failedModes.push(spec?.backupMode ?? 'legacy');
          continue;
        }
        if (result.created) {
          // Dispatch whatever WAS created for this device — a create failure
          // on one spec must not strand a sibling spec's real job (a
          // created-but-unenqueued row sits `pending` forever and blocks that
          // mode's future manual runs).
          toDispatch.push({ job: result.job, configId, deviceId });
          deviceJobCount++;
        }
      }

      if (failedModes.length > 0) {
        // At least one selection failed to create. Surface the device explicitly
        // instead of laundering it into skippedRunning (if nothing created) or
        // hiding it behind the sibling jobs that did create.
        failedToCreate.push({ deviceId, modes: failedModes });
      } else if (deviceJobCount === 0) {
        // Every spec already had an active job for this device+mode — benign,
        // nothing new to dispatch.
        skippedRunning.push(deviceId);
      }
    }
    return false;
  });

  if (noPolicies) {
    return c.json({ error: 'No devices have backup policies configured' }, 400);
  }

  // Phase 2 — enqueue a dispatch for every now-committed job.
  if (toDispatch.length > 0) {
    // Enqueue outside any DB context (#7213); only failure-marking writes need one.
    const { enqueueBackupDispatch } = await import('../../jobs/backupWorker');
    const enqueueFailures: Array<{ jobId: string; error: string }> = [];
    for (const { job, configId, deviceId } of toDispatch) {
      try {
        await enqueueBackupDispatch(job.id, configId, orgId, deviceId);
        created.push(job.id);
      } catch (err) {
        const error = err instanceof Error ? err.message : 'Failed to enqueue backup dispatch';
        console.error('[BackupJobs] Failed to enqueue dispatch:', err);
        recordBackupDispatchFailure('manual_backup', 'enqueue_failed');
        enqueueFailures.push({ jobId: job.id, error });
        failed.push(job.id);
      }
    }
    if (enqueueFailures.length > 0) {
      await withAuthDbAccessContext(auth, async () => {
        for (const { jobId, error } of enqueueFailures) {
          try {
            await markBackupJobDispatchFailed(jobId, error);
          } catch (markErr) {
            console.error('[BackupJobs] Failed to mark job dispatch-failed:', { jobId }, markErr);
          }
        }
      });
    }
  }

  const skipped = skippedOffline.length + skippedRunning.length + skippedBrokenProfile.length;

  writeRouteAudit(c, {
    orgId,
    action: 'backup.job.run_all',
    resourceType: 'backup_job',
    resourceId: null,
    details: {
      created: created.length,
      skipped,
      skippedOffline: skippedOffline.length,
      skippedRunning: skippedRunning.length,
      skippedBrokenProfile: skippedBrokenProfile.length,
      failed: failed.length,
      failedToCreate: failedToCreate.length,
    },
    result:
      (failed.length > 0 || failedToCreate.length > 0) && created.length === 0
        ? 'failure'
        : 'success',
  });

  return c.json({
    data: {
      created: created.length,
      skipped,
      skippedOffline: skippedOffline.length,
      skippedRunning: skippedRunning.length,
      skippedBrokenProfile: skippedBrokenProfile.length,
      failed: failed.length,
      // Job-creation failures (DB error / lost idle race). Additive: distinct
      // from `skippedRunning` (benign) and `failed` (enqueue failure).
      failedToCreate: failedToCreate.length,
      jobIds: created,
      failedJobIds: failed,
      // Per-device detail so an operator can act from the response alone.
      failedToCreateDevices: failedToCreate,
      skippedBrokenProfileDevices: skippedBrokenProfile,
    },
  }, 201);
});

jobsRoutes.post(
  '/jobs/:id/cancel',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) {
    return c.json({ error: 'orgId is required for this scope' }, 400);
  }

  const jobId = c.req.valid('param').id;
  const [current] = await db
    .select()
    .from(backupJobs)
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, orgId)))
    .limit(1);

  if (!current) {
    return c.json({ error: 'Job not found' }, 404);
  }
  if (!(await canAccessDeviceIdSite(orgId, current.deviceId, c.get('permissions') as UserPermissions | undefined))) {
    return c.json({ error: 'Access to this site denied' }, 403);
  }

  if (current.status !== 'running' && current.status !== 'pending') {
    return c.json({ error: 'Job is not cancelable' }, 409);
  }

  const now = new Date();
  const [row] = await db
    .update(backupJobs)
    .set({
      status: 'cancelled',
      completedAt: now,
      updatedAt: now,
      errorLog: 'Cancelled by user',
      seedResult: clearBackupWriterPhase(),
    })
    .where(and(
      eq(backupJobs.id, jobId),
      inArray(backupJobs.status, ['pending', 'running'])
    ))
    .returning();

  if (!row) {
    return c.json({ error: 'Job is not cancelable' }, 409);
  }

  let dispatchRemoved = false;
  try {
    dispatchRemoved = await removeQueuedBackupDispatch(row.id);
  } catch (err) {
    console.warn(`[BackupJobs] Failed to remove queued dispatch for job ${row.id}:`, err);
  }

  // A job still waiting for its device was never sent (#11013): there is nothing
  // to stop, and a pre-queue helper would apply the stop to the whole device.
  // Read off the row the cancel itself settled, not `current`: a catch-up claim
  // between that read and the cancel clears the window and sends the backup.
  const neverSent = current.status === 'pending' && row.catchUpUntil != null;
  let stopQueued = false;
  if (current.status === 'running' || (current.status === 'pending' && !dispatchRemoved && !neverSent)) {
    try {
      const { error } = await queueBackupStopCommand(row.deviceId, {
        userId: auth?.user?.id ?? undefined,
        jobId: row.id,
      });
      stopQueued = !error;
      if (error) {
        console.warn(`[BackupJobs] Failed to queue backup_stop for job ${row.id}: ${error}`);
      }
    } catch (err) {
      console.warn(`[BackupJobs] Failed to queue backup_stop for job ${row.id}:`, err);
    }
  }

  writeRouteAudit(c, {
    orgId,
    action: 'backup.job.cancel',
    resourceType: 'backup_job',
    resourceId: row.id,
    details: {
      deviceId: row.deviceId,
      dispatchRemoved,
      stopQueued,
    },
  });

  const response = toJobResponse(row);
  if (current.status === 'running' && !stopQueued) {
    return c.json({ ...response, warning: 'Job marked as cancelled but the stop signal could not be delivered to the agent. The backup may still be running on the device.' });
  }
  return c.json(response);
});

function toJobResponse(row: Omit<BackupJobRow, 'seedResult'> & { warning?: string | null; seedResult?: unknown; phase?: string | null; phaseFiles?: number | null; bytesProcessed?: number | null; writerPhase?: string | null }) {
  return {
    id: row.id,
    type: row.type,
    deviceId: row.deviceId,
    configId: row.configId,
    policyId: row.policyId ?? null,
    featureLinkId: row.featureLinkId ?? null,
    snapshotId: row.snapshotId ?? null,
    phaseFiles: row.phaseFiles ?? undefined,
    bytesProcessed: row.bytesProcessed ?? undefined,
    phase: row.phase ?? undefined,
    writerPhase: row.writerPhase ?? undefined,
    seedSeriesId: row.seedSeriesId ?? null,
    status: row.status,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    totalSize: row.totalSize ?? null,
    transferredSize: row.transferredSize ?? null,
    fileCount: row.fileCount ?? null,
    totalFiles: row.totalFiles ?? null,
    lastProgressAt: row.lastProgressAt?.toISOString() ?? null,
    lastKeepaliveAt: row.lastKeepaliveAt?.toISOString() ?? null,
    referencedSize: row.referencedSize ?? null,
    referencedFiles: row.referencedFiles ?? null,
    // #13805: what a resumed run has checked of the data it already uploaded.
    // transferredSize stays 0 for the whole check pass, which can take hours.
    verifiedSize: row.verifiedSize ?? null,
    verifiedFiles: row.verifiedFiles ?? null,
    errorCount: row.errorCount ?? null,
    // The whole log stays here for the page's details control; scan warnings
    // come first in it and the reason is its last line.
    errorLog: row.errorLog ?? null,
    warning: backupJobWarning(row),
    // failureCause is the optional finer reason under failureCategory
    // (#11768); failureSummary is that last line, the same one the AI tools
    // report (#13805).
    ...backupFailureFields(row),
    dataAccounting: deriveBackupJobDataAccounting(row),
  };
}
