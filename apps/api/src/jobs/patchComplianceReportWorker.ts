import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { Job, Queue, Worker } from 'bullmq';

import * as dbModule from '../db';
import { devicePatches, devices, organizations, patchComplianceReports, patches, patchSourceEnum, patchSeverityEnum } from '../db/schema';
import { getBullMQConnection, isRedisAvailable } from '../services/redis';
import { EFFECTIVE_PATCH_SEVERITY_SQL } from '../services/patchSeverityOverlay';
import { csvRow } from '../services/spreadsheetExport';
import { countPatchScannedDevices } from '../services/patchScanEvidence';
import { patchReportStorageDir } from '../services/patchReportFiles';
import { errnoCode } from '../utils/fsErrno';
import {
  decodeSiteScope,
  intersectSiteScopes,
  resolveLiveReportAuthority,
  type LiveSiteScopeV1,
  type PersistedSiteScopeColumns,
} from '../services/siteScope';
import { attachWorkerObservability } from './workerObservability';

import { techFacingDeviceConditions } from '../services/deviceStats';
import { compliancePercentWithImageTerm, type ContainerImageComplianceTerms } from '@breeze/shared';
import {
  containerImageComplianceTerms,
  imageTermAppliesToView,
  sumContainerImageTerms,
} from '../services/workloads/imageCompliance';
const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};
const runOutsideRequestDbContext = <T>(fn: () => Promise<T>): Promise<T> => {
  const runOutside = dbModule.runOutsideDbContext;
  return typeof runOutside === 'function' ? runOutside(fn) : fn();
};

const PATCH_COMPLIANCE_REPORT_QUEUE = 'patch-compliance-reports';

/**
 * BullMQ's own job lock. A `running` row whose `started_at` is older than this
 * can no longer be held by a live processor: BullMQ has already released the
 * lock and re-delivered the job, so the database row is stale rather than busy.
 * The reclaim predicate below and the Worker option MUST stay the same value.
 */
export const PATCH_COMPLIANCE_REPORT_LOCK_DURATION_MS = 300_000;

/**
 * Terminal message for a job BullMQ gave up on after `maxStalledCount`. The
 * processor never runs for that delivery, so nothing else would move the row
 * off `running` and the requester would poll a report that can never finish.
 */
const STALLED_FAILURE_MESSAGE =
  'Report generation stalled and was abandoned; request the report again';

type PatchSource = typeof patchSourceEnum.enumValues[number];
type PatchSeverity = typeof patchSeverityEnum.enumValues[number];

export interface GenerateComplianceReportJobData {
  type: 'generate-compliance-report';
  reportId: string;
}

type PatchComplianceReportJobData = GenerateComplianceReportJobData;

type ComplianceSummary = {
  total: number;
  pending: number;
  installed: number;
  failed: number;
  missing: number;
  skipped: number;
  /** Null when no device sent a patch scan and no image was checked: nothing was measured. */
  compliancePercent: number | null;
  scannedDevices: number;
  /** Devices the percentage does not speak about. */
  notScannedDevices: number;
  /** W06: present only when the org has container images to count (and the report is unfiltered). */
  containerImages?: ContainerImageComplianceTerms;
};

let patchComplianceReportQueue: Queue<PatchComplianceReportJobData> | null = null;
let patchComplianceReportWorker: Worker<PatchComplianceReportJobData> | null = null;

function buildSummaryFromRows(
  rows: Array<{ status: string; count: number }>,
  imageTerms: ContainerImageComplianceTerms | null,
  devicesByScan: { scanned: number; notScanned: number },
): ComplianceSummary {
  const summary = {
    total: 0,
    pending: 0,
    installed: 0,
    failed: 0,
    missing: 0,
    skipped: 0
  };

  for (const row of rows) {
    const count = Number(row.count);
    summary.total += count;

    if (row.status in summary) {
      summary[row.status as keyof typeof summary] = count;
    }
  }

  // W06 (#8195): a stale image is one more pending item, a current image one
  // more installed item; unknowns never enter the ratio. `total` and the
  // status counts stay OS-patch counts (rowCount is derived from them).
  const measuredItems = devicesByScan.scanned + (imageTerms ? imageTerms.stale + imageTerms.current : 0);
  const compliancePercent = measuredItems > 0
    ? compliancePercentWithImageTerm(summary.installed, summary.total, imageTerms)
    : null;

  return {
    ...summary,
    compliancePercent,
    scannedDevices: devicesByScan.scanned,
    notScannedDevices: devicesByScan.notScanned,
    ...(imageTerms ? { containerImages: imageTerms } : {})
  };
}

