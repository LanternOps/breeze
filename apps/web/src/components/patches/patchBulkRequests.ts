/**
 * The two bulk patch requests and how their outcome is told: `POST
 * /patches/scan` and `POST /patches/install`. Both answer with a per-device
 * breakdown, so a partial result is reported as one.
 */
import type { TFunction } from 'i18next';
import { DEVICE_BULK_ACTIONS } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { extractApiError } from '@/lib/apiError';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';

type T = TFunction<'patches'>;

/** Most ids one POST /patches/scan takes (the server's cap). */
const PATCH_SCAN_MAX_DEVICES = DEVICE_BULK_ACTIONS['patch-scan'].maxTargets;

/**
 * Queues a patch scan on the devices, in requests of at most the server's cap,
 * and toasts one total. Resolves once the outcome has been shown; 'queued'
 * when at least one device was.
 */
export async function queuePatchScan(
  deviceIds: readonly string[],
  t: T,
): Promise<'queued' | 'failed' | 'unauthorized'> {
  // /patches/scan is an AGGREGATE / partial-success endpoint: a body
  // `success:false` can still mean "most devices were queued", and skipped
  // (missing / inaccessible) devices do NOT flip `success` at all. runAction's
  // binary failure gate would either hide skipped devices behind a clean
  // success toast (false negative) or collapse a partial result into a
  // generic "Patch scan failed". Handle the per-device breakdown explicitly
  // so the user always sees the true outcome. Documented runAction exception
  // — see runActionAllowlist.ts / no-silent-mutations.test.ts.
  // The server takes at most PATCH_SCAN_MAX_DEVICES ids per request, so a
  // larger fleet is sent in batches and reported as one total.
  const requested = deviceIds.length;
  let queued = 0;
  let dispatched = 0;
  let failed = 0;
  let skipped = 0;
  let refusal: string | null = null;
  for (let start = 0; start < deviceIds.length; start += PATCH_SCAN_MAX_DEVICES) {
    const batch = deviceIds.slice(start, start + PATCH_SCAN_MAX_DEVICES);
    let scanRes: Response;
    try {
      // runaction-exempt: aggregate/partial-success — explicit breakdown toast below
      scanRes = await fetchWithAuth('/patches/scan', {
        method: 'POST',
        body: JSON.stringify({ deviceIds: batch }),
      });
    } catch (err) {
      // A batch that never reached the server queued nothing; the batches
      // already sent keep their counts and the next ones still go.
      console.error('[patches] scan batch request failed', { batchSize: batch.length, err });
      // The browser's own words for it are English in every language.
      refusal ??= t('patches:patchesPage.scan.failedFallback');
      failed += batch.length;
      continue;
    }
    if (scanRes.status === 401) { void navigateTo('/login', { replace: true }); return 'unauthorized'; }

    const scanBody = (await scanRes.json().catch(() => null)) as {
      queuedCommandIds?: string[];
      dispatchedCommandIds?: string[];
      failedDeviceIds?: string[];
      skipped?: { missingDeviceIds?: string[]; inaccessibleDeviceIds?: string[] };
    } | null;

    if (!scanRes.ok || !scanBody) {
      // A refused batch queued nothing: its devices count as not queued.
      console.error('[patches] scan batch refused', { status: scanRes.status, batchSize: batch.length });
      refusal ??= extractApiError(scanBody, t('patches:patchesPage.scan.failedFallback'));
      failed += batch.length;
      continue;
    }
    queued += Array.isArray(scanBody.queuedCommandIds) ? scanBody.queuedCommandIds.length : 0;
    dispatched += Array.isArray(scanBody.dispatchedCommandIds) ? scanBody.dispatchedCommandIds.length : 0;
    failed += Array.isArray(scanBody.failedDeviceIds) ? scanBody.failedDeviceIds.length : 0;
    skipped +=
      (scanBody.skipped?.missingDeviceIds?.length ?? 0) +
      (scanBody.skipped?.inaccessibleDeviceIds?.length ?? 0);
  }

  if (refusal !== null && failed === requested) {
    showToast({ message: refusal, type: 'error' });
    return 'failed';
  }

  const noun = (n: number) => t(/* i18n-dynamic */ n === 1 ? 'patches:patchesPage.scan.deviceOne' : 'patches:patchesPage.scan.deviceMany');
  const shortfall = [
    failed > 0 ? t('patches:patchesPage.scan.failedToQueue', { count: failed }) : null,
    skipped > 0 ? t('patches:patchesPage.scan.skipped', { count: skipped }) : null,
    // The server's reason for a refused batch, as it sent it.
    refusal,
  ].filter(Boolean).join(', ');

  if (queued === 0) {
    // Nothing was queued — a genuine failure even though HTTP is 200.
    showToast({
      message: shortfall
        ? t('patches:patchesPage.scan.failedZeroWithShortfall', { requested, noun: noun(requested), shortfall })
        : t('patches:patchesPage.scan.failedZero', { requested, noun: noun(requested) }),
      type: 'error',
    });
    return 'failed';
  }

  if (shortfall) {
    // Partial — be explicit about what did NOT happen. The toast component
    // has no "warning" variant; use error styling so a partial run is not
    // mistaken for a clean success.
    showToast({
      message: t('patches:patchesPage.scan.queuedPartial', { queued, requested, noun: noun(requested), shortfall }),
      type: 'error',
    });
  } else {
    showToast({
      message: t('patches:patchesPage.scan.queuedSuccess', {
        queued,
        noun: noun(queued),
        dispatchSuffix: dispatched > 0 ? t('patches:patchesPage.scan.dispatchedSuffix', { count: dispatched }) : '',
      }),
      type: 'success',
    });
  }
  return 'queued';
}

