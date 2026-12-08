/**
 * AI-run helpdesk loop W04 (#4176, sub-issue #12387) — the ONE launcher of
 * `ticket_work` runs.
 *
 * Triggers:
 *   - `triage`: a triage proposal marked diagnosis as warranted
 *     (`deviceWork.warranted` with a goal). Starts only the FIRST run on a
 *     ticket (`prior_work_exists` otherwise): later runs come from a person.
 *   - `technician`: the Diagnose button (`POST /tickets/:id/ai-work`). The
 *     route persists the technician's attestation through
 *     `confirmTicketDevice` first, so later re-checks (which pass no
 *     `attestedBy`) can see it.
 *   - `requester_reply`: a verified requester's reply (W05,
 *     ticketHelpdeskSubscriber). Only ever a continuation.
 *
 * Steps: W03's admission (advisory for capacity), then the goal, then
 * `createAndEnqueueAgentRun`, whose in-lock checks are binding (one active
 * run per ticket, at most MAX_TICKET_WORK_RUNS_PER_TICKET in all, the ticket
 * still on this device). The goal never contains raw ticket text: the triage
 * model's own restatement, a goal the technician typed, or a fixed default.
 */
import { randomUUID } from 'node:crypto';
import { ticketWorkGoalSchema, type TicketWorkContinuation, type TicketWorkTriggerRef } from '@breeze/shared';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { captureException } from '../sentry';
import { createAndEnqueueAgentRun, type AgentRunSkipReason } from './runService';
import { loadTicketFilterContext } from './ticketHelpdeskSubscriber';
import { resolveTicketWorkAdmission, type TicketWorkRefusal } from './ticketWorkAdmission';
import { expireTicketWorkCards } from './ticketWorkCards';
import {
  buildTicketWorkContinuationSeed,
  findTicketWorkPrior,
  pendingCardIdsOfRun,
  replyCommentCreatedAt,
  type TicketWorkPrior,
  type TicketWorkPriorRefusal,
} from './ticketWorkContinuation';
import { TICKET_WORK_DEFAULT_GOAL } from './ticketWorkProfile';
import { MAX_TICKET_WORK_RUNS_PER_TICKET, ticketWorkRunCountQuery } from './ticketWorkRunCounts';

export type TicketWorkTrigger =
  | { kind: 'triage'; triageRunId: string; goal: string }
  | { kind: 'technician'; userId: string; goal?: string }
  | { kind: 'requester_reply'; commentId: string };

/**
 * W05 adds `no_prior_work` (a requester reply with no settled prior run on
 * this ticket's device: the first run is triage's or a technician's) and
 * `reply_predates_run` (the reply was written before the prior run started,
 * so that run already saw it).
 */
export type TicketWorkLaunchRefusal =
  | TicketWorkRefusal | 'prior_work_exists' | 'no_prior_work' | 'reply_predates_run' | AgentRunSkipReason;

export type TicketWorkLaunchResult =
  | { launched: true; runId: string }
  | { launched: false; reason: TicketWorkLaunchRefusal; activeRun?: boolean };

const systemRead = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

/**
 * The run's goal, never raw ticket text: triage's restatement, the goal a
 * technician typed, else (on a continuation) the prior run's own stored goal,
 * else the fixed default. Every candidate is re-validated.
 */
function goalFor(trigger: TicketWorkTrigger, priorGoal: string | null): string {
  const typed = trigger.kind === 'triage' ? trigger.goal : trigger.kind === 'technician' ? trigger.goal : undefined;
  for (const candidate of [typed, priorGoal]) {
    if (candidate === undefined || candidate === null) continue;
    const parsed = ticketWorkGoalSchema.safeParse(candidate);
    return parsed.success ? parsed.data : TICKET_WORK_DEFAULT_GOAL;
  }
  return TICKET_WORK_DEFAULT_GOAL;
}

/** A prior-run refusal as the launcher reports it (W05). */
function priorRefusal(detail: TicketWorkPriorRefusal): TicketWorkLaunchRefusal | null {
  switch (detail) {
    case 'not_settled': return 'run_active';
    case 'chain_limit': return 'ticket_run_ceiling';
    default: return null;
  }
}

/**
 * MUST be called with no DB context held: `createAndEnqueueAgentRun` opens
 * its own system context (#1105) and holds no connection across its enqueue.
 * A deleted ticket throws `TicketServiceError` 404 from admission.
 *
 * W05 continuation: a technician press or a verified requester's reply on a
 * ticket whose newest ticket_work run is settled, on the same device and
 * below the chain cap, starts a NEW run seeded from that one
 * (`trigger_ref.continuation`), then expires the prior run's pending cards.
 * A technician press with no such prior (none, or the device was relinked)
 * starts a fresh run; a requester reply then starts nothing.
 */
