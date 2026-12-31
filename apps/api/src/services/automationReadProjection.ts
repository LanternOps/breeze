import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { automationRunDeviceResults, automationRuns, devices } from '../db/schema';
import { withoutWebhookDelivery } from './automationRunResponse';

type AutomationRun = typeof automationRuns.$inferSelect;
/** A run as a restricted reader sees it: timing is recomputed from visible children, so it can be unknown. */
export type ProjectedAutomationRun = Omit<ReturnType<typeof withoutWebhookDelivery<AutomationRun>>, 'startedAt'> & { startedAt: Date | null };
type DeviceResultStatus = typeof automationRunDeviceResults.$inferSelect.status;

type VisibleRunDevice = {
  runId: string;
  deviceId: string;
  status: DeviceResultStatus;
  startedAt: Date | null;
  completedAt: Date | null;
};

const RUN_PROJECTION_BATCH_SIZE = 250;

function restrictedRunStatus(rows: readonly VisibleRunDevice[]): AutomationRun['status'] {
  if (rows.some((row) => row.status === 'pending' || row.status === 'running')) return 'running';
  const failed = rows.filter((row) => row.status === 'failed').length;
  const succeeded = rows.filter((row) => row.status === 'success').length;
  const cancelled = rows.filter((row) => row.status === 'cancelled').length;
  if (failed > 0 && succeeded > 0) return 'partial';
  if (failed > 0) return 'failed';
  if (cancelled > 0) return 'cancelled';
  return 'completed';
}

function visibleLogs(logs: unknown, visibleDeviceIds: ReadonlySet<string>): unknown[] {
  if (!Array.isArray(logs)) return [];
  return logs.filter((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const deviceId = (entry as Record<string, unknown>).deviceId;
    return typeof deviceId === 'string' && visibleDeviceIds.has(deviceId);
  });
}

/**
 * Narrow the recorded target list, and its parallel incarnation list, to the
 * visible devices. A legacy run with no recorded list keeps NULL.
 */
function visibleTargets(
  run: AutomationRun,
  visibleDeviceIds: ReadonlySet<string>,
): { ids: string[] | null; incarnations: number[] | null } {
  if (!run.targetDeviceIds) return { ids: null, incarnations: null };
  const ids: string[] = [];
  const incarnations: number[] = [];
  let incarnationsComplete = run.targetDeviceIncarnations !== null;
  run.targetDeviceIds.forEach((deviceId, index) => {
    if (!visibleDeviceIds.has(deviceId)) return;
    ids.push(deviceId);
    const incarnation = run.targetDeviceIncarnations?.[index];
    if (incarnation === undefined) incarnationsComplete = false;
    else incarnations.push(incarnation);
  });
  return { ids, incarnations: incarnationsComplete ? incarnations : null };
}

/**
 * Project run history onto the caller's current site and device limits: a device
 * must be inside both. Undefined is no limit, an empty list admits nothing. Run
 * counters and JSON logs are org-wide snapshots, so restricted readers may only
 * receive values recomputed from currently visible per-device rows. A run with
 * no visible child is omitted rather than becoming an existence oracle.
 */
