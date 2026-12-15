import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { requireMfa, requirePermission, requireScope, withAuthDbAccessContext } from '../../middleware/auth';
import { enqueuePatchJob } from '../../jobs/patchJobExecutor';
import { writeRouteAudit } from '../../services/auditEvents';
import { captureException } from '../../services/sentry';
import { PERMISSIONS } from '../../services/permissions';
import {
  insertBulkPatchInstallJobs,
  planBulkPatchInstall,
  type BulkInstallDevice,
  type BulkInstallSkipReason,
} from '../../services/patchBulkInstall';
import { getDevicesWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from '../devices/helpers';
import { bulkInstallSchema } from './schemas';

export const installRoutes = new Hono();

type DeviceResult =
  | { deviceId: string; outcome: 'queued'; jobId: string; patchCount: number }
  | { deviceId: string; outcome: 'skipped'; reason: BulkInstallSkipReason };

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
    const requested = [...new Set(c.req.valid('json').deviceIds.map((id) => id.toLowerCase()))];

    const { accessSkips, plan, jobIds } = await withAuthDbAccessContext(auth, async () => {
      const access = await getDevicesWithOrgAndSiteCheck(c, requested, auth);
      const accessSkips = new Map<string, BulkInstallSkipReason>();
      const reachable: BulkInstallDevice[] = [];
      for (const id of requested) {
        const device = access.get(id);
        if (device === SITE_ACCESS_DENIED) accessSkips.set(id, 'siteDenied');
        else if (!device) accessSkips.set(id, 'notFound');
        else reachable.push({ id: device.id, orgId: device.orgId, status: device.status });
      }
      const plan = await planBulkPatchInstall(reachable);
      const jobIds = await insertBulkPatchInstallJobs(plan.jobs, auth.user.id);
      return { accessSkips, plan, jobIds };
    });

    // Strictly after the block above committed the patch_jobs rows.
    const jobs = [];
    for (const [i, job] of plan.jobs.entries()) {
      const jobId = jobIds[i]!;
      let enqueued = true;
      try {
        await enqueuePatchJob(jobId);
      } catch (err) {
        enqueued = false;
        console.error(`[patches/install] Failed to enqueue patch job ${jobId}:`, err);
        captureException(err, c);
      }
      jobs.push({ jobId, orgId: job.orgId, deviceCount: job.deviceIds.length, patchCount: job.patchIds.length, enqueued });
    }

    const jobIdByOrg = new Map(jobs.map((job) => [job.orgId, job.jobId]));
    const verdictByDevice = new Map(plan.verdicts.map((verdict) => [verdict.deviceId, verdict]));
    const results: DeviceResult[] = requested.map((deviceId) => {
      const accessSkip = accessSkips.get(deviceId);
      if (accessSkip) return { deviceId, outcome: 'skipped', reason: accessSkip };
      const verdict = verdictByDevice.get(deviceId);
      if (!verdict) throw new Error(`patches/install: no verdict for device ${deviceId}`);
      if (verdict.outcome === 'skipped') return verdict;
      return { deviceId, outcome: 'queued', jobId: jobIdByOrg.get(verdict.orgId)!, patchCount: verdict.patchIds.length };
    });

    const skippedCounts: Partial<Record<BulkInstallSkipReason, number>> = {};
    for (const result of results) {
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
          ? { error: `${notStarted} of ${jobs.length} patch jobs were created but could not be queued to run` }
          : {}),
      jobs,
      results,
    });
  }
);