export async function launchTicketWorkRun(input: {
  orgId: string;
  ticketId: string;
  trigger: TicketWorkTrigger;
}): Promise<TicketWorkLaunchResult> {
  const { orgId, ticketId, trigger } = input;

  const admission = await resolveTicketWorkAdmission({
    orgId,
    ticketId,
    ...(trigger.kind === 'technician' ? { attestedBy: trigger.userId } : {}),
  });
  if (!admission.admit) return { launched: false, reason: admission.reason };

  let prior: TicketWorkPrior | null = null;
  if (trigger.kind === 'triage') {
    const [counts] = await systemRead(() => ticketWorkRunCountQuery(orgId, ticketId));
    if (Number(counts?.total ?? 0) > 0) {
      return { launched: false, reason: 'prior_work_exists', activeRun: Number(counts?.active ?? 0) > 0 };
    }
  } else {
    const found = await findTicketWorkPrior({ orgId, ticketId, deviceId: admission.deviceId });
    if (found.ok) {
      prior = found.prior;
    } else {
      const refusal = priorRefusal(found.detail);
      if (refusal) return { launched: false, reason: refusal };
      if (trigger.kind === 'requester_reply') return { launched: false, reason: 'no_prior_work' };
    }
    if (trigger.kind === 'requester_reply' && prior) {
      const replyAt = await replyCommentCreatedAt({ orgId, ticketId, commentId: trigger.commentId });
      if (!replyAt) return { launched: false, reason: 'no_prior_work' };
      if (replyAt.getTime() <= prior.queuedAt.getTime()) return { launched: false, reason: 'reply_predates_run' };
    }
  }

  let continuation: TicketWorkContinuation | null = null;
  if (prior) {
    const supersededIntentIds = await pendingCardIdsOfRun({ orgId, runId: prior.runId });
    const seed = await buildTicketWorkContinuationSeed(prior, { supersededIntentIds });
    continuation = { fromRunId: prior.runId, chain: prior.chain + 1, seed };
  }

  const goal = goalFor(trigger, prior?.goal ?? null);
  const triggerRef: TicketWorkTriggerRef = {
    ticketId,
    deviceId: admission.deviceId,
    ground: admission.ground,
    goal,
    source: trigger.kind,
    ...(trigger.kind === 'triage' ? { triageRunId: trigger.triageRunId } : {}),
    ...(trigger.kind === 'technician' ? { requestedByUserId: trigger.userId } : {}),
    ...(trigger.kind === 'requester_reply' ? { commentId: trigger.commentId } : {}),
    ...(continuation ? { continuation } : {}),
  };
  const dedupeKey = trigger.kind === 'triage' ? `ticket-work:triage:${trigger.triageRunId}`
    : trigger.kind === 'technician' ? `ticket-work:tech:${randomUUID()}`
    : `ticket-work:reply:${trigger.commentId}`;

  // A technician pressing the button has already chosen: the agent's
  // category/priority filters apply only to the automatic triggers.
  let ticketContext: { category: string | null; categoryId: string | null; priority: 'low' | 'normal' | 'high' | 'urgent' } | undefined;
  if (trigger.kind !== 'technician') {
    const filter = await systemRead(() => loadTicketFilterContext(ticketId, orgId));
    if (filter) {
      ticketContext = {
        category: filter.category,
        categoryId: filter.categoryId,
        priority: filter.priority as 'low' | 'normal' | 'high' | 'urgent',
      };
    }
  }

  const result = await createAndEnqueueAgentRun({
    orgId,
    kind: 'helpdesk',
    triggerKind: 'ticket',
    ticketId,
    deviceId: admission.deviceId,
    profile: 'ticket_work',
    triggerRef: triggerRef as unknown as Record<string, unknown>,
    dedupeKey,
    ...(ticketContext ? { ticketContext } : {}),
  });
  if (!result.created) return { launched: false, reason: result.skipped };

  if (prior) {
    // The new run replaces the prior run's pending cards (spec §4.7). A failed
    // expiry never undoes the admission: those cards still expire at their
    // own deadline.
    try {
      await expireTicketWorkCards({ orgId, ticketId, cause: 'run_superseded', runIds: [prior.runId] });
    } catch (err) {
      console.error('[ticketWorkLauncher] expiring the superseded run\'s cards failed', {
        ticketId, orgId, priorRunId: prior.runId, error: err instanceof Error ? err.message : String(err),
      });
      captureException(err);
    }
  }
  return { launched: true, runId: result.run.id };
}

const RELINK = 'Confirm the device, then press Diagnose.';

/**
 * The fixed line the triage note carries about diagnosis. Null when the org
 * has not opted in (`stage_disabled`, `agent_off`) or the ticket is closed:
 * nothing to say there.
 */
export function diagnosisLineFor(result: TicketWorkLaunchResult): string | null {
  if (result.launched) {
    return 'Device diagnosis started on the linked device. Its findings will be added as a separate private note.';
  }
  switch (result.reason) {
    case 'stage_disabled':
    case 'agent_off':
    case 'ticket_closed':
      return null;
    case 'no_device':
      return 'No device diagnosis ran: no device is linked to this ticket. Link the device, then press Diagnose.';
    case 'device_link_untrusted':
      return `No device diagnosis ran: the linked device was chosen automatically and has not been confirmed by a technician. ${RELINK}`;
    case 'device_out_of_scope':
    case 'device_decommissioned':
      return 'No device diagnosis ran: the linked device is outside what the helpdesk agent may work on.';
    case 'no_ground':
      return `No device diagnosis ran: nothing ties the linked device to this ticket yet. ${RELINK}`;
    case 'run_active':
    case 'ticket_work_run_active':
      return 'No new device diagnosis ran: one is already in progress for this ticket.';
    case 'ticket_run_ceiling':
    case 'ticket_work_ceiling':
      return `No device diagnosis ran: this ticket has reached its limit of ${MAX_TICKET_WORK_RUNS_PER_TICKET} diagnosis runs.`;
    case 'prior_work_exists':
      // W05: a requester reply that started a continuation must not also
      // leave a note telling the technician to press Diagnose.
      if (result.activeRun) return 'Device diagnosis is continuing in a separate run for this ticket.';
      return 'No new device diagnosis ran automatically: this ticket already has one. Press Diagnose to run another.';
    case 'no_prior_work':
    case 'reply_predates_run':
      // Requester-reply refusals: never part of a triage note.
      return null;
    default:
      // Every other run-admission skip: a fixed sentence plus the code.
      return `No device diagnosis ran this time (${String(result.reason).replace(/[^a-z0-9_]/g, '_')}). Press Diagnose to try again.`;
  }
}
