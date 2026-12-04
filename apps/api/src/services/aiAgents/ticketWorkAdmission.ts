/**
 * Whether a ticket may get a device work run (AI-run helpdesk loop W03, W00 C6).
 *
 * Split in two: `decideTicketWorkAdmission(facts)` is pure, with a fixed
 * refusal precedence (`TICKET_WORK_REFUSAL_ORDER`), and
 * `resolveTicketWorkAdmission` loads the facts. No production code calls
 * admission in W03; W04 (the `ticket_work` run) and later waves consume it.
 */
import { isTrustedDeviceLink, isVerifiedRequesterVerification, type AiAgentMode, type AiAgentTriggers } from '@breeze/shared';
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, assetCheckouts, deviceGroupMemberships, devices, organizations, portalUsers, tickets, users } from '../../db/schema';
import { TicketServiceError } from '../ticketService';
import { resolveEffectiveAgentSystem } from './effectivePolicy';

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

// ── Loader ────────────────────────────────────────────────────────────────────

const ACTIVE_TICKET_WORK_RUN_STATUSES = ['queued', 'running'] as const;

/**
 * Counts `ticket_work` runs on one ticket, excluding `runId` (a run re-checking
 * itself). `active` is `queued` or `running` only (W00 C6): nothing moves a run
 * out of `awaiting_approval`, so counting it would block the ticket for good.
 * `total` counts every status, like the triage ceiling.
 *
 * The profile is compared as SQL text because `ticket_work` joins
 * AI_AGENT_RUN_PROFILES only in W04, which switches this to a typed `eq`.
 */
