/**
 * Software deployment reads shared by routes/software.ts and the AI software
 * tools: the strict parent site-scope predicate, the aggregate status
 * helpers, and the list / summary / get / results queries. Moved verbatim
 * from the GET /software/deployments* handlers so both callers run the same
 * code. `orgId` is always already resolved (resolveScopedOrgId) and the
 * caller runs inside its own request/auth DB context.
 */
import { and, eq, gte, isNotNull, lt, sql, desc, inArray, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import {
  softwareDeployments,
  deploymentResults,
  devices,
  deviceCommands,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { readDeviceWindows } from './deviceWindows';
import { databaseNow, windowReasonOf, type WindowReason } from './policyWindowStart';
import { dateFromSqlValue } from './portal/sqlTimestamp';
import { deploymentResultRestorePointSql } from './restorePointInline';
import { canAccessSite, type UserPermissions } from './permissions';
import { POLICY_WINDOW_SCHEDULE_TYPE, isPolicyWindowScheduleType, type SoftwareDeploymentScheduleType } from './softwareDeploymentScheduleTypes';

/**
 * A software deployment is an indivisible parent: its target metadata and
 * aggregate status describe every child device. Restricted callers may see or
 * mutate it only when it has at least one result and every result still points
 * to a live device in one of their allowed sites.
 *
 * Applied by every deployment-parent route: list, summary, get-by-id, cancel,
 * retry and results. Uniformly, on purpose — a route that resolves the parent
 * without it is an existence oracle for the ones that do.
 *
 * The aliased subqueries name `deployment_id`, `device_id` and `site_id` as raw
 * SQL because Drizzle aliasing inside a `sql` template would not carry the
 * column mapping. They are the physical names declared in
 * `db/schema/software.ts:118-121` (`deployment_results.deployment_id`,
 * `.device_id`) and `db/schema/devices.ts` (`devices.site_id`); a rename there
 * must be mirrored here, and is caught by
 * `__tests__/integration/softwareDeploymentSiteScope.integration.test.ts`,
 * which runs this predicate against real Postgres.
 */
export function softwareDeploymentSiteScopePredicate(
  deploymentIdColumn: typeof softwareDeployments.id,
  permissions: UserPermissions | undefined,
): SQL | undefined {
  const allowedSiteIds = permissions?.allowedSiteIds;
  if (allowedSiteIds === undefined) return undefined;
  if (allowedSiteIds.length === 0) return sql`false`;

  const allowedSites = sql.join(allowedSiteIds.map((siteId) => sql`${siteId}::uuid`), sql`, `);
  return sql`
    EXISTS (
      SELECT 1 FROM ${deploymentResults} AS deployment_scope_result
      WHERE deployment_scope_result.deployment_id = ${deploymentIdColumn}
    )
    AND NOT EXISTS (
      SELECT 1
      FROM ${deploymentResults} AS deployment_scope_result
      LEFT JOIN ${devices} AS deployment_scope_device
        ON deployment_scope_device.id = deployment_scope_result.device_id
      WHERE deployment_scope_result.deployment_id = ${deploymentIdColumn}
        AND (
          deployment_scope_device.id IS NULL
          OR deployment_scope_device.site_id IS NULL
          OR deployment_scope_device.site_id NOT IN (${allowedSites})
        )
    )`;
}

export const SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'completed_with_errors',
  'failed',
  'cancelled',
] as const;

export type SoftwareDeploymentAggregateStatus = (typeof SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES)[number];

/**
 * `schedule` picks the rule: a `policy_window` deployment has its own, below;
 * every other schedule type, and none given, has the one here. `started` is
 * whether the deployment has started (its `dispatched_at` is set).
 */
export function computeSoftwareDeploymentAggregateStatus(
  results: Array<{ status: string; count: number }>,
  schedule?: { scheduleType: string; started: boolean },
): SoftwareDeploymentAggregateStatus {
  const counts = new Map(results.map((result) => [result.status, Number(result.count)]));
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);

  if (schedule && isPolicyWindowScheduleType(schedule.scheduleType)) {
    return policyWindowAggregateStatus(counts, total, schedule.started);
  }

  if (total === 0) return 'pending';

  const pendingCount = counts.get('pending') ?? 0;
  const completedCount = counts.get('completed') ?? 0;
  const failedCount = counts.get('failed') ?? 0;
  const cancelledCount = counts.get('cancelled') ?? 0;
  const inProgressCount = (
    (counts.get('running') ?? 0) +
    (counts.get('paused') ?? 0) +
    (counts.get('downloading') ?? 0) +
    (counts.get('installing') ?? 0) +
    (counts.get('rollback') ?? 0)
  );

  if (inProgressCount > 0) return 'in_progress';
  if (failedCount > 0) {
    return completedCount > 0 ? 'completed_with_errors' : 'failed';
  }
  if (cancelledCount === total) return 'cancelled';
  if (completedCount === total) return 'completed';
  if (pendingCount === total) return 'pending';
  if (pendingCount > 0 && completedCount > 0) return 'in_progress';

  return 'in_progress';
}