export async function projectAutomationRunsToSites(
  runs: readonly AutomationRun[],
  allowedSiteIds: readonly string[] | undefined,
  allowedDeviceIds?: readonly string[],
): Promise<ProjectedAutomationRun[]> {
  if ((allowedSiteIds === undefined && allowedDeviceIds === undefined) || runs.length === 0) return runs.map(withoutWebhookDelivery);

  const rows: VisibleRunDevice[] = [];
  for (let start = 0; start < runs.length; start += RUN_PROJECTION_BATCH_SIZE) {
    const runIds = runs.slice(start, start + RUN_PROJECTION_BATCH_SIZE).map((run) => run.id);
    rows.push(...await db
      .select({
        runId: automationRunDeviceResults.runId,
        deviceId: automationRunDeviceResults.deviceId,
        status: automationRunDeviceResults.status,
        startedAt: automationRunDeviceResults.startedAt,
        completedAt: automationRunDeviceResults.completedAt,
      })
      .from(automationRunDeviceResults)
      .innerJoin(devices, eq(devices.id, automationRunDeviceResults.deviceId))
      .where(and(
        inArray(automationRunDeviceResults.runId, runIds),
        allowedSiteIds && inArray(devices.siteId, [...allowedSiteIds]),
        allowedDeviceIds && inArray(automationRunDeviceResults.deviceId, [...allowedDeviceIds]),
      )));
  }

  const byRun = new Map<string, VisibleRunDevice[]>();
  for (const row of rows) {
    const list = byRun.get(row.runId) ?? [];
    list.push(row);
    byRun.set(row.runId, list);
  }

  return runs.flatMap((run) => {
    const visible = byRun.get(run.id);
    if (!visible?.length) return [];
    const deviceIds = new Set(visible.map((row) => row.deviceId));
    const status = restrictedRunStatus(visible);
    const started = visible.flatMap((row) => row.startedAt ? [row.startedAt.getTime()] : []);
    const completed = visible.flatMap((row) => row.completedAt ? [row.completedAt.getTime()] : []);
    const targets = visibleTargets(run, deviceIds);
    // Explicit column list, no spread: each run column is copied because it is
    // run-level, or recomputed / withheld because it can carry another site's
    // device data. A new column must be classified here.
    const projected: ProjectedAutomationRun = {
      id: run.id,
      automationId: run.automationId,
      configPolicyId: run.configPolicyId,
      configItemName: run.configItemName,
      configItemKey: run.configItemKey,
      skipReason: run.skipReason,
      // Run-level: which trigger of a configuration-policy item made the run.
      triggerKind: run.triggerKind,
      triggerKey: run.triggerKey,
      // An org-wide count that the visible children cannot recompute, so this
      // per-device projection of standalone runs withholds it. (Config-policy
      // runs show their recorded counts to every reader of the policy:
      // services/configPolicyAutomationRuns.ts.)
      devicesNotAdmitted: null,
      triggeredBy: run.triggeredBy,
      occurrenceKey: run.occurrenceKey,
      createdAt: run.createdAt,
      targetDeviceIds: targets.ids,
      targetDeviceIncarnations: targets.incarnations,
      triggerContext: null,
      executionClaimedBy: null,
      executionClaimedAt: null,
      status,
      devicesTargeted: visible.length,
      devicesSucceeded: visible.filter((row) => row.status === 'success').length,
      devicesFailed: visible.filter((row) => row.status === 'failed').length,
      devicesCancelled: visible.filter((row) => row.status === 'cancelled').length,
      // Run-level timing is an org-wide aggregate. A restricted projection starts
      // at its first visible child and completes at its last visible child. Missing
      // terminal timestamps (or any live child) remain null rather than borrowing
      // timing from a hidden sibling.
      startedAt: started.length > 0 ? new Date(Math.min(...started)) : null,
      completedAt: status === 'running' || completed.length !== visible.length
        ? null
        : new Date(Math.max(...completed)),
      logs: visibleLogs(run.logs, deviceIds),
    };
    return [projected];
  });
}

export type ProjectedRunScan = {
  rows: ProjectedAutomationRun[];
  total: number;
  statusCounts: Record<'completed' | 'failed' | 'partial', number>;
};

/**
 * Scan one automation's runs in fixed-size pages and retain only the requested
 * visible page. This preserves exact restricted totals without materializing an
 * unbounded run history or constructing an unbounded SQL `IN` predicate.
 */
export async function scanProjectedAutomationRuns(input: {
  automationId: string;
  allowedSiteIds?: readonly string[];
  allowedDeviceIds?: readonly string[];
  offset?: number;
  limit: number;
  status?: AutomationRun['status'];
}): Promise<ProjectedRunScan> {
  const wantedOffset = input.offset ?? 0;
  const rows: ProjectedAutomationRun[] = [];
  const statusCounts = { completed: 0, failed: 0, partial: 0 };
  let total = 0;
  let databaseOffset = 0;

  while (true) {
    const batch = await db
      .select()
      .from(automationRuns)
      .where(eq(automationRuns.automationId, input.automationId))
      .orderBy(desc(automationRuns.startedAt), desc(automationRuns.id))
      .limit(RUN_PROJECTION_BATCH_SIZE)
      .offset(databaseOffset);
    if (batch.length === 0) break;

    const projected = await projectAutomationRunsToSites(batch, input.allowedSiteIds, input.allowedDeviceIds);
    for (const run of projected) {
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'partial') {
        statusCounts[run.status] += 1;
      }
      if (input.status && run.status !== input.status) continue;
      if (total >= wantedOffset && rows.length < input.limit) rows.push(run);
      total += 1;
    }

    databaseOffset += batch.length;
    if (batch.length < RUN_PROJECTION_BATCH_SIZE) break;
  }

  return { rows, total, statusCounts };
}
