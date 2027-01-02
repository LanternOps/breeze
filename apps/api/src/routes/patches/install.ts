import { Hono, type Context } from 'hono';
import { zValidator } from '../../lib/validation';
import { requireMfa, requirePermission, requireScope, withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { enqueuePatchJob } from '../../jobs/patchJobExecutor';
import { writeRouteAudit } from '../../services/auditEvents';
import { captureException } from '../../services/sentry';
import { PERMISSIONS } from '../../services/permissions';
import {
  insertBulkPatchInstallJobs,
  loadBulkInstallDeferredPatches,
  loadBulkInstallHeldPatches,
  planBulkPatchInstall,
  type BulkInstallDevice,
  type BulkInstallSkipReason,
} from '../../services/patchBulkInstall';
import { getDevicesWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from '../devices/helpers';
import { bulkInstallSchema } from './schemas';

export const installRoutes = new Hono();

type DeviceResult =
  | { deviceId: string; outcome: 'queued'; jobId: string; patchCount: number; enqueued: boolean }
  | { deviceId: string; outcome: 'skipped'; reason: BulkInstallSkipReason };

/** The requested devices the caller reaches, and why the others are left out. */
async function reachDevices(c: Context, auth: AuthContext, requested: string[]) {
  const access = await getDevicesWithOrgAndSiteCheck(c, requested, auth);
  const accessSkips = new Map<string, BulkInstallSkipReason>();
  const reachable: BulkInstallDevice[] = [];
  for (const id of requested) {
    const device = access.get(id);
    if (device === SITE_ACCESS_DENIED) accessSkips.set(id, 'siteDenied');
    else if (!device) accessSkips.set(id, 'notFound');
    else reachable.push({ id: device.id, orgId: device.orgId, status: device.status });
  }
  return { accessSkips, reachable };
}

const uniqueIds = (ids: string[]) => [...new Set(ids.map((id) => id.toLowerCase()))];

/** How many held patches, and how many deferred ones, the confirmation names; the rest is a number. */
const PREVIEW_NAMED_LIMIT = 5;

// POST /patches/install/preview - What the install below would leave out for a
// version hold or a deferral, for its confirmation. Reads only; POST because the device ids
// do not fit a query string.
installRoutes.post(
  '/install/preview',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  zValidator('json', bulkInstallSchema),
  async (c) => {
    const { reachable } = await reachDevices(c, c.get('auth'), uniqueIds(c.req.valid('json').deviceIds));
    const plan = await planBulkPatchInstall(reachable);
    const held = await loadBulkInstallHeldPatches(plan);
    const deferred = await loadBulkInstallDeferredPatches(plan);
    return c.json({
      data: {
        heldTotal: held.length,
        held: held.slice(0, PREVIEW_NAMED_LIMIT),
        deferredTotal: deferred.length,
        deferred: deferred.slice(0, PREVIEW_NAMED_LIMIT),
      },
    });
  }
);

// POST /patches/install - Install the approved pending patches on several
// devices through one patch job per organization (services/patchBulkInstall.ts).
//
// Registered in SELF_MANAGED_DB_CONTEXT_ROUTES: the reads and the patch_jobs
// inserts run in one short withAuthDbAccessContext block that COMMITS before
// enqueuePatchJob (BullMQ) runs, so the worker never reads a job id before its
// row exists (same shape as POST /configuration-policies/:id/patch-job, #6849).
installRoutes.post(
  '/install',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', bulkInstallSchema),
  async (c) => {
    const auth = c.get('auth');
    const requested = uniqueIds(c.req.valid('json').deviceIds);

    const { plan, jobIds, results } = await withAuthDbAccessContext(auth, async () => {
      const { accessSkips, reachable } = await reachDevices(c, auth, requested);
      const plan = await planBulkPatchInstall(reachable);
      const jobIds = await insertBulkPatchInstallJobs(plan.jobs, auth.user.id);

      // Mapped inside the block: a device without a verdict is a fault, and
      // throwing here rolls the jobs back instead of leaving them committed.
      const jobIdByOrg = new Map(plan.jobs.map((job, i) => [job.orgId, jobIds[i]!]));
      const verdictByDevice = new Map(plan.verdicts.map((verdict) => [verdict.deviceId, verdict]));
      const results = requested.map((deviceId) => {
        const accessSkip = accessSkips.get(deviceId);
        if (accessSkip) return { deviceId, outcome: 'skipped' as const, reason: accessSkip };
        const verdict = verdictByDevice.get(deviceId);
        if (!verdict) throw new Error(`patches/install: no verdict for device ${deviceId}`);
        if (verdict.outcome === 'skipped') return verdict;
        return { deviceId, outcome: 'queued' as const, jobId: jobIdByOrg.get(verdict.orgId)!, patchCount: verdict.patchIds.length };
      });
      return { plan, jobIds, results };
    });

    // Strictly after the block above committed the patch_jobs rows. A job that
    // fails to enqueue stays `scheduled`; the scheduler's reconcile sweep
    // re-queues such rows (patchJobExecutor.ts, selectStaleScheduledJobIds).
    const jobs = [];
    for (const [i, job] of plan.jobs.entries()) {
      const jobId = jobIds[i]!;
      let enqueued = true;
      try {
        await enqueuePatchJob(jobId);
      } catch (err) {
        enqueued = false;
        console.error('[patches/install] Failed to enqueue patch job', {
          jobId, orgId: job.orgId, deviceCount: job.deviceIds.length, error: err instanceof Error ? err.message : String(err),
        });
        captureException(err, c);
      }
      jobs.push({ jobId, orgId: job.orgId, deviceCount: job.deviceIds.length, patchCount: job.patchIds.length, enqueued });
    }
    const enqueuedByJob = new Map(jobs.map((job) => [job.jobId, job.enqueued]));
    const deviceResults: DeviceResult[] = results.map((result) =>
      result.outcome === 'queued' ? { ...result, enqueued: enqueuedByJob.get(result.jobId) ?? false } : result);

    const skippedCounts: Partial<Record<BulkInstallSkipReason, number>> = {};
    for (const result of deviceResults) {
      if (result.outcome === 'skipped') skippedCounts[result.reason] = (skippedCounts[result.reason] ?? 0) + 1;
    }
    for (const job of jobs) {
      writeRouteAudit(c, {
        orgId: job.orgId,
        action: 'patch.install.bulk.queue',
        resourceType: 'patch_job',
        resourceId: job.jobId,
        result: job.enqueued ? 'success' : 'failure',
        details: {
          deviceCount: job.deviceCount,
          patchCount: job.patchCount,
          enqueued: job.enqueued,
          requestedDeviceCount: requested.length,
          skipped: skippedCounts,
        },
      });
    }

    const notStarted = jobs.filter((job) => !job.enqueued).length;
    const success = jobs.length > 0 && notStarted === 0;
    return c.json({
      success,
      ...(jobs.length === 0
        ? { error: 'No approved pending patches to install on the selected devices' }
        : notStarted > 0
          ? { error: `${notStarted} of ${jobs.length} patch jobs were created but not started; the scheduler retries a job left scheduled` }
          : {}),
      jobs,
      results: deviceResults,
    });
  }
);
