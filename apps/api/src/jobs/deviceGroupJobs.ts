/**
 * Dynamic device-group membership re-evaluation queue (#4630).
 *
 * WHY A QUEUE. The request handlers that observe a device attribute change
 * (agent heartbeat, agent enrollment, device provisioning) all run inside
 * `withDbAccessContext`, which is a real `baseDb.transaction(...)` holding a
 * pooled Postgres connection. Re-evaluating group membership inline there is
 * unbounded work — one SELECT + filter evaluation per dynamic group in the
 * org, plus an INSERT/DELETE, a membership-log write and a peripheral-policy
 * enqueue (2-3 Redis round trips) per membership flip — all while the
 * heartbeat's `UPDATE devices` row lock is still held. That is exactly the
 * pool-starvation shape of the 09-03 US incident, on the highest-volume
 * endpoint in the product.
 *
 * So the request side does nothing but hand the device id to this queue, and
 * a worker does the evaluation afterwards, off the request's connection:
 *
 *   - Coalesced per device under a fixed `jobId` (`group-reeval-<deviceId>`),
 *     the same shape `jobs/peripheralJobs.ts` uses for
 *     `policy-reconciliation-<deviceId>`. A device that flaps hostname three
 *     times in one second re-evaluates once, with the union of the changed
 *     fields — a burst can never fan out into a burst of evaluations.
 *   - That merge is a read-then-write on the job, so requests from different
 *     processes can overwrite or swallow each other. Each request therefore
 *     first records its fields in Redis (`deviceGroupReevaluationPending.ts`),
 *     and the fixed-id job evaluates that record together with its payload
 *     (#14248). The fixed-id job is the record's only reader: whatever is
 *     queued under any other id carries its whole request in its payload.
 *   - `requestDeviceGroupReevaluation` is FIRE-AND-FORGET on purpose: it
 *     returns a promise the caller must not await, so not even the enqueue's
 *     own Redis round trips happen while the request transaction is open, and
 *     a Redis outage can never turn into a failed heartbeat. It touches no
 *     Postgres connection, so unlike a detached DB call it cannot be stranded
 *     on a committed transaction (the #3182 materialization bug).
 *   - Every job is DELAYED by `DEVICE_GROUP_REEVALUATION_DELAY_MS` so it cannot
 *     run before the enqueuing request's transaction commits — the worker reads
 *     on a different connection and would otherwise see a snapshot without the
 *     device row (enrollment) or with the pre-UPDATE hostname (heartbeat). See
 *     that constant for the full failure mode.
 *   - The worker wraps the evaluation in `withSystemDbAccessContext` and
 *     re-reads the device's OWN org id from the database rather than trusting
 *     the job payload, so a stale or forged payload can never steer an
 *     evaluation at another tenant's groups. Without a DB access context the
 *     forced-RLS `breeze_app` role returns zero rows from every SELECT, which
 *     would make the whole evaluation a silent no-op.
 */
import { randomUUID } from 'node:crypto';
import { Job, Queue, Worker } from 'bullmq';
import { eq, sql, type SQL } from 'drizzle-orm';

import * as dbModule from '../db';
import { devices } from '../db/schema';
import { getBullMQConnection } from '../services/redis';
import { isReusableState } from '../services/bullmqUtils';
import { attachWorkerObservability } from './workerObservability';
import { Counter } from 'prom-client';
import { metricsRegistry } from '../services/metricsRegistry';
import { captureException } from '../services/sentry';
import {
  createDeviceChangeEvent,
  emitDeviceChange,
  initializeDeviceEventHandlers,
} from '../events/deviceEvents';
import {
  clearPendingReevaluation,
  readPendingReevaluation,
  recordPendingReevaluation,
  type PendingTokens,
} from './deviceGroupReevaluationPending';
import { referencingGroupBusy, waitForReferencingGroupKeys } from '../services/deviceMembershipReferences';
import {
  forgetStatusGroupsAbsent,
  readStatusGroupPresence,
  recordStatusGroupsAbsent,
  statusGroupsKnownAbsent,
} from '../services/statusGroupPresence';

const { db } = dbModule;