export async function generateComplianceSummary(
  orgId: string,
  scope: LiveSiteScopeV1,
  source?: PatchSource | null,
  severity?: PatchSeverity | null
): Promise<ComplianceSummary> {
  // Same device population as the dashboard card and the device KPIs
  // (techFacingDeviceConditions, #9611): decommissioned, parked, and ephemeral
  // Quick Support devices are excluded. Ephemeral devices live in the hidden
  // per-partner 'quick_support' org, which stays inside technicians'
  // accessibleOrgIds for RLS reasons, so it is NOT filtered for us — a borrowed
  // home PC must never skew an MSP's patch-compliance reporting.
  const population = [eq(devices.orgId, orgId), ...techFacingDeviceConditions()];
  if (scope.kind === 'restricted') {
    population.push(inArray(devices.siteId, scope.siteIds));
  }
  const complianceConditions = [eq(devicePatches.orgId, orgId), ...population];
  if (source) {
    complianceConditions.push(eq(patches.source, source));
  }
  if (severity) {
    // Effective per-device value (see patchSeverityOverlay.ts): the trusted
    // shared classification when known, else this device's own reported
    // severity. `patches.severity` alone stays 'unknown' forever for
    // microsoft/apple/linux/custom sources, which used to make a severity
    // filter silently exclude the majority of a Windows-heavy fleet's patch
    // volume from this report. Computed per device_patches row (this query's
    // join is already pinned to devicePatches.orgId = orgId, devices.orgId =
    // orgId), so nothing here ever compares across orgs.
    complianceConditions.push(sql`${EFFECTIVE_PATCH_SEVERITY_SQL} = ${severity}`);
  }

  const statusCounts = await db
    .select({
      status: devicePatches.status,
      count: sql<number>`count(*)`
    })
    .from(devicePatches)
    .innerJoin(
      devices,
      and(
        eq(devicePatches.deviceId, devices.id),
        eq(devicePatches.orgId, devices.orgId),
      ),
    )
    .innerJoin(patches, eq(devicePatches.patchId, patches.id))
    .where(and(...complianceConditions))
    .groupBy(devicePatches.status);

  // Same device population as the aggregate above (org, non-ephemeral, not
  // parked, the effective site scope). A severity/source-filtered report is
  // about patches with that property, which an image does not have.
  const imageTerms = imageTermAppliesToView({ source, severity })
    ? sumContainerImageTerms((await containerImageComplianceTerms({
        orgIds: [orgId],
        ...(scope.kind === 'restricted' ? { siteIds: scope.siteIds } : {}),
      })).values())
    : null;

  const devicesByScan = await countPatchScannedDevices(population);

  return buildSummaryFromRows(
    statusCounts.map((row) => ({
      status: row.status,
      count: Number(row.count)
    })),
    imageTerms,
    devicesByScan
  );
}

