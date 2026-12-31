/**
 * Tenant Erasure Worker (Task 30 — GDPR org-wide erasure)
 *
 * Processes one job per erasure request. Each job payload is
 * `{ orgId, requestId }`: the worker claims the `org_job_requests` row the
 * job names (services/orgJobRequests.ts), takes the requester from it, and
 * only then invokes `cascadeDeleteOrg`. The route handler does NOT run the
 * cascade inline because:
 *   - Erasure can touch every device/agent_logs/etc. row for a tenant
 *     (potentially millions of rows). Doing it on the HTTP path holds
 *     the request open for minutes and is fragile to reverse-proxy
 *     timeouts.
 *   - Single-replica processing keeps the cascade serial across the
 *     fleet — two simultaneous erasures of different orgs are fine, but
 *     two erasures of the SAME org would compete for locks.
 *
 * No cron / no kill switch: jobs come from `/admin/tenant-erasure`, the
 * merge job's hand-off of a merged-away organization, and the offboarding
 * sweeper (archive purge, merge-shell recovery, evidence-hold release, and a
 * confirmed admin request whose job was lost); each writes its request row
 * first. Jobs are uniquely identified by
 * `tenant-erasure-<orgId>` so a double-POST collapses to a single job.
 *
 * On failure: BullMQ's default retry is disabled here (`attempts: 1`)
 * because a partial-cascade re-run could hide a structural issue
 * (e.g. a new table added without cascade-list entry). We want the
 * job to fail loudly so on-call investigates manually. The audit log
 * records the failure with the partial-deletion state.
 */

import { Queue, Worker, Job } from 'bullmq';
import { captureException } from '../services/sentry';
import { getBullMQConnection } from '../services/redis';
import { cascadeDeleteOrg, TenantCascadeRefusalError } from '../services/tenantCascade';
import { createAuditLog } from '../services/auditService';
import { attachWorkerObservability } from './workerObservability';
import { enqueueOrReplaceStale } from '../services/bullmqUtils';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { organizations, users } from '../db/schema';
import { eq } from 'drizzle-orm';
import { ANONYMOUS_ACTOR_ID } from '../services/auditEvents';
import { startErasurePulse, type ErasurePulse } from '../services/erasurePulse';
import {
  adminErasureRefusal, claimOrgJobRequest, closedRequestReason, closeOrgJobRequest, ErasureClaimLostError,
  nothingDeletedNote,
} from '../services/orgJobRequests';
import {
  clearOrgErasureRequest, markFixMemoryStaleForOrgErasure, markPartnerFixMemoryStale, rebuildFixMemory,
} from '../services/fixMemory/store';

const QUEUE_NAME = 'tenant-erasure';
const JOB_NAME = 'tenant-erasure';

export interface TenantErasureJobPayload {
  orgId: string;
  /**
   * The `org_job_requests` row that asked for this erasure. The worker claims
   * it before any destructive step and refuses a job without one. Every
   * attribution and authorization decision comes from that row.
   */
  requestId?: string;
  /** Display only. Never read for authorization or attribution. */
  performedBy?: string;
  performedByEmail?: string;
  /** Display only; the request row's `basis` is what the worker reads. */
  source?: 'platform_admin';
}

let erasureQueue: Queue | null = null;
let erasureWorker: Worker | null = null;

