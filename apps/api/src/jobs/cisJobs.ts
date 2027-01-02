import { createHash } from 'node:crypto';
import { Job, Queue, Worker } from 'bullmq';
import { and, asc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import {
  cisBaselines,
  cisRemediationActions,
  devices,
  organizations,
} from '../db/schema';
import { defaultOfflinePolicy, deliverByFor } from '../services/commandOfflinePolicy';
import { queueCommand } from '../services/commandQueue';
import { normalizeCisSchedule } from '../services/cisHardening';
import { CIS_ROLLBACK_NOT_AVAILABLE_CODE, CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE } from '../services/cisRollback';
import { seedDefaultCisCheckCatalog } from '../services/cisCatalog';
import { deferUntilDatabaseWritable } from '../db/deferUntilWritable';
import { isReadOnlySqlError } from '../db/readOnlyDatabase';
import { publishEvent } from '../services/eventBus';
import { stableEventId } from '../services/eventIds';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { isReusableState } from '../services/bullmqUtils';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';
import { scanScheduleDue } from './scanScheduleDue';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { resolveCisScheduleDispatch } from '../services/cisBaselineScheduleAuthority';
import { resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext } from '../services/sensitiveDataPolicyAuthority';
import { TenantInactiveCommandRefusedError } from '../services/tenantWorkEligibility';

const { db } = dbModule;

/**
 * THROWS rather than degrading, mirroring routes/auth/helpers.ts.
 *
 * `withSystemDbAccessContext` is what opens the transaction, so a fallback to a
 * bare `fn()` does not merely lose the RLS context — it silently turns OFF the
 * atomicity `processRemediationActionInContext` depends on. Its `FOR UPDATE`
 * locks on the device and the action would each live only for the length of
 * their own statement, releasing before the command insert and the status
 * transition they exist to fence, which is precisely the window. A
 * console.warn on the way past is not an acceptable trade for that.
 *
 * The `typeof` check only ever fired under a test mock of `../db` that omitted
 * the wrapper; production always exports it. Nesting inside an existing context
 * is unaffected — the real `withSystemDbAccessContext` short-circuits on its
 * own and never reaches this branch.
 */
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    const message =
      '[CisJobs] runWithSystemDbAccess: withSystemDbAccessContext is unavailable; refusing to run CIS work with no DB access context or transaction';
    console.error(message);
    throw new Error(message);
  }
  return withSystem(fn);
};

const CIS_QUEUE = 'cis-hardening';
const CIS_SCAN_COMMAND = 'cis_benchmark';
const CIS_REMEDIATION_COMMAND = 'apply_cis_remediation';
const ON_DEMAND_CIS_SCAN_DEDUPE_WINDOW_MS = 30 * 1000;
// Devices with score below this threshold are considered non-compliant for aggregation
const CIS_COMPLIANCE_THRESHOLD = 80;

type ScheduleScansJobData = {
  type: 'schedule-scans';
};

type RunBaselineScanJobData = {
  type: 'run-baseline-scan';
  baselineId: string;
  requestedBy?: string | null;
  deviceIds?: string[];
  origin?: 'scheduled' | 'manual';
  /**
   * Scheduled runs only: the baseline's execution_authority_generation the
   * scheduler admitted. The run re-resolves the authority and must see this
   * exact generation, so a re-approval or revocation between enqueue and run
   * (or a job left in Redis from before stored authority existed) dispatches
   * nothing.
   */
  authorityGeneration?: string;
  /**
   * Scheduled runs of a grandfathered legacy baseline (no envelope): the run
   * re-checks the creator live and dispatches only while the row is still
   * unstamped and grandfathered.
   */
  legacyAuthority?: true;
};

type AggregateScoresJobData = {
  type: 'aggregate-scores';
};

type RemediateActionJobData = {
  type: 'remediate-action';
  actionId: string;
};

type CisJobData =
  | ScheduleScansJobData
  | RunBaselineScanJobData
  | AggregateScoresJobData
  | RemediateActionJobData;

let cisQueue: Queue<CisJobData> | null = null;
let cisWorker: Worker<CisJobData> | null = null;

