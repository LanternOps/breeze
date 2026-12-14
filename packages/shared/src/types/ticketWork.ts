/**
 * AI-run helpdesk loop W04 (#4176, sub-issue #12387): the `ticket_work` run.
 *
 * A read-only, device-pinned helpdesk run on one ticket. It reports through
 * one outcome tool, `submit_ticket_findings`, whose payload is
 * `TicketWorkFindings`; the server turns that into a private ticket note.
 *
 * Goal bounds are `TICKET_DEVICE_WORK_GOAL_MIN`/`MAX` from `./ticketTriage`
 * (W00 C3); they are not redefined here.
 */

/**
 * What an AI-origin ticket note is for (W00 C7). One note per run per purpose:
 * `ticket_comments_one_ai_note_per_run_purpose_uq` is on
 * `(agent_run_id, COALESCE(ai_note_purpose, 'triage'))`, so a legacy AI note
 * with no purpose counts as `triage`. W07 added `reply`, so a customer-visible
 * AI reply never takes its run's triage slot.
 */
export const AI_NOTE_PURPOSES = ['triage', 'findings', 'result', 'reply'] as const;
export type AiNotePurpose = (typeof AI_NOTE_PURPOSES)[number];
/**
 * The purposes of a PRIVATE AI note (`addAiTicketNote`). `reply` is the
 * customer-visible AI reply (W07), written only through `addTicketComment`
 * with an approved reply intent, never as a private note.
 */
export type AiPrivateNotePurpose = Exclude<AiNotePurpose, 'reply'>;

/** `observed`: a tool this run called showed it. `inferred`: everything else. */
export const TICKET_WORK_FINDING_BASES = ['observed', 'inferred'] as const;
export type TicketWorkFindingBasis = (typeof TICKET_WORK_FINDING_BASES)[number];

export const TICKET_WORK_SUMMARY_MAX = 1000;
export const TICKET_WORK_CHECKED_MAX_ITEMS = 10;
export const TICKET_WORK_CHECKED_ITEM_MAX = 200;
export const TICKET_WORK_FINDINGS_MAX_ITEMS = 10;
export const TICKET_WORK_CLAIM_MAX = 300;
export const TICKET_WORK_EVIDENCE_TOOL_MAX = 64;
export const TICKET_WORK_PROPOSED_NEXT_MAX = 500;

export interface TicketWorkFinding {
  claim: string;
  basis: TicketWorkFindingBasis;
  /** The read tool that showed an `observed` claim. */
  evidenceTool?: string;
}

/** The `submit_ticket_findings` payload, after validation. */
export interface TicketWorkFindings {
  /** 1..1000 */
  summary: string;
  /** 0..10 items, each 1..200 */
  checked: string[];
  /** 0..10 */
  findings: TicketWorkFinding[];
  /** 1..500 */
  proposedNext?: string;
}

export type TicketWorkSource = 'triage' | 'technician' | 'requester_reply';
export type TicketWorkTriggerGround = 'alert' | 'technician_attestation' | 'requester_single_device';

/** W05 writes it; W04 reads it into the prompt only when well formed. */
export interface TicketWorkContinuation {
  fromRunId: string;
  chain: number;
  seed: string;
}

/** `ai_agent_runs.trigger_ref` of a `ticket_work` run. */
export interface TicketWorkTriggerRef {
  ticketId: string;
  deviceId: string;
  ground: TicketWorkTriggerGround;
  /** 5..500 characters; never raw ticket text. */
  goal: string;
  source: TicketWorkSource;
  triageRunId?: string;
  requestedByUserId?: string;
  commentId?: string;
  continuation?: TicketWorkContinuation | null;
}