export function getTenantErasureQueue(): Queue {
  if (!erasureQueue) {
    erasureQueue = new Queue(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return erasureQueue;
}

/**
 * Enqueue an erasure job. `jobId = tenant-erasure-<orgId>` so a double-POST,
 * or a sweeper re-enqueue for an erasure that was already handed off, coalesces
 * into the one job rather than running the cascade twice.
 *
 * CORRECTED (org-lifecycle Wave 2 final review): this used a bare `queue.add`,
 * and "BullMQ refuses to enqueue a duplicate" was doing more damage than the
 * old comment implied. `attempts: 1` is deliberate here — a failed erasure must
 * fail loudly for on-call — and `removeOnFail: { count: 50 }` keeps the failed
 * record for inspection. Together those meant a FAILED erasure permanently
 * suppressed every later enqueue for that org: the admin's retry and
 * `tenantOffboarding.ts`'s case-1 sweeper both silently no-opped, `add`
 * returned the dead job's id, and the tenant was never erased. For a GDPR
 * erasure path that is the worst possible way to fail — the retry mechanism
 * designed to catch it was itself the thing being swallowed.
 *
 * `enqueueOrReplaceStale` reuses a genuinely live job (so two erasures of the
 * same org still never compete for locks, which is the property the module
 * docstring above cares about) and replaces a spent one.
 */
export async function enqueueTenantErasure(
  payload: TenantErasureJobPayload,
): Promise<{ id: string }> {
  const jobId = `tenant-erasure-${payload.orgId.toLowerCase()}`;
  // A job queued before request records existed names none and would only be
  // refused when it runs. If one is still waiting when a producer hands off
  // with a record, replace it rather than reuse it, so the hand-off is not
  // spent on a job that cannot run. An active job is never touched.
  if (payload.requestId) {
    const existing = await getTenantErasureQueue().getJob(jobId);
    if (existing && !(existing.data as TenantErasureJobPayload | undefined)?.requestId) {
      const state = await existing.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
        await existing.remove().catch((error: unknown) => {
          console.error(`[TenantErasure] Failed to replace job ${jobId} that names no request record:`, error);
        });
      }
    }
  }
  return enqueueOrReplaceStale(
    getTenantErasureQueue(),
    JOB_NAME,
    jobId,
    payload,
    {
      attempts: 1,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 50 },
    },
    '[TenantErasure]',
  );
}

/**
 * Which step of an erasure threw, for the request row's outcome reason. Only
 * steps that can throw out of `eraseOrgWithFixMemory` are tagged: the
 * fix-memory mark (before any row is deleted) and the cascade (which commits
 * table by table, so a throw there can leave the organization part-erased).
 */
type ErasureFailureStep = 'fix_memory_mark' | 'cascade';
const erasureFailureSteps = new WeakMap<object, ErasureFailureStep>();

function tagErasureFailure(err: unknown, step: ErasureFailureStep): void {
  if (typeof err === 'object' && err !== null && !erasureFailureSteps.has(err)) erasureFailureSteps.set(err, step);
}

export function erasureFailureStep(err: unknown): ErasureFailureStep | null {
  return typeof err === 'object' && err !== null ? erasureFailureSteps.get(err) ?? null : null;
}

/**
 * AI Suggested Fixes W1 (spec "Erasure"). Four steps:
 *  1. BEFORE the org's outcomes are deleted, stale-mark the partner fix memory
 *     it contributed to AND persist a durable rebuild request (the org id in
 *     fix_memory.rebuild_pending_org_ids). The rows drop out of "proven" at once.
 *  2. Cascade.
 *  3. Re-mark, unconditionally, EVERY partner-owned fix_memory row for the
 *     partner this org belonged to (markPartnerFixMemoryStale). Step 1's
 *     request only covers identities the org had ALREADY contributed to when
 *     it ran; an identity whose first-ever counted outcome from this org
 *     landed between step 1 and the cascade's fix_outcomes commit was never
 *     flagged, and re-running step 1's own function here is a guaranteed
 *     no-op (its EXISTS(fix_outcomes) and its own org lookup both need state
 *     the cascade just deleted). Step 3 exists specifically to close that gap:
 *     it needs no EXISTS check and no org lookup, so it cannot miss a row for
 *     that reason.
 *  4. Rebuild.
 * A failure to mark (step 1) aborts before any row is deleted. Step 3's mark
 * is best-effort: if it fails, log + captureException, then still attempt the
 * rebuild — do not fail the erasure.
 *
 * Refusals (TenantCascadeRefusalError, e.g. an active legal hold): the org
 * survives, so step 1's request could never be satisfied (a rebuild clears it
 * only once the organizations row is gone) and the partner's rows would stay
 * stale forever. So a refusal removes the request again (clearOrgErasureRequest)
 * before the refusal propagates unchanged. Step 1 is never skipped on a
 * pre-check: a hold released between such a check and the cascade's own would
 * erase the org with no mark and no rebuild (#7278). stale_since is left set; the next sweep rebuilds the
 * partner and lifts it. A failed undo is reported, never swallowed silently,
 * and never changes the refusal. Any other cascade failure keeps the request
 * until the erasure is closed; the next rebuild then counts what is left of the
 * org and lifts it (store.ts, erasedPendingOrgIds). A retried erasure marks again.
 *
 * Durable-retry guarantee: if step 4's rebuild succeeds, it recomputes every
 * one of the partner's identities fresh (rebuildFixMemory scans the whole
 * partner) and both marks are moot. If step 4 instead fails, every row step 1
 * and/or step 3 touched is left `stale_since`-set, so `stalePartnerIds`
 * surfaces this partner and jobs/fixOutcomeWorker.ts's sweeper retries it.
 * The only residual risk is a process crash strictly between the cascade's
 * commit and step 3's own commit: one short system transaction (a SELECT of
 * the partner's rows, one advisory lock per identity, one UPDATE), which can
 * also wait behind a concurrent rebuild's identity locks. That is far shorter
 * than the cascade, but it is several statements, not one round trip.
 *
 * Exported so the real-Postgres merge and erasure proofs run exactly this.
 * `hooks.rebuild` is a test seam only.
 */
