import { describe, expect, it } from 'vitest';
import { CONCERN_PROPOSAL_STATES, WISP_PROPOSAL_REFUSAL_CODES } from '@breeze/shared';
import { parseConcernProposal } from './wispConcernProposal';

const I1 = '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01';
const wire = (extra: Record<string, unknown> = {}) => ({
  intentId: I1,
  state: 'awaiting_approval',
  actionName: 'manage_services',
  targetSummary: 'KIOSK-01',
  decidedBy: null,
  refusal: null,
  at: '2026-12-01T08:00:00.000Z',
  ...extra,
});

describe('parseConcernProposal (#12956 wave map C8)', () => {
  it('keeps every field of a well-formed proposal', () => {
    expect(parseConcernProposal(wire())).toEqual(wire());
  });

  it.each(CONCERN_PROPOSAL_STATES)('accepts the %s state', (state) => {
    const refusal = state === 'refused' ? 'target_not_in_org' : null;
    expect(parseConcernProposal(wire({ state, refusal }))?.state).toBe(state);
  });

  it.each(['person', 'policy', null])('keeps decidedBy %s', (decidedBy) => {
    expect(parseConcernProposal(wire({ state: 'accepted', decidedBy }))?.decidedBy).toBe(decidedBy);
  });

  it.each(WISP_PROPOSAL_REFUSAL_CODES)('keeps the refusal code %s on a refused proposal', (code) => {
    expect(parseConcernProposal(wire({ state: 'refused', refusal: code }))?.refusal).toBe(code);
  });

  it('a refused proposal with a code this build does not know reads as create_refused (a newer server never breaks the card)', () => {
    expect(parseConcernProposal(wire({ state: 'refused', refusal: 'teleport_denied' }))?.refusal).toBe('create_refused');
    expect(parseConcernProposal(wire({ state: 'refused', refusal: null }))?.refusal).toBe('create_refused');
    expect(parseConcernProposal(wire({ state: 'refused', refusal: 42 }))?.refusal).toBe('create_refused');
  });

  it('only a refused proposal carries a refusal code', () => {
    expect(parseConcernProposal(wire({ state: 'would_do', refusal: 'target_not_in_org' }))?.refusal).toBeNull();
  });

  it('an unknown decidedBy reads as nobody', () => {
    expect(parseConcernProposal(wire({ decidedBy: 'robot' }))?.decidedBy).toBeNull();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an array', []],
    ['a string', 'awaiting_approval'],
    ['an unknown state', wire({ state: 'teleported' })],
    ['a missing state', wire({ state: undefined })],
    ['a non-uuid intent id', wire({ intentId: '../approvals' })],
    ['an upper-case intent id', wire({ intentId: I1.toUpperCase() })],
    ['a missing action name', wire({ actionName: 42 })],
    ['a missing target summary', wire({ targetSummary: undefined })],
    ['a missing time', wire({ at: null })],
  ])('%s is no proposal', (_what, value) => {
    expect(parseConcernProposal(value)).toBeNull();
  });

  it('drops fields the contract does not name', () => {
    expect(parseConcernProposal(wire({ arguments: { script: 'rm -rf' } }))).not.toHaveProperty('arguments');
  });
});