export function getCisQueue(): Queue<CisJobData> {
  if (!cisQueue) {
    cisQueue = new Queue<CisJobData>(CIS_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return cisQueue;
}

async function processScheduleScans(): Promise<{ enqueued: number; reapprovalRequired: number }> {
  const now = new Date();
  const dueBaselines = await db
    .select({
      id: cisBaselines.id,
      scanSchedule: cisBaselines.scanSchedule,
      orgId: cisBaselines.orgId,
      partnerId: cisBaselines.partnerId,
      executionAuthorityVersion: cisBaselines.executionAuthorityVersion,
      executionAuthorityKind: cisBaselines.executionAuthorityKind,
      executionAuthoritySiteIds: cisBaselines.executionAuthoritySiteIds,
      executionAuthorityUserId: cisBaselines.executionAuthorityUserId,
      executionAuthorityPrincipalKind: cisBaselines.executionAuthorityPrincipalKind,
      executionAuthorityFingerprint: cisBaselines.executionAuthorityFingerprint,
      executionAuthorityCapturedAt: cisBaselines.executionAuthorityCapturedAt,
      executionAuthorityGeneration: cisBaselines.executionAuthorityGeneration,
      executionAuthorityLegacy: cisBaselines.executionAuthorityLegacy,
      executionAuthorityStatus: cisBaselines.executionAuthorityStatus,
      createdBy: cisBaselines.createdBy,
    })
    .from(cisBaselines)
    .where(
      and(
        eq(cisBaselines.isActive, true),
        scanScheduleDue(cisBaselines.scanSchedule, { enabledByDefault: true, now })
      )
    );

  if (dueBaselines.length === 0) {
    return { enqueued: 0, reapprovalRequired: 0 };
  }

  const queue = getCisQueue();
  // Hourly slot used as jobId suffix to deduplicate scans within the same scheduling window
  const slot = Math.floor(Date.now() / (60 * 60 * 1000));
  let enqueued = 0;
  let reapprovalRequired = 0;

  for (const baseline of dueBaselines) {
    // A schedule is only a request to scan. It dispatches under the stored
    // authority of the user who approved it — or, for a grandfathered legacy
    // row, of its creator — re-resolved live here. Anything else is skipped
    // (nextScanAt left as-is so a re-approval takes effect on the next tick).
    const decision = await resolveCisScheduleDispatch(baseline);

    // Persist the check outcome (only when it changed) so the API can say WHY a
    // schedule stopped, e.g. its approver left — not keep reporting "approved".
    const statusChanged = decision.checkStatus !== undefined
      && decision.checkStatus !== baseline.executionAuthorityStatus;
    const revokeLegacy = !decision.ok && decision.revokeLegacy === true;
    if (statusChanged || revokeLegacy) {
      // Revoking is one-way: the creator no longer qualifies, so the row
      // needs an explicit re-approval even if they regain the permission.
      const where = revokeLegacy
        ? and(
            eq(cisBaselines.id, baseline.id),
            eq(cisBaselines.executionAuthorityLegacy, 'grandfathered'),
            isNull(cisBaselines.executionAuthorityGeneration),
          )
        : eq(cisBaselines.id, baseline.id);
      await db
        .update(cisBaselines)
        .set({
          ...(revokeLegacy ? { executionAuthorityLegacy: 'revoked' as const } : {}),
          ...(statusChanged ? { executionAuthorityStatus: decision.checkStatus, executionAuthorityStatusAt: now } : {}),
        })
        .where(where)
        .catch((error) => {
          console.error(`[CisJobs] processScheduleScans: failed to record authority status for baseline ${baseline.id}:`, error);
          captureException(error);
        });
    }

    if (!decision.ok) {
      reapprovalRequired++;
      continue;
    }
    try {
      await queue.add(
        'run-baseline-scan',
        {
          type: 'run-baseline-scan',
          baselineId: baseline.id,
          origin: 'scheduled',
          ...(decision.mode === 'stamped'
            ? { authorityGeneration: decision.authority.generation }
            : { legacyAuthority: true as const }),
        },
        {
          jobId: `cis-scan-${baseline.id}-${slot}`,
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 200 },
          attempts: 2,
          backoff: { type: 'exponential', delay: 5000 },
        }
      );
      enqueued++;

      const schedule = normalizeCisSchedule(baseline.scanSchedule);
      await db
        .update(cisBaselines)
        .set({
          scanSchedule: {
            ...schedule,
            nextScanAt: new Date(now.getTime() + schedule.intervalHours * 60 * 60 * 1000).toISOString(),
          },
          updatedAt: new Date(),
        })
        .where(eq(cisBaselines.id, baseline.id));
    } catch (error) {
      console.error(`[CisJobs] processScheduleScans: failed to enqueue baseline ${baseline.id}:`, error);
      captureException(error);
    }
  }

  if (reapprovalRequired > 0) {
    console.warn(
      `[CisJobs] processScheduleScans: skipped ${reapprovalRequired} due baseline(s) whose schedule needs re-approval`,
    );
  }

  return { enqueued, reapprovalRequired };
}

/**
 * The devices a CIS baseline governs (#2135). Exported because this is the
 * fan-out rule, and its failure mode is silent: for a partner-wide baseline
 * `eq(devices.orgId, baseline.orgId)` compiles to `org_id = NULL`, which
 * matches zero rows and scans nothing without raising anything. An
 * integration test drives this directly against real Postgres.
 *
 * Org-owned  -> devices in that one org.
 * Partner-wide -> devices in EVERY org under the owning partner, including
 *                 orgs created after the baseline.
 *
 * Quick Support exclusion: ephemeral devices (`devices.isEphemeral`) live in
 * the hidden per-partner 'quick_support' org and are a stranger's personal
 * machine borrowed for one ~20-minute session. That org stays inside
 * technicians' accessibleOrgIds for RLS reasons, so this sweep is NOT filtered
 * for us — running a CIS hardening scan against a home PC is never intended.
 * The partner-wide branch makes this MORE important, not less: it sweeps every
 * org under the partner, which is exactly where quick_support orgs live.
 */
export async function selectCisScanTargetDevices(
  baseline: Pick<typeof cisBaselines.$inferSelect, 'orgId' | 'partnerId' | 'osType'>,
  deviceIds?: string[] | null,
  options: { siteIds?: string[] | null } = {},
): Promise<Array<{ id: string; orgId: string }>> {
  const ownerCondition = baseline.partnerId
    ? inArray(
        devices.orgId,
        db.select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.partnerId, baseline.partnerId))
      )
    : eq(devices.orgId, baseline.orgId!);

  const deviceConditions = [
    ownerCondition,
    eq(devices.isEphemeral, false),
    // Never a device parked in the partner's holding org: it would only be
    // refused at command delivery, once per device per run.
    notParkedDeviceCondition(),
    eq(devices.osType, baseline.osType),
    ne(devices.status, 'decommissioned'),
  ];

  if (Array.isArray(deviceIds) && deviceIds.length > 0) {
    deviceConditions.push(inArray(devices.id, deviceIds));
  }

  // Site ceiling of a site-restricted approver (scheduled runs only).
  if (Array.isArray(options.siteIds)) {
    if (options.siteIds.length === 0) return [];
    deviceConditions.push(inArray(devices.siteId, options.siteIds));
  }

  return db
    .select({ id: devices.id, orgId: devices.orgId })
    .from(devices)
    .where(and(...deviceConditions));
}