export async function eraseOrgWithFixMemory(
  orgId: string,
  performedBy: string,
  performedByEmail?: string,
  hooks: { rebuild?: typeof rebuildFixMemory; erasureJobId?: string | null; beforeStep?: () => Promise<void>; holdClaim?: ErasurePulse['holdClaim'] } = {},
) {
  const rebuild = hooks.rebuild ?? rebuildFixMemory;
  // Always mark, even when the org looks held right now. A legal-hold
  // pre-check here once skipped the mark, and a hold released between that
  // check and the cascade's own check let the cascade erase the org with no
  // mark, no post-cascade partner mark and no rebuild, so partner aggregates
  // kept the erased org's counts (#7278). The cascade's own check is the only
  // authoritative one; a refusal is undone below.
  let fixMemoryPartnerId: Awaited<ReturnType<typeof markFixMemoryStaleForOrgErasure>>;
  try {
    fixMemoryPartnerId = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => markFixMemoryStaleForOrgErasure(orgId), 'tenantErasure.fixMemoryStale'));
  } catch (err) {
    tagErasureFailure(err, 'fix_memory_mark');
    throw err;
  }
  let stats: Awaited<ReturnType<typeof cascadeDeleteOrg>>;
  try {
    stats = await cascadeDeleteOrg(orgId, performedBy, performedByEmail, {
      erasureJobId: hooks.erasureJobId ?? null, beforeStep: hooks.beforeStep, holdClaim: hooks.holdClaim,
    });
  } catch (err) {
    if (!(err instanceof TenantCascadeRefusalError)) tagErasureFailure(err, 'cascade');
    if (err instanceof TenantCascadeRefusalError && fixMemoryPartnerId) {
      try {
        await runOutsideDbContext(() =>
          withSystemDbAccessContext(() => clearOrgErasureRequest(orgId), 'tenantErasure.fixMemoryUnmark'));
      } catch (undoErr) {
        console.error(`[TenantErasure] undo of the fix-memory erasure request failed for org ${orgId} after a refused cascade (${err.code}); partner ${fixMemoryPartnerId} rows stay stale until it is removed`, undoErr);
        captureException(undoErr);
      }
    }
    throw err;
  }
  if (fixMemoryPartnerId) {
    try {
      await runOutsideDbContext(() =>
        withSystemDbAccessContext(() => markPartnerFixMemoryStale(fixMemoryPartnerId), 'tenantErasure.fixMemoryStalePartner'));
    } catch (markErr) {
      console.error(`[TenantErasure] post-cascade partner fix-memory mark failed for partner ${fixMemoryPartnerId} (org ${orgId}); continuing to the rebuild attempt`, markErr);
      captureException(markErr);
    }
    try {
      await runOutsideDbContext(() =>
        withSystemDbAccessContext(() => rebuild({ partnerId: fixMemoryPartnerId }), 'tenantErasure.fixMemoryRebuild'));
    } catch (rebuildErr) {
      console.error(`[TenantErasure] fix-memory rebuild failed for partner of org ${orgId}; the persisted rebuild request keeps it stale and the sweeper will retry`, rebuildErr);
      captureException(rebuildErr);
    }
  }
  return stats;
}