export interface PatchInstallJob {
  jobId: string;
  orgId: string;
  /** False: the job exists but did not start; the scheduler picks it up later. */
  enqueued: boolean;
}

export interface PatchInstallOutcome {
  /** Devices whose patches are in a job that started. The job can still skip one (its update ring decides). */
  queued: number;
  skipped: { noApprovedPatches: number; unavailable: number; decommissioned: number };
  /** One per organization. */
  jobs: PatchInstallJob[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The per-device outcome of `POST /patches/install`, or null when the body is not one. */
export function parsePatchInstallOutcome(body: unknown): PatchInstallOutcome | null {
  if (!isRecord(body) || !Array.isArray(body.jobs) || !Array.isArray(body.results)) return null;
  const outcome: PatchInstallOutcome = {
    queued: 0,
    skipped: { noApprovedPatches: 0, unavailable: 0, decommissioned: 0 },
    jobs: [],
  };
  for (const job of body.jobs) {
    if (!isRecord(job) || typeof job.jobId !== 'string' || typeof job.orgId !== 'string') return null;
    outcome.jobs.push({ jobId: job.jobId, orgId: job.orgId, enqueued: job.enqueued !== false });
  }
  for (const result of body.results) {
    if (!isRecord(result)) return null;
    if (result.outcome === 'queued') outcome.queued += result.enqueued === false ? 0 : 1; // else told per job
    else if (result.reason === 'noApprovedPatches') outcome.skipped.noApprovedPatches += 1;
    else if (result.reason === 'decommissioned') outcome.skipped.decommissioned += 1;
    else outcome.skipped.unavailable += 1; // not found, or outside the caller's sites
  }
  return outcome;
}

/**
 * Queues an install of each device's approved pending patches, one job per
 * organization. Returns the outcome when at least one job exists, also when
 * one did not start (toasted as an error, the job is still worth opening);
 * null when nothing was queued. Every failure has been toasted.
 */
export async function queuePatchInstall(deviceIds: readonly string[], t: T): Promise<PatchInstallOutcome | null> {
  try {
    return await runAction<PatchInstallOutcome>({
      request: () => fetchWithAuth('/patches/install', { method: 'POST', body: JSON.stringify({ deviceIds }) }),
      errorFallback: t('patches:patchComplianceView.install.failed'),
      // The route's own failure texts are English sentences; say the same in the user's language.
      friendly: (_token, _message, body) => {
        const outcome = parsePatchInstallOutcome(body);
        if (!outcome) return undefined;
        const notStarted = outcome.jobs.filter((job) => !job.enqueued).length;
        return outcome.jobs.length === 0
          ? t('patches:patchComplianceView.install.noneQueued')
          : t('patches:patchComplianceView.install.notStarted', { count: notStarted, total: outcome.jobs.length });
      },
      parseSuccess: (body) => {
        const outcome = parsePatchInstallOutcome(body);
        if (!outcome) throw new Error('patches/install: malformed response body');
        return outcome;
      },
      successMessage: (outcome) => t('patches:patchComplianceView.install.queued', { count: outcome.queued }),
      onUnauthorized: () => void navigateTo('/login', { replace: true }),
    });
  } catch (err) {
    if (!(err instanceof ActionError)) throw err;
    const outcome = parsePatchInstallOutcome(err.body);
    return outcome && outcome.jobs.length > 0 ? outcome : null;
  }
}
