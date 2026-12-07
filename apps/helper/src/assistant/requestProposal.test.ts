import { describe, expect, it } from 'vitest';

import { PROPOSAL_SUBJECT_MAX, PROPOSAL_SUMMARY_MAX, parseRequestProposal } from './requestProposal';

const ID = '3f2a8c1e-5b7d-4e9f-a1c2-0d4b6e8f9a7c';
const good = { type: 'request_proposal', proposalId: ID, subject: 'Printer offline', summary: 'It stopped after the update.', wantsPerson: false };

describe('parseRequestProposal', () => {
  it('accepts the exact wire shape', () => {
    expect(parseRequestProposal(good)).toEqual({ proposalId: ID, subject: 'Printer offline', summary: 'It stopped after the update.', wantsPerson: false });
    expect(parseRequestProposal({ ...good, wantsPerson: true })?.wantsPerson).toBe(true);
  });

  it('accepts strings at the limits', () => {
    const at = { ...good, subject: 's'.repeat(PROPOSAL_SUBJECT_MAX), summary: 'x'.repeat(PROPOSAL_SUMMARY_MAX) };
    expect(parseRequestProposal(at)).not.toBeNull();
    expect(PROPOSAL_SUBJECT_MAX).toBe(120);
    expect(PROPOSAL_SUMMARY_MAX).toBe(2_000);
  });

  it.each([
    ['null', null],
    ['a string', 'request_proposal'],
    ['an array', [good]],
    ['another type', { ...good, type: 'tool_result' }],
    ['a missing proposalId', { ...good, proposalId: undefined }],
    ['a proposalId that is not a v4 uuid', { ...good, proposalId: '3f2a8c1e-5b7d-1e9f-a1c2-0d4b6e8f9a7c' }],
    ['a proposalId that is not a uuid', { ...good, proposalId: 'abc' }],
    ['a numeric subject', { ...good, subject: 42 }],
    ['an empty subject', { ...good, subject: '   ' }],
    ['an over-long subject', { ...good, subject: 's'.repeat(PROPOSAL_SUBJECT_MAX + 1) }],
    ['a missing summary', { ...good, summary: undefined }],
    ['an empty summary', { ...good, summary: '' }],
    ['an over-long summary', { ...good, summary: 'x'.repeat(PROPOSAL_SUMMARY_MAX + 1) }],
    ['wantsPerson as a string', { ...good, wantsPerson: 'true' }],
    ['a missing wantsPerson', { ...good, wantsPerson: undefined }],
    ['an extra field', { ...good, html: '<b>x</b>' }],
  ])('ignores %s', (_label, raw) => {
    expect(parseRequestProposal(raw)).toBeNull();
  });
});