/**
 * The devices of a `policy_window` deployment start and end on different days,
 * so it is finished only when every row has ended. Without rows it is
 * cancelled: every device was deleted or left the organization.
 */
function policyWindowAggregateStatus(
  counts: Map<string, number>,
  total: number,
  started: boolean,
): SoftwareDeploymentAggregateStatus {
  if (total === 0) return 'cancelled';
  if ((counts.get('pending') ?? 0) === total && !started) return 'pending';

  const completed = counts.get('completed') ?? 0;
  const cancelled = counts.get('cancelled') ?? 0;
  const failed = counts.get('failed') ?? 0;
  if (completed + cancelled + failed < total) return 'in_progress';
  if (completed === total) return 'completed';
  if (cancelled === total) return 'cancelled';
  return completed > 0 ? 'completed_with_errors' : 'failed';
}

/**
 * `computeSoftwareDeploymentAggregateStatus` as SQL, so a list can be filtered
 * on it. An aggregate over the result rows of ONE deployment (or one fleet
 * request); `status` is their status column, null for a deployment that a left
 * join found no row for. `scheduleType` and `started` hold one value for the
 * whole group: an outer column or an aggregate.
 *
 * The two state one rule: change them together.
 * `__tests__/integration/softwareDeploymentListFilters.integration.test.ts`
 * runs every combination of result statuses through both and compares;
 * `softwareDeploymentPolicyWindowStatus.integration.test.ts` does it for
 * `policy_window`.
 */
export function softwareDeploymentAggregateStatusSql(
  status: SQL,
  schedule: { scheduleType: SQL; started: SQL },
): SQL<SoftwareDeploymentAggregateStatus> {
  return sql<SoftwareDeploymentAggregateStatus>`CASE
    WHEN ${schedule.scheduleType} = ${POLICY_WINDOW_SCHEDULE_TYPE} THEN CASE
      WHEN count(${status}) = 0 THEN 'cancelled'
      WHEN count(*) FILTER (WHERE ${status} <> 'pending') = 0 AND NOT (${schedule.started}) THEN 'pending'
      WHEN count(*) FILTER (WHERE ${status} NOT IN ('completed', 'cancelled', 'failed')) > 0 THEN 'in_progress'
      WHEN count(*) FILTER (WHERE ${status} <> 'completed') = 0 THEN 'completed'
      WHEN count(*) FILTER (WHERE ${status} <> 'cancelled') = 0 THEN 'cancelled'
      WHEN count(*) FILTER (WHERE ${status} = 'completed') > 0 THEN 'completed_with_errors'
      ELSE 'failed'
    END
    WHEN count(*) FILTER (WHERE ${status} IN ('running', 'paused', 'downloading', 'installing', 'rollback')) > 0 THEN 'in_progress'
    WHEN count(*) FILTER (WHERE ${status} = 'failed') > 0 THEN
      CASE WHEN count(*) FILTER (WHERE ${status} = 'completed') > 0 THEN 'completed_with_errors' ELSE 'failed' END
    WHEN count(*) FILTER (WHERE ${status} <> 'pending') = 0 THEN 'pending'
    WHEN count(*) FILTER (WHERE ${status} <> 'cancelled') = 0 THEN 'cancelled'
    WHEN count(*) FILTER (WHERE ${status} <> 'completed') = 0 THEN 'completed'
    ELSE 'in_progress'
  END`;
}