/** `third_party` as "Third party"; no filter as "All". */
function filterWords(value: string | null): string {
  if (!value) return 'All';
  const words = value.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** For a person, in words. In English: the worker does not know the language of the page. */
export function formatComplianceCsv(reportId: string, orgName: string, source: PatchSource | null, severity: PatchSeverity | null, summary: ComplianceSummary): string {
  const rows: Array<[string, string | number]> = [
    ['Report ID', reportId],
    ['Generated at', new Date().toISOString()],
    ['Organization', orgName],
    ['Patch source', filterWords(source)],
    ['Severity', filterWords(severity)],
    ['Patches, total', summary.total],
    ['Patches installed', summary.installed],
    ['Patches pending', summary.pending],
    ['Patches failed', summary.failed],
    ['Patches missing', summary.missing],
    ['Patches skipped', summary.skipped],
    ['Devices scanned', summary.scannedDevices],
    ['Devices not scanned', summary.notScannedDevices],
    // Empty when nothing was scanned: no percentage, not 0 or 100.
    ['Compliance (%)', summary.compliancePercent ?? '']
  ];
  if (summary.containerImages) {
    rows.push(
      ['Container images out of date', summary.containerImages.stale],
      ['Container images up to date', summary.containerImages.current],
      ['Container images not checked', summary.containerImages.unknown]
    );
  }

  return [
    csvRow(['Metric', 'Value']),
    ...rows.map((row) => csvRow(row))
  ].join('\n');
}

async function processGenerateComplianceReport(
  data: GenerateComplianceReportJobData
): Promise<{ outputPath: string; rowCount: number } | null> {
  const [report] = await db
    .select({
      id: patchComplianceReports.id,
      orgId: patchComplianceReports.orgId,
      format: patchComplianceReports.format,
      source: patchComplianceReports.source,
      severity: patchComplianceReports.severity,
      status: patchComplianceReports.status,
      requestedBy: patchComplianceReports.requestedBy,
      executionScopeVersion: patchComplianceReports.executionScopeVersion,
      executionScopeKind: patchComplianceReports.executionScopeKind,
      executionScopeSiteIds: patchComplianceReports.executionScopeSiteIds,
      executionScopeUserId: patchComplianceReports.executionScopeUserId,
      executionScopeFingerprint: patchComplianceReports.executionScopeFingerprint,
      executionScopeCapturedAt: patchComplianceReports.executionScopeCapturedAt,
      executionScopePrincipalKind: patchComplianceReports.executionScopePrincipalKind,
    })
    .from(patchComplianceReports)
    .where(eq(patchComplianceReports.id, data.reportId))
    .limit(1);

  if (!report) {
    throw new Error('Report request not found');
  }

  // Compare-and-set the ownership claim so two deliveries of the same job
  // cannot both generate output. A `running` row is reclaimable only once its
  // `started_at` is older than the BullMQ lock: before that a live processor
  // still owns it, after that the process that claimed it is gone (an API
  // restart mid-generation is the common case) and the row would otherwise sit
  // on `running` forever, because every redelivery would find it non-pending.
  // A reclaim re-runs every authority check below exactly as a first claim does.
  const staleBefore = new Date(Date.now() - PATCH_COMPLIANCE_REPORT_LOCK_DURATION_MS);
  const claimed = await db
    .update(patchComplianceReports)
    .set({
      status: 'running',
      startedAt: new Date(),
      updatedAt: new Date(),
      errorMessage: null
    })
    .where(and(
      eq(patchComplianceReports.id, report.id),
      or(
        eq(patchComplianceReports.status, 'pending'),
        and(
          eq(patchComplianceReports.status, 'running'),
          or(
            isNull(patchComplianceReports.startedAt),
            lt(patchComplianceReports.startedAt, staleBefore),
          ),
        ),
      ),
    ))
    .returning({ id: patchComplianceReports.id });
  if (claimed.length === 0) return null;

  if (report.format !== 'csv') {
    throw new Error('Only CSV patch compliance reports are currently supported');
  }

  let persistedScope;
  try {
    if (
      report.requestedBy === null
      || report.executionScopeUserId !== report.requestedBy
      || report.executionScopePrincipalKind !== 'user'
    ) {
      throw new Error('invalid report authority principal');
    }
    persistedScope = decodeSiteScope(
      report as unknown as PersistedSiteScopeColumns,
      report.orgId,
    );
  } catch {
    throw new Error('Report execution authority is invalid or legacy');
  }
  if (persistedScope.kind === 'legacy_unscoped') {
    throw new Error('Report execution authority is invalid or legacy');
  }

  // `resolveLiveReportAuthority` passes allowPlatformAuthority = true, i.e. it
  // also honours a platform/system-scoped role, whereas the create route's
  // `resolveRequestReportAuthority` only does so when the REQUEST itself came
  // in on a system-scope token. That asymmetry is harmless here: the worker has
  // no request to scope against, and whatever it resolves is immediately
  // intersected with the immutable ceiling persisted at request time, so a
  // broader live authority can only ever narrow to that ceiling, never widen
  // past it.
  const liveResult = await resolveLiveReportAuthority(
    report.requestedBy,
    report.orgId,
    'export',
  );
  if (!liveResult.ok) {
    throw new Error('Report execution authority is no longer valid');
  }
  const effectiveScope = intersectSiteScopes(
    persistedScope,
    liveResult.authority.scope,
  );
  if (!effectiveScope || effectiveScope.kind === 'legacy_unscoped') {
    throw new Error('Report execution authority has no current site scope');
  }

  const summary = await generateComplianceSummary(
    report.orgId,
    effectiveScope,
    report.source as PatchSource | null,
    report.severity as PatchSeverity | null
  );

  const [organization] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, report.orgId))
    .limit(1);

  const storageDir = patchReportStorageDir();
  await mkdir(storageDir, { recursive: true });
  const outputPath = path.join(storageDir, `${report.id}.csv`);
  const csv = formatComplianceCsv(
    report.id,
    organization?.name ?? '',
    report.source as PatchSource | null,
    report.severity as PatchSeverity | null,
    summary
  );

  await writeFile(outputPath, csv, 'utf8');

  const completed = await db
    .update(patchComplianceReports)
    .set({
      status: 'completed',
      completedAt: new Date(),
      updatedAt: new Date(),
      summary,
      rowCount: summary.total,
      outputPath,
      errorMessage: null
    })
    .where(eq(patchComplianceReports.id, report.id))
    .returning({ id: patchComplianceReports.id });
  if (completed.length === 0) {
    // Belt-and-braces; not expected to run. The claim UPDATE above holds this
    // row's lock in the same transaction, so an org erasure's DELETE waits
    // for this transaction to commit and then removes the file itself (the
    // cascade step returns the final output_path). Should the row ever be
    // missing here anyway, nothing would point at the file, so remove it now
    // rather than leave it to the retention job's orphan sweep.
    try {
      await unlink(outputPath);
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') {
        console.error(`[PatchComplianceReportWorker] report ${report.id} was deleted during generation and its file could not be removed:`, err);
      }
    }
    return null;
  }

  return {
    outputPath,
    rowCount: summary.total
  };
}