async function processRunBaselineScan(data: RunBaselineScanJobData): Promise<{
  baselineId: string;
  devicesTargeted: number;
  commandsQueued: number;
}> {
  const [baseline] = await db
    .select()
    .from(cisBaselines)
    .where(and(
      eq(cisBaselines.id, data.baselineId),
      eq(cisBaselines.isActive, true),
    ))
    .limit(1);

  if (!baseline) {
    console.warn(
      `[CisJobs] processRunBaselineScan: baseline ${data.baselineId} not found or inactive (origin: ${data.origin ?? 'unknown'})`,
    );
    return {
      baselineId: data.baselineId,
      devicesTargeted: 0,
      commandsQueued: 0,
    };
  }

  let requestedBy = data.requestedBy ?? undefined;
  let siteIds: string[] | null = null;
  if (data.origin === 'scheduled') {
    const decision = data.authorityGeneration || data.legacyAuthority
      ? await resolveCisScheduleDispatch(baseline)
      : null;
    const authority = decision?.ok
      && (decision.mode === 'stamped'
        ? decision.authority.generation === data.authorityGeneration
        : data.legacyAuthority === true)
      ? decision.authority
      : null;
    if (!authority) {
      console.warn(
        `[CisJobs] processRunBaselineScan: scheduled run for baseline ${baseline.id} not dispatched — schedule authority missing, stale or revoked`,
      );
      return { baselineId: baseline.id, devicesTargeted: 0, commandsQueued: 0 };
    }
    requestedBy = authority.userId ?? undefined;
    siteIds = authority.siteIds;
  }

  const rows = await selectCisScanTargetDevices(baseline, data.deviceIds, { siteIds });

  let commandsQueued = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    try {
      await queueCommand(
        row.id,
        CIS_SCAN_COMMAND,
        {
          source: 'cis_hardening',
          baselineId: baseline.id,
          // The DEVICE's org, never the baseline's: a partner-wide baseline
          // has none, and the result rows this payload produces are tenanted
          // to the device (cis_baseline_results.org_id is NOT NULL).
          orgId: row.orgId,
          benchmarkVersion: baseline.benchmarkVersion,
          level: baseline.level,
          customExclusions: baseline.customExclusions ?? [],
        },
        requestedBy
      );
      commandsQueued++;
    } catch (error) {
      // A device of a tenant that is not active is skipped, not an error.
      if (error instanceof TenantInactiveCommandRefusedError) {
        console.debug(`[CisJobs] processRunBaselineScan: skipped device ${row.id}: organization or partner not active`);
        continue;
      }
      console.error(`[CisJobs] processRunBaselineScan: failed to queue command for device ${row.id}:`, error);
      captureException(error);
    }
  }

  return {
    baselineId: baseline.id,
    devicesTargeted: seen.size,
    commandsQueued,
  };
}