/**
 * The aggregate status of the outer `software_deployments` row. Its columns
 * are written table-qualified (`${softwareDeployments}.id`): Drizzle renders a
 * bare column unqualified in a select field, and it would then resolve inside
 * the subquery.
 */
export function softwareDeploymentStatusSql(): SQL<SoftwareDeploymentAggregateStatus> {
  return sql<SoftwareDeploymentAggregateStatus>`(
    SELECT ${softwareDeploymentAggregateStatusSql(sql`status_result.status`, {
      scheduleType: sql`${softwareDeployments}.schedule_type`,
      started: sql`${softwareDeployments}.dispatched_at IS NOT NULL`,
    })}
    FROM ${deploymentResults} AS status_result
    WHERE status_result.deployment_id = ${softwareDeployments}.id
  )`;
}

/**
 * Per-status result counts for one deployment, folded into the five buckets
 * the UI progress bars care about (raw agent-side statuses like 'downloading'
 * and 'installing' land in `inProgress`). `total` is the device count.
 */
export interface SoftwareDeploymentStatusCounts {
  pending: number;
  /**
   * How many of `pending` wait for their maintenance window; a part of it, not
   * a number beside it. Only a `policy_window` deployment has it.
   */
  waiting?: number;
  inProgress: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
}

export function emptyStatusCounts(): SoftwareDeploymentStatusCounts {
  return { pending: 0, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 0 };
}

export function summarizeStatusCounts(
  groups: Array<{ status: string; count: number }>,
): SoftwareDeploymentStatusCounts {
  const counts = emptyStatusCounts();
  for (const { status, count } of groups) {
    const n = Number(count);
    counts.total += n;
    switch (status) {
      case 'pending':
      case 'draft':
        counts.pending += n;
        break;
      case 'completed':
        counts.completed += n;
        break;
      case 'failed':
        counts.failed += n;
        break;
      case 'cancelled':
        counts.cancelled += n;
        break;
      default:
        // running / paused / downloading / installing / rollback
        counts.inProgress += n;
    }
  }
  return counts;
}

export interface DeploymentStatusEntry {
  status: SoftwareDeploymentAggregateStatus;
  counts: SoftwareDeploymentStatusCounts;
}

/** What the status of a deployment depends on beside its result rows. */
export type DeploymentStatusInput = Pick<
  typeof softwareDeployments.$inferSelect,
  'id' | 'scheduleType' | 'dispatchedAt'
>;

export async function getDeploymentStatusMap(deployments: DeploymentStatusInput[]) {
  if (deployments.length === 0) {
    return new Map<string, DeploymentStatusEntry>();
  }

  const rows = await db
    .select({
      deploymentId: deploymentResults.deploymentId,
      status: deploymentResults.status,
      count: sql<number>`count(*)::int`,
      waiting: sql<number>`(count(*) FILTER (WHERE ${deploymentResults.status} = 'pending' AND ${deploymentResults.windowNextCheckAt} IS NOT NULL))::int`,
    })
    .from(deploymentResults)
    .where(inArray(deploymentResults.deploymentId, deployments.map((deployment) => deployment.id)))
    .groupBy(deploymentResults.deploymentId, deploymentResults.status);

  const grouped = new Map<string, Array<{ status: string; count: number; waiting: number }>>();
  for (const row of rows) {
    const bucket = grouped.get(row.deploymentId) ?? [];
    bucket.push({ status: row.status, count: Number(row.count), waiting: Number(row.waiting) });
    grouped.set(row.deploymentId, bucket);
  }

  const statusMap = new Map<string, DeploymentStatusEntry>();
  for (const { id, scheduleType, dispatchedAt } of deployments) {
    const groups = grouped.get(id) ?? [];
    const counts = summarizeStatusCounts(groups);
    if (isPolicyWindowScheduleType(scheduleType)) {
      counts.waiting = groups.reduce((sum, group) => sum + (group.status === 'pending' ? group.waiting : 0), 0);
    }
    statusMap.set(id, {
      status: computeSoftwareDeploymentAggregateStatus(groups, { scheduleType, started: dispatchedAt != null }),
      counts,
    });
  }

  return statusMap;
}
// Known deployment_results statuses (deploymentStatusEnum minus 'draft', which
// results never take — they default to 'pending' at insert).
export const DEPLOYMENT_RESULT_STATUSES = [
  'pending',
  'running',
  'paused',
  'downloading',
  'installing',
  'completed',
  'failed',
  'cancelled',
  'rollback',
] as const;