/**
 * Look `withSystemDbAccessContext` up on the module object at call time rather
 * than destructuring it at import time (the worker module is imported by
 * `workerRegistry` before some test doubles are installed).
 *
 * If it is missing we THROW rather than fall through to a bare `fn()`. Running
 * the evaluation with no DB access context is not a degraded mode: under
 * `FORCE ROW LEVEL SECURITY` the unprivileged `breeze_app` role reads ZERO
 * dynamic groups, so every job would report a cheerful `{evaluated: true}`
 * having changed nothing — the exact silent-no-op shape #4630 was filed for.
 * A thrown job is retried, then retained by `removeOnFail` where it is visible.
 */
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    throw new Error(
      '[DeviceGroupJobs] db.withSystemDbAccessContext is unavailable — refusing to evaluate '
      + 'without a DB access context (forced RLS would return zero groups and the job would '
      + 'report success having changed nothing).',
    );
  }
  return withSystem(fn);
};

export const DEVICE_GROUP_REEVALUATION_QUEUE = 'device-group-reevaluation';
const JOB_NAME = 'group-reevaluation';

/**
 * Only two event types: `device.created` evaluates every dynamic group in the
 * device's org (enrolment, provisioning, and org moves); `device.updated`
 * evaluates only groups whose `filter_fields_used` overlap the changed fields.
 * Hardware and software producers send `device.updated` with dotted fields:
 * `hardware.health`, the `hardware.*` columns a hardware report changed
 * (services/hardwareGroupFilterFields.ts), and the `software.installed`,
 * `software.notInstalled`, `software.version`, and `software.vendor` inventory
 * predicates.
 */
export type DeviceGroupReevaluationEventType = 'device.created' | 'device.updated';

export interface DeviceGroupReevaluationJobData {
  type: 'group-reevaluation';
  deviceId: string;
  orgId: string;
  eventType: DeviceGroupReevaluationEventType;
  changedFields: string[];
  reason: string;
  queuedAt: string;
}

let queue: Queue<DeviceGroupReevaluationJobData> | null = null;
let worker: Worker<DeviceGroupReevaluationJobData> | null = null;

