// #12956 (wave map C8): the web reader of `Concern.proposal`. The list route's
// body is cast, so this is the one place the field is checked: a malformed
// proposal reads as none, and only the contract's fields survive.
import {
  CONCERN_PROPOSAL_STATES,
  WISP_REFUSED_ERROR_PREFIX,
  parseWispClosedErrorCode,
  type ConcernProposal,
  type ConcernProposalState,
} from '@breeze/shared';

const STATES: ReadonlySet<unknown> = new Set(CONCERN_PROPOSAL_STATES);
/** The server sends a canonical lowercase uuid; anything else never reaches a link. */
const INTENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A refused proposal's code, read with the shared rule: a code this build
 * does not know (or none) is `create_refused`, so a newer server never leaves
 * a refused card without a reason.
 */
function refusalOf(raw: unknown): ConcernProposal['refusal'] {
  const closed = parseWispClosedErrorCode(`${WISP_REFUSED_ERROR_PREFIX}${typeof raw === 'string' ? raw : ''}`);
  return closed?.kind === 'refused' ? closed.code : 'create_refused';
}

export function parseConcernProposal(raw: unknown): ConcernProposal | null {
  if (!isRecord(raw)) return null;
  const { intentId, state, actionName, targetSummary, actionLabel, decidedBy, refusal, at } = raw;
  if (!STATES.has(state)) return null;
  if (typeof intentId !== 'string' || !INTENT_ID.test(intentId)) return null;
  if (typeof actionName !== 'string' || typeof targetSummary !== 'string' || typeof at !== 'string') return null;
  return {
    intentId,
    state: state as ConcernProposalState,
    actionName,
    targetSummary,
    // #12978: absent from an older API; the card then falls back to targetSummary.
    actionLabel: typeof actionLabel === 'string' && actionLabel.trim() ? actionLabel : null,
    decidedBy: decidedBy === 'person' || decidedBy === 'policy' ? decidedBy : null,
    refusal: state === 'refused' ? refusalOf(refusal) : null,
    at,
  };
}