export type DeploymentResultStatus = (typeof DEPLOYMENT_RESULT_STATUSES)[number];

/** The status and period filters of a deployment list; an instant carries its zone. */
export const deploymentListFilterFields = {
  status: z.enum(SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES).optional(),
  createdFrom: z.string().datetime({ offset: true }).transform((value) => new Date(value)).optional(),
  createdBefore: z.string().datetime({ offset: true }).transform((value) => new Date(value)).optional(),
};

export { SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES, type SoftwareDeploymentScheduleType } from './softwareDeploymentScheduleTypes';

/** Common inputs of the deployment reads: the caller and its resolved org. */
type DeploymentReadScope = {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  orgId: string;
};

/**
 * GET /deployments — one page of the org's deployments (strict parent site
 * scope), each enriched with its computed aggregate status and counts.
 *
 * The filters apply to every deployment of the org, not to the page: one
 * `where` serves the rows and the total, so the total is the number of
 * deployments of exactly that filter. `createdFrom` is included,
 * `createdBefore` is not.
 */
export async function listSoftwareDeployments(params: DeploymentReadScope & {
  status?: SoftwareDeploymentAggregateStatus;
  scheduleType?: SoftwareDeploymentScheduleType;
  createdFrom?: Date;
  createdBefore?: Date;
  page: number;
  limit: number;
}) {
  const { permissions, orgId, status, scheduleType, createdFrom, createdBefore, page, limit } = params;
  const offset = (page - 1) * limit;

  const where = and(
    eq(softwareDeployments.orgId, orgId),
    softwareDeploymentSiteScopePredicate(
      softwareDeployments.id,
      permissions,
    ),
    scheduleType && eq(softwareDeployments.scheduleType, scheduleType),
    createdFrom && gte(softwareDeployments.createdAt, createdFrom),
    createdBefore && lt(softwareDeployments.createdAt, createdBefore),
    status && sql`${softwareDeploymentStatusSql()} = ${status}`,
  );
  const [items, countRows] = await Promise.all([
    db.select().from(softwareDeployments)
      .where(where)
      .orderBy(desc(softwareDeployments.createdAt), desc(softwareDeployments.id))
      .limit(limit)
      .offset(offset),
    db.select({ count: sql<number>`count(*)::int` })
      .from(softwareDeployments)
      .where(where),
  ]);

  const statusMap = await getDeploymentStatusMap(items);
  const enrichedItems = items.map((item) => {
    const entry = statusMap.get(item.id);
    return {
      ...item,
      // #13183: the fleet request that made this row; null for every other deployment.
      requestId: item.requestId ?? null,
      status: entry?.status ?? 'pending',
      counts: entry?.counts ?? emptyStatusCounts(),
    };
  });

  return {
    data: enrichedItems,
    pagination: { page, limit, total: Number(countRows[0]?.count ?? 0) }
  };
}

/**
 * GET /deployments/summary — aggregate counts for the overview cards.
 *
 * One grouped query: deployments LEFT JOIN results, grouped by
 * (deployment, result status). A deployment with no result rows still
 * appears (status NULL, count 0). The aggregate status per deployment is
 * then derived in JS with the same computeSoftwareDeploymentAggregateStatus
 * used everywhere else — no N+1, no per-deployment queries.
 */