async function processAggregateScores(): Promise<{ orgsProcessed: number }> {
  const snapshotRows = await db.execute(sql<{
    org_id: string;
    current_average_score: number | null;
    previous_average_score: number | null;
    devices_audited: number;
    non_compliant_devices: number;
    newest_result_at: string;
  }>`
    WITH ranked AS (
      SELECT
        org_id,
        device_id,
        score,
        created_at,
        row_number() OVER (PARTITION BY org_id, device_id, baseline_id ORDER BY checked_at DESC) AS rn
      FROM cis_baseline_results
    ),
    aggregated AS (
      SELECT
        org_id,
        AVG(CASE WHEN rn = 1 THEN score END)::numeric(6,2) AS current_average_score,
        AVG(CASE WHEN rn = 2 THEN score END)::numeric(6,2) AS previous_average_score,
        COUNT(*) FILTER (WHERE rn = 1)::int AS devices_audited,
        SUM(CASE WHEN rn = 1 AND score < ${CIS_COMPLIANCE_THRESHOLD} THEN 1 ELSE 0 END)::int AS non_compliant_devices,
        MAX(created_at)::text AS newest_result_at
      FROM ranked
      WHERE rn <= 2
      GROUP BY org_id
    )
    SELECT
      org_id,
      current_average_score,
      previous_average_score,
      devices_audited,
      non_compliant_devices,
      newest_result_at
    FROM aggregated
  `);

  const rows = snapshotRows as unknown as Array<{
    org_id: string;
    current_average_score: number | null;
    previous_average_score: number | null;
    devices_audited: number;
    non_compliant_devices: number;
    newest_result_at: string;
  }>;

  for (const row of rows) {
    const currentAverageScore = Number(row.current_average_score ?? 0);
    const previousAverageScore = row.previous_average_score === null
      ? null
      : Number(row.previous_average_score);
    if (previousAverageScore === null || previousAverageScore === currentAverageScore) {
      continue;
    }

    try {
      await publishEvent(
        'compliance.cis_score_changed',
        row.org_id,
        {
          averageScore: currentAverageScore,
          previousAverageScore,
          delta: currentAverageScore - previousAverageScore,
          devicesAudited: Number(row.devices_audited ?? 0),
          nonCompliantDevices: Number(row.non_compliant_devices ?? 0),
          capturedAt: new Date().toISOString(),
          source: 'cis-score-aggregator',
        },
        'cis-score-aggregator',
        // Every hour finds the same change until a new scan, so the id repeats with it. The scan is
        // told by created_at: checked_at is the device's clock, and one that runs ahead hides later scans.
        { eventId: stableEventId('compliance.cis_score_changed', row.org_id, previousAverageScore, currentAverageScore, row.newest_result_at) },
      );
    } catch (error) {
      console.error('[CisJobs] Failed to publish compliance.cis_score_changed event:', error);
      captureException(error);
    }
  }

  return { orgsProcessed: rows.length };
}