export function createTenantErasureWorker(): Worker {
  return new Worker(
    QUEUE_NAME,
    async (job: Job<TenantErasureJobPayload>) => {
      if (job.name !== JOB_NAME) {
        console.warn(`[TenantErasure] Ignoring unknown job name: ${job.name}`);
        return { skipped: true };
      }
      const { orgId, requestId } = job.data;
      const jobId = job.id ?? `tenant-erasure-${orgId}`;

      // The payload is not authority. The request row is: written by the
      // producer after its own checks, claimed here exactly once (a second
      // delivery of this same job gets nothing), for exactly this organization.
      // A job without a claimable row — including any job queued before
      // request rows existed — is refused and audited with nothing touched.
      // The sweeper re-hands-off system-initiated erasures with a fresh row
      // on its next pass; an admin re-runs POST /admin/tenant-erasure.
      const claim = requestId
        ? await claimOrgJobRequest({ requestId, kind: 'tenant_erasure', subjectOrgId: orgId, jobId })
        : ({ ok: false, reason: 'not_claimable' } as const);
      if (!claim.ok) {
        if (claim.reason === 'already_begun') {
          // The run that began it ends it; if its worker is gone, the sweep closes it once it is silent.
          console.warn(`[TenantErasure] an erasure of org ${orgId} has begun already; job ${jobId} (request ${requestId}) does nothing`);
          return { skipped: true, reason: 'already_begun' };
        }
        if (requestId && ['withdrawn', 'superseded'].includes(await closedRequestReason(requestId) ?? '')) {
          // Recorded where it was withdrawn; nothing went wrong.
          console.log(`[TenantErasure] request ${requestId} for org ${orgId} was withdrawn before job ${jobId} began it`);
          return { skipped: true, reason: 'request_withdrawn' };
        }
        const reason = requestId ? 'request_not_claimable' : 'request_missing';
        console.warn(`[TenantErasure] refused for org ${orgId}: ${reason} (job ${jobId})`);
        try {
          await createAuditLog({
            orgId: null,
            actorType: 'system',
            actorId: ANONYMOUS_ACTOR_ID,
            action: 'tenant.erasure.refused_no_request',
            resourceType: 'organization',
            resourceId: orgId,
            details: { jobId, reason, requestId: requestId ?? null },
            result: 'failure',
            errorMessage: 'No claimable erasure request record for this job',
          });
        } catch (auditErr) {
          console.error('[TenantErasure] audit write for refused request failed', auditErr);
        }
        return { skipped: true, reason };
      }
      const { request } = claim;

      // Every way this job ends after the claim closes the request with an
      // outcome (completed, refused, failed), so the row can never be claimed
      // again, not even by this job id: asking again needs a new request. A
      // worker that dies mid-run, or that cannot write the outcome, leaves the
      // row claimed: it does not run again, and the sweep closes and reports it
      // once it is silent (services/orgJobRequests.ts).
      let closed = false;
      const close = async (outcome: 'completed' | 'refused' | 'failed', reason: string | null = null) => {
        closed = true;
        if (outcome === 'failed') {
          // The one error-level line for a request that died after its claim.
          // The job also fails, so the worker's failed-job report fires too.
          console.error(`[TenantErasure] request ${request.id} closed failed (${reason ?? 'unknown'}) for org ${orgId}, job ${jobId}; asking again needs a new request`);
        }
        try {
          await closeOrgJobRequest(request.id, jobId, outcome, reason);
        } catch (closeErr) {
          console.error(`[TenantErasure] closing request ${request.id} as ${outcome} failed; it does not run again, and the sweep closes it once it is silent`, closeErr);
          captureException(closeErr);
        }
      };

      const pulse = startErasurePulse(request.id, jobId);

      try {
        return await runClaimedErasure();
      } catch (err) {
        // Reached only by a throw before the erasure itself started (the
        // organization or requester read, the status-guard audit).
        if (!closed) await close('failed', 'erasure_error:before_delete');
        throw err;
      } finally {
        pulse.stop();
      }

      async function runClaimedErasure() {
      const [organization] = await runOutsideDbContext(() =>
        withSystemDbAccessContext(() =>
          db
            .select({
              status: organizations.status,
              deletedAt: organizations.deletedAt,
            })
            .from(organizations)
            .where(eq(organizations.id, orgId))
            .limit(1)
        )
      );
      const statusAllowsErasure =
        !organization
        || organization.status === 'purging'
        || (organization.status === 'merging' && organization.deletedAt !== null)
        || organization.deletedAt !== null;

      // The requester and their email come from the request row and the live
      // users row, never from the payload.
      let performedBy = ANONYMOUS_ACTOR_ID;
      let performedByEmail: string | undefined;
      let requesterIsPlatformAdmin = false;
      if (request.requestedBy) {
        const [actor] = await runOutsideDbContext(() =>
          withSystemDbAccessContext(() =>
            db
              .select({ isPlatformAdmin: users.isPlatformAdmin, status: users.status, email: users.email })
              .from(users)
              .where(eq(users.id, request.requestedBy!))
              .limit(1)
          )
        );
        performedBy = request.requestedBy;
        performedByEmail = actor?.email ?? undefined;
        requesterIsPlatformAdmin = actor?.isPlatformAdmin === true && actor.status === 'active';
      }

      // A live organization is erased only on a platform-admin request (the
      // route's platform-admin + second factor + typed e-mail confirmation),
      // and only while the requester is still a platform admin. Every
      // system-initiated basis needs the organization's own state to call for
      // erasure (soft-deleted, purging, merged-away shell, or already gone).
      const adminRouteAllowsErasure = request.basis === 'platform_admin' && requesterIsPlatformAdmin;

      if (!statusAllowsErasure && !adminRouteAllowsErasure) {
        const message =
          `[TenantErasure] refused status guard for org ${orgId}: `
          + `status=${organization!.status} deletedAt=${organization!.deletedAt?.toISOString() ?? 'null'}`;
        console.warn(message);
        try {
          await createAuditLog({
            orgId: null,
            actorType: 'user',
            actorId: performedBy,
            actorEmail: performedByEmail,
            action: 'tenant.erasure.refused_status_guard',
            resourceType: 'organization',
            resourceId: orgId,
            details: {
              jobId: job.id,
              requestId: request.id,
              status: organization!.status,
              deletedAt: organization!.deletedAt?.toISOString() ?? null,
              basis: request.basis,
            },
            result: 'failure',
            errorMessage: message,
          });
        } catch (auditErr) {
          console.error('[TenantErasure] audit write for refused status guard failed', auditErr);
        }
        await close('refused', 'status_guard');
        return { skipped: true, reason: 'status_guard' };
      }

      // A person's request can reach this point long after the confirmation
      // (services/adminErasureSweep.ts offers it again when its job was lost).
      const refusal = request.basis === 'platform_admin' ? await adminErasureRefusal(request.id, jobId) : null;
      if (refusal) {
        if (refusal === 'organization_gone') {
          // Another request has erased it. Nobody has to act.
          console.log(`[TenantErasure] org ${orgId} is erased already; request ${request.id} has nothing to do`);
        } else {
          const message = `[TenantErasure] refused for org ${orgId}: ${refusal} since request ${request.id} was confirmed; ${await nothingDeletedNote(orgId)}`;
          console.error(message);
          captureException(new Error(message));
          try {
            await createAuditLog({
              orgId: null,
              actorType: 'user',
              actorId: performedBy,
              actorEmail: performedByEmail,
              action: 'tenant.erasure.refused_changed',
              resourceType: 'organization',
              resourceId: orgId,
              details: { jobId: job.id, requestId: request.id, reason: refusal },
              result: 'failure',
              errorMessage: 'The organization is not as it was when the erasure was confirmed',
            });
          } catch (auditErr) {
            console.error('[TenantErasure] audit write for a refused request failed', auditErr);
          }
        }
        await close('refused', refusal);
        return { skipped: true, reason: refusal };
      }

      try {
        const stats = await eraseOrgWithFixMemory(orgId, performedBy, performedByEmail, {
          erasureJobId: job.id ?? null, beforeStep: pulse.beforeStep, holdClaim: pulse.holdClaim,
        });
        await close('completed');
        return { ...stats, jobId: job.id };
      } catch (err) {
        // The request was closed while this run was silent, and reported then.
        // Nothing more is deleted; what is gone stays gone.
        if (err instanceof ErasureClaimLostError) {
          console.error(`[TenantErasure] the erasure of org ${orgId} (request ${request.id}) stopped: its request was closed meanwhile`);
          return { skipped: true, reason: 'claim_lost', jobId: job.id };
        }
        // A refusal raised after the walk had committed table steps (a hold
        // that appeared mid-walk): the org is partly erased. That is not a
        // skip. Close the request as failed and raise an error-level signal so
        // an operator finishes the erasure once the hold is released; the
        // cascade already audited the refusal with the same progress.
        if (err instanceof TenantCascadeRefusalError && err.progress) {
          const reason = `refused_after_delete:${err.code}`;
          const message =
            `[TenantErasure] partial erasure of org ${orgId}: refused (${err.code}) after `
            + `${err.progress.totalRowsDeleted} row(s) in ${Object.keys(err.progress.tablesDeleted).length} table step(s) were deleted; `
            + 'release the precondition and request the erasure again';
          console.error(message);
          captureException(new Error(message));
          await close('failed', reason);
          return {
            outcome: 'partial_failure' as const,
            reason: err.code,
            jobId: job.id,
            tablesDeleted: err.progress.tablesDeleted,
            totalRowsDeleted: err.progress.totalRowsDeleted,
          };
        }
        // A precondition refusal (e.g. an active legal hold): cascadeDeleteOrg
        // already wrote its own `tenant.erasure.refused_legal_hold` audit row
        // before throwing, and nothing was deleted. Treat it as a skip, not a
        // failure: the job succeeded at doing nothing. The request is closed as
        // refused; once the hold is released, erasing needs a new request (the
        // sweeper writes one for a soft-deleted organization; an admin asks
        // again for a live one).
        if (err instanceof TenantCascadeRefusalError) {
          console.warn(
            `[TenantErasure] refused for org ${orgId}: ${err.code}`,
          );
          await close('refused', err.code);
          return { skipped: true, reason: err.code, jobId: job.id };
        }
        // Record the failure as an audit row so the operator has a
        // structured pointer back to the job + the partial state.
        try {
          await createAuditLog({
            orgId: null,
            actorType: 'user',
            actorId: performedBy,
            actorEmail: performedByEmail,
            action: 'tenant.erasure.failed',
            resourceType: 'organization',
            resourceId: orgId,
            details: {
              jobId: job.id,
              requestId: request.id,
              error: err instanceof Error ? err.message : String(err),
            },
            result: 'failure',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        } catch (auditErr) {
          console.error('[TenantErasure] audit write for failure also failed', auditErr);
        }
        const step = erasureFailureStep(err) ?? 'unknown';
        await close('failed', `erasure_error:${step}`);
        throw err;
      }
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    },
  );
}

export async function initializeTenantErasureWorker(): Promise<void> {
  try {
    erasureWorker = createTenantErasureWorker();
  attachWorkerObservability(erasureWorker, 'tenantErasure');
    erasureWorker.on('error', (error) => {
      console.error('[TenantErasure] Worker error:', error);
      captureException(error);
    });
    erasureWorker.on('failed', (job, error) => {
      console.error(`[TenantErasure] Job ${job?.id} failed:`, error);
      captureException(error);
    });
    console.log('[TenantErasure] Worker initialized');
  } catch (error) {
    console.error('[TenantErasure] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownTenantErasureWorker(): Promise<void> {
  if (erasureWorker) {
    await erasureWorker.close();
    erasureWorker = null;
  }
  if (erasureQueue) {
    await erasureQueue.close();
    erasureQueue = null;
  }
}

// Exported for test introspection.
export const __testOnly = {
  QUEUE_NAME,
  JOB_NAME,
};
