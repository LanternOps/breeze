/**
 * Org merge worker (org-lifecycle Wave 2, Task 4).
 *
 * Runs Phase C ("dispose") of the merge, described but deliberately NOT
 * implemented by `services/orgMerge.ts`'s `executeOrgMerge` (Task 3): once
 * the merge transaction has committed and `executeOrgMerge`'s follow-up
 * transaction has stamped the loser org `deleted_at`, leaving it
 * `status='merging'` as a terminal shell, this worker
 *
 *   1. audits `org.merge.completed` (org-less: the loser's own audit trail is
 *      erased with it, so the record of the merge cannot live scoped to it),
 *   2. hands the loser off to the tenant-erasure queue so its now-empty shell
 *      gets the same GDPR-grade cascade delete a manual erasure would run,
 *   3. audits `org.merge.erasure_enqueued`, and
 *   4. best-effort removes the loser from the partner's saved organization
 *      order (cosmetic — a stale id left there is merely ignored by the list
 *      endpoint's ordering, matching no row, never a correctness bug).
 *
 * Before any of that, and before `executeOrgMerge` fences anything, the job
 * re-checks the stored requester against live rows
 * (`services/orgMergePerformerAuthority.ts`): a user who was deactivated,
 * removed from the partner, or lost `organizations:write` or reach over either
 * org since enqueueing fails the job terminally with an `org.merge.failed`
 * audit and no data touched.
 *
 * Module shape mirrors `jobs/tenantErasure.ts` verbatim: a lazily-created
 * Queue/Worker singleton pair, `jobId = org-merge-<loserOrgId>` so a
 * double-trigger (a second admin click, a route retry) collapses into the
 * same job, `attempts: 1` because a partial retry could re-run
 * `executeOrgMerge` against an already-merging/-merged org and mask a real
 * structural bug, and the same error-handler wiring on init.
 *
 * On failure: `executeOrgMerge` throws BEFORE this worker's Phase-C code
 * below ever runs — it has already unfenced the loser back to its prior
 * status and written its own org-less `org.merge.failed` audit internally
 * (see orgMerge.ts). This worker does not catch that throw: it must
 * propagate untouched so BullMQ records the job failed and — critically —
 * so NO erasure job is ever enqueued for a merge that never committed. The
 * three failure modes this can't self-heal are the `tenantOffboarding.ts`
 * sweeper's job, not this worker's retry (see `sweepOffboardingTenants`):
 *
 *   case 1  merge committed and stamped, but this worker died before
 *           finishing Phase C            -> re-enqueue the erasure
 *   case 2  fence set, but the worker died before Phase B ever opened
 *           (no merge event exists)      -> unfence back to the prior status
 *   case 3  Phase B committed (merge event exists) but the follow-up
 *           terminal-shell stamp never landed
 *                                        -> stamp it, then enqueue erasure
 *
 * Cases 2 and 3 look identical on the `organizations` row (`merging` +
 * `deleted_at IS NULL`); only the `org_merge_events` row tells them apart, and
 * getting that backwards would resurrect an already-emptied org.
 */

