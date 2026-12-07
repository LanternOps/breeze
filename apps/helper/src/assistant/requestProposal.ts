import type { RequestErrorKind } from '../requests/requestsStore';

/*
 * The assistant's request proposal (#13240 W07, spec §5): the chat stream's
 * `request_proposal` event, and the card state Assist keeps for it.
 *
 * The event is declared here rather than in packages/shared: Assist is its
 * only reader, and the API side emits it from `propose_request`. Its exact
 * JSON is
 *   { "type": "request_proposal", "proposalId": "<uuid v4>",
 *     "subject": "<1..120 chars>", "summary": "<1..2,000 chars>",
 *     "wantsPerson": <boolean> }
 * and anything else is ignored. A proposal is only shown: nothing is sent,
 * stored on the server or drafted until the person presses Send.
 */

export const PROPOSAL_SUBJECT_MAX = 120;
export const PROPOSAL_SUMMARY_MAX = 2_000;

export interface RequestProposal {
  proposalId: string;
  subject: string;
  summary: string;
  wantsPerson: boolean;
}

const KEYS = ['type', 'proposalId', 'subject', 'summary', 'wantsPerson'];
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

/** The proposal in a stream event, or null for anything that is not exactly the wire shape. */
export function parseRequestProposal(raw: unknown): RequestProposal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const keys = Object.keys(e);
  if (keys.length !== KEYS.length || !keys.every((k) => KEYS.includes(k))) return null;
  if (e.type !== 'request_proposal') return null;
  if (typeof e.proposalId !== 'string' || !UUID_V4.test(e.proposalId)) return null;
  if (!text(e.subject, PROPOSAL_SUBJECT_MAX) || !text(e.summary, PROPOSAL_SUMMARY_MAX)) return null;
  if (typeof e.wantsPerson !== 'boolean') return null;
  return { proposalId: e.proposalId, subject: e.subject, summary: e.summary, wantsPerson: e.wantsPerson };
}

/**
 * One card. `subject` and `summary` are what Send sends (edited or not);
 * the nonce is made once per card and kept across failed sends.
 */
export interface ProposalCardState {
  proposal: RequestProposal;
  /** The chat the proposal came from. */
  sessionId: string | null;
  clientNonce: string;
  status: 'shown' | 'dismissed' | 'sent';
  editing: boolean;
  subject: string;
  summary: string;
  sending: boolean;
  /** A send was refused or did not arrive; Send reads Try again. */
  error: RequestErrorKind | null;
  /** The request Send created. */
  requestId: string | null;
}

export function newProposalCard(proposal: RequestProposal, sessionId: string | null): ProposalCardState {
  return {
    proposal,
    sessionId,
    clientNonce: crypto.randomUUID(),
    status: 'shown',
    editing: false,
    subject: proposal.subject,
    summary: proposal.summary,
    sending: false,
    error: null,
    requestId: null,
  };
}
