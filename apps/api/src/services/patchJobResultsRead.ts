import { and, desc, eq, inArray, lte, max, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceBootMetrics, deviceCommands, devices, patches, patchJobResults, sites } from '../db/schema';
import { shownDeviceStatusSql } from './deviceMaintenanceStatus';
import { powerReportedAtField } from './oemUpdates/bootReading';
import {
  RESTART_CLOCK_TOLERANCE_MS, countPatchJobResults, lastDeviceStart, listedPatchJobResults, matchesPatchJobResult, restartAfter, sortPatchJobResults,
  type PatchJobResultSortKey, type PatchJobResultState,
} from './patchJobResultRows';

const DEFAULT_LIMIT = 50;

export interface PatchJobResultsQuery {
  page?: number;
  limit?: number;
  status?: PatchJobResultState[];
  search?: string;
  sort?: PatchJobResultSortKey;
  order?: 'asc' | 'desc';
}

/**
 * Since when the devices have had their install of this job, for those still at
 * work on it. Their rows say `queued` until the device answers, like the rows of
 * a device that is offline and still has to receive it.
 */
async function installsAtWork(jobId: string, deviceIds: string[]): Promise<Map<string, Date>> {
  if (deviceIds.length === 0) return new Map();
  const commands = await db
    .select({ deviceId: deviceCommands.deviceId, executedAt: deviceCommands.executedAt })
    .from(deviceCommands)
    .where(and(
      inArray(deviceCommands.deviceId, [...new Set(deviceIds)]),
      eq(deviceCommands.type, 'install_patches'),
      eq(deviceCommands.status, 'sent'),
      sql`${deviceCommands.payload}->>'patchJobId' = ${jobId}`,
    ));
  return new Map(commands.flatMap(({ deviceId, executedAt }) => (executedAt ? [[deviceId, executedAt] as const] : [])));
}

/** The newest start each device reported. One in the future is of a clock that is wrong, and says nothing. */
async function reportedStarts(orgId: string, deviceIds: string[]): Promise<Map<string, Date>> {
  if (deviceIds.length === 0) return new Map();
  const starts = await db
    .select({ deviceId: deviceBootMetrics.deviceId, startedAt: max(deviceBootMetrics.bootTimestamp) })
    .from(deviceBootMetrics)
    .where(and(
      inArray(deviceBootMetrics.deviceId, [...new Set(deviceIds)]),
      eq(deviceBootMetrics.orgId, orgId),
      lte(deviceBootMetrics.bootTimestamp, new Date(Date.now() + RESTART_CLOCK_TOLERANCE_MS)),
    ))
    .groupBy(deviceBootMetrics.deviceId);
  return new Map(starts.flatMap(({ deviceId, startedAt }) => (startedAt ? [[deviceId, startedAt] as const] : [])));
}

/** What only the rows that are sent need: the output of an install can be long. */
const details = () => ({
  exitCode: patchJobResults.exitCode,
  output: patchJobResults.output,
  errorMessage: patchJobResults.errorMessage,
});

/**
 * The results of a job that the caller may see. What a row says is worked out
 * for all of them first (an install at work, a restart since, a held restart
 * told on another row), so that a filter, a count and a page speak of the same
 * rows as the text. With pages only the rows of the page bring their output.
 */