export async function getSoftwareDeploymentSummary(params: DeploymentReadScope): Promise<{
  active: number;
  scheduled: number;
  completedLast7d: number;
  failedLast7d: number;
}> {
  const { permissions, orgId } = params;

  const rows = await db
    .select({
      deploymentId: softwareDeployments.id,
      scheduleType: softwareDeployments.scheduleType,
      dispatchedAt: softwareDeployments.dispatchedAt,
      createdAt: softwareDeployments.createdAt,
      status: deploymentResults.status,
      count: sql<number>`count(${deploymentResults.id})::int`,
      lastCompletedAt: sql<string | Date | null>`max(${deploymentResults.completedAt})`,
    })
    .from(softwareDeployments)
    .leftJoin(deploymentResults, eq(deploymentResults.deploymentId, softwareDeployments.id))
    .where(and(
      eq(softwareDeployments.orgId, orgId),
      softwareDeploymentSiteScopePredicate(
        softwareDeployments.id,
        permissions,
      ),
    ))
    .groupBy(
      softwareDeployments.id,
      softwareDeployments.scheduleType,
      softwareDeployments.dispatchedAt,
      softwareDeployments.createdAt,
      deploymentResults.status,
    );

  type SummaryAccumulator = {
    scheduleType: string;
    dispatchedAt: unknown;
    createdAt: unknown;
    groups: Array<{ status: string; count: number }>;
    /** epoch ms of max(deployment_results.completed_at); 0 = none */
    lastCompletedAt: number;
  };
  const byDeployment = new Map<string, SummaryAccumulator>();
  for (const row of rows) {
    let entry = byDeployment.get(row.deploymentId);
    if (!entry) {
      entry = {
        scheduleType: row.scheduleType,
        dispatchedAt: row.dispatchedAt,
        createdAt: row.createdAt,
        groups: [],
        lastCompletedAt: 0,
      };
      byDeployment.set(row.deploymentId, entry);
    }
    if (row.status != null) {
      entry.groups.push({ status: row.status, count: Number(row.count) });
    }
    if (row.lastCompletedAt) {
      const t = dateFromSqlValue(row.lastCompletedAt as string | Date).getTime();
      if (Number.isFinite(t) && t > entry.lastCompletedAt) entry.lastCompletedAt = t;
    }
  }

  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  let active = 0;
  let scheduled = 0;
  let completedLast7d = 0;
  let failedLast7d = 0;
  for (const entry of byDeployment.values()) {
    const policyWindow = isPolicyWindowScheduleType(entry.scheduleType);
    const aggregate = computeSoftwareDeploymentAggregateStatus(entry.groups, {
      scheduleType: entry.scheduleType,
      started: Boolean(entry.dispatchedAt),
    });
    const terminal =
      aggregate === 'completed' ||
      aggregate === 'completed_with_errors' ||
      aggregate === 'failed' ||
      aggregate === 'cancelled';

    // A policy window deployment counts by its status alone: its devices can end
    // before the first one started.
    if (policyWindow ? aggregate === 'pending' : !entry.dispatchedAt) {
      // Awaiting the scheduler. A deployment cancelled before it ever
      // dispatched is terminal and must not count as "scheduled" forever.
      if (!terminal) scheduled++;
      continue;
    }
    if (!terminal) {
      // Dispatched with at least one pending/in-progress result.
      active++;
      continue;
    }
    // Terminal reference time: max(deployment_results.completed_at) is the
    // moment the last device finished — the cheapest correct "when did this
    // deployment end" already produced by the grouped query. Fallback to
    // createdAt for degenerate rows that never got a completed_at.
    const refTime = entry.lastCompletedAt
      || new Date(entry.createdAt as string | Date).getTime();
    if (refTime >= sevenDaysAgo) {
      if (aggregate === 'completed') completedLast7d++;
      else if (aggregate === 'failed' || aggregate === 'completed_with_errors') failedLast7d++;
      // 'cancelled' deliberately counts in neither 7d bucket.
    }
  }

  return { active, scheduled, completedLast7d, failedLast7d };
}