/**
 * How long an approval stays good. An action not dispatched by then (a stalled
 * queue) goes back for a fresh decision, and a dispatched command that still
 * waits for its device is not delivered after it.
 */
const REMEDIATION_APPROVAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** An approval younger than this still has its own job on the way. */
const REMEDIATION_REQUEUE_AFTER_MS = 5 * 60 * 1000;
const REMEDIATION_REQUEUE_PAGE = 500;

/**
 * Queues every approved action that has not been dispatched: its job was lost,
 * or never added. Part of the hourly tick. How old the approval may be, what an
 * action may do and who may approve it is decided by the job itself, as for the
 * first one. The job claims the row, so two of them send one command.
 * A page at a time by id, because a row whose job still waits stays in the set.
 */
async function requeueApprovedRemediations(): Promise<number> {
  let queued = 0;
  for (let after: string | null = null; ;) {
    const page: Array<{ id: string }> = await runWithSystemDbAccess(() => db
      .select({ id: cisRemediationActions.id })
      .from(cisRemediationActions)
      .where(and(
        eq(cisRemediationActions.status, 'queued'),
        eq(cisRemediationActions.approvalStatus, 'approved'),
        or(isNull(cisRemediationActions.approvedAt), lt(cisRemediationActions.approvedAt, new Date(Date.now() - REMEDIATION_REQUEUE_AFTER_MS))),
        after ? gt(cisRemediationActions.id, after) : undefined,
      ))
      .orderBy(asc(cisRemediationActions.id))
      .limit(REMEDIATION_REQUEUE_PAGE));
    if (page.length > 0) queued += (await scheduleCisRemediationWithResult(page.map((row) => row.id))).queuedActionIds.length;
    if (page.length < REMEDIATION_REQUEUE_PAGE) return queued;
    after = page[page.length - 1]!.id;
  }
}

