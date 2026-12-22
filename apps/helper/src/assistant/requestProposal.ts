import type { RequestErrorKind } from '../requests/requestsStore';

/*
 * The assistant's request proposal (#13240 W07, spec §5): the chat stream's
 * `request_proposal` event, and the card state Assist keeps for it.
 *
 * The event is declared here rather than in packages/shared: Assist is its
 * only reader, and the API side emits it from `propose_request`. Its JSON is
 *   { "type": "request_proposal", "proposalId": "<uuid v4>",
 *     "subject": "<1..120 chars>", "summary": "<1..2,000 chars>",
 *     "wantsPerson": <boolean> }
 * Each of the five keys is checked; other keys are ignored. Bidi controls
 * and invisible spaces are removed from the text (joiners and direction
 * marks stay), and the subject is one line. A proposal is only shown: nothing is sent, stored on
 * the server or drafted until the person presses Send.
 */

export const PROPOSAL_SUBJECT_MAX = 120;
export const PROPOSAL_SUMMARY_MAX = 2_000;

export interface RequestProposal {
  proposalId: string;
  subject: string;
  summary: string;
  wantsPerson: boolean;
}

/** Why an event was ignored. Names a field, never its content. */
export type ProposalIgnoredReason = 'shape' | 'proposalId' | 'subject' | 'summary' | 'wantsPerson';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Removed: bidi embeddings, overrides and isolates (U+202A-U+202E,
 * U+2066-U+2069), the zero-width space (U+200B), the word joiner (U+2060)
 * and U+FEFF. Kept, because real writing needs them: the joiners U+200C and
 * U+200D (Persian, Indic scripts, emoji sequences) and the direction marks
 * U+200E and U+200F.
 */
const INVISIBLE = /[\u202a-\u202e\u2066-\u2069\u200b\u2060\ufeff]/g;

/** A proposal's summary as the card shows it: invisible characters removed. */
export const proposalSummaryText = (v: string) => v.replace(INVISIBLE, '');
/** A proposal's subject as the card shows it: cleaned, on one line. */
export const proposalSubjectText = (v: string) => proposalSummaryText(v).replace(/[\t\r\n ]+/g, ' ').trim();
const clean = proposalSummaryText;
const oneLine = proposalSubjectText;
const within = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

export function checkRequestProposal(
  raw: unknown,
): { ok: true; proposal: RequestProposal } | { ok: false; reason: ProposalIgnoredReason } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'shape' };
  const e = raw as Record<string, unknown>;
  if (e.type !== 'request_proposal') return { ok: false, reason: 'shape' };
  if (typeof e.proposalId !== 'string' || !UUID_V4.test(e.proposalId)) return { ok: false, reason: 'proposalId' };
  const subject = within(e.subject, PROPOSAL_SUBJECT_MAX) ? oneLine(e.subject) : '';
  if (!subject) return { ok: false, reason: 'subject' };
  const summary = within(e.summary, PROPOSAL_SUMMARY_MAX) ? clean(e.summary) : '';
  if (!summary.trim()) return { ok: false, reason: 'summary' };
  if (typeof e.wantsPerson !== 'boolean') return { ok: false, reason: 'wantsPerson' };
  return { ok: true, proposal: { proposalId: e.proposalId, subject, summary, wantsPerson: e.wantsPerson } };
}

/** The proposal in a stream event, or null for anything that does not pass `checkRequestProposal`. */
export function parseRequestProposal(raw: unknown): RequestProposal | null {
  const checked = checkRequestProposal(raw);
  return checked.ok ? checked.proposal : null;
}

/**
 * One card. `subject` and `summary` are what Send sends (edited or not);
 * the nonce is made once per card and kept across failed sends.
 */
export interface ProposalCardState {
  proposal: RequestProposal;
  /** The chat the proposal came from; Send attaches only this one. */
  sessionId: string;
  clientNonce: string;
  status: 'shown' | 'dismissed' | 'sent';
  editing: boolean;
  subject: string;
  summary: string;
  sending: boolean;
  /** A send was refused or did not arrive; Send reads Try again. */
  error: RequestErrorKind | null;
  /**
   * A send may have reached the server (`network`, `maybe_sent`): the text
   * is fixed from then on, so Try again sends exactly what was sent.
   */
  locked: boolean;
  /** The chat could not be attached (`gone`): the card offers the send form instead. */
  detached: boolean;
  /** The request Send created. */
  requestId: string | null;
  /**
   * Where the card came from: the assistant's stream, or Talk to a person
   * drafting it from the chat (Task 31). Sending treats both alike.
   */
  origin: 'stream' | 'talk';
  /**
   * Set by a Talk to a person press to move focus to the card; the card
   * clears it once focused, so a remount takes no focus. 0 never takes focus.
   */
  focusRequest: number;
}

export function newProposalCard(
  proposal: RequestProposal,
  sessionId: string,
  origin: ProposalCardState['origin'] = 'stream',
): ProposalCardState {
  return {
    proposal,
    sessionId,
    origin,
    focusRequest: 0,
    clientNonce: crypto.randomUUID(),
    status: 'shown',
    editing: false,
    subject: proposal.subject,
    summary: proposal.summary,
    sending: false,
    error: null,
    locked: false,
    detached: false,
    requestId: null,
  };
}
