import { describe, expect, it } from 'vitest';
import {
  ASSESSMENT_AUTONOMY_LEVELS,
  ASSESSMENT_AUTONOMY_RANK,
  ASSESSMENT_AUTONOMY_REASON_MAX,
  ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS,
  ASSESSMENT_AUTONOMY_TERMS,
  CONCERN_PROPOSAL_STATES,
  WISP_PROPOSAL_IDEMPOTENCY_PREFIX,
  WISP_PROPOSAL_REFUSAL_CODES,
  WISP_RECORD_ONLY_ERROR_CODE,
  WISP_REFUSED_ERROR_PREFIX,
  deriveConcernProposalState,
  isSelectableAssessmentAutonomyLevel,
  minAutonomyLevel,
  parseWispClosedErrorCode,
  toAssessmentAutonomyLevel,
  wispProposalIdempotencyKey,
  wispRefusedErrorCode,
} from '../index';

describe('assessment autonomy levels', () => {
  it('ranks the four levels and takes the minimum', () => {
    expect(ASSESSMENT_AUTONOMY_LEVELS.map((l) => ASSESSMENT_AUTONOMY_RANK[l])).toEqual([0, 1, 2, 3]);
    expect(minAutonomyLevel('ask', 'record_only')).toBe('record_only');
    expect(minAutonomyLevel('record_only', 'ask')).toBe('record_only');
    expect(minAutonomyLevel('full_auto', 'act_within_policy')).toBe('act_within_policy');
    expect(minAutonomyLevel('ask', 'ask')).toBe('ask');
  });

  it('offers only the built levels', () => {
    expect([...ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS]).toEqual(['record_only', 'ask']);
  });

  it('accepts only a selectable level from untrusted input', () => {
    expect(isSelectableAssessmentAutonomyLevel('record_only')).toBe(true);
    expect(isSelectableAssessmentAutonomyLevel('ask')).toBe(true);
    for (const v of ['act_within_policy', 'full_auto', 'ASK', '', null, undefined, 1, {}, ['ask']]) {
      expect(isSelectableAssessmentAutonomyLevel(v)).toBe(false);
    }
  });

  it('reads an unknown level as record_only (fails closed)', () => {
    for (const level of ASSESSMENT_AUTONOMY_LEVELS) expect(toAssessmentAutonomyLevel(level)).toBe(level);
    for (const v of ['autonomous', 'Ask', '', null, undefined, 3, {}, ['ask']]) {
      expect(toAssessmentAutonomyLevel(v)).toBe('record_only');
    }
  });

  it('names the resolver terms', () => {
    expect([...ASSESSMENT_AUTONOMY_TERMS]).toEqual([
      'agent_policy', 'grant_revision', 'grant_live', 'admission', 'operation', 'rollout_flag', 'not_built',
    ]);
  });

  it('caps the resolver reason at 200 characters', () => {
    expect(ASSESSMENT_AUTONOMY_REASON_MAX).toBe(200);
  });
});

describe('proposal identity', () => {
  it('keys a proposal by run and ordinal', () => {
    expect(wispProposalIdempotencyKey('R1', 0)).toBe('wisp-proposal:R1:0');
    expect(wispProposalIdempotencyKey('R1', 9).startsWith(WISP_PROPOSAL_IDEMPOTENCY_PREFIX)).toBe(true);
  });

  it('refuses an ordinal that is negative or not an integer, and an empty run id', () => {
    expect(() => wispProposalIdempotencyKey('R1', -1)).toThrow();
    expect(() => wispProposalIdempotencyKey('R1', 1.5)).toThrow();
    expect(() => wispProposalIdempotencyKey('R1', Number.NaN)).toThrow();
    expect(() => wispProposalIdempotencyKey('R1', Number.POSITIVE_INFINITY)).toThrow();
    expect(() => wispProposalIdempotencyKey('', 0)).toThrow();
  });
});