export async function processPatchComplianceReportJob(
  data: GenerateComplianceReportJobData,
): Promise<{ outputPath: string; rowCount: number } | null> {
  let processingError: unknown;
  const result = await runWithSystemDbAccess(async () => {
    try {
      return await processGenerateComplianceReport(data);
    } catch (error) {
      processingError = error;
      const message = error instanceof Error
        ? error.message
        : 'Unknown report generation failure';
      // Do not rethrow inside this transaction: doing so would roll back both
      // the pending -> running claim and this terminal transition, reopening a
      // race in which a second delivery can claim the row and be overwritten.
      await db
        .update(patchComplianceReports)
        .set({
          status: 'failed',
          completedAt: new Date(),
          updatedAt: new Date(),
          errorMessage: message,
        })
        .where(and(
          eq(patchComplianceReports.id, data.reportId),
          eq(patchComplianceReports.status, 'running'),
        ));
      return null;
    }
  });
  if (processingError !== undefined) {
    throw processingError;
  }
  return result;
}

/**
 * True for the error BullMQ raises when a job exceeded `maxStalledCount`
 * ("job stalled more than allowable limit"). That delivery never reaches the
 * processor, so the terminal state has to be written from the event handler.
 */
export function isStalledLimitFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.toLowerCase().includes('stalled more than');
}

/**
 * Fail-closed terminal state for a report BullMQ abandoned. Guarded on a
 * non-terminal status so it can never overwrite a `completed` row that a
 * slow-but-successful processor wrote just before the stall was declared.
 */
export async function markStalledPatchComplianceReportFailed(
  reportId: string,
): Promise<void> {
  await runWithSystemDbAccess(async () => {
    await db
      .update(patchComplianceReports)
      .set({
        status: 'failed',
        completedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: STALLED_FAILURE_MESSAGE,
      })
      .where(and(
        eq(patchComplianceReports.id, reportId),
        inArray(patchComplianceReports.status, ['pending', 'running']),
      ));
  });
}

export function getPatchComplianceReportQueue(): Queue<PatchComplianceReportJobData> {
  if (!patchComplianceReportQueue) {
    patchComplianceReportQueue = new Queue<PatchComplianceReportJobData>(PATCH_COMPLIANCE_REPORT_QUEUE, {
      connection: getBullMQConnection()
    });
  }

  return patchComplianceReportQueue;
}