async function processRemediationActionInContext(data: RemediateActionJobData): Promise<{
  actionId: string;
  queued: boolean;
  commandId: string | null;
}> {
  // Locator read only. Lock the device BEFORE locking/re-reading the action so
  // this path uses the same order as a device org move (device -> children)
  // and cannot deadlock while establishing current authority.
  const [candidate] = await db
    .select()
    .from(cisRemediationActions)
    .where(eq(cisRemediationActions.id, data.actionId))
    .limit(1);

  if (!candidate) {
    console.warn(`[CisJobs] processRemediationAction: action ${data.actionId} not found`);
    return { actionId: data.actionId, queued: false, commandId: null };
  }

  const [device] = await db
    .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, candidate.deviceId))
    .for('update');
  const [action] = await db
    .select()
    .from(cisRemediationActions)
    .where(eq(cisRemediationActions.id, data.actionId))
    .for('update');

  if (!action) {
    console.warn(`[CisJobs] processRemediationAction: action ${data.actionId} disappeared before dispatch`);
    return { actionId: data.actionId, queued: false, commandId: null };
  }
  if (action.status !== 'queued' || action.approvalStatus !== 'approved') {
    console.warn(
      `[CisJobs] processRemediationAction: action ${data.actionId} not eligible (status=${action.status}, approvalStatus=${action.approvalStatus})`,
    );
    return { actionId: data.actionId, queued: false, commandId: null };
  }
  // #15501, the last gate: the agent applies the fix whatever `action` it is
  // sent, so only an exact `apply` may go out. Before the checks below, which
  // can return an action for an approval that a rollback can never get.
  if (action.action !== 'apply') {
    console.warn(`[CisJobs] processRemediationAction: action ${action.id} closed, not an apply (action=${action.action})`);
    await db
      .update(cisRemediationActions)
      .set({
        status: 'failed',
        details: {
          ...(action.details ?? {}),
          ...(action.action === 'rollback'
            ? { error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, errorCode: CIS_ROLLBACK_NOT_AVAILABLE_CODE }
            : { error: `Breeze does not know the CIS action "${action.action}". Nothing was changed.` }),
          failedAt: new Date().toISOString(),
        },
      })
      .where(eq(cisRemediationActions.id, action.id));
    return { actionId: action.id, queued: false, commandId: null };
  }
  if (!device || device.orgId !== action.orgId) {
    console.warn(
      `[CisJobs] processRemediationAction: action ${data.actionId} target is no longer in its admitted organization`,
    );
    await db
      .update(cisRemediationActions)
      .set({
        status: 'cancelled',
        details: {
          ...(action.details ?? {}),
          cancelledReason: 'device_org_changed_before_dispatch',
          cancelledAt: new Date().toISOString(),
        },
      })
      .where(and(
        eq(cisRemediationActions.id, action.id),
        eq(cisRemediationActions.status, 'queued'),
      ));
    return { actionId: action.id, queued: false, commandId: null };
  }

  const returnForReapproval = async (reason: 'approver_lacks_execute' | 'approval_expired') => {
    await db
      .update(cisRemediationActions)
      .set({
        status: 'pending_approval',
        approvalStatus: 'pending',
        approvedBy: null,
        approvedAt: null,
        approvalNote: null,
        details: {
          ...(action.details ?? {}),
          returnedForReapprovalAt: new Date().toISOString(),
          returnedForReapprovalReason: reason,
        },
      })
      .where(and(
        eq(cisRemediationActions.id, action.id),
        eq(cisRemediationActions.status, 'queued'),
      ));
  };

  // An approval is a decision about the device as it was when it was made.
  // One that has waited longer than the max age without being dispatched (a
  // stalled or backlogged queue) goes back for a fresh decision rather than
  // running on a stale one. A missing approval time is treated as expired.
  const approvedAtMs = action.approvedAt ? new Date(action.approvedAt).getTime() : Number.NaN;
  if (!Number.isFinite(approvedAtMs) || Date.now() - approvedAtMs > REMEDIATION_APPROVAL_MAX_AGE_MS) {
    console.warn(
      `[CisJobs] processRemediationAction: action ${action.id} returned to pending — approval is older than the dispatch max age`,
    );
    await returnForReapproval('approval_expired');
    return { actionId: action.id, queued: false, commandId: null };
  }

  // The approval is only as good as the approver right now: active, still
  // holding devices:execute for the action's org, and still reaching the
  // device's site. This also covers actions approved before the approve route
  // required devices:execute + MFA (they keep working while their approver
  // qualifies). Otherwise the action returns to pending for re-approval. A
  // lookup failure throws, so the job retries without changing the action.
  const approver = await resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext(
    { orgId: action.orgId, partnerId: null },
    action.approvedBy,
  );
  const approverReachesDevice = !!approver
    && (approver.siteIds === null || (device.siteId !== null && approver.siteIds.includes(device.siteId)));
  if (!approverReachesDevice) {
    console.warn(
      `[CisJobs] processRemediationAction: action ${action.id} returned to pending — approver no longer holds devices:execute for this device`,
    );
    await returnForReapproval('approver_lacks_execute');
    return { actionId: action.id, queued: false, commandId: null };
  }

  // The delivery window of the command's class, but never past the approval's
  // own limit. Without a deadline the row fell back to the execution clock
  // (30 minutes), so a device that was off for longer never got the fix.
  const approvalEndsAt = new Date(approvedAtMs + REMEDIATION_APPROVAL_MAX_AGE_MS);
  const windowEndsAt = deliverByFor(defaultOfflinePolicy(CIS_REMEDIATION_COMMAND), new Date());
  const deliverBy = windowEndsAt && windowEndsAt < approvalEndsAt ? windowEndsAt : approvalEndsAt;

  let command;
  try {
    command = await queueCommand(
      action.deviceId,
      CIS_REMEDIATION_COMMAND,
      {
        source: 'cis_hardening',
        actionId: action.id,
        baselineId: action.baselineId,
        baselineResultId: action.baselineResultId,
        checkId: action.checkId,
        action: action.action,
        details: action.details ?? {},
      },
      action.requestedBy ?? undefined,
      // #5128 claim-time provenance. The device lock above stops a command
      // being CREATED after a move; `submittedOrgId` stops one created BEFORE
      // the move from being CLAIMED after it.
      { submittedOrgId: action.orgId, deliverBy },
    );
  } catch (error) {
    // A device of a tenant that is not active: the action fails with the
    // refusal recorded below; it is not an error to report.
    if (!(error instanceof TenantInactiveCommandRefusedError)) {
      console.error(`[CisJobs] processRemediationAction: failed to queue command for action ${action.id}:`, error);
      captureException(error);
    }
    await db
      .update(cisRemediationActions)
      .set({
        status: 'failed',
        details: {
          ...(action.details ?? {}),
          queueError: error instanceof Error ? error.message : 'Queue unavailable',
          queueFailedAt: new Date().toISOString(),
        },
      })
      .where(eq(cisRemediationActions.id, action.id));
    return { actionId: action.id, queued: false, commandId: null };
  }

  await db
    .update(cisRemediationActions)
    .set({
      status: 'in_progress',
      commandId: command.id,
      details: {
        ...(action.details ?? {}),
        queuedAt: new Date().toISOString(),
      },
    })
    .where(eq(cisRemediationActions.id, action.id));

  return {
    actionId: action.id,
    queued: true,
    commandId: command.id,
  };
}

