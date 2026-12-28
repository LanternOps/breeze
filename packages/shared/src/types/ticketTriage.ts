/**
 * Phase 2 wave P2-4 (#4191) — the ticket-triage profile's outcome shape.
 * Produced by the model via `submit_ticket_proposal` (a `profile: 'triage'`
 * run's ONLY outcome tool — see `AI_AGENT_RUN_PROFILES` in `aiAgents.ts`) and
 * turned by `finishRun` into Tier-2 `manage_tickets` intents (`update_fields`,
 * `link_device`, `comment`) plus `ticket_drafts` rows — never a public reply
 * and never an auto-close, and never written without a human click unless the
 * agent is `mode: 'act'` with `triggers.ticketAutonomousWrites` set (spec
 * `2026-08-28-ai-agents-phase2-intelligence-layer-design.md` §4.4 amendment).
 */

export const TICKET_TRIAGE_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type TicketTriagePriority = (typeof TICKET_TRIAGE_PRIORITIES)[number];

/**
 * One model-proposed field value plus its own confidence. `finishRun` only
 * turns this into an `update_fields` write when `confidence >=
 * TICKET_TRIAGE_CONFIDENCE_FLOOR` (see that constant's docstring), and never
 * overwrites a value a human already set — checked against the transactional
 * `tickets.field_provenance` at execution time, the revalidation step (spec
 * §4.4 amendment).
 */
export interface TicketTriageFieldProposal<T extends string> {
  value: T;
  /** 0..1. */
  confidence: number;
}

/**
 * The `submit_ticket_proposal` payload. Every string is model-authored TEXT
 * — never a tool call or a raw payload — mirroring the "safe projection"
 * discipline every other outcome DTO in this package follows.
 *
 * `device` carries IDENTIFIERS ONLY (`hostname`/`serial`); resolving them to
 * an actual `devices.id` — including refusing an ambiguous multi-match — is
 * entirely server-side (`link_device`, spec §4.4).
 *
 * `draftReply`/`draftResolutionNote` are never sent or posted by the agent:
 * they become `ticket_drafts` rows a technician must explicitly send ("Send
 * as me") or a resolution-note prefill offered at close. `notes` are
 * proposed talking points folded into the one private note the run posts —
 * display only, never a write on their own.
 */
export interface TicketTriageProposalBase {
  /** Private-note body. 1..2000 chars. */
  summary: string;
  fields?: {
    categoryId?: TicketTriageFieldProposal<string>;
    priority?: TicketTriageFieldProposal<TicketTriagePriority>;
  };
  device?: {
    hostname?: string;
    serial?: string;
  };
  /** 1..4000 chars. */
  draftReply?: string;
  /** 1..2000 chars. */
  draftResolutionNote?: string;
  /** At most 5 entries, each at most 500 chars. */
  notes?: string[];
}

/**
 * AI-run helpdesk loop W01 (#4176, W00 C2) — what an AI reply draft does. A
 * closed list: later waves (W06–W08) gate reply authorisation and graduation
 * on it, so a new value is a contract change, not a copy edit. `other` is the
 * catch-all and is never eligible for an unattended send.
 */
export const TICKET_REPLY_CLASSES =
  ['info_request', 'status_update', 'fix_confirmation', 'resolution_summary', 'other'] as const;
export type TicketReplyClass = (typeof TICKET_REPLY_CLASSES)[number];
/** Every class except 'other', derived so a new class must be judged here. */
export const UNATTENDED_ELIGIBLE_REPLY_CLASSES: readonly Exclude<TicketReplyClass, 'other'>[] =
  TICKET_REPLY_CLASSES.filter((c): c is Exclude<TicketReplyClass, 'other'> => c !== 'other');

export function isTicketReplyClass(value: unknown): value is TicketReplyClass {
  return typeof value === 'string' && (TICKET_REPLY_CLASSES as readonly string[]).includes(value);
}

/** `deviceWork.goal` bounds (W00 C3), checked after sanitising. */
export const TICKET_DEVICE_WORK_GOAL_MIN = 5;
export const TICKET_DEVICE_WORK_GOAL_MAX = 500;

/** A proposal stored before W01. Read-only: no run submits version 1 any more. */
export interface TicketTriageProposalV1 extends TicketTriageProposalBase {
  version: 1;
}

/**
 * The current `submit_ticket_proposal` payload (W00 C3).
 *
 * `draftReplyClass` is kept only when `draftReply` is present; a missing or
 * unknown value becomes `'other'` (coerced, never rejected, so a model is not
 * sent into a retry over a label). `deviceWork` is the model's own view of
 * whether checking the requester's device would help; nothing acts on it
 * until W04, and `goal` is dropped when `warranted` is false.
 */
export interface TicketTriageProposal extends TicketTriageProposalBase {
  version: 2;
  draftReplyClass?: TicketReplyClass;
  deviceWork?: { warranted: boolean; goal?: string };
}

/** What `ai_agent_runs.outcome.ticketProposal` may hold: rows written before W01 are v1. */
export type StoredTicketTriageProposal = TicketTriageProposalV1 | TicketTriageProposal;

/**
 * Minimum per-field confidence `finishRun` requires before turning a
 * `TicketTriageFieldProposal` into an `update_fields` write (spec §4.4
 * amendment: "only when `ticketProposal.confidence ≥ 0.7` per field"). Below
 * this floor the field is simply dropped from the write — never written at a
 * lower tier, never surfaced as a lower-confidence suggestion.
 */
export const TICKET_TRIAGE_CONFIDENCE_FLOOR = 0.7;
