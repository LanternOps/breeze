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
 *   - `requester_reply`: W05 adds the caller.
 *
 * Steps: W03's admission (advisory for capacity), then the goal, then
 * `createAndEnqueueAgentRun`, whose in-lock checks are binding (one active
 * run per ticket, at most MAX_TICKET_WORK_RUNS_PER_TICKET in all, the ticket
 * still on this device). The goal never contains raw ticket text: the triage
 * model's own restatement, a goal the technician typed, or a fixed default.
 */
import { randomUUID } from 'node:crypto';
import { ticketWorkGoalSchema, type TicketWorkTriggerRef } from '@breeze/shared';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { createAndEnqueueAgentRun, type AgentRunSkipReason } from './runService';
import { loadTicketFilterContext } from './ticketHelpdeskSubscriber';
import { resolveTicketWorkAdmission, type TicketWorkRefusal } from './ticketWorkAdmission';
import { TICKET_WORK_DEFAULT_GOAL } from './ticketWorkProfile';
import { MAX_TICKET_WORK_RUNS_PER_TICKET, ticketWorkRunCountQuery } from './ticketWorkRunCounts';

export type TicketWorkTrigger =
  | { kind: 'triage'; triageRunId: string; goal: string }
  | { kind: 'technician'; userId: string; goal?: string }
  | { kind: 'requester_reply'; commentId: string };

export type TicketWorkLaunchRefusal = TicketWorkRefusal | 'prior_work_exists' | AgentRunSkipReason;

export type TicketWorkLaunchResult =
  | { launched: true; runId: string }
  | { launched: false; reason: TicketWorkLaunchRefusal };

const systemRead = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

function goalFor(trigger: TicketWorkTrigger): string {
  const candidate = trigger.kind === 'triage' ? trigger.goal : trigger.kind === 'technician' ? trigger.goal : undefined;
  if (candidate === undefined) return TICKET_WORK_DEFAULT_GOAL;
  const parsed = ticketWorkGoalSchema.safeParse(candidate);
  return parsed.success ? parsed.data : TICKET_WORK_DEFAULT_GOAL;
}

/**
 * MUST be called with no DB context held: `createAndEnqueueAgentRun` opens
 * its own system context (#1105) and holds no connection across its enqueue.
 * A deleted ticket throws `TicketServiceError` 404 from admission.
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

  if (trigger.kind === 'triage') {
    const [counts] = await systemRead(() => ticketWorkRunCountQuery(orgId, ticketId));
    if (Number(counts?.total ?? 0) > 0) return { launched: false, reason: 'prior_work_exists' };
  }

  const goal = goalFor(trigger);
  const triggerRef: TicketWorkTriggerRef = {
    ticketId,
    deviceId: admission.deviceId,
    ground: admission.ground,
    goal,
    source: trigger.kind,
    ...(trigger.kind === 'triage' ? { triageRunId: trigger.triageRunId } : {}),
    ...(trigger.kind === 'technician' ? { requestedByUserId: trigger.userId } : {}),
    ...(trigger.kind === 'requester_reply' ? { commentId: trigger.commentId } : {}),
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
      return 'No new device diagnosis ran automatically: this ticket already has one. Press Diagnose to run another.';
    default:
      // Every other run-admission skip: a fixed sentence plus the code.
      return `No device diagnosis ran this time (${String(result.reason).replace(/[^a-z0-9_]/g, '_')}). Press Diagnose to try again.`;
  }
}
