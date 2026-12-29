/**
 * AI-run helpdesk loop W05 (#4176, sub-issue #12388): continuing ticket work.
 *
 * A continuation is a NEW `ticket_work` run seeded from the previous settled
 * run on the same ticket and device (W00 C7). Nothing resumes in place. The
 * launcher (`ticketWorkLauncher.ts`) asks `findTicketWorkPrior` whether one
 * exists, builds the seed here, stores it on `trigger_ref.continuation`, and
 * then expires the prior run's pending cards (`ticketWorkCards.ts`).
 *
 * The seed is rendered by the troubleshoot continuation's renderer
 * (`renderRunContinuationSeed`): fixed lines outside, everything the prior
 * run's model or device wrote inside ONE untrusted fence, capped at
 * TICKET_WORK_CONTINUATION_SEED_MAX_BYTES. The new requester message is never
 * copied into the seed; it reaches the run only through the ticket context
 * the prompt already fences.
 */
import { ticketWorkFindingsSchema, type TicketWorkFindings } from '@breeze/shared';
import { and, desc, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { ticketComments, tickets } from '../../db/schema';
import { loadRunContinuationSteps } from './runContinuationSteps';
import { TICKET_WORK_PROFILE } from './ticketWorkAdmission';
import { ACTIVE_TICKET_WORK_RUN_STATUSES } from './ticketWorkRunCounts';
import { renderRunContinuationSeed, type ContinuationStep } from './troubleshootProfile';

/** A continuation of a continuation, at most: the prior run's chain must be below it. */
export const TICKET_WORK_MAX_CONTINUATION_CHAIN = 2;
/** Same cap as TROUBLESHOOT_CONTINUATION_SEED_MAX_BYTES (W00 C7). */
export const TICKET_WORK_CONTINUATION_SEED_MAX_BYTES = 12_288;
/** The fence label of a ticket-work seed. Fixed. */
export const TICKET_WORK_SEED_FENCE_LABEL = 'prior_ticket_work_run';

/**
 * A prior run may be continued once it is no longer active. Active is exactly
 * W00 C6's set (`queued`, `running`), the same set run admission binds on, so
 * a run that ended any other way (`expired`, `skipped`, `blocked` included)
 * never reads as in progress and never blocks the ticket.
 */
const ACTIVE: ReadonlySet<string> = new Set<string>(ACTIVE_TICKET_WORK_RUN_STATUSES);

/** `goal` is the prior run's own stored goal (never raw ticket text), or null. */
export type TicketWorkPrior = { runId: string; chain: number; queuedAt: Date; goal: string | null };

export type TicketWorkPriorRefusal = 'none' | 'not_settled' | 'other_device' | 'chain_limit';

const systemRead = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

function goalOf(triggerRef: unknown): string | null {
  const goal = ((triggerRef ?? null) as { goal?: unknown } | null)?.goal;
  return typeof goal === 'string' ? goal : null;
}

function chainOf(triggerRef: unknown): number {
  const chain = ((triggerRef ?? null) as { continuation?: { chain?: unknown } | null } | null)?.continuation?.chain;
  return typeof chain === 'number' && Number.isInteger(chain) && chain > 0 ? chain : 0;
}

/**
 * The newest `ticket_work` run on (orgId, ticketId), whatever its device.
 *  - none on the ticket: `none` (the launcher starts a fresh run);
 *  - still `queued` or `running`: `not_settled` (one active run per ticket);
 *    every other status is settled;
 *  - on another device (the technician relinked): `other_device`, and the
 *    launcher starts a fresh run with no seed;
 *  - its chain at the cap: `chain_limit`.
 * Otherwise that run is the prior, with its own chain (the new run's is +1).
 */
export async function findTicketWorkPrior(input: { orgId: string; ticketId: string; deviceId: string }):
  Promise<{ ok: true; prior: TicketWorkPrior } | { ok: false; detail: TicketWorkPriorRefusal }> {
  const [newest] = await systemRead(() => db
    .select({
      id: aiAgentRuns.id,
      status: aiAgentRuns.status,
      deviceId: aiAgentRuns.deviceId,
      queuedAt: aiAgentRuns.queuedAt,
      triggerRef: aiAgentRuns.triggerRef,
    })
    .from(aiAgentRuns)
    .where(and(
      eq(aiAgentRuns.orgId, input.orgId),
      eq(aiAgentRuns.ticketId, input.ticketId),
      eq(aiAgentRuns.profile, TICKET_WORK_PROFILE),
    ))
    .orderBy(desc(aiAgentRuns.queuedAt), desc(aiAgentRuns.id))
    .limit(1));
  if (!newest) return { ok: false, detail: 'none' };
  if (ACTIVE.has(newest.status)) return { ok: false, detail: 'not_settled' };
  if (newest.deviceId !== input.deviceId) return { ok: false, detail: 'other_device' };
  const chain = chainOf(newest.triggerRef);
  if (chain >= TICKET_WORK_MAX_CONTINUATION_CHAIN) return { ok: false, detail: 'chain_limit' };
  return { ok: true, prior: { runId: newest.id, chain, queuedAt: newest.queuedAt, goal: goalOf(newest.triggerRef) } };
}

/**
 * When the requester's reply was written: the comment's own `created_at`,
 * pinned to the ticket and its org. Null when the comment is gone or belongs
 * elsewhere. A reply written before the prior run was queued is not news to
 * that run, so it continues nothing.
 */
export async function replyCommentCreatedAt(input: { orgId: string; ticketId: string; commentId: string }): Promise<Date | null> {
  const [row] = await systemRead(() => db
    .select({ createdAt: ticketComments.createdAt })
    .from(ticketComments)
    .innerJoin(tickets, eq(ticketComments.ticketId, tickets.id))
    .where(and(
      eq(ticketComments.id, input.commentId),
      eq(ticketComments.ticketId, input.ticketId),
      eq(tickets.orgId, input.orgId),
    ))
    .limit(1));
  return row?.createdAt ?? null;
}

/** The prior run's cards a continuation replaces: its `pending_approval` intents, org-pinned. */
export async function pendingCardIdsOfRun(input: { orgId: string; runId: string }): Promise<string[]> {
  const rows = await systemRead(() => db
    .select({ id: actionIntents.id })
    .from(actionIntents)
    .where(and(
      eq(actionIntents.requestingAgentRunId, input.runId),
      eq(actionIntents.orgId, input.orgId),
      eq(actionIntents.status, 'pending_approval'),
    )));
  return rows.map((r) => r.id);
}

const withoutTrailingPeriod = (claim: string) => claim.trim().replace(/\.+$/, '');

/**
 * The prior run's findings as one summary line: `<summary> Observed: <c1>;
 * <c2>. Inferred: <c3>.` From the findings W04 stored on the run (already
 * evidence-checked); the run's `summary` column when none were stored or they
 * no longer parse. The renderer caps and neutralizes it.
 */
export function flattenFindingsForSeed(f: TicketWorkFindings | null, summaryColumn: string | null): string | null {
  if (f === null) return summaryColumn;
  const parsed = ticketWorkFindingsSchema.safeParse(f);
  if (!parsed.success) {
    // Stored findings were validated when written; one that no longer parses
    // (schema drift) degrades the seed to the summary column, visibly.
    console.warn('[ticketWorkContinuation] stored ticket-work findings no longer parse; seeding from the run summary', {
      issues: parsed.error.issues.length,
    });
    return summaryColumn;
  }
  const { summary, findings } = parsed.data;
  const parts = [summary.trim()];
  for (const basis of ['observed', 'inferred'] as const) {
    const claims = findings.filter((x) => x.basis === basis).map((x) => withoutTrailingPeriod(x.claim)).filter(Boolean);
    if (claims.length > 0) parts.push(`${basis === 'observed' ? 'Observed' : 'Inferred'}: ${claims.join('; ')}.`);
  }
  return parts.join(' ');
}

/**
 * The seed for a continuation of `prior` (already chosen by
 * `findTicketWorkPrior`). Each intent the prior run requested is a step; an
 * id in `supersededIntentIds` (a pending card the launcher is about to
 * expire) reads `cancelled`, because the new run replaces it.
 */
export async function buildTicketWorkContinuationSeed(
  prior: TicketWorkPrior,
  opts: { supersededIntentIds: readonly string[] },
): Promise<string> {
  const state = await loadRunContinuationSteps(prior.runId);
  const superseded = new Set(opts.supersededIntentIds);
  const stored = (state.outcome as { ticketWorkFindings?: TicketWorkFindings } | null)?.ticketWorkFindings ?? null;
  return renderRunContinuationSeed({
    fromRunId: prior.runId,
    summary: flattenFindingsForSeed(stored, state.summary),
    steps: state.steps.map(({ intentId, label, status, result, errorCode }): ContinuationStep => ({
      label,
      status: superseded.has(intentId) ? 'cancelled' : status,
      result,
      errorCode,
    })),
    intro: `This run continues an earlier diagnosis of the same device for this ticket (run ${prior.runId}). `
      + 'What it found and what happened to each change it proposed is below.',
    fenceLabel: TICKET_WORK_SEED_FENCE_LABEL,
    maxBytes: TICKET_WORK_CONTINUATION_SEED_MAX_BYTES,
  });
}