import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import { runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { captureException } from '../services/sentry';
import { getBullMQConnection } from '../services/redis';
import { enqueueOrReplaceStale } from '../services/bullmqUtils';
import { executeOrgMerge, type ExecuteOrgMergeInput, type OrgMergeResult } from '../services/orgMerge';
import { enqueueTenantErasure } from './tenantErasure';
import {
  claimOrgJobRequest,
  closeOrgJobRequest,
  ensureSystemErasureRequest,
  requesterEmail,
} from '../services/orgJobRequests';
import { ANONYMOUS_ACTOR_ID } from '../services/auditEvents';
import { createAuditLog, type CreateAuditLogParams } from '../services/auditService';
import { removeOrgFromPartnerOrder } from '../services/orgOrdering';
import { resolveMergePerformerRefusal } from '../services/orgMergePerformerAuthority';
import { EVIDENCE_HOLD_DEFERRED_ACTION, findEvidenceHold } from '../services/orgEvidenceHold';
import { attachWorkerObservability } from './workerObservability';

const QUEUE_NAME = 'org-merge';
const JOB_NAME = 'org-merge';

export interface OrgMergeJobPayload {
  loserOrgId: string;
  survivorOrgId: string;
  partnerId: string;
  /**
   * The `org_job_requests` row the merge route wrote. The worker claims it
   * for exactly this pair and partner before anything is fenced, and takes
   * the performer from it. A job without one is refused.
   */
  requestId?: string;
  /** Display only. Never read for authorization or attribution. */
  performedBy?: string;
  performedByEmail?: string;
}

let mergeQueue: Queue | null = null;
let mergeWorker: Worker | null = null;

export function getOrgMergeQueue(): Queue {
  if (!mergeQueue) {
    mergeQueue = new Queue(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return mergeQueue;
}

/**
 * Enqueue a merge job. `jobId = org-merge-<loserOrgId>` so a double-trigger (a
 * second admin click, a route retry) coalesces into the same job.
 *
 * The bare `queue.add` this used to be was a WEDGE. BullMQ's jobId dedup does
 * not distinguish "already running" from "sitting in the failed set": with
 * `attempts: 1` and `removeOnFail: { count: 50 }`, a merge that fails leaves
 * its job behind, and every subsequent `add` under the same jobId is silently
 * DROPPED — `add` returns the stale failed job, the route happily reports a job
 * id, and nothing ever runs. Since `executeOrgMerge` unfences the loser on
 * failure, the org looks perfectly mergeable and the admin has no signal at all
 * beyond "I clicked merge and nothing happened", for the next 50 failures of
 * any merge on this queue.
 *
 * `enqueueOrReplaceStale` (services/bullmqUtils) is the repo's established
 * answer, lifted from `jobs/alertWorker.ts`'s `triggerDeviceEvaluation`: reuse a
 * live job, replace a spent record. A genuine in-flight merge is still
 * collapsed, not restarted.
 *
 * `completed` counts as spent, and that is deliberate: a merge that already ran
 * for this loser can only be re-requested against a DIFFERENT survivor (the
 * same pair is refused by `loadAndValidate`, which sees the terminal shell), so
 * the request must reach the engine and be judged there rather than swallowed
 * by a queue record that expires after 50 jobs anyway.
 */
export async function enqueueOrgMerge(payload: OrgMergeJobPayload): Promise<{ id: string }> {
  return enqueueOrReplaceStale(
    getOrgMergeQueue(),
    JOB_NAME,
    `org-merge-${payload.loserOrgId}`,
    payload,
    {
      attempts: 1,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 50 },
    },
    '[OrgMerge]',
  );
}

/** Never throws — a lost audit must not turn a successful step into a failed job. */
async function writeAudit(entry: CreateAuditLogParams): Promise<void> {
  try {
    await createAuditLog(entry);
  } catch (err) {
    console.error(`[OrgMerge] audit write for '${entry.action}' failed:`, err);
  }
}

/** The worker's job processor. Exported so it can be driven without a live queue. */
export async function processOrgMergeJob(job: Pick<Job<OrgMergeJobPayload>, 'name' | 'id' | 'data'>) {
  if (job.name !== JOB_NAME) {
    console.warn(`[OrgMerge] Ignoring unknown job name: ${job.name}`);
    return { skipped: true };
  }
  const { loserOrgId, survivorOrgId, partnerId, requestId } = job.data;
  const jobId = job.id ?? `org-merge-${loserOrgId}`;

  // The payload is not authority. The merge route recorded the request
  // (pair, partner, requester, typed name) after its checks; claim that row
  // for exactly this pair and partner before anything else. A retry of this
  // same job re-uses its claim; no other job can. A job without a claimable
  // row — including one queued before request rows existed — is refused with
  // nothing touched; the requester re-submits the merge.
  const claim = requestId
    ? await claimOrgJobRequest({
      requestId,
      kind: 'org_merge',
      subjectOrgId: loserOrgId,
      survivorOrgId,
      subjectPartnerId: partnerId,
      jobId,
    })
    : ({ ok: false, reason: 'not_claimable' } as const);
  if (!claim.ok || !claim.request.requestedBy) {
    const reason = requestId ? 'request_not_claimable' : 'request_missing';
    // A merge row always names its requester (table check); should one ever
    // claim without it, close it rather than leave it claimable by this job.
    if (claim.ok) {
      await closeOrgJobRequest(claim.request.id, jobId, 'refused', 'request_missing_requester').catch((closeErr) => {
        console.error(`[OrgMerge] closing request ${claim.request.id} failed`, closeErr);
        captureException(closeErr);
      });
    }
    await writeAudit({
      orgId: null,
      actorType: 'system',
      actorId: ANONYMOUS_ACTOR_ID,
      action: 'org.merge.failed',
      resourceType: 'organization',
      resourceId: loserOrgId,
      details: { survivorOrgId, reason, jobId, requestId: requestId ?? null },
      result: 'failure',
    });
    throw new UnrecoverableError(
      `Organization merge not run: no claimable merge request record for this job (${reason})`,
    );
  }
  const request = claim.request;
  const performedBy: string = claim.request.requestedBy;

  // Every way this job ends after the claim closes the request with an
  // outcome, so the same job id can never claim it again: a merge refused or
  // failed here needs a new request (and a new second factor and typed name at
  // the route). A worker that dies mid-run leaves the row claimed; the
  // stalled-job re-run re-uses the claim within the claim window
  // (services/orgJobRequests.ts). The merge itself is one transaction, so a
  // re-run after a crash starts from an unmerged pair.
  let closed = false;
  const close = async (outcome: 'completed' | 'refused' | 'failed', reason: string | null = null) => {
    closed = true;
    if (outcome === 'failed') {
      // The one error-level line for a request that died after its claim.
      // The job also fails, so the worker's failed-job report fires too.
      console.error(`[OrgMerge] request ${request.id} closed failed (${reason ?? 'unknown'}) for ${loserOrgId} into ${survivorOrgId}, job ${jobId}; asking again needs a new request`);
    }
    try {
      await closeOrgJobRequest(request.id, jobId, outcome, reason);
    } catch (closeErr) {
      console.error(`[OrgMerge] closing request ${request.id} as ${outcome} failed; the claim window still bounds it`, closeErr);
      captureException(closeErr);
    }
  };

  let input: ExecuteOrgMergeInput;
  let result: OrgMergeResult;
  // Which step a failure happened in, recorded on the closed request. The
  // merge itself is one transaction: a failure at `merge` rolled it back.
  let step: 'requester_read' | 'performer_check' | 'merge' = 'requester_read';
  try {
    const performedByEmail = (await requesterEmail(performedBy)) ?? undefined;
    input = { loserOrgId, survivorOrgId, partnerId, performedBy, performedByEmail };

    // The route authorized the requester when it enqueued this job; the job
    // may run later. Re-check the stored performer against live rows (still
    // active, still in this partner or a platform admin, still holding
    // organizations:write over both orgs) before anything is fenced. A
    // lookup failure throws out of here with nothing touched. A refusal is
    // terminal: re-running the job cannot make the performer qualify again.
    step = 'performer_check';
    const refusal = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => resolveMergePerformerRefusal(input)),
    );
    if (refusal) {
      await writeAudit({
        orgId: null,
        actorType: 'user',
        actorId: performedBy,
        actorEmail: performedByEmail,
        action: 'org.merge.failed',
        resourceType: 'organization',
        resourceId: loserOrgId,
        details: {
          survivorOrgId,
          requestId: request.id,
          reason: 'performer_no_longer_authorized',
          performerCheck: refusal,
        },
        result: 'failure',
      });
      await close('refused', 'performer_no_longer_authorized');
      throw new UnrecoverableError(
        `Organization merge not run: the requesting user is no longer authorized to merge these organizations (${refusal})`,
      );
    }

    // Phase B. A throw here propagates untouched — see the failure-mode
    // note in the module docstring. Nothing below this line may run for a
    // merge that did not commit.
    step = 'merge';
    result = await executeOrgMerge(input);
  } catch (err) {
    if (!closed) await close('failed', `merge_error:${step}`);
    throw err;
  }

  // The merge committed: the request is done. Phase C (the erasure hand-off
  // of the merged-away shell) has its own request row and its own recovery
  // in the offboarding sweeper, so a Phase C failure does not reopen this one.
  await close('completed');
  await runMergePhaseC(input, result);

  return { ...result, jobId: job.id };
}

