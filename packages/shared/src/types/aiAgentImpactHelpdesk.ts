/**
 * AI-run helpdesk loop W01 (#4176) — the helpdesk band on `/ai-agents/impact`:
 * how AI reply drafts ended, per org, agent and reply class, and how many
 * approval cards ticket-linked runs asked people to decide.
 *
 * Computed live on read under the caller's request context (no roll-up
 * table). Rows written before W01 carry no reply class and are excluded from
 * the draft rates by construction.
 */
import type { AiAgentImpactWindow } from './aiAgentImpact';
import type { TicketReplyClass } from './ticketTriage';

/** Rows per list. The service reads one more to tell the UI it truncated. */
export const AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT = 100;

export interface AiAgentDraftOutcomeRow {
  orgId: string;
  /** NULL for a draft written without a run (a chat-written draft). */
  agentId: string | null;
  /** NULL when there is no run, or the agent row is not readable by the caller. */
  agentName: string | null;
  replyClass: TicketReplyClass;
  sentUnedited: number;
  sentEdited: number;
  discarded: number;
  superseded: number;
  pending: number;
  /** sentUnedited / (sentUnedited + sentEdited + discarded), 3 decimals; NULL
   *  when that sum is 0. Superseded and pending drafts are not decisions. */
  acceptanceRate: number | null;
  /** Median similarity of edited sends, 3 decimals; NULL with none. */
  medianEditSimilarity: number | null;
}

export interface AiAgentApprovalMeasureRow {
  orgId: string;
  agentId: string;
  agentName: string | null;
  profile: string;
  /** Runs triggered by a ticket in the window. */
  ticketLinkedRuns: number;
  /** Distinct tickets those runs were for. */
  ticketsWithRuns: number;
  /** Intents a person was asked to decide: human_required and not decided by
   *  ticket autonomy, policy or the script reviewer. */
  cards: number;
  /** cards / ticketLinkedRuns, 2 decimals; NULL on 0. */
  cardsPerRun: number | null;
  /** cards / ticketsWithRuns, 2 decimals; NULL on 0. */
  cardsPerTicket: number | null;
  /** Cards a person decided (approved or rejected). */
  decidedByPerson: number;
  /** Minutes from card to a person's decision, 1 decimal. Plan-approved cards
   *  are decided at creation and are left out of both figures. */
  medianMinutesToDecision: number | null;
  p90MinutesToDecision: number | null;
  /** Cards that expired with no decision. */
  expiredUndecided: number;
  /** Cards still waiting for a decision now. */
  pendingNow: number;
}

export interface AiAgentImpactHelpdeskDto {
  schemaVersion: 1;
  window: AiAgentImpactWindow;
  /** Inclusive UTC days. */
  from: string;
  through: string;
  /** The whole band is withheld from a caller limited to some sites. */
  omitted: 'site_restricted' | null;
  draftOutcomes: AiAgentDraftOutcomeRow[];
  draftOutcomesTruncated: boolean;
  approvals: AiAgentApprovalMeasureRow[];
  approvalsTruncated: boolean;
}
