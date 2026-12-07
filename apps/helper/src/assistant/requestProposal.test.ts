import { describe, expect, it } from 'vitest';

import { PROPOSAL_SUBJECT_MAX, PROPOSAL_SUMMARY_MAX, checkRequestProposal, parseRequestProposal } from './requestProposal';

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

  it('tolerates unknown extra keys and keeps only the five known ones', () => {
    expect(parseRequestProposal({ ...good, html: '<b>x</b>', version: 2 })).toEqual({
      proposalId: ID,
      subject: 'Printer offline',
      summary: 'It stopped after the update.',
      wantsPerson: false,
    });
  });

  it.each([
    ['null', null, 'shape'],
    ['a string', 'request_proposal', 'shape'],
    ['an array', [good], 'shape'],
    ['another type', { ...good, type: 'tool_result' }, 'shape'],
    ['a missing proposalId', { ...good, proposalId: undefined }, 'proposalId'],
    ['a proposalId that is not a v4 uuid', { ...good, proposalId: '3f2a8c1e-5b7d-1e9f-a1c2-0d4b6e8f9a7c' }, 'proposalId'],
    ['a proposalId that is not a uuid', { ...good, proposalId: 'abc' }, 'proposalId'],
    ['a numeric subject', { ...good, subject: 42 }, 'subject'],
    ['an empty subject', { ...good, subject: '   ' }, 'subject'],
    ['an over-long subject', { ...good, subject: 's'.repeat(PROPOSAL_SUBJECT_MAX + 1) }, 'subject'],
    ['a missing summary', { ...good, summary: undefined }, 'summary'],
    ['an empty summary', { ...good, summary: '' }, 'summary'],
    ['an over-long summary', { ...good, summary: 'x'.repeat(PROPOSAL_SUMMARY_MAX + 1) }, 'summary'],
    ['wantsPerson as a string', { ...good, wantsPerson: 'true' }, 'wantsPerson'],
    ['a missing wantsPerson', { ...good, wantsPerson: undefined }, 'wantsPerson'],
  ])('ignores %s, with a content-free reason', (_label, raw, reason) => {
    expect(parseRequestProposal(raw)).toBeNull();
    expect(checkRequestProposal(raw)).toEqual({ ok: false, reason });
  });
});

describe('text normalisation', () => {
  const BIDI = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩', '‎', '‏'];
  const ZERO_WIDTH = ['​', '‌', '‍', '⁠', '﻿'];

  it.each([...BIDI, ...ZERO_WIDTH].map((c) => [`U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`, c]))(
    'removes %s from the subject and the summary',
    (_name, c) => {
      const p = parseRequestProposal({ ...good, subject: `Print${c}er off${c}line`, summary: `It ${c}stopped.${c}` });
      expect(p).toMatchObject({ subject: 'Printer offline', summary: 'It stopped.' });
    },
  );

  it('collapses tabs, line breaks and runs of spaces in the subject to one space', () => {
    expect(parseRequestProposal({ ...good, subject: ' Printer\toffline\r\nagain   today\n' })?.subject).toBe('Printer offline again today');
  });

  it('keeps line breaks in the summary', () => {
    expect(parseRequestProposal({ ...good, summary: 'First line.\n\nSecond line.' })?.summary).toBe('First line.\n\nSecond line.');
  });

  it('drops an event whose subject or summary is empty once the invisible characters are removed', () => {
    expect(checkRequestProposal({ ...good, subject: '​‮\t\n' })).toEqual({ ok: false, reason: 'subject' });
    expect(checkRequestProposal({ ...good, summary: '﻿⁦⁩' })).toEqual({ ok: false, reason: 'summary' });
  });
});
