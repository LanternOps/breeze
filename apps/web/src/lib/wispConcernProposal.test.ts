import { describe, expect, it } from 'vitest';
import { CONCERN_PROPOSAL_STATES, PROPOSAL_VERIFICATION_STATES, WISP_PROPOSAL_REFUSAL_CODES } from '@breeze/shared';
import { parseConcernProposal } from './wispConcernProposal';
// Real proposals as the concerns route answers them, written by
// apps/api/src/__tests__/integration/wispConcerns.integration.test.ts
// (WISP_TRUST_FIXTURE_DIR=<this directory>).
import { deriveConcernAttempt } from '@breeze/shared';
import concernProposals from './__fixtures__/wispTrust/concern-proposals.json';

const I1 = '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01';
const wire = (extra: Record<string, unknown> = {}) => ({
  intentId: I1,
  state: 'awaiting_approval',
  actionName: 'manage_services',
  targetSummary: 'manage_services(deviceId=6eae0f70-0000-4000-8000-000000000000, action=restart, serviceName=Spooler)',
  actionLabel: 'Restart service "Spooler" on KIOSK-01',
  decidedBy: null,
  refusal: null,
  at: '2026-12-01T08:00:00.000Z',
  verification: null,
  notRun: null,
  attempt: null,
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

  // #12978: the action in a person's words. A parser that dropped it would
  // pass every component test (they build the proposal themselves) and leave
  // production cards on the audit signature.
  it('keeps the action label', () => {
    expect(parseConcernProposal(wire())?.actionLabel).toBe('Restart service "Spooler" on KIOSK-01');
  });

  it.each([
    ['absent (an older API)', undefined],
    ['null', null],
    ['not a string', 42],
    ['blank', '   '],
  ])('an action label that is %s reads as null, and the proposal still parses', (_what, actionLabel) => {
    const parsed = parseConcernProposal(wire({ actionLabel }));
    expect(parsed).not.toBeNull();
    expect(parsed?.actionLabel).toBeNull();
    expect(parsed?.targetSummary).toBe(wire().targetSummary);
  });

  // W02 (wave map C8): whether a done fix held, and why an approved proposal
  // was not run. Each is kept only on the state it describes, so a newer or
  // confused server can never put "held" on a card that did not run.
  it.each(PROPOSAL_VERIFICATION_STATES)('keeps the verification %s on a done proposal', (verification) => {
    expect(parseConcernProposal(wire({ state: 'done', verification }))?.verification).toBe(verification);
  });

  it.each(CONCERN_PROPOSAL_STATES.filter((s) => s !== 'done'))('a %s proposal carries no verification, whatever the wire says', (state) => {
    const refusal = state === 'refused' ? 'target_not_in_org' : null;
    expect(parseConcernProposal(wire({ state, refusal, verification: 'held' }))?.verification).toBeNull();
  });

  it.each([
    ['absent (an older API)', undefined],
    ['null', null],
    ['a value this build does not know', 'probably_held'],
    ['not a string', 1],
  ])('a done proposal whose verification is %s reads as null, and the proposal still parses', (_what, verification) => {
    const parsed = parseConcernProposal(wire({ state: 'done', verification }));
    expect(parsed?.state).toBe('done');
    expect(parsed?.verification).toBeNull();
  });

  it.each(['service_running', 'unconfirmed', 'withdrawn', 'not_sent'] as const)('keeps the not-run reason %s on a not_run proposal', (notRun) => {
    expect(parseConcernProposal(wire({ state: 'not_run', notRun }))?.notRun).toBe(notRun);
  });

  it.each(CONCERN_PROPOSAL_STATES.filter((s) => s !== 'not_run'))('a %s proposal carries no not-run reason, whatever the wire says', (state) => {
    const refusal = state === 'refused' ? 'target_not_in_org' : null;
    expect(parseConcernProposal(wire({ state, refusal, notRun: 'service_running' }))?.notRun).toBeNull();
  });

  it.each([
    ['absent (an older API)', undefined],
    ['null', null],
    ['a value this build does not know', 'service_on_fire'],
    ['not a string', true],
  ])('a not_run proposal whose reason is %s reads as null, and the proposal still parses', (_what, notRun) => {
    const parsed = parseConcernProposal(wire({ state: 'not_run', notRun }));
    expect(parsed?.state).toBe('not_run');
    expect(parsed?.notRun).toBeNull();
  });

  it('keeps a policy-decided attempt (W03b) and its withdrawal reason', () => {
    expect(parseConcernProposal(wire({ state: 'accepted', decidedBy: 'policy', attempt: { phase: 'authorized', reason: null } }))?.attempt)
      .toEqual({ phase: 'authorized', reason: null });
    expect(parseConcernProposal(wire({ state: 'not_run', notRun: 'withdrawn', attempt: { phase: 'withdrawn', reason: 'kill:engaged' } }))?.attempt)
      .toEqual({ phase: 'withdrawn', reason: 'kill:engaged' });
  });

  it('an older API sends no attempt, and a phase this build does not know reads as none', () => {
    const { attempt: _omit, ...older } = wire();
    expect(parseConcernProposal(older)?.attempt).toBeNull();
    expect(parseConcernProposal(wire({ attempt: { phase: 'teleported', reason: null } }))?.attempt).toBeNull();
  });

  it('drops fields the contract does not name', () => {
    expect(parseConcernProposal(wire({ arguments: { script: 'rm -rf' } }))).not.toHaveProperty('arguments');
  });
});

describe('parseConcernProposal accepts the route\'s real proposals', () => {
  it.each(Object.entries(concernProposals))('%s', (_name, wireProposal) => {
    // The bodies are API-generated (W03b regenerated: every one carries `attempt`).
    expect(wireProposal).toHaveProperty('attempt');
    expect(parseConcernProposal(wireProposal)).toEqual(wireProposal);
  });

  it.each([
    ['authorized', { status: 'approved' }, { phase: 'authorized', reason: null }],
    ['sent', { status: 'executing' }, { phase: 'sent', reason: null }],
    ['unconfirmed', { status: 'completed', wispDispatch: 'indeterminate' }, { phase: 'unconfirmed', reason: null }],
    ['not_sent', { status: 'failed', errorCode: 'wisp_not_delivered' }, { phase: 'not_sent', reason: null }],
  ])('carries exactly what deriveConcernAttempt emits: %s', (_n, intent, expected) => {
    const attempt = deriveConcernAttempt({
      decidedVia: 'policy', triggerKind: 'wisp_assessment', errorCode: null,
      wispDispatch: null, wispCommandId: null, wispUnattendedReason: 'authorized', ...intent,
    });
    expect(attempt).toEqual(expected);
    expect(parseConcernProposal({ ...concernProposals.held, state: 'accepted', decidedBy: 'policy', attempt })?.attempt).toEqual(expected);
  });

  it('carries the verification and the not-run reason', () => {
    expect(parseConcernProposal(concernProposals.held)).toMatchObject({ state: 'done', verification: 'held', notRun: null });
    expect(parseConcernProposal(concernProposals.running)).toMatchObject({ state: 'not_run', verification: null, notRun: 'service_running' });
    expect(parseConcernProposal(concernProposals.unconfirmed)).toMatchObject({ state: 'not_run', notRun: 'unconfirmed' });
  });
});