/**
 * Phase C — dispose. Runs only after `executeOrgMerge` committed Phase B.
 *
 * Exported as the engine test hook for PAM ownership epochs W5 (#8207): until
 * W6 the `blocks-merge` refusal keeps Phase B from ever committing a merge
 * whose loser owns `pam_actuations`/`pam_actuation_results`, so the
 * evidence-hold tests build the
 * post-Phase-B state by hand and drive this directly.
 *
 * Every loser is handed to erasure. A loser kept as an evidence-hold shell is
 * erased SCOPED by `cascadeDeleteOrg` itself (#8746): its PAM evidence and its
 * organizations row stay, everything else goes. The deferral of the evidence
 * is audited here (`tenant.erasure.deferred_evidence_hold`, org-less). The
 * hold is re-read from the database only to word the audit: the scoping is
 * decided by `cascadeDeleteOrg`'s own read, so no `result` built by another
 * path can talk erasure out of it.
 */
export async function runMergePhaseC(input: ExecuteOrgMergeInput, result: OrgMergeResult): Promise<void> {
  const { loserOrgId, survivorOrgId, partnerId, performedBy, performedByEmail } = input;
  await writeAudit({
    orgId: null,
    actorType: 'user',
    actorId: performedBy,
    actorEmail: performedByEmail,
    action: 'org.merge.completed',
    resourceType: 'organization',
    resourceId: loserOrgId,
    details: {
      survivorOrgId,
      mergeEventId: result.mergeEventId,
      tables: result.tables,
      warnings: result.warnings,
    },
    result: 'success',
  });

  const hold = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() => findEvidenceHold(loserOrgId)),
  );
  // Enqueue first: both audits below claim the erasure is under way. The
  // merge has committed and the loser is now a stamped shell in the database;
  // record the erasure request for it (attributed to the merge's requester)
  // and hand the erasure job only that record.
  const erasureRequest = await ensureSystemErasureRequest(loserOrgId, 'merge_shell', performedBy);
  const erasureJob = await enqueueTenantErasure({
    orgId: loserOrgId,
    requestId: erasureRequest.id,
    performedBy,
    performedByEmail,
  });

  if (hold) {
    await writeAudit({
      orgId: null,
      actorType: 'user',
      actorId: performedBy,
      actorEmail: performedByEmail,
      action: EVIDENCE_HOLD_DEFERRED_ACTION,
      resourceType: 'organization',
      resourceId: loserOrgId,
      details: {
        stage: 'merge_phase_c',
        survivorOrgId: hold.survivorOrgId,
        mergeEventId: hold.mergeEventId,
        holdReason: hold.reason,
        note: 'the merged-away organization still owns privileged-access evidence; erasure removes everything else now, and the evidence and the (deleted, non-operational) organization row are erased with the surviving organization or once retention empties the evidence',
      },
      result: 'success',
    });
  }

  await writeAudit({
    orgId: null,
    actorType: 'user',
    actorId: performedBy,
    actorEmail: performedByEmail,
    action: 'org.merge.erasure_enqueued',
    resourceType: 'organization',
    resourceId: loserOrgId,
    details: { erasureJobId: erasureJob.id, ...(hold ? { evidenceHoldScoped: true } : {}) },
    result: 'success',
  });

  // Cosmetic, best-effort: never lets a failure here mask a completed
  // merge + enqueued erasure, which are the parts that actually matter.
  try {
    await removeOrgFromPartnerOrder(partnerId, loserOrgId);
  } catch (err) {
    console.error(
      `[OrgMerge] failed to remove org ${loserOrgId} from partner ${partnerId}'s saved order:`,
      err,
    );
  }
}

export function createOrgMergeWorker(): Worker {
  return new Worker(QUEUE_NAME, processOrgMergeJob, {
    connection: getBullMQConnection(),
    concurrency: 1,
  });
}

export async function initializeOrgMergeWorker(): Promise<void> {
  try {
    mergeWorker = createOrgMergeWorker();
    attachWorkerObservability(mergeWorker, 'orgMerge');
    mergeWorker.on('error', (error) => {
      console.error('[OrgMerge] Worker error:', error);
      captureException(error);
    });
    mergeWorker.on('failed', (job, error) => {
      console.error(`[OrgMerge] Job ${job?.id} failed:`, error);
      captureException(error);
    });
    console.log('[OrgMerge] Worker initialized');
  } catch (error) {
    console.error('[OrgMerge] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownOrgMergeWorker(): Promise<void> {
  if (mergeWorker) {
    await mergeWorker.close();
    mergeWorker = null;
  }
  if (mergeQueue) {
    await mergeQueue.close();
    mergeQueue = null;
  }
}

// Exported for test introspection.
export const __testOnly = {
  QUEUE_NAME,
  JOB_NAME,
};