export async function readPatchJobResults(
  job: { id: string; orgId: string },
  canSeeSite: (siteId: string | null) => boolean,
  query: PatchJobResultsQuery = {},
) {
  const paged = query.page !== undefined || query.limit !== undefined;

  // patch_job_results has no org_id column and no RLS policy of its own
  // (device-join RLS shape — see schema comment); scope it explicitly by
  // joining devices for the job's own org rather than trusting job_id alone,
  // since job_id is a plain (unscoped) equality filter under RLS.
  const stored = await db
    .select({
      id: patchJobResults.id,
      deviceId: patchJobResults.deviceId,
      deviceHostname: devices.hostname,
      deviceDisplayName: devices.displayName,
      deviceStatus: shownDeviceStatusSql(),
      deviceLastSeenAt: devices.lastSeenAt,
      deviceSiteId: devices.siteId,
      siteName: sites.name,
      uptimeSeconds: devices.uptimeSeconds,
      powerReportedAt: powerReportedAtField,
      patchId: patchJobResults.patchId,
      patchTitle: patches.title,
      status: patchJobResults.status,
      startedAt: patchJobResults.startedAt,
      completedAt: patchJobResults.completedAt,
      hasError: sql<boolean>`coalesce(${patchJobResults.errorMessage}, '') <> ''`,
      rebootRequired: patchJobResults.rebootRequired,
      // Nothing fills it. Whether the device restarted since is `restartedAt`.
      rebootedAt: patchJobResults.rebootedAt,
      // #13202: why the job's restart of the device was held (BitLocker), on
      // the device's summary row (patchId null); null otherwise.
      restartHoldReason: patchJobResults.restartHoldReason,
      createdAt: patchJobResults.createdAt,
      ...(paged ? {} : details()),
    })
    .from(patchJobResults)
    .innerJoin(devices, and(eq(devices.id, patchJobResults.deviceId), eq(devices.orgId, job.orgId)))
    .leftJoin(sites, eq(sites.id, devices.siteId))
    .leftJoin(patches, eq(patches.id, patchJobResults.patchId))
    .where(eq(patchJobResults.jobId, job.id))
    .orderBy(desc(patchJobResults.createdAt), desc(patchJobResults.id));

  // Before anything is counted or named: the job is the organization's, its results are of a site.
  const visible = stored.filter((row) => canSeeSite(row.deviceSiteId));
  const atWorkSince = await installsAtWork(job.id, visible.filter((row) => row.status === 'queued').map((row) => row.deviceId));
  const starts = await reportedStarts(job.orgId, visible.filter((row) => row.completedAt).map((row) => row.deviceId));

  const rows = visible.map(({ deviceSiteId, uptimeSeconds, powerReportedAt, ...row }) => {
    const since = row.status === 'queued' ? atWorkSince.get(row.deviceId) : undefined;
    const lastStart = lastDeviceStart({ lastSeenAt: row.deviceLastSeenAt, uptimeSeconds, powerReportedAt }, starts.get(row.deviceId) ?? null);
    return {
      ...row,
      siteId: deviceSiteId,
      /** When the device last started, if that was after this result; null when it was not, or is not known. */
      restartedAt: restartAfter(row.completedAt, lastStart),
      ...(since ? { status: 'running' as const, startedAt: since } : {}),
    };
  });
  const answerRow = <T extends { hasError: boolean }>({ hasError: _hasError, ...row }: T) => row;

  const asksForList = paged || query.status !== undefined || query.search !== undefined || query.sort !== undefined || query.order !== undefined;
  if (!asksForList) return { visibleCount: rows.length, results: rows.map(answerRow) };

  const listed = listedPatchJobResults(rows);
  const matching = listed.filter((row) => matchesPatchJobResult(row, { states: query.status, search: query.search }));
  const sorted = query.sort ? sortPatchJobResults(matching, query.sort, query.order ?? 'asc') : query.order === 'asc' ? matching.reverse() : matching;
  if (!paged) return { visibleCount: rows.length, results: sorted.map(answerRow) };

  const page = query.page ?? 1;
  const limit = query.limit ?? DEFAULT_LIMIT;
  const pageRows = sorted.slice((page - 1) * limit, page * limit);
  const sent = pageRows.length === 0 ? [] : await db
    .select({ id: patchJobResults.id, ...details() })
    .from(patchJobResults)
    .where(inArray(patchJobResults.id, pageRows.map((row) => row.id)));
  const detailsOf = new Map(sent.map((detail) => [detail.id, detail]));
  return {
    visibleCount: rows.length,
    results: pageRows.map((row) => ({ exitCode: null, output: null, errorMessage: null, ...answerRow(row), ...detailsOf.get(row.id) })),
    resultsPagination: { page, limit, total: matching.length },
    resultCounts: countPatchJobResults(listed),
  };
}