/**
 * Load one deployment parent under the strict site-scope predicate. Null when
 * it does not exist, belongs to another org, or is outside the caller's sites
 * — every deployment-parent route treats all three as 404. `lock` also takes the
 * row FOR NO KEY UPDATE until the caller's transaction ends, and returns it as
 * it is once the lock is held.
 */
export async function loadScopedSoftwareDeployment(params: {
  permissions: UserPermissions | undefined;
  orgId: string;
  deploymentId: string;
  lock?: boolean;
}): Promise<typeof softwareDeployments.$inferSelect | null> {
  const { permissions, orgId, deploymentId: id, lock = false } = params;
  const query = db.select().from(softwareDeployments)
    .where(and(
      eq(softwareDeployments.id, id),
      eq(softwareDeployments.orgId, orgId),
      softwareDeploymentSiteScopePredicate(
        softwareDeployments.id,
        permissions,
      ),
    ));
  const [deployment] = await (lock ? query.for('no key update') : query);
  return deployment ?? null;
}

/**
 * GET /deployments/:id — the deployment with its computed aggregate status and
 * counts, or null when not found / out of scope.
 */
export async function getSoftwareDeployment(params: DeploymentReadScope & { deploymentId: string }) {
  const deployment = await loadScopedSoftwareDeployment(params);
  if (!deployment) return null;

  const statusMap = await getDeploymentStatusMap([deployment]);
  const entry = statusMap.get(deployment.id);

  return {
    ...deployment,
    status: entry?.status ?? 'pending',
    counts: entry?.counts ?? emptyStatusCounts(),
  };
}

/** What a `policy_window` row stores, with what its last command says. */
type PolicyWindowColumns = {
  nextCheckAt: Date | null; opensAt: Date | null; closesAt: Date | null; waitUntil: Date | null; dispatchedAt: Date | null; cancelRequestedAt: Date | null;
  commandStatus: string | null; commandDeliverBy: Date | null; commandAnswer: string | null;
};

/** The fields of a `policy_window` deployment in a row of the results read. Rows of the other schedules do not have them. */
export interface PolicyWindowResultFields {
  /** The device waits for its window: nothing is queued for it. */
  waiting: boolean;
  /** The window of the last check, as ISO times in the answer. Both or none: null when there is no window to show. */
  windowOpensAt: Date | null;
  windowClosesAt: Date | null;
  /** The zone of the window that applies now. Null when no policy gives one, and for a device that does not wait. */
  windowTimezone: string | null;
  /** When the device stops waiting. */
  waitUntil: Date;
  windowReason: WindowReason | null;
  /** The device waits again, because its last install was not begun while the window was open. */
  missedWindow: boolean;
  /** A person cancelled when the install was with the device already, and its outcome is not known yet. */
  cancelRequested: boolean;
}

/**
 * The one place that turns the window columns into an answer. They hold marks as
 * well as dates: only two dates together are a window to show.
 */
export function policyWindowFieldsOf(
  row: { status: string; deviceCommandId: string | null; completedAt: Date | null; sentAt: Date | null },
  stored: PolicyWindowColumns & { waitUntil: Date },
  found: { now: Date; timezone: string | null },
): PolicyWindowResultFields {
  const waiting = isWaitingRow(row.status, stored);
  const hasWindow = stored.opensAt !== null && stored.closesAt !== null;
  const command = stored.commandStatus === null ? null : {
    status: stored.commandStatus, executedAt: row.sentAt, deliverBy: stored.commandDeliverBy, result: { status: stored.commandAnswer },
  };
  return {
    waiting,
    windowOpensAt: hasWindow ? stored.opensAt : null,
    windowClosesAt: hasWindow ? stored.closesAt : null,
    windowTimezone: waiting ? found.timezone : null,
    waitUntil: stored.waitUntil,
    windowReason: windowReasonOf({
      status: row.status as DeploymentResultStatus, deviceCommandId: row.deviceCommandId, completedAt: row.completedAt, dispatchedAt: stored.dispatchedAt,
      windowNextCheckAt: stored.nextCheckAt, windowWaitUntil: stored.waitUntil, windowOpensAt: stored.opensAt, windowClosesAt: stored.closesAt,
    }, command, found.now),
    // Set when an install was queued for this attempt; a retry empties it.
    missedWindow: waiting && stored.dispatchedAt !== null,
    cancelRequested: row.status === 'pending' && stored.cancelRequestedAt !== null,
  };
}

