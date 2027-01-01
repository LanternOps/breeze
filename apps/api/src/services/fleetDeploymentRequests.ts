/**
 * #13183 — fleet software deployment requests: one partner-owned package to
 * partner-wide device groups, one deployment per organization (more when a
 * package-manager item splits by platform), every row joined by the
 * client-made `request_id`.
 *
 * Create (`createFleetDeploymentRequest`), on a route with no ambient request
 * transaction (middleware/selfManagedDbContextRoutes.ts):
 *  1. A Redis lock per request id (`SET NX PX`, random token, renewed while
 *     held, released by token; pattern services/uploadSessionLock.ts). Not
 *     taken → 409 DEPLOYMENT_REQUEST_IN_PROGRESS; Redis unavailable → 503.
 *     It never proceeds unlocked.
 *  2. In one short read context: the package check, the reuse pre-check (a
 *     row of this request id with another package, type, schedule type or
 *     sender → 409 DEPLOYMENT_REQUEST_ID_REUSED) and target resolution.
 *     For `policy_window` the running servers are asked next, once, outside
 *     that context: not ready → 409 SERVERS_UPDATING for the whole request.
 *     The create of each organization asks again.
 *  3. Per organization, sorted by id, in sequence, each in its own
 *     transaction (`commitThenDeliverWithAuth`, pushes sent after commit): the
 *     first statement is an advisory lock on the request id, then the reuse
 *     check runs again. It holds also when the Redis lock was lost: rows of
 *     another request → 409 as in 2 when this call made nothing, else this
 *     and the remaining organizations are `not_created` with that text. Then
 *     an advisory lock on (request id, org), the one lock an earlier version
 *     takes too, and that org's rows of the request are read (found →
 *     `existing`), else the shared create path runs with that org's devices.
 *     A thrown create rolls back that org only and is `not_created` with a fixed message, audited as
 *     `software.deployment_request.org_failed`; a retry with the same request
 *     id creates only the organizations without rows.
 *  4. 201 when some organization has a deployment; 200 `success: false` with
 *     every outcome when none has.
 *
 * Reads (`list`, `get`) run in the caller's context and are kept to the
 * organizations the caller can access.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PolicyWindowCounts } from '@breeze/shared';
import { db } from '../db';
import { deploymentResults, organizations, softwareDeployments, softwareInstallMethods } from '../db/schema';
import { withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import type { RouteAuditInput } from './auditEvents';
import {
  checkFleetPackage,
  resolveFleetDeploymentTargets,
  type FleetDeploymentPayload,
  type FleetDeploymentPreviewPayload,
} from './fleetDeploymentTargets';
import type { UserPermissions } from './permissions';
import { countPolicyWindowsByGroup } from './policyWindowPreview';
import { getRedis } from './redis';
import { serverFeatureReady } from './serverFeatures';
import { pgErrorCode } from '../utils/pgErrors';
import {
  commitThenDeliverWithAuth,
  createSoftwareDeploymentFromRequest,
  getDeploymentStatusMap,
  type CreateDeploymentPayload,
} from './softwareDeploymentOps';
import {
  computeSoftwareDeploymentAggregateStatus,
  emptyStatusCounts,
  softwareDeploymentAggregateStatusSql,
  summarizeStatusCounts,
  type SoftwareDeploymentAggregateStatus,
  type SoftwareDeploymentStatusCounts,
} from './softwareDeploymentQueries';
import { POLICY_WINDOW_SCHEDULE_TYPE, isPolicyWindowScheduleType } from './softwareDeploymentScheduleTypes';

export type FleetOrgOutcomeKind = 'created' | 'existing' | 'failed' | 'not_created';

export interface FleetOrgOutcome {
  orgId: string;
  orgName: string;
  outcome: FleetOrgOutcomeKind;
  deploymentIds: string[];
  deviceCount: number;
  message?: string;
  /** Only for a `policy_window` deployment that this call created: its devices by the window they have now. */
  windows?: PolicyWindowCounts;
}

export type FleetServiceResult = {
  status: 200 | 201 | 400 | 403 | 404 | 409 | 503;
  body: Record<string, unknown>;
};