export function getDeviceGroupReevaluationQueue(): Queue<DeviceGroupReevaluationJobData> {
  if (!queue) {
    queue = new Queue<DeviceGroupReevaluationJobData>(DEVICE_GROUP_REEVALUATION_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return queue;
}

export function deviceGroupReevaluationJobId(deviceId: string): string {
  return `group-reeval-${deviceId}`;
}

/**
 * Merge a newly requested re-evaluation into one that is already queued.
 *
 * `device.created` subsumes `device.updated`: the created handler evaluates
 * EVERY dynamic group in the org rather than only the ones whose filter keys
 * on a changed field, so collapsing the pair down to `device.updated` would
 * drop groups. Changed fields are unioned for the same reason — the coalesced
 * job has to cover everything each of its inputs would have covered.
 */
export function mergeReevaluationRequests(
  existing: Pick<DeviceGroupReevaluationJobData, 'eventType' | 'changedFields'>,
  incoming: Pick<DeviceGroupReevaluationJobData, 'eventType' | 'changedFields'>,
): { eventType: DeviceGroupReevaluationEventType; changedFields: string[] } {
  const eventType: DeviceGroupReevaluationEventType =
    existing.eventType === 'device.created' || incoming.eventType === 'device.created'
      ? 'device.created'
      : 'device.updated';
  const changedFields = [...new Set([...(existing.changedFields ?? []), ...(incoming.changedFields ?? [])])];
  return { eventType, changedFields };
}

export interface DeviceGroupReevaluationRequest {
  deviceId: string;
  orgId: string;
  eventType: DeviceGroupReevaluationEventType;
  changedFields?: string[];
  reason: string;
}

/**
 * Queue a request as a job of its own, under a unique id no existing record
 * can swallow. The payload carries the whole request, so its entries in the
 * pending record (`recorded`) are released once the job exists: the fixed-id
 * job need not evaluate them again.
 */
async function enqueueOwnJob(
  targetQueue: Queue<DeviceGroupReevaluationJobData>,
  payload: DeviceGroupReevaluationJobData,
  recorded: PendingTokens | null,
): Promise<string> {
  const job = await targetQueue.add(JOB_NAME, payload, {
    ...jobOptions(),
    jobId: `${deviceGroupReevaluationJobId(payload.deviceId)}-follow-up-${randomUUID()}`,
  });
  if (recorded) await clearPendingReevaluation(targetQueue, payload.deviceId, recorded);
  return String(job.id);
}

/**
 * Enqueue (or coalesce into) the re-evaluation job for one device.
 *
 * The request is recorded BEFORE the fixed-id job is looked up. So when the
 * merge or the add below loses a race with another process, the job that won
 * was not yet running at that look-up, and it reads the record when it starts.
 *
 * Throws on Redis failure — callers on a request path must use
 * `requestDeviceGroupReevaluation` instead, which swallows and logs.
 */
export async function scheduleDeviceGroupReevaluation(
  request: DeviceGroupReevaluationRequest,
): Promise<string> {
  const targetQueue = getDeviceGroupReevaluationQueue();
  const jobId = deviceGroupReevaluationJobId(request.deviceId);
  const changedFields = [...new Set(request.changedFields ?? [])];
  const payload: DeviceGroupReevaluationJobData = {
    type: 'group-reevaluation',
    deviceId: request.deviceId,
    orgId: request.orgId,
    eventType: request.eventType,
    changedFields,
    reason: request.reason,
    queuedAt: new Date().toISOString(),
  };

  const recorded = await recordPendingReevaluation(targetQueue, request.deviceId, payload);
  // Not recorded: nothing would catch a lost merge, so do not merge.
  if (!recorded) return enqueueOwnJob(targetQueue, payload, null);

  const existing = await targetQueue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      if (state === 'active') {
        // Already running: its snapshot of the device predates this change, so
        // coalescing into it would drop the change entirely. Queue a distinct
        // follow-up instead (same shape as schedulePeripheralPolicyDevice).
        return enqueueOwnJob(targetQueue, payload, recorded);
      }
      const merged = mergeReevaluationRequests(existing.data, payload);
      await (existing as Job<DeviceGroupReevaluationJobData>).updateData({
        ...existing.data,
        ...merged,
        reason: request.reason,
        queuedAt: payload.queuedAt,
      });
      return String(existing.id);
    }
    // A `failed`/`completed` record under this jobId would silently swallow
    // every future add (see services/bullmqUtils.ts) — drop it and re-add.
    try {
      await existing.remove();
    } catch (error) {
      console.error(`[DeviceGroupJobs] Failed to remove stale re-evaluation job ${jobId}:`, error);
      return enqueueOwnJob(targetQueue, payload, recorded);
    }
  }

  const job = await targetQueue.add(JOB_NAME, payload, { ...jobOptions(), jobId });
  return String(job.id);
}

/**
 * How long a re-evaluation job waits before it becomes runnable.
 *
 * THIS IS A CORRECTNESS CONSTANT, not a throttle. Every caller enqueues from
 * INSIDE its own still-open `withDbAccessContext` / `withSystemDbAccessContext`
 * transaction (that is the whole point — the enqueue must not wait on, or run
 * after, the request's DB work). The worker opens its OWN transaction on a
 * different pooled connection, so without a delay it races the caller's COMMIT
 * and can read a snapshot in which the device row does not exist yet:
 *
 *   - enrollment/provision: `INSERT INTO devices` has not committed, so the
 *     processor's SELECT finds nothing and returns `{evaluated: false}` — a
 *     "successful" job that never evaluates the device, and since nothing
 *     threw, nothing retries. The device is never added to any dynamic group.
 *     The window is wide: `/enroll` awaits mTLS certificate issuance AFTER the
 *     enqueue.
 *   - heartbeat: the row exists but the SELECT reads the PRE-`UPDATE` hostname,
 *     so the filter flip the job was queued for is invisible.
 *
 * 5s is far longer than any of these handlers' remaining work, and the cost is
 * only that dynamic membership lags a device change by ~5s. Coalescing is
 * unaffected: `delayed` is in `isReusableState` (services/bullmqUtils.ts), so a
 * second change to the same device inside the window still merges into the
 * waiting job rather than adding a duplicate — and, usefully, the whole delay
 * window becomes a coalescing window for a flapping device.
 */