describe('closed proposal codes', () => {
  it('lists the refusal codes, including the cap and the create-side codes', () => {
    expect(WISP_PROPOSAL_REFUSAL_CODES).toEqual(
      expect.arrayContaining(['propose_cap', 'effect_unpinnable', 'script_not_runnable', 'tier_not_proposable']),
    );
    expect(WISP_PROPOSAL_REFUSAL_CODES).toHaveLength(18);
  });

  it('lists the refusal codes in contract order without duplicates', () => {
    expect([...WISP_PROPOSAL_REFUSAL_CODES]).toEqual([
      'propose_cap',
      'concern_not_in_org',
      'tier_not_proposable',
      'tool_blocked',
      'not_tier3',
      'unknown_arguments',
      'outside_ceiling',
      'standing_instruction',
      'standing_instruction_unverified',
      'target_unresolved',
      'target_indirect',
      'target_not_in_org',
      'target_outside_reach',
      'scope_argument_mismatch',
      'agent_policy_denied',
      'effect_unpinnable',
      'script_not_runnable',
      'create_refused',
    ]);
    expect(new Set(WISP_PROPOSAL_REFUSAL_CODES).size).toBe(WISP_PROPOSAL_REFUSAL_CODES.length);
  });

  it('builds the stored error codes', () => {
    expect(WISP_RECORD_ONLY_ERROR_CODE).toBe('wisp_record_only');
    expect(WISP_REFUSED_ERROR_PREFIX).toBe('wisp_refused:');
    expect(wispRefusedErrorCode('propose_cap')).toBe('wisp_refused:propose_cap');
  });

  it('round-trips closed error codes', () => {
    expect(parseWispClosedErrorCode('wisp_record_only')).toEqual({ kind: 'record_only' });
    expect(parseWispClosedErrorCode(wispRefusedErrorCode('target_not_in_org'))).toEqual({
      kind: 'refused',
      code: 'target_not_in_org',
    });
    for (const code of WISP_PROPOSAL_REFUSAL_CODES) {
      expect(parseWispClosedErrorCode(wispRefusedErrorCode(code))).toEqual({ kind: 'refused', code });
    }
  });

  it('reads an unknown refusal suffix as create_refused', () => {
    expect(parseWispClosedErrorCode('wisp_refused:something_new')).toEqual({ kind: 'refused', code: 'create_refused' });
    expect(parseWispClosedErrorCode('wisp_refused:')).toEqual({ kind: 'refused', code: 'create_refused' });
  });

  it('ignores error codes that are not Wisp closed-proposal codes', () => {
    expect(parseWispClosedErrorCode('no_eligible_approvers')).toBeNull();
    expect(parseWispClosedErrorCode('wisp_record_only_extra')).toBeNull();
    expect(parseWispClosedErrorCode('')).toBeNull();
    expect(parseWispClosedErrorCode(null)).toBeNull();
  });
});

describe('concern proposal states', () => {
  it('lists the nine card states', () => {
    expect([...CONCERN_PROPOSAL_STATES]).toEqual([
      'would_do',
      'refused',
      'awaiting_approval',
      'accepted',
      'done',
      'failed',
      'declined',
      'expired',
      'withdrawn',
    ]);
  });

  it.each([
    [{ status: 'cancelled', errorCode: 'wisp_record_only' }, 'would_do'],
    [{ status: 'cancelled', errorCode: 'wisp_refused:agent_policy_denied' }, 'refused'],
    [{ status: 'cancelled', errorCode: 'wisp_refused:something_new' }, 'refused'],
    [{ status: 'pending_approval', errorCode: null }, 'awaiting_approval'],
    [{ status: 'approved', errorCode: null }, 'accepted'],
    [{ status: 'executing', errorCode: null }, 'accepted'],
    [{ status: 'completed', errorCode: null }, 'done'],
    [{ status: 'failed', errorCode: 'execution_lost' }, 'failed'],
    [{ status: 'rejected', errorCode: null }, 'declined'],
    [{ status: 'expired', errorCode: null }, 'expired'],
    [{ status: 'cancelled', errorCode: 'no_eligible_approvers' }, 'withdrawn'],
    [{ status: 'cancelled', errorCode: null }, 'withdrawn'],
  ] as const)('derives %j → %s', (intent, state) => {
    expect(deriveConcernProposalState(intent)).toBe(state);
  });

  it('reads a Wisp error code only on a cancelled intent', () => {
    // A closed proposal is always `cancelled`; any other status keeps its own state.
    expect(deriveConcernProposalState({ status: 'failed', errorCode: 'wisp_record_only' })).toBe('failed');
  });
});