const isWaitingRow = (status: string, stored: Pick<PolicyWindowColumns, 'nextCheckAt'>): boolean => status === 'pending' && stored.nextCheckAt !== null;

type StoredResult = Parameters<typeof policyWindowFieldsOf>[0] & { deviceId: string; policyWindow: PolicyWindowColumns | null };

/**
 * The rows of one page as they are answered. The zone is read for the waiting
 * rows of the page only, in the caller's context. What a waiting row still says
 * of its last command (sent, stage, queued) is over and not shown.
 */
async function withPolicyWindowFields<Row extends StoredResult>(
  rows: readonly Row[],
): Promise<Array<Omit<Row, 'policyWindow'> & Partial<PolicyWindowResultFields>>> {
  const waiting = rows.filter((row) => row.policyWindow?.waitUntil && isWaitingRow(row.status, row.policyWindow));
  const now = waiting.length > 0 ? await databaseNow() : new Date();
  const windows = waiting.length > 0 ? await readDeviceWindows(waiting.map((row) => row.deviceId), now) : null;
  return rows.map(({ policyWindow: stored, ...row }) => {
    if (!stored?.waitUntil) return row;
    const fields = policyWindowFieldsOf(row, { ...stored, waitUntil: stored.waitUntil }, { now, timezone: windows?.get(row.deviceId)?.timezone ?? null });
    return { ...row, ...(fields.waiting ? { queuedOffline: false, sentAt: null, agentStage: null, agentStageAt: null } : {}), ...fields };
  });
}

/**
 * GET /deployments/:id/results — one page of per-device results (hostname,
 * restore point, queued-offline and in-flight signals), or null when the
 * parent is not found / out of scope.
 */