export const DEVICE_GROUP_REEVALUATION_DELAY_MS = 5000;

function jobOptions() {
  return {
    delay: DEVICE_GROUP_REEVALUATION_DELAY_MS,
    attempts: 5,
    backoff: { type: 'exponential' as const, delay: 500 },
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  };
}

/**
 * Request-path entry point. Deliberately NOT awaited by its callers: the whole
 * point of the queue is that no Redis I/O happens while the request's Postgres
 * transaction is open. Returns the in-flight promise so tests can settle it.
 */
export function requestDeviceGroupReevaluation(
  request: DeviceGroupReevaluationRequest,
): Promise<string | null> {
  return scheduleDeviceGroupReevaluation(request).catch((error) => {
    // Non-fatal for the writer, but the device's dynamic groups stay as they
    // were until its next change: report it, not only log it.
    console.error(
      `[DeviceGroupJobs] Failed to enqueue group re-evaluation for device ${request.deviceId}:`,
      error,
    );
    captureException(error, undefined, { org_id: request.orgId }, { fingerprint: ['device-group-reevaluation-enqueue-failed'] });
    return null;
  });
}

/** Per-device tail of the after-commit enqueue chain; removed once the tail settles. */
const afterCommitEnqueueChains = new Map<string, Promise<unknown>>();

/**
 * Like `requestDeviceGroupReevaluation`, but enqueues only once the caller's
 * OUTERMOST transaction has committed, and drops the request if that
 * transaction rolls back. A savepoint that rolls back inside a transaction
 * that still commits does NOT cancel it (see `runAfterDbContextCommit`) — the
 * site-move conflict path and an importer row failing after its value write
 * both hit this — so the job can run for a write that did not land. That is
 * harmless: re-evaluation reads current state and is idempotent.
 *
 * For writers whose transaction can outlive `DEVICE_GROUP_REEVALUATION_DELAY_MS`
 * — the custom-field CSV importer writes up to `MAX_IMPORT_ROWS` (1000)
 * devices, each in its own savepoint, inside ONE request transaction — the
 * delay alone does not close the commit race: the job would run against the
 * pre-import snapshot, "succeed", and never retry. Deferring the enqueue to
 * after commit makes the delay irrelevant. Producers: PATCH /devices/:id, the
 * `manage_tags` AI tool, `persistDeviceCustomFieldValues` (all application-level
 * custom-field value writers), device site moves, fleet-design role apply and
 * rollback, POST /devices/:id/move-org, `ingestSoftwareInventoryReport`, and
 * the agent hardware report (PUT /agents/:id/hardware).
 * With no DB context held the enqueue starts immediately.
 *
 * Enqueues for one device are SERIALIZED in-process. A single PATCH that
 * edits tags and a custom field registers two of these, and both start on the
 * same tick after commit. `scheduleDeviceGroupReevaluation` is a
 * read-then-write (getJob, then add or updateData), so racing it, both calls
 * see "no job", both `add` under the same jobId, and BullMQ keeps only the
 * first. Chained, the second finds the first's job and merges into it. Requests
 * that race anyway (other processes, the heartbeat path) are kept by the
 * pending record (#14248); the chain only spares them the race.
 *
 * `runAfterDbContextCommit` is looked up on the module object at call time for
 * the same reason as `runWithSystemDbAccess`.
 */
