/**
 * Whether a ticket may get a device work run (AI-run helpdesk loop W03, W00 C6).
 *
 * Split in two: `decideTicketWorkAdmission(facts)` is pure, with a fixed
 * refusal precedence (`TICKET_WORK_REFUSAL_ORDER`), and
 * `resolveTicketWorkAdmission` loads the facts. No production code calls
 * admission in W03; W04 (the `ticket_work` run) and later waves consume it.
 */
import { isTrustedDeviceLink, isVerifiedRequesterVerification, type AiAgentMode, type AiAgentTriggers } from '@breeze/shared';

export type TicketWorkGround = 'alert' | 'technician_attestation' | 'requester_single_device';
export type TicketWorkRefusal =
  | 'ticket_closed' | 'stage_disabled' | 'agent_off' | 'no_device' | 'device_link_untrusted'
  | 'device_out_of_scope' | 'device_decommissioned' | 'no_ground' | 'run_active' | 'ticket_run_ceiling';

/** W00 C7: `ticket_work` runs per ticket, whatever their status. */
export const MAX_TICKET_WORK_RUNS_PER_TICKET = 3;
export const TICKET_WORK_PROFILE = 'ticket_work' as const;
/**
 * False until a staff-recorded assignment source exists (W00 C6). Ground 3
 * (`requester_single_device`) is built, but stays closed while this is false:
 * a checkout row is not yet a staff assertion of who uses a device.
 */
export const REQUESTER_CHECKOUT_IS_STAFF_RECORDED = false;

/**
 * Refusal precedence; the first failing check wins. Policy, then device, then
 * ground, then capacity: a technician is told about the device before being
 * told to confirm it, because confirming a decommissioned device would not
 * help.
 */
export const TICKET_WORK_REFUSAL_ORDER = [
  'ticket_closed', 'agent_off', 'stage_disabled', 'no_device', 'device_out_of_scope', 'device_decommissioned',
  'device_link_untrusted', 'no_ground', 'run_active', 'ticket_run_ceiling',
] as const satisfies readonly TicketWorkRefusal[];

// Compile-time: the order lists every refusal (and nothing else).
type MissingFromOrder = Exclude<TicketWorkRefusal, (typeof TICKET_WORK_REFUSAL_ORDER)[number]>;
const ORDER_IS_EXHAUSTIVE: [MissingFromOrder] extends [never] ? true : MissingFromOrder = true;
void ORDER_IS_EXHAUSTIVE;

export interface TicketWorkFacts {
  agent: {
    enabled: boolean;
    mode: AiAgentMode;
    ticketWorkRuns: boolean;
    scope: Pick<AiAgentTriggers, 'siteIds' | 'deviceTags' | 'deviceGroupIds'>;
  } | null;
  ticket: {
    orgId: string;
    status: string;
    source: string;
    deviceId: string | null;
    deviceLinkSource: string | null;
    deviceLinkConfirmedBy: string | null;
    requesterVerification: string | null;
  };
  /** The candidate device (ticketWorkCandidateDeviceId), or null when it is missing. */
  device: {
    id: string;
    orgId: string;
    siteId: string | null;
    status: string;
    isEphemeral: boolean;
    tags: string[];
    groupIds: string[];
  } | null;
  /** attestedBy was given and is an active staff user of the ticket's partner. */
  attestorValid: boolean;
  /** Ground 3's source: devices assigned to the requester, and whether that record can be trusted. */
  requesterAssignment: { trusted: boolean; deviceIds: string[] };
  /** ticket_work runs for this ticket, excluding input.runId. */
  runs: { active: number; total: number };
}

export type TicketWorkAdmission =
  | { admit: true; ground: TicketWorkGround; deviceId: string }
  | { admit: false; reason: TicketWorkRefusal };

/** W00 C6: `matched_contact` or `portal_user`. */
export function isVerifiedRequester(ticket: { requesterVerification: string | null }): boolean {
  return isVerifiedRequesterVerification(ticket.requesterVerification);
}

function singleAssignedDevice(f: Pick<TicketWorkFacts, 'ticket' | 'requesterAssignment'>): string | null {
  if (!isVerifiedRequester(f.ticket) || !f.requesterAssignment.trusted) return null;
  const distinct = [...new Set(f.requesterAssignment.deviceIds)];
  return distinct.length === 1 ? distinct[0]! : null;
}

/**
 * The device a work run would target: the ticket's own device, else the single
 * device assigned to a verified requester through a trusted assignment.
 */
export function ticketWorkCandidateDeviceId(f: Pick<TicketWorkFacts, 'ticket' | 'requesterAssignment'>): string | null {
  return f.ticket.deviceId ?? singleAssignedDevice(f);
}

/** Absent list = unrestricted; a present list admits only its values (an empty one denies). */
function deviceInAgentScope(
  scope: Pick<AiAgentTriggers, 'siteIds' | 'deviceTags' | 'deviceGroupIds'>,
  device: NonNullable<TicketWorkFacts['device']>,
): boolean {
  if (scope.siteIds !== undefined && (device.siteId === null || !scope.siteIds.includes(device.siteId))) return false;
  if (scope.deviceTags !== undefined && !scope.deviceTags.some((tag) => device.tags.includes(tag))) return false;
  if (scope.deviceGroupIds !== undefined && !scope.deviceGroupIds.some((g) => device.groupIds.includes(g))) return false;
  return true;
}

const refuse = (reason: TicketWorkRefusal): TicketWorkAdmission => ({ admit: false, reason });

/** Runs the checks in TICKET_WORK_REFUSAL_ORDER; the first failure is the answer. */
export function decideTicketWorkAdmission(f: TicketWorkFacts): TicketWorkAdmission {
  const { agent, ticket, device } = f;

  if (ticket.status === 'resolved' || ticket.status === 'closed') return refuse('ticket_closed');
  if (agent === null || !agent.enabled || agent.mode === 'off') return refuse('agent_off');
  if (!agent.ticketWorkRuns) return refuse('stage_disabled');

  const candidate = ticketWorkCandidateDeviceId(f);
  if (candidate === null) return refuse('no_device');

  if (
    device === null
    || device.id !== candidate
    || device.orgId !== ticket.orgId
    || device.isEphemeral
    || !deviceInAgentScope(agent.scope, device)
  ) {
    return refuse('device_out_of_scope');
  }
  if (device.status === 'decommissioned') return refuse('device_decommissioned');

  let ground: TicketWorkGround | null = null;
  if (ticket.source === 'alert' && ticket.deviceLinkSource === 'alert' && ticket.deviceId === candidate) {
    ground = 'alert';
  } else if (
    ticket.deviceId === candidate
    && (ticket.deviceLinkSource === 'technician' || ticket.deviceLinkConfirmedBy !== null || f.attestorValid)
  ) {
    ground = 'technician_attestation';
  } else if (singleAssignedDevice(f) === candidate) {
    ground = 'requester_single_device';
  }
  if (ground === null) {
    // no_ground is reachable only for a link C5 calls trusted that no ground
    // applies to: device_link_source 'alert' on a ticket that is not an alert's.
    return refuse(isTrustedDeviceLink(ticket) ? 'no_ground' : 'device_link_untrusted');
  }

  // Advisory: W04's in-lock check in createAndEnqueueAgentRun is binding.
  if (f.runs.active > 0) return refuse('run_active');
  if (f.runs.total >= MAX_TICKET_WORK_RUNS_PER_TICKET) return refuse('ticket_run_ceiling');

  return { admit: true, ground, deviceId: candidate };
}