async function processRemediationAction(data: RemediateActionJobData): Promise<{
  actionId: string;
  queued: boolean;
  commandId: string | null;
}> {
  // The worker normally already supplies this context. Keeping the transaction
  // boundary here as well makes the lock/re-read/command insert/state change an
  // indivisible contract for every caller (including maintenance/test hooks).
  return runWithSystemDbAccess(() => processRemediationActionInContext(data));
}

async function processCisJob(job: Pick<Job<CisJobData>, 'data'>): Promise<unknown> {
  try {
    return await runWithSystemDbAccess(async () => {
      switch (job.data.type) {
        case 'schedule-scans':
          return processScheduleScans();
        case 'run-baseline-scan':
          return processRunBaselineScan(job.data);
        case 'aggregate-scores':
          return processAggregateScores();
        case 'remediate-action':
          return processRemediationAction(job.data);
        default:
          throw new Error(`Unknown CIS job type: ${(job.data as { type: string }).type}`);
      }
    });
  } finally {
    // After the scans and apart from them, also when they could not be queued.
    if (job.data.type === 'schedule-scans') {
      try {
        await requeueApprovedRemediations();
      } catch (error) {
        // The next tick asks again.
        console.error('[CisJobs] Could not queue approved remediation actions again:', error);
        captureException(error);
      }
    }
  }
}

function createCisWorker(): Worker<CisJobData> {
  return new Worker<CisJobData>(
    CIS_QUEUE,
    processCisJob,
    {
      connection: getBullMQConnection(),
      concurrency: 4,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

async function scheduleRecurringCisJobs(): Promise<void> {
  const queue = getCisQueue();
  const existing = await queue.getRepeatableJobs();
  for (const job of existing) {
    if (job.name === 'schedule-scans' || job.name === 'aggregate-scores') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'schedule-scans',
    { type: 'schedule-scans' },
    {
      repeat: { pattern: jobSchedule('cis-scan-scheduler') },
      jobId: 'cis-scan-scheduler',
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 },
    }
  );

  await queue.add(
    'aggregate-scores',
    { type: 'aggregate-scores' },
    {
      repeat: { pattern: jobSchedule('cis-score-aggregator') },
      jobId: 'cis-score-aggregator',
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 50 },
    }
  );
}

async function seedCisCatalog(): Promise<void> {
  const seeded = await seedDefaultCisCheckCatalog();
  if (seeded > 0) {
    console.log(`[CisJobs] Seeded ${seeded} CIS check catalog entries`);
  }
}

export async function initializeCisJobs(): Promise<void> {
  try {
    await seedCisCatalog();
  } catch (error) {
    // #11741: the seed is an INSERT on every boot. On a read-only database
    // the catalog the last writable boot seeded is still there; seed again
    // once writes are accepted instead of failing the consumer for the life
    // of the process.
    if (!isReadOnlySqlError(error)) throw error;
    deferUntilDatabaseWritable('CisJobs catalog seed', seedCisCatalog);
  }

  cisWorker = createCisWorker();
  attachWorkerObservability(cisWorker, 'cisJobs');

  cisWorker.on('error', (error) => {
    console.error('[CisJobs] Worker error:', error);
    captureException(error);
  });

  cisWorker.on('failed', (job, error) => {
    console.error('[CisJobs] Job failed:', { jobId: job?.id, data: job?.data, error });
    captureException(error);
  });

  await scheduleRecurringCisJobs();
  console.log('[CisJobs] Initialized');
}

export async function shutdownCisJobs(): Promise<void> {
  if (cisWorker) {
    await cisWorker.close();
    cisWorker = null;
  }
  if (cisQueue) {
    await cisQueue.close();
    cisQueue = null;
  }
}

export async function scheduleCisScan(
  baselineId: string,
  options: {
    requestedBy?: string | null;
    deviceIds?: string[];
  } = {}
): Promise<string> {
  const queue = getCisQueue();
  const normalizedDeviceIds = Array.isArray(options.deviceIds)
    ? Array.from(new Set(options.deviceIds.filter((id) => typeof id === 'string' && id.length > 0))).sort()
    : undefined;
  const slot = Math.floor(Date.now() / ON_DEMAND_CIS_SCAN_DEDUPE_WINDOW_MS).toString(36);
  // Keep the device component bounded now that authorized route fan-outs can
  // contain thousands of explicit ids. The 'all' label remains reserved for a
  // genuinely unscoped whole-baseline scan; explicit sets retain deterministic
  // deduplication without producing unusably long Redis keys.
  const deviceLabel = !normalizedDeviceIds || normalizedDeviceIds.length === 0
    ? 'all'
    : normalizedDeviceIds.length <= 4
      ? normalizedDeviceIds.join(',')
      : `n${normalizedDeviceIds.length}.${createHash('sha256').update(normalizedDeviceIds.join(',')).digest('hex').slice(0, 16)}`;
  // '-' separator (not ':') — BullMQ rejects custom jobIds whose colon-split
  // length !== 3, and this 4-part id would throw. See #1101.
  const jobId = [
    'cis-manual-scan',
    baselineId,
    deviceLabel,
    slot,
  ].join('-');
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      return String(existing.id);
    }
    await existing.remove().catch((error) => {
      console.error(`[CisJobs] Failed to remove stale manual scan job ${jobId}:`, error);
    });
  }

  const job = await queue.add(
    'run-baseline-scan',
    {
      type: 'run-baseline-scan',
      baselineId,
      requestedBy: options.requestedBy ?? null,
      deviceIds: normalizedDeviceIds,
      origin: 'manual',
    },
    {
      jobId,
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 },
      attempts: 2,
      backoff: { type: 'exponential', delay: 5000 },
    }
  );

  return String(job.id);
}