export async function listSoftwareDeploymentResults(params: DeploymentReadScope & {
  deploymentId: string;
  status?: DeploymentResultStatus;
  /** Only the devices that wait for a window; `total` counts those. */
  waiting?: boolean;
  limit: number;
  offset: number;
}) {
  const { permissions, orgId, deploymentId: id, limit, offset } = params;

  // Strict parent, same as list/summary/get/cancel. The per-device result
  // narrowing below is not sufficient on its own: without this the parent
  // still resolves for a site-restricted caller, so a deployment that
  // `GET /deployments/:id` refuses to show is still confirmed to exist here
  // (returning 200 with an empty page) — an existence oracle around the
  // gate.
  const deployment = await loadScopedSoftwareDeployment(params);
  if (!deployment) return null;

  const conditions: SQL[] = [eq(deploymentResults.deploymentId, id)];
  if (params.status) {
    conditions.push(eq(deploymentResults.status, params.status));
  }
  if (params.waiting) {
    conditions.push(eq(deploymentResults.status, 'pending'), isNotNull(deploymentResults.windowNextCheckAt));
  }
  // Site is an app-layer concept only — RLS doesn't defend it — so a
  // site-restricted caller must not see per-device results (hostname, exit
  // code, output) for devices in sites outside their allowlist (#864/#868).
  if (permissions?.allowedSiteIds) {
    const orgDevices = await db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(eq(devices.orgId, orgId));
    const siteAllowedDeviceIds = orgDevices
      .filter((device) => typeof device.siteId === 'string' && canAccessSite(permissions, device.siteId))
      .map((device) => device.id);
    if (siteAllowedDeviceIds.length === 0) {
      return { data: [], total: 0 };
    }
    conditions.push(inArray(deploymentResults.deviceId, siteAllowedDeviceIds));
  }
  const whereClause = and(...conditions);

  // The rows of the page first: devices for the hostname (the UI must not render
  // UUIDs or N+1-fetch device names), which is also the order. Their commands are
  // joined after the limit, still in one statement. An open page reads this every
  // few seconds, and device_commands must not be read for the other rows.
  const page = db.select({
    id: deploymentResults.id,
    deploymentId: deploymentResults.deploymentId,
    deviceId: deploymentResults.deviceId,
    status: deploymentResults.status,
    startedAt: deploymentResults.startedAt,
    completedAt: deploymentResults.completedAt,
    exitCode: deploymentResults.exitCode,
    output: deploymentResults.output,
    errorMessage: deploymentResults.errorMessage,
    retryCount: deploymentResults.retryCount,
    deviceCommandId: deploymentResults.deviceCommandId,
    windowNextCheckAt: deploymentResults.windowNextCheckAt,
    windowOpensAt: deploymentResults.windowOpensAt,
    windowClosesAt: deploymentResults.windowClosesAt,
    windowWaitUntil: deploymentResults.windowWaitUntil,
    dispatchedAt: deploymentResults.dispatchedAt,
    cancelRequestedAt: deploymentResults.cancelRequestedAt,
    hostname: devices.hostname,
    deviceDisplayName: devices.displayName,
  })
    .from(deploymentResults)
    .leftJoin(devices, eq(deploymentResults.deviceId, devices.id))
    .where(whereClause)
    .orderBy(devices.hostname, deploymentResults.deviceId, deploymentResults.id)
    .limit(limit)
    .offset(offset)
    .as('page');

  // device_commands for the derived queuedOffline flag — a result still
  // 'pending' whose offline-queued command has not been claimed by the agent yet
  // ("queued — device offline", not a misleading in-progress spinner). COALESCE
  // folds the NULLs of the left join (WS-dispatched rows have no linked command)
  // to false.
  const [results, countRows] = await Promise.all([
    db.select({
      id: page.id,
      deploymentId: page.deploymentId,
      deviceId: page.deviceId,
      status: page.status,
      startedAt: page.startedAt,
      completedAt: page.completedAt,
      exitCode: page.exitCode,
      output: page.output,
      errorMessage: page.errorMessage,
      retryCount: page.retryCount,
      deviceCommandId: page.deviceCommandId,
      hostname: page.hostname,
      deviceDisplayName: page.deviceDisplayName,
      // #4759 — newest System Restore ledger row for this device's install
      // (NULL when Breeze never asked). Drives the inline badge.
      restorePoint: deploymentResultRestorePointSql(page.deploymentId, page.deviceId),
      queuedOffline: sql<boolean>`coalesce(${page.status} = 'pending' and ${page.deviceCommandId} is not null and ${deviceCommands.status} = 'pending', false)`,
      // #3578 in-flight signals, read off the same join. sentAt is when the
      // command was handed to the agent (WS push or poll claim) — the
      // server's own stamp, so it works for every agent version. agentStage/
      // agentStageAt are the last stage the agent reported
      // (services/commandProgress.ts); NULL from agents that predate it.
      sentAt: deviceCommands.executedAt,
      agentStage: deviceCommands.progressStage,
      agentStageAt: deviceCommands.progressAt,
      // What withPolicyWindowFields takes, and never returns.
      policyWindow: {
        nextCheckAt: page.windowNextCheckAt,
        opensAt: page.windowOpensAt,
        closesAt: page.windowClosesAt,
        waitUntil: page.windowWaitUntil,
        dispatchedAt: page.dispatchedAt,
        cancelRequestedAt: page.cancelRequestedAt,
        commandStatus: deviceCommands.status,
        commandDeliverBy: deviceCommands.deliverBy,
        // Only the part that says whether the device answered: a result can be large.
        commandAnswer: sql<string | null>`${deviceCommands.result}->>'status'`,
      },
    })
      .from(page)
      .leftJoin(deviceCommands, eq(page.deviceCommandId, deviceCommands.id))
      .orderBy(page.hostname, page.deviceId, page.id),
    db.select({ count: sql<number>`count(*)::int` })
      .from(deploymentResults)
      .where(whereClause),
  ]);

  return { data: await withPolicyWindowFields(results), total: Number(countRows[0]?.count ?? 0) };
}