/**
 * Redis-down / enqueue-failure fallback. This is scheduled from the request
 * handler and `setImmediate` propagates the AsyncLocalStorage DB context, so
 * `withSystemDbAccessContext` would early-return into the request's
 * org-scoped transaction — a silent no-op that runs the claim, aggregate and
 * completion writes on a transaction that may already have committed (#5566).
 * Exiting the request context first is what makes the nested system context a
 * genuinely fresh one on its own pooled connection.
 *
 * Rejections propagate on purpose: the shared processor has already written the
 * fail-closed terminal state, but swallowing here would make the callers'
 * `.catch(console.error)` handlers unreachable and leave every inline failure
 * — including one thrown before the processor runs at all — with no operator
 * signal whatsoever.
 */
async function processReportInline(reportId: string): Promise<void> {
  await runOutsideRequestDbContext(() => processPatchComplianceReportJob({
    type: 'generate-compliance-report',
    reportId,
  }));
}

export async function enqueuePatchComplianceReport(
  reportId: string
): Promise<{ enqueued: boolean; jobId?: string }> {
  if (!isRedisAvailable()) {
    setImmediate(() => {
      processReportInline(reportId).catch((error) => {
        console.error(`[PatchComplianceReportWorker] Inline report processing failed for ${reportId}:`, error);
      });
    });

    return { enqueued: false };
  }

  try {
    const queue = getPatchComplianceReportQueue();
    const job = await queue.add(
      'generate-compliance-report',
      {
        type: 'generate-compliance-report',
        reportId
      },
      {
        jobId: `patch-compliance-report-${reportId}`,
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 }
      }
    );

    return {
      enqueued: true,
      jobId: job.id ? String(job.id) : undefined
    };
  } catch (error) {
    console.error(`[PatchComplianceReportWorker] Failed to enqueue report ${reportId}, using inline fallback:`, error);

    setImmediate(() => {
      processReportInline(reportId).catch((err) => {
        console.error(`[PatchComplianceReportWorker] Inline fallback failed for ${reportId}:`, err);
      });
    });

    return { enqueued: false };
  }
}

function createPatchComplianceReportWorker(): Worker<PatchComplianceReportJobData> {
  return new Worker<PatchComplianceReportJobData>(
    PATCH_COMPLIANCE_REPORT_QUEUE,
    async (job: Job<PatchComplianceReportJobData>) => {
      switch (job.data.type) {
        case 'generate-compliance-report':
          return processPatchComplianceReportJob(job.data);
        default:
          throw new Error(`Unknown patch compliance report job type: ${(job.data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 2,
      lockDuration: PATCH_COMPLIANCE_REPORT_LOCK_DURATION_MS,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

export async function initializePatchComplianceReportWorker(): Promise<void> {
  if (!isRedisAvailable()) {
    console.warn('[PatchComplianceReportWorker] Redis unavailable; queue worker disabled (inline fallback enabled)');
    return;
  }

  if (patchComplianceReportWorker) {
    return;
  }

  patchComplianceReportWorker = createPatchComplianceReportWorker();
  attachWorkerObservability(patchComplianceReportWorker, 'patchComplianceReportWorker');
  patchComplianceReportWorker.on('error', (error) => {
    console.error('[PatchComplianceReportWorker] Worker error:', error);
  });

  patchComplianceReportWorker.on('failed', (job, error) => {
    console.error(`[PatchComplianceReportWorker] Job ${job?.id} failed:`, error);

    // The processor writes its own terminal state for every failure it saw.
    // A stalled-limit failure is the one case it never ran for, so the row
    // would stay `running` and the requester would poll forever.
    const reportId = job?.data?.reportId;
    if (reportId && isStalledLimitFailure(error)) {
      markStalledPatchComplianceReportFailed(reportId).catch((err) => {
        console.error(
          `[PatchComplianceReportWorker] Failed to record stalled state for ${reportId}:`,
          err,
        );
      });
    }
  });

  console.log('[PatchComplianceReportWorker] Initialized');
}

export async function shutdownPatchComplianceReportWorker(): Promise<void> {
  if (patchComplianceReportWorker) {
    await patchComplianceReportWorker.close();
    patchComplianceReportWorker = null;
  }

  if (patchComplianceReportQueue) {
    await patchComplianceReportQueue.close();
    patchComplianceReportQueue = null;
  }

  console.log('[PatchComplianceReportWorker] Shut down');
}