/** Stored and returned for an organization whose transaction failed; never the driver's message. */
export const FLEET_ORG_NOT_CREATED_MESSAGE =
  'The deployment could not be created in this organization. Send the request again to retry it.';

// ---------------------------------------------------------------------------
// Request lock
// ---------------------------------------------------------------------------

const LOCK_TTL_MS = 30_000;
const LOCK_RENEW_MS = 10_000;
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

/** Per partner, so another partner can never hold (or block) this partner's request id. */
export const fleetRequestLockKey = (partnerId: string, requestId: string): string =>
  `breeze:fleet-deploy-request:${partnerId}:${requestId}`;

/** What a failure log may carry: never the message, which for a driver error holds the query and its parameters. */
function errorSummary(err: unknown): string {
  const name = err instanceof Error ? err.name : 'unknown error';
  const code = pgErrorCode(err);
  return code ? `${name} (SQLSTATE ${code})` : name;
}

type LockOutcome<T> = { kind: 'held'; value: T } | { kind: 'busy' } | { kind: 'unavailable' };

/**
 * Run `fn` holding the request's lock. It serialises calls with one request
 * id; it does not fence. The advisory locks and the reads after them in each
 * organization's transaction do: one request per id, one set of rows per
 * organization.
 */
async function withFleetRequestLock<T>(partnerId: string, requestId: string, fn: () => Promise<T>): Promise<LockOutcome<T>> {
  const redis = getRedis();
  if (!redis) {
    console.error(`[fleetDeploymentRequests] request ${requestId}: no Redis connection for the request lock`);
    return { kind: 'unavailable' };
  }
  const key = fleetRequestLockKey(partnerId, requestId);
  const token = randomUUID();
  let answer: unknown;
  try {
    answer = await redis.set(key, token, 'PX', LOCK_TTL_MS, 'NX');
  } catch (err) {
    console.error(`[fleetDeploymentRequests] request ${requestId}: request lock unavailable: ${errorSummary(err)}`);
    // The SET may still have landed; take it back rather than block the id for a TTL.
    redis.eval(RELEASE, 1, key, token).catch(() => undefined);
    return { kind: 'unavailable' };
  }
  if (answer !== 'OK') return { kind: 'busy' };

  const renew = setInterval(() => {
    redis.eval(RENEW, 1, key, token, LOCK_TTL_MS).then(
      (renewed) => {
        // A second call with this id may now run beside this one; the advisory
        // locks still keep the id to one request and each organization's rows single.
        if (renewed !== 1) console.warn(`[fleetDeploymentRequests] request ${requestId}: request lock lost before the request finished`);
      },
      (err) => console.warn(`[fleetDeploymentRequests] request ${requestId}: request lock not renewed: ${errorSummary(err)}`),
    );
  }, LOCK_RENEW_MS);
  renew.unref?.();
  try {
    return { kind: 'held', value: await fn() };
  } finally {
    clearInterval(renew);
    try {
      await redis.eval(RELEASE, 1, key, token);
    } catch (err) {
      // It expires by itself within the TTL; until then a resend answers 409.
      console.warn(`[fleetDeploymentRequests] request ${requestId}: request lock not released: ${errorSummary(err)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

type EarlierRow = {
  softwareVersionId: string | null;
  methodCatalogId: string | null;
  deploymentType: string;
  scheduleType: string;
  createdBy: string | null;
};

/** True when an earlier row of this request id was made for the same package, type and sender. The schedule type is compared beside it. */
function sameRequest(row: EarlierRow, payload: FleetDeploymentPayload, createdBy: string | null): boolean {
  const samePackage = payload.softwareVersionId
    ? row.softwareVersionId === payload.softwareVersionId
    : row.softwareVersionId === null && row.methodCatalogId === payload.catalogId;
  return samePackage && row.deploymentType === payload.deploymentType && row.createdBy === createdBy;
}

/**
 * Why this request id cannot be used for `payload`, or null. Looks at the rows
 * of every organization: the remaining ones must not get another schedule.
 * Distinct, because a request has the same values in each organization.
 */
async function requestIdReuse(payload: FleetDeploymentPayload, createdBy: string | null): Promise<string | null> {
  const earlier: EarlierRow[] = await db
    .selectDistinct({
      softwareVersionId: softwareDeployments.softwareVersionId,
      methodCatalogId: softwareInstallMethods.catalogId,
      deploymentType: softwareDeployments.deploymentType,
      scheduleType: softwareDeployments.scheduleType,
      createdBy: softwareDeployments.createdBy,
    })
    .from(softwareDeployments)
    .leftJoin(softwareInstallMethods, eq(softwareInstallMethods.id, softwareDeployments.installMethodId))
    .where(eq(softwareDeployments.requestId, payload.requestId));
  if (earlier.some((row) => !sameRequest(row, payload, createdBy))) {
    return 'This request id was already used for another package, deployment type or user. Start a new request.';
  }
  if (earlier.some((row) => row.scheduleType !== payload.scheduleType)) {
    return 'This request id was already used with another schedule type. Start a new request.';
  }
  return null;
}

const reusedRefusal = (error: string, requestId: string): FleetServiceResult =>
  ({ status: 409, body: { error, code: 'DEPLOYMENT_REQUEST_ID_REUSED', requestId } });

function byOrgName(a: FleetOrgOutcome, b: FleetOrgOutcome): number {
  return a.orgName.localeCompare(b.orgName) || a.orgId.localeCompare(b.orgId);
}

/** The deployment ids a create result carries: every row of a split, or the one version-path row. */
function resultDeploymentIds(body: Record<string, unknown>): string[] {
  const deployments = body.deployments as Array<{ id?: unknown }> | undefined;
  if (Array.isArray(deployments)) return deployments.map((row) => row.id).filter((id): id is string => typeof id === 'string');
  const id = (body.data as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? [id] : [];
}

/**
 * The answer of a single create while not every running server is known to
 * support waiting devices (services/softwareDeploymentOps.ts), for the whole
 * request. Null: go on. The reason is for the operator's log only.
 */
async function refusalWhileServersUpdate(payload: FleetDeploymentPayload): Promise<FleetServiceResult | null> {
  if (!isPolicyWindowScheduleType(payload.scheduleType)) return null;
  const ready = await serverFeatureReady('policy_window');
  if (ready.ok) return null;
  console.warn(`[fleetDeploymentRequests] request ${payload.requestId}: refused, because not every running server is known to support policy_window deployments: ${ready.reason}`);
  return { status: 409, body: { code: 'SERVERS_UPDATING', error: 'The servers are being updated. Try again in a few minutes.' } };
}

export async function createFleetDeploymentRequest(input: {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  partnerId: string;
  payload: FleetDeploymentPayload;
  createdBy: string | null;
  audit: (event: RouteAuditInput) => void;
}): Promise<FleetServiceResult> {
  // As the database keeps them: the two locks and the reuse check compare text,
  // and the same request in capital letters is the same request.
  const payload: FleetDeploymentPayload = {
    ...input.payload,
    requestId: input.payload.requestId.toLowerCase(),
    softwareVersionId: input.payload.softwareVersionId?.toLowerCase(),
    catalogId: input.payload.catalogId?.toLowerCase(),
  };
  const { requestId } = payload;
  const locked = await withFleetRequestLock(input.partnerId, requestId, () => createUnderLock({ ...input, payload }));
  if (locked.kind === 'busy') {
    return {
      status: 409,
      body: {
        error: 'This fleet deployment request is still being processed. Wait for it to finish, then send it again.',
        code: 'DEPLOYMENT_REQUEST_IN_PROGRESS',
        requestId,
      },
    };
  }
  if (locked.kind === 'unavailable') {
    return { status: 503, body: { error: 'Fleet deployments are unavailable right now. Try again shortly.', requestId } };
  }
  return locked.value;
}

async function createUnderLock(input: {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  partnerId: string;
  payload: FleetDeploymentPayload;
  createdBy: string | null;
  audit: (event: RouteAuditInput) => void;
}): Promise<FleetServiceResult> {
  const { auth, permissions, partnerId, payload, createdBy, audit } = input;
  const { requestId } = payload;

  type Plan = { refusal: FleetServiceResult } | { targets: Extract<Awaited<ReturnType<typeof resolveFleetDeploymentTargets>>, { ok: true }> };
  const plan = await withAuthDbAccessContext(auth, async (): Promise<Plan> => {
    const pkg = await checkFleetPackage(payload, partnerId);
    if (!pkg.ok) return { refusal: { status: pkg.status, body: { error: pkg.error, code: pkg.code } } as FleetServiceResult };

    const reuse = await requestIdReuse(payload, createdBy);
    if (reuse) return { refusal: reusedRefusal(reuse, requestId) };

    const targets = await resolveFleetDeploymentTargets({ auth, partnerId, partnerGroupIds: payload.partnerGroupIds });
    if (!targets.ok) {
      const { ok: _ok, status, ...body } = targets;
      return { refusal: { status, body } as FleetServiceResult };
    }
    return { targets };
  });
  if ('refusal' in plan) return plan.refusal;
  const { targets } = plan;

  // Outside the context above: it waits for Redis, and no transaction should.
  const updating = await refusalWhileServersUpdate(payload);
  if (updating) return updating;

  const partnerGroupIds = [...new Set(payload.partnerGroupIds.map((id) => id.toLowerCase()))];
  const fleetDetails = { requestId, partnerGroupIds };
  // Every audit the shared create path writes for this request names it.
  const requestAudit = (event: RouteAuditInput) =>
    audit({ ...event, details: { ...(event.details ?? {}), ...fleetDetails } });

  const outcomes: FleetOrgOutcome[] = [];
  /** Set once an organization's transaction finds rows of another request under this id. */
  let reused = null as string | null;
  for (const orgId of [...targets.byOrg.keys()].sort()) {
    const deviceIds = targets.byOrg.get(orgId)!;
    const orgName = targets.orgNames.get(orgId) ?? orgId;
    const base = { orgId, orgName, deviceCount: deviceIds.length };
    const notCreated = (message: string): FleetOrgOutcome => ({ ...base, outcome: 'not_created', deploymentIds: [], message });
    if (reused) outcomes.push(notCreated(reused));
    else try {
      const outcome = await commitThenDeliverWithAuth(auth, async (deliveries) => {
        // First statement: one transaction per request id at a time, in any
        // organization. What the one before committed is visible to the read.
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`fleet-deployment-request:${requestId}`}, 0))`);
        const reuse = await requestIdReuse(payload, createdBy);
        if (reuse) {
          reused = reuse;
          return notCreated(reuse);
        }
        // Kept beside the wider one: a server of an earlier version takes only this.
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${requestId}:${orgId}`}, 0))`);
        const existing = await db
          .select({ id: softwareDeployments.id })
          .from(softwareDeployments)
          .where(and(eq(softwareDeployments.orgId, orgId), eq(softwareDeployments.requestId, requestId)));
        if (existing.length > 0) {
          const ids = existing.map((row) => row.id);
          const [counted] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(deploymentResults)
            .where(inArray(deploymentResults.deploymentId, ids));
          return { ...base, outcome: 'existing', deploymentIds: ids, deviceCount: Number(counted?.count ?? 0) } satisfies FleetOrgOutcome;
        }

        const orgPayload: CreateDeploymentPayload = {
          name: payload.name,
          softwareVersionId: payload.softwareVersionId,
          catalogId: payload.catalogId,
          versionMode: payload.versionMode,
          requestedVersion: payload.requestedVersion,
          deploymentType: payload.deploymentType,
          targetType: 'devices',
          targetIds: deviceIds,
          scheduleType: payload.scheduleType,
          scheduledAt: payload.scheduledAt,
          options: payload.options,
        };
        const result = await createSoftwareDeploymentFromRequest({
          auth,
          permissions,
          orgId,
          payload: orgPayload,
          createdBy,
          deliveries,
          audit: requestAudit,
          requestId,
        });
        // The pushes run after this transaction commits, inside the same call:
        // a throw there must not read as this organization's rollback (its
        // rows exist, and a resend answers `existing`). None rejects by
        // contract; held to it here so the outcome below stays true.
        deliveries.splice(0, deliveries.length, ...deliveries.map((deliver) => async () => {
          try {
            await deliver();
          } catch (err) {
            console.error(`[fleetDeploymentRequests] request ${requestId}: organization ${orgId} committed, a push failed: ${errorSummary(err)}`);
          }
        }));
        const body = result.body as Record<string, unknown>;
        const data = body.data as { id?: string; status?: string; message?: string } | undefined;

        if (result.status === 201) {
          return {
            ...base,
            outcome: 'created',
            deploymentIds: resultDeploymentIds(body),
            ...(body.windows ? { windows: body.windows as PolicyWindowCounts } : {}),
          } satisfies FleetOrgOutcome;
        }
        if (result.status === 200 && data?.status === 'failed') {
          const ids = resultDeploymentIds(body);
          // The version path returns before its own audit when the deployment
          // failed (softwareDeploymentOps.ts); a fleet request records it.
          if (payload.softwareVersionId && !Array.isArray(body.deployments)) {
            requestAudit({
              orgId,
              action: 'software.deployment.create',
              resourceType: 'software_deployment',
              resourceId: ids[0] ?? null,
              resourceName: payload.name,
              result: 'failure',
              details: { deploymentType: payload.deploymentType, targetType: 'devices', deviceCount: deviceIds.length, status: 'failed' },
            });
          }
          return {
            ...base,
            outcome: 'failed',
            deploymentIds: ids,
            ...(typeof data.message === 'string' ? { message: data.message } : {}),
          } satisfies FleetOrgOutcome;
        }
        // A refusal returned before any row was written: the shared path's own
        // fixed wording, never a driver message.
        const refusal = typeof body.error === 'string' ? body.error : FLEET_ORG_NOT_CREATED_MESSAGE;
        return notCreated(refusal);
      });
      outcomes.push(outcome);
    } catch (err) {
      console.error(`[fleetDeploymentRequests] request ${requestId}: organization ${orgId} not created: ${errorSummary(err)}`);
      outcomes.push(notCreated(FLEET_ORG_NOT_CREATED_MESSAGE));
    }

    // Nothing was made by this call: the answer of the check before the first organization.
    if (reused && !outcomes.some(({ outcome }) => outcome === 'created' || outcome === 'failed')) return reusedRefusal(reused, requestId);

    const last = outcomes.at(-1)!;
    if (last.outcome === 'not_created') {
      audit({
        orgId,
        action: 'software.deployment_request.org_failed',
        resourceType: 'software_deployment_request',
        resourceId: requestId,
        resourceName: payload.name,
        result: 'failure',
        details: { ...fleetDetails, deviceCount: deviceIds.length, message: last.message },
      });
    }
  }

  outcomes.sort(byOrgName);
  if (outcomes.every((outcome) => outcome.outcome === 'not_created')) {
    return {
      status: 200,
      body: {
        success: false,
        code: 'FLEET_DEPLOYMENT_NOT_CREATED',
        error: 'No organization got a deployment. Send the request again to retry.',
        requestId,
        warnings: targets.warnings,
        organizations: outcomes,
      },
    };
  }
  return { status: 201, body: { requestId, warnings: targets.warnings, organizations: outcomes } };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/**
 * What a request would reach, per organization; writes nothing (a refused
 * group's audit aside). With `policy_window` also what the windows of the
 * devices say at the moment `asOf`, per organization and for all of them.
 */