export type CisRemediationScheduleResult = {
  queuedActionIds: string[];
  failedActionIds: string[];
};

export async function scheduleCisRemediationWithResult(
  actionIds: string[]
): Promise<CisRemediationScheduleResult> {
  const queue = getCisQueue();
  const uniqueActionIds = Array.from(new Set(actionIds.filter((id) => typeof id === 'string' && id.length > 0)));
  const queuedActionIds: string[] = [];
  const failedActionIds: string[] = [];

  for (const actionId of uniqueActionIds) {
    try {
      // A finished job keeps its id for a while (removeOnComplete), and BullMQ
      // silently ignores an add with an existing id. An action approved again
      // after being returned to pending (queue failure, or the one-time
      // re-approval after the CIS authority upgrade) must get a fresh job.
      const jobId = `cis-remediation-${actionId}`;
      const existing = await queue.getJob(jobId);
      if (existing) {
        const state = await existing.getState();
        if (isReusableState(state)) {
          queuedActionIds.push(actionId);
          continue;
        }
        await existing.remove().catch((error) => {
          console.error(`[CisJobs] Failed to remove stale remediation job ${jobId}:`, error);
        });
      }
      await queue.add(
        'remediate-action',
        {
          type: 'remediate-action',
          actionId,
        },
        {
          jobId,
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 200 },
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        }
      );
      queuedActionIds.push(actionId);
    } catch (error) {
      failedActionIds.push(actionId);
      console.error(`[CisJobs] Failed to queue remediation action ${actionId}:`, error);
      captureException(error);
    }
  }

  return {
    queuedActionIds,
    failedActionIds,
  };
}

export async function scheduleCisRemediation(actionIds: string[]): Promise<number> {
  const result = await scheduleCisRemediationWithResult(actionIds);
  if (result.failedActionIds.length > 0) {
    throw new Error(`Failed to queue ${result.failedActionIds.length} CIS remediation action(s)`);
  }
  return result.queuedActionIds.length;
}

export const __testOnly = {
  REMEDIATION_APPROVAL_MAX_AGE_MS,
  processCisJob,
  requeueApprovedRemediations,
  processRemediationAction,
  processScheduleScans,
  processRunBaselineScan,
};