export function requestDeviceGroupReevaluationAfterCommit(
  request: DeviceGroupReevaluationRequest,
  opts: { skipWhen?: () => Promise<boolean> } = {},
): void {
  dbModule.runAfterDbContextCommit(`deviceGroupReevaluation.${request.reason}`, () => {
    const previous = afterCommitEnqueueChains.get(request.deviceId) ?? Promise.resolve();
    // `requestDeviceGroupReevaluation` never rejects, and a failed `skipWhen`
    // queues the request, so neither does the chain (a rejected tail would
    // block every later enqueue for this device).
    const current = previous.then(async () => {
      try {
        if (opts.skipWhen && await opts.skipWhen()) {
          statusSkipCounter.inc({ stage: 'enqueue' });
          return null;
        }
      } catch (error) {
        // Never lose the request to a failed check: queue it.
        console.warn(`[DeviceGroupJobs] skip check failed for device ${request.deviceId}; queueing the re-evaluation:`, error);
      }
      return requestDeviceGroupReevaluation(request);
    });
    afterCommitEnqueueChains.set(request.deviceId, current);
    void current.then(() => {
      if (afterCommitEnqueueChains.get(request.deviceId) === current) {
        afterCommitEnqueueChains.delete(request.deviceId);
      }
    });
    return current;
  });
}

/**
 * A `RETURNING` field that yields the status a `devices` UPDATE replaced, read
 * in the same statement: the scalar subquery runs on the statement's snapshot,
 * which does not include the statement's own write. Use it only on an UPDATE
 * of the unaliased `devices` table. The outer column is spelled out as
 * `"devices"."id"` rather than interpolated: drizzle renders interpolated
 * columns unqualified in a single-table statement, and a bare `"id"` here would
 * bind to `prev` (#9692).
 *
 * If another transaction changed the status after this statement's snapshot
 * was taken and committed before the row lock was granted, the value is the
 * one from before that write. That writer requests its own re-evaluation, and
 * the job reads the device's current state when it runs, so membership still
 * ends on the final status.
 */
export function previousDeviceStatus(): SQL<string | null> {
  return sql<string | null>`(SELECT prev.status::text FROM devices AS prev WHERE prev.id = "devices"."id")`;
}

/**
 * Called by every `devices.status` writer after its write. Does nothing when
 * the status did not change (`from === to`, e.g. an online device's heartbeat).
 * Otherwise requests a `device.updated` re-evaluation with `changedFields:
 * ['status']`, so only dynamic groups whose rule uses `status` are evaluated.
 *
 * No job at all when the organization is known to have no dynamic group that
 * can use status (#13956, `services/statusGroupPresence.ts`). Checked after the
 * writer commits: a whole-group evaluation that began before the check has
 * already ended what was known, and one that begins later reads this
 * transition's committed status. With nothing known, or Redis unavailable,
 * the request is queued as before.
 *
 * The enqueue goes through `requestDeviceGroupReevaluationAfterCommit`: it waits
 * for the caller's outermost transaction to commit (and is dropped if it rolls
 * back), and starts at once when the caller holds no DB context. A device that
 * flaps coalesces into its one per-device job during the delay window.
 *
 * `from` is null when the writer could not read the previous status; that
 * counts as a transition.
 */
export function requestStatusTransitionReevaluation(args: {
  deviceId: string;
  orgId: string;
  from: string | null;
  to: string;
}): void {
  if (args.from === args.to) return;
  requestDeviceGroupReevaluationAfterCommit({
    deviceId: args.deviceId,
    orgId: args.orgId,
    eventType: 'device.updated',
    changedFields: ['status'],
    reason: 'status_transition',
  }, { skipWhen: () => statusGroupsKnownAbsent(args.orgId) });
}

export const DEVICE_GROUP_STATUS_REEVAL_SKIPPED_METRIC = 'breeze_device_group_status_reeval_skipped_total';

/**
 * Status re-evaluations not run because the organization was known to have no
 * dynamic group that can use status (#13956): `enqueue` = no job was queued,
 * `worker` = a queued job opened no transaction.
 */
const statusSkipCounter: Counter<'stage'> =
  (metricsRegistry.getSingleMetric(DEVICE_GROUP_STATUS_REEVAL_SKIPPED_METRIC) as Counter<'stage'> | undefined)
  ?? new Counter({
    name: DEVICE_GROUP_STATUS_REEVAL_SKIPPED_METRIC,
    help: 'Device status re-evaluations skipped because no dynamic group in the organization can use status (#13956)',
    labelNames: ['stage'],
    registers: [metricsRegistry],
  });