export function ticketWorkRunCountQuery(orgId: string, ticketId: string, runId?: string) {
  const conditions = [
    eq(aiAgentRuns.orgId, orgId),
    eq(aiAgentRuns.ticketId, ticketId),
    sql`${aiAgentRuns.profile} = ${TICKET_WORK_PROFILE}`,
  ];
  if (runId) conditions.push(ne(aiAgentRuns.id, runId));
  return db
    .select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) FILTER (WHERE ${inArray(aiAgentRuns.status, [...ACTIVE_TICKET_WORK_RUN_STATUSES])})::int`,
    })
    .from(aiAgentRuns)
    .where(and(...conditions));
}

/**
 * Distinct devices with an active checkout to any login of the ticket's
 * requester, in the ticket's org. The logins are `tickets.submitted_by` plus
 * every portal user linked to the requester contact (`portal_users.contact_id`
 * is not unique). Every table is pinned to `orgId`.
 */
export async function loadRequesterCheckoutDeviceIds(
  orgId: string,
  requester: { requesterContactId: string | null; submittedBy: string | null },
): Promise<string[]> {
  return inSystemScope(async () => {
    const logins = new Set<string>();
    if (requester.submittedBy) logins.add(requester.submittedBy);
    if (requester.requesterContactId) {
      const rows = await db
        .select({ id: portalUsers.id })
        .from(portalUsers)
        .where(and(eq(portalUsers.orgId, orgId), eq(portalUsers.contactId, requester.requesterContactId)));
      for (const r of rows) logins.add(r.id);
    }
    if (logins.size === 0) return [];
    const rows = await db
      .selectDistinct({ deviceId: assetCheckouts.deviceId })
      .from(assetCheckouts)
      .innerJoin(devices, and(eq(devices.id, assetCheckouts.deviceId), eq(devices.orgId, orgId)))
      .where(and(
        eq(assetCheckouts.orgId, orgId),
        isNull(assetCheckouts.checkedInAt),
        inArray(assetCheckouts.checkedOutTo, [...logins]),
      ));
    return rows.map((r) => r.deviceId).sort();
  });
}

/**
 * System scope with an explicit org predicate on every read. Already system
 * scoped (W04's worker): read in place. Otherwise leave the request context
 * first, as resolveEffectiveAgentSystem does. No read is wrapped in a catch:
 * a failure propagates, so admission never fails open.
 */
function inSystemScope<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

/**
 * W00 C6. Loads the facts and returns `decideTicketWorkAdmission(facts)`.
 * Called at admission, before each card executes and before write-back; a
 * re-check passes `runId` (excluded from both run counts) and must compare the
 * returned `deviceId` with the device frozen on the run (W04 owns that).
 * `attestedBy` is the session user of a Diagnose press; a re-check passes none,
 * so the press must first persist the attestation through confirmTicketDevice.
 */
export async function resolveTicketWorkAdmission(input: {
  orgId: string;
  ticketId: string;
  attestedBy?: string;
  runId?: string;
}): Promise<TicketWorkAdmission> {
  const { orgId, ticketId } = input;
  return inSystemScope(async () => {
    const [ticket] = await db
      .select({
        orgId: tickets.orgId,
        partnerId: organizations.partnerId,
        status: tickets.status,
        source: tickets.source,
        deviceId: tickets.deviceId,
        deviceLinkSource: tickets.deviceLinkSource,
        deviceLinkConfirmedBy: tickets.deviceLinkConfirmedBy,
        requesterVerification: tickets.requesterVerification,
        requesterContactId: tickets.requesterContactId,
        submittedBy: tickets.submittedBy,
      })
      .from(tickets)
      .innerJoin(organizations, eq(organizations.id, tickets.orgId))
      .where(and(eq(tickets.id, ticketId), eq(tickets.orgId, orgId), isNull(tickets.deletedAt)))
      .limit(1);
    if (!ticket) throw new TicketServiceError('Ticket not found', 404);

    const resolved = await resolveEffectiveAgentSystem(orgId, 'helpdesk');
    const agent: TicketWorkFacts['agent'] = resolved
      ? {
          enabled: resolved.effective.enabled,
          mode: resolved.effective.mode,
          ticketWorkRuns: resolved.effective.triggers.ticketWorkRuns === true,
          scope: {
            siteIds: resolved.effective.triggers.siteIds,
            deviceTags: resolved.effective.triggers.deviceTags,
            deviceGroupIds: resolved.effective.triggers.deviceGroupIds,
          },
        }
      : null;

    const facts: TicketWorkFacts = {
      agent,
      ticket: {
        orgId: ticket.orgId,
        status: ticket.status,
        source: ticket.source,
        deviceId: ticket.deviceId,
        deviceLinkSource: ticket.deviceLinkSource,
        deviceLinkConfirmedBy: ticket.deviceLinkConfirmedBy,
        requesterVerification: ticket.requesterVerification,
      },
      device: null,
      attestorValid: false,
      requesterAssignment: {
        trusted: REQUESTER_CHECKOUT_IS_STAFF_RECORDED,
        deviceIds: isVerifiedRequester(ticket)
          ? await loadRequesterCheckoutDeviceIds(orgId, { requesterContactId: ticket.requesterContactId, submittedBy: ticket.submittedBy })
          : [],
      },
      runs: { active: 0, total: 0 },
    };

    const candidate = ticketWorkCandidateDeviceId(facts);
    if (candidate) {
      // A device in another org comes back missing: device_out_of_scope.
      const [device] = await db
        .select({
          id: devices.id,
          orgId: devices.orgId,
          siteId: devices.siteId,
          status: devices.status,
          isEphemeral: devices.isEphemeral,
          tags: devices.tags,
        })
        .from(devices)
        .where(and(eq(devices.id, candidate), eq(devices.orgId, orgId)))
        .limit(1);
      if (device) {
        const groups = await db
          .select({ groupId: deviceGroupMemberships.groupId })
          .from(deviceGroupMemberships)
          .where(and(eq(deviceGroupMemberships.deviceId, device.id), eq(deviceGroupMemberships.orgId, orgId)));
        facts.device = { ...device, tags: device.tags ?? [], groupIds: groups.map((g) => g.groupId) };
      }
    }

    if (input.attestedBy) {
      // An active staff user of the ticket's partner; an org-scoped user only
      // of this org.
      const [attestor] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(
          eq(users.id, input.attestedBy),
          eq(users.status, 'active'),
          eq(users.partnerId, ticket.partnerId),
          or(isNull(users.orgId), eq(users.orgId, ticket.orgId)),
        ))
        .limit(1);
      facts.attestorValid = attestor !== undefined;
    }

    const [counts] = await ticketWorkRunCountQuery(orgId, ticketId, input.runId);
    facts.runs = { active: Number(counts?.active ?? 0), total: Number(counts?.total ?? 0) };

    return decideTicketWorkAdmission(facts);
  });
}