export async function previewFleetDeploymentRequest(input: {
  auth: AuthContext;
  partnerId: string;
  payload: FleetDeploymentPreviewPayload;
}): Promise<FleetServiceResult> {
  const { auth, partnerId, payload } = input;
  const pkg = await checkFleetPackage(payload, partnerId);
  if (!pkg.ok) return { status: pkg.status, body: { error: pkg.error, code: pkg.code } };
  const targets = await resolveFleetDeploymentTargets({ auth, partnerId, partnerGroupIds: payload.partnerGroupIds });
  if (!targets.ok) {
    const { ok: _ok, status, ...body } = targets;
    return { status, body };
  }
  const asOf = new Date();
  const windows = isPolicyWindowScheduleType(payload.scheduleType) ? await countPolicyWindowsByGroup(targets.byOrg, asOf) : null;
  const organizationsOut = [...targets.byOrg.entries()]
    .map(([orgId, deviceIds]) => ({
      orgId,
      orgName: targets.orgNames.get(orgId) ?? orgId,
      deviceCount: deviceIds.length,
      ...(windows ? { windows: windows.byGroup.get(orgId)! } : {}),
    }))
    .sort((a, b) => a.orgName.localeCompare(b.orgName) || a.orgId.localeCompare(b.orgId));
  return {
    status: 200,
    body: {
      deviceCount: targets.deviceCount,
      warnings: targets.warnings,
      ...(windows ? { asOf: asOf.toISOString(), windows: windows.all } : {}),
      organizations: organizationsOut,
    },
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface FleetRequestRow {
  requestId: string;
  name: string;
  createdAt: string;
  createdBy: string | null;
  organizationCount: number;
  deviceCount: number;
  status: SoftwareDeploymentAggregateStatus;
  /**
   * Only for a `policy_window` request: its devices by state over the
   * organizations the caller can access, as `counts` of a single deployment.
   */
  counts?: SoftwareDeploymentStatusCounts;
}

/**
 * The schedule type of a request and whether it has started, as aggregates over
 * its deployments. They are created with one schedule type; should one of them
 * be `policy_window` beside others, that rule counts, because it is the one
 * that shows waiting devices.
 */
function requestScheduleSql(scheduleType: SQL, dispatchedAt: SQL): { scheduleType: SQL<string>; started: SQL<boolean> } {
  return {
    scheduleType: sql<string>`coalesce(min(${scheduleType}) FILTER (WHERE ${scheduleType} = ${POLICY_WINDOW_SCHEDULE_TYPE}), min(${scheduleType}))`,
    started: sql<boolean>`bool_or(${dispatchedAt} IS NOT NULL)`,
  };
}

/**
 * The status of the outer `software_deployments.request_id` group, over the
 * deployments the caller can access — the rows its status is computed from.
 */
function fleetRequestStatusSql(auth: AuthContext): SQL {
  const member = alias(softwareDeployments, 'status_deployment');
  return sql`(
    SELECT ${softwareDeploymentAggregateStatusSql(
      sql`status_result.status`,
      requestScheduleSql(sql`status_deployment.schedule_type`, sql`status_deployment.dispatched_at`),
    )}
    FROM ${softwareDeployments} AS status_deployment
    LEFT JOIN ${deploymentResults} AS status_result ON status_result.deployment_id = status_deployment.id
    WHERE status_deployment.request_id = ${softwareDeployments}.request_id
      AND ${auth.orgCondition(member.orgId) ?? sql`true`}
  )`;
}

/**
 * `GET /software/deployment-requests`: one row per request, newest first. A
 * request is dated by its first deployment (`createdFrom` included,
 * `createdBefore` not), and the total counts the requests of the same filter.
 */
export async function listFleetDeploymentRequests(input: {
  auth: AuthContext;
  status?: SoftwareDeploymentAggregateStatus;
  createdFrom?: Date;
  createdBefore?: Date;
  page: number;
  limit: number;
}): Promise<{ data: FleetRequestRow[]; pagination: { page: number; limit: number; total: number } }> {
  const { auth, status, createdFrom, createdBefore, page, limit } = input;
  const scope = and(isNotNull(softwareDeployments.requestId), auth.orgCondition(softwareDeployments.orgId));

  // `created_at` is a UTC timestamp without a zone; an aggregate has no column
  // codec, so the instants are converted here.
  const firstCreatedAt = sql`min(${softwareDeployments.createdAt})`;
  const instant = (value: Date) => sql`${value.toISOString()}::timestamptz AT TIME ZONE 'UTC'`;
  const filter = and(
    createdFrom && sql`${firstCreatedAt} >= ${instant(createdFrom)}`,
    createdBefore && sql`${firstCreatedAt} < ${instant(createdBefore)}`,
    status && sql`${fleetRequestStatusSql(auth)} = ${status}`,
  );

  const groups = await db
    .select({
      requestId: sql<string>`${softwareDeployments.requestId}`,
      // The first row's name and sender; a platform split suffixes the name.
      name: sql<string>`(array_agg(${softwareDeployments.name} ORDER BY ${softwareDeployments.createdAt}, ${softwareDeployments.id}))[1]`,
      createdBy: sql<string | null>`(array_agg(${softwareDeployments.createdBy} ORDER BY ${softwareDeployments.createdAt}, ${softwareDeployments.id}))[1]`,
      createdAt: sql<string | Date>`min(${softwareDeployments.createdAt})`,
      organizationCount: sql<number>`count(DISTINCT ${softwareDeployments.orgId})::int`,
      ...requestScheduleSql(sql`${softwareDeployments.scheduleType}`, sql`${softwareDeployments.dispatchedAt}`),
    })
    .from(softwareDeployments)
    .where(scope)
    .groupBy(softwareDeployments.requestId)
    .having(filter)
    .orderBy(desc(sql`min(${softwareDeployments.createdAt})`), desc(softwareDeployments.requestId))
    .limit(limit)
    .offset((page - 1) * limit);
  const [totalRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(
      db.select({ requestId: softwareDeployments.requestId })
        .from(softwareDeployments)
        .where(scope)
        .groupBy(softwareDeployments.requestId)
        .having(filter)
        .as('matching_requests'),
    );

  const requestIds = groups.map((row) => row.requestId);
  const statusRows = requestIds.length === 0 ? [] : await db
    .select({
      requestId: sql<string>`${softwareDeployments.requestId}`,
      status: deploymentResults.status,
      count: sql<number>`count(*)::int`,
      waiting: sql<number>`(count(*) FILTER (WHERE ${deploymentResults.status} = 'pending' AND ${deploymentResults.windowNextCheckAt} IS NOT NULL))::int`,
    })
    .from(deploymentResults)
    .innerJoin(softwareDeployments, eq(softwareDeployments.id, deploymentResults.deploymentId))
    .where(and(inArray(softwareDeployments.requestId, requestIds), auth.orgCondition(softwareDeployments.orgId)))
    .groupBy(softwareDeployments.requestId, deploymentResults.status);

  const byRequest = new Map<string, Array<{ status: string; count: number; waiting: number }>>();
  for (const row of statusRows) {
    const bucket = byRequest.get(row.requestId) ?? [];
    bucket.push({ status: row.status, count: Number(row.count), waiting: Number(row.waiting) });
    byRequest.set(row.requestId, bucket);
  }

  return {
    data: groups.map((row) => {
      const buckets = byRequest.get(row.requestId) ?? [];
      return {
        requestId: row.requestId,
        name: row.name,
        createdAt: new Date(row.createdAt).toISOString(),
        createdBy: row.createdBy,
        organizationCount: Number(row.organizationCount),
        deviceCount: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
        status: computeSoftwareDeploymentAggregateStatus(buckets, { scheduleType: row.scheduleType, started: row.started }),
        ...(isPolicyWindowScheduleType(row.scheduleType)
          ? { counts: { ...summarizeStatusCounts(buckets), waiting: buckets.reduce((sum, bucket) => sum + bucket.waiting, 0) } }
          : {}),
      };
    }),
    pagination: { page, limit, total: Number(totalRow?.total ?? 0) },
  };
}

/** `GET /software/deployment-requests/:requestId`: the request's deployments per organization; null when the caller sees none. */
export async function getFleetDeploymentRequest(input: { auth: AuthContext; requestId: string }) {
  const { auth, requestId } = input;
  const rows = await db
    .select()
    .from(softwareDeployments)
    .where(and(eq(softwareDeployments.requestId, requestId), auth.orgCondition(softwareDeployments.orgId)))
    .orderBy(softwareDeployments.createdAt, softwareDeployments.id);
  if (rows.length === 0) return null;

  const orgIds = [...new Set(rows.map((row) => row.orgId))];
  const orgRows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));
  const orgNames = new Map(orgRows.map((row) => [row.id, row.name]));
  const statusMap = await getDeploymentStatusMap(rows);

  const byOrg = new Map<string, Array<Record<string, unknown>>>();
  for (const row of rows) {
    const entry = statusMap.get(row.id);
    const list = byOrg.get(row.orgId) ?? [];
    list.push({
      ...row,
      requestId: row.requestId ?? null,
      status: entry?.status ?? 'pending',
      counts: entry?.counts ?? emptyStatusCounts(),
    });
    byOrg.set(row.orgId, list);
  }

  return {
    requestId,
    name: rows[0]!.name,
    organizations: [...byOrg.entries()]
      .map(([orgId, deployments]) => ({ orgId, orgName: orgNames.get(orgId) ?? orgId, deployments }))
      .sort((a, b) => a.orgName.localeCompare(b.orgName) || a.orgId.localeCompare(b.orgId)),
  };
}