/** A job that changes nothing but status: the only kind a known absence lets us skip. */
function isStatusOnlyJob(data: DeviceGroupReevaluationJobData): boolean {
  return data.eventType === 'device.updated'
    && (data.changedFields ?? []).length > 0
    && (data.changedFields ?? []).every((field) => field === 'status');
}

/** A job whose evaluation reads the status groups, so it can learn whether there are any. */
function carriesStatus(data: DeviceGroupReevaluationJobData): boolean {
  return data.eventType === 'device.updated' && (data.changedFields ?? []).includes('status');
}

/**
 * Whether any dynamic group the device's organization can see might use
 * status: an org group, or a group of the org's partner, whose stored field
 * list contains `status` or is empty. A superset of the candidates
 * `evaluateDeviceGroupMemberships` selects for a status change (it also
 * requires a readable rule, and partner groups only for organizations that
 * can join them), so `false` means that evaluation would find no group.
 *
 * The outer column is spelled `"devices"."org_id"`: an interpolated drizzle
 * column renders unqualified in a single-table statement and would bind to
 * the subquery's own `org_id` (#9692).
 */
function statusGroupsVisibleSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM device_groups AS sg
    WHERE sg.type = 'dynamic'
      AND sg.filter_conditions IS NOT NULL
      AND (sg.filter_fields_used && ARRAY['status']::text[]
        OR cardinality(coalesce(sg.filter_fields_used, '{}'::text[])) = 0)
      AND (sg.org_id = "devices"."org_id"
        OR (sg.org_id IS NULL AND sg.partner_id = (
          SELECT so.partner_id FROM organizations AS so WHERE so.id = "devices"."org_id")))
  )`;
}

export const DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC = 'breeze_device_group_reeval_changed_field_total';

/**
 * The changed fields per-device re-evaluation jobs carry, once per field per
 * processed job (#13184 W1a): the field mix the org-group benchmark's rule mix
 * is read from. Every `custom.*` field counts under `custom` (custom field
 * keys are tenant-chosen, so they never become label values); a created
 * device counts under `device.created`.
 */
const changedFieldCounter: Counter<'field'> =
  (metricsRegistry.getSingleMetric(DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC) as Counter<'field'> | undefined)
  ?? new Counter({
    name: DEVICE_GROUP_REEVAL_CHANGED_FIELD_METRIC,
    help: 'Changed fields carried by processed per-device device group re-evaluation jobs, once per field per job (#13184)',
    labelNames: ['field'],
    registers: [metricsRegistry],
  });

function countChangedFields(data: DeviceGroupReevaluationJobData): void {
  const labels = new Set((data.changedFields ?? []).map((field) => (field.startsWith('custom.') ? 'custom' : field)));
  if (data.eventType === 'device.created') labels.add('device.created');
  for (const field of labels) changedFieldCounter.inc({ field });
}

/**
 * Run one re-evaluation. Assumes it is already inside a system DB access
 * context (the worker wraps it; the integration test wraps it explicitly).
 *
 * THROWS if any event handler rejected (`emitDeviceChange` aggregates them),
 * so BullMQ's `attempts` genuinely retries — a 40P01 deadlock inside the
 * membership evaluation must not complete as a success with stale membership.
 */
export async function processDeviceGroupReevaluation(
  data: DeviceGroupReevaluationJobData,
): Promise<DeviceGroupReevaluationOutcome> {
  // Re-read the device's own org rather than trusting the payload: the job
  // outlives the request that produced it, and a membership write stamped from
  // a stale org id is a cross-tenant row. A job carrying `status` also learns,
  // in the same statement, whether any group there might use status (#13956).
  const [device] = await db
    .select({
      orgId: devices.orgId,
      statusGroups: carriesStatus(data) ? statusGroupsVisibleSql() : sql<null>`NULL::boolean`,
    })
    .from(devices)
    .where(eq(devices.id, data.deviceId))
    .limit(1);

  if (!device) {
    // The device is GONE, not merely uncommitted. `DEVICE_GROUP_REEVALUATION_DELAY_MS`
    // is what lets us make that distinction: the job cannot run until 5s after
    // the enqueue, by which point the enqueuing request's transaction has long
    // since committed or rolled back. So "no row" means deleted (or the org was
    // erased, or the enrolling transaction rolled back) — the deletion cascade
    // has already removed any memberships and there is nothing to evaluate.
    // Without the delay this branch would also swallow "committing right now",
    // silently dropping the evaluation with no error and no retry.
    //
    // EXCEPT on device.created: the row may be missing because an enrolment
    // transaction is still open past 5s (hosted `issueMtlsCertForDevice` is an
    // unbounded Cloudflare fetch) or rolled back. Org moves and parked-device
    // assignment use this event too, so a device deleted after its move also
    // lands here. Completing would risk dropping an enrolling device's
    // first-ever evaluation with nothing to rescue it later, so throw:
    // `attempts` retries with backoff, and a genuine rollback (or deletion)
    // ends in removeOnFail retention where it is visible — never a silent
    // no-op (#5039 round-3 review).
    if (data.eventType === 'device.created') {
      throw new Error(
        `device.created re-evaluation (reason ${data.reason}) found no row for device ${data.deviceId}; retrying (enrolment not yet committed, or the device was deleted after a move?)`,
      );
    }
    return { evaluated: false, orgId: null };
  }

  // The queue can be drained by a `worker`-role process, which never runs
  // index.ts's bootstrap — without this the handler registry would be empty and
  // every job would be a silent no-op. Idempotent.
  initializeDeviceEventHandlers();
  countChangedFields(data);
  const statusGroups = typeof device.statusGroups === 'boolean' ? device.statusGroups : undefined;

  // A status-only change with no group that could use status: the evaluation
  // would select no candidate group and write nothing, so do not run it.
  if (statusGroups === false && isStatusOnlyJob(data)) {
    return { evaluated: false, orgId: device.orgId, statusGroups };
  }

  await emitDeviceChange(
    createDeviceChangeEvent(data.eventType, data.deviceId, device.orgId, data.changedFields ?? []),
  );

  return { evaluated: true, orgId: device.orgId, statusGroups };
}

export interface DeviceGroupReevaluationOutcome {
  evaluated: boolean;
  orgId: string | null;
  /** Set for a job carrying `status`: whether a group there might use status. */
  statusGroups?: boolean;
}

/**
 * Exactly what the BullMQ worker runs for one job: the system DB access
 * context plus the evaluation. Exported so both suites can exercise the real
 * thing — including the refusal to run with no DB context.
 */
export async function runDeviceGroupReevaluationJob(
  data: DeviceGroupReevaluationJobData,
): Promise<{ evaluated: boolean; orgId: string | null }> {
  // #13956: read the organization's status-group generation BEFORE the
  // transaction, so an absence learned below is recorded under a generation
  // no older than the query's snapshot (services/statusGroupPresence.ts).
  const presence = carriesStatus(data) ? await readStatusGroupPresence(data.orgId) : null;
  if (presence?.absent && isStatusOnlyJob(data)) {
    // Queued before the absence was known: nothing to evaluate, no transaction.
    // Keyed by the payload's org: a device moved since is evaluated in its new
    // org by the move's own device.created job, which reads current status.
    statusSkipCounter.inc({ stage: 'worker' });
    return { evaluated: false, orgId: null };
  }

  const outcome = await evaluateWaitingForReferencingGroupSaves(data);

  // Only for the organization the generation was read for.
  if (presence && outcome.orgId === data.orgId && outcome.statusGroups !== undefined) {
    if (!outcome.statusGroups) await recordStatusGroupsAbsent(data.orgId, presence.generation);
    else if (presence.absent) await forgetStatusGroupsAbsent(data.orgId);
  }
  return { evaluated: outcome.evaluated, orgId: outcome.orgId };
}

/** Evaluations of one job, at most: the first and two after waiting for a save. */
export const REFERENCING_GROUP_SAVE_ROUNDS = 3;

/**
 * One evaluation in its own transaction. When it rolled back because an org
 * group save holds the key of a group the job reached through a reference
 * (#13918, deviceMembershipReferences.ts), wait for that save in a separate
 * transaction holding nothing else, then evaluate again from the start: the
 * same thing a queue retry does, without spending an attempt or a backoff
 * shorter than the save. Past REFERENCING_GROUP_SAVE_ROUNDS the error goes
 * to the queue, which retries the job.
 */
async function evaluateWaitingForReferencingGroupSaves(
  data: DeviceGroupReevaluationJobData,
): Promise<DeviceGroupReevaluationOutcome> {
  for (let round = 1; ; round += 1) {
    try {
      return await runWithSystemDbAccess(() => processDeviceGroupReevaluation(data));
    } catch (error) {
      const busy = referencingGroupBusy(error);
      if (!busy || round >= REFERENCING_GROUP_SAVE_ROUNDS) throw error;
      console.warn(`[DeviceGroupJobs] device ${data.deviceId}: waiting for a save of ${busy.groupIds.length} group(s) `
        + `that reference a group this job changes (${busy.groupIds.join(', ')}), then evaluating again `
        + `(round ${round + 1} of ${REFERENCING_GROUP_SAVE_ROUNDS})`);
      await runWithSystemDbAccess(() => waitForReferencingGroupKeys(busy));
    }
  }
}

/**
 * One queued job. The fixed-id job also evaluates everything recorded for the
 * device when it starts, and removes from the record only that, only after the
 * evaluation succeeded: a failed job finds the same entries on its retry.
 *
 * Entries that remain were recorded while this job ran, by a producer that has
 * not queued a job for them (it may have died). They get a follow-up, under a
 * unique id: this job still holds the fixed one, which would swallow it. If
 * that add fails the job fails, and its retry evaluates them.
 */
async function processQueuedReevaluation(
  job: Job<DeviceGroupReevaluationJobData>,
): Promise<{ evaluated: boolean; orgId: string | null }> {
  const { data } = job;
  if (job.id !== deviceGroupReevaluationJobId(data.deviceId)) return runDeviceGroupReevaluationJob(data);

  const targetQueue = getDeviceGroupReevaluationQueue();
  const pending = await readPendingReevaluation(targetQueue, data.deviceId);
  if (!pending) {
    // Other requests' fields may be recorded and cannot be known: evaluate
    // every group, which covers them all.
    return runDeviceGroupReevaluationJob({ ...data, eventType: 'device.created' });
  }

  const result = await runDeviceGroupReevaluationJob({ ...data, ...mergeReevaluationRequests(data, pending) });

  const remaining = await clearPendingReevaluation(targetQueue, data.deviceId, pending.tokens);
  if (Object.keys(remaining.tokens).length > 0) {
    await enqueueOwnJob(targetQueue, {
      ...data,
      orgId: result.orgId ?? data.orgId,
      eventType: remaining.eventType,
      changedFields: remaining.changedFields,
      reason: 'recorded_during_evaluation',
      queuedAt: new Date().toISOString(),
    }, remaining.tokens);
  }
  return result;
}

/**
 * Exported for the integration suite, which drives a REAL BullMQ worker against
 * real Redis + Postgres to prove the delay actually closes the commit race.
 */
export function createDeviceGroupReevaluationWorker(): Worker<DeviceGroupReevaluationJobData> {
  return new Worker<DeviceGroupReevaluationJobData>(
    DEVICE_GROUP_REEVALUATION_QUEUE,
    processQueuedReevaluation,
    {
      connection: getBullMQConnection(),
      concurrency: 4,
    },
  );
}

export async function initializeDeviceGroupJobs(): Promise<void> {
  worker = createDeviceGroupReevaluationWorker();
  attachWorkerObservability(worker, 'deviceGroupReevaluationWorker');

  worker.on('error', (error) => {
    console.error('[DeviceGroupJobs] Re-evaluation worker error:', error);
  });
  worker.on('failed', (job, error) => {
    console.error(`[DeviceGroupJobs] Re-evaluation job ${job?.id} failed:`, error);
  });

  console.log('[DeviceGroupJobs] Dynamic device group re-evaluation worker initialized');
}

export async function shutdownDeviceGroupJobs(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (queue) {
    await queue.close();
    queue = null;
  }
}
