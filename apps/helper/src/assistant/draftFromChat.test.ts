import { describe, expect, it } from 'vitest';

import { subjectFromText } from '@breeze-assist-subject';

import { draftFromChat, personWrote } from './draftFromChat';
import { checkRequestProposal, PROPOSAL_SUBJECT_MAX, PROPOSAL_SUMMARY_MAX } from './requestProposal';

const you = (content: string) => ({ role: 'user' as const, content });
const assistant = (content: string) => ({ role: 'assistant' as const, content });
const tool = (content: string) => ({ role: 'tool_result' as const, content });

describe('draftFromChat', () => {
  it('draftFromChat uses the first message for the subject and the last three for the summary', () => {
    const messages = [
      you('My printer stopped working\nIt was fine yesterday.'),
      assistant('Have you tried turning it off and on?'),
      you('Yes, twice.'),
      tool('{"printers":[]}'),
      you('It shows offline in Settings.'),
      assistant('Let me check the spooler.'),
      you('Still nothing.'),
    ];
    expect(draftFromChat(messages)).toEqual({
      subject: subjectFromText('My printer stopped working\nIt was fine yesterday.'),
      summary: 'Yes, twice.\n\nIt shows offline in Settings.\n\nStill nothing.',
    });
    expect(draftFromChat(messages).subject).toBe('My printer stopped working');
  });

  it('the summary is only what the person wrote, oldest first', () => {
    const { summary } = draftFromChat([
      assistant('Hello! How can I help?'),
      you('one'),
      assistant('reply'),
      you('two'),
      tool('tool output'),
    ]);
    expect(summary).toBe('one\n\ntwo');
    expect(summary).not.toMatch(/Hello|reply|tool/);
  });

  it('over 2,000 characters, keeps the newest text and starts with an ellipsis', () => {
    const { summary } = draftFromChat([you('a'.repeat(1_500)), you('b'.repeat(1_500))]);
    expect(summary).toHaveLength(PROPOSAL_SUMMARY_MAX);
    // The newest message fits, so it survives whole; the oldest loses its start.
    expect(summary).toBe(`…${'a'.repeat(497)}\n\n${'b'.repeat(1_500)}`);
  });

  it('keeps the end of a single newest message longer than the limit', () => {
    const { summary } = draftFromChat([you('older'), you(`START${'x'.repeat(2_500)}END`)]);
    expect(summary).toHaveLength(PROPOSAL_SUMMARY_MAX);
    expect(summary.startsWith('…x')).toBe(true);
    expect(summary.endsWith('xEND')).toBe(true);
    expect(summary).not.toMatch(/START|older/);
  });

  it('never leaves a blank line after the ellipsis', () => {
    // The cut falls on the blank line between the two messages.
    const { summary } = draftFromChat([you('a'.repeat(10)), you('b'.repeat(1_998))]);
    expect(summary).toBe(`…${'b'.repeat(1_998)}`);
  });

  it('never begins on the second half of a surrogate pair', () => {
    // 2,001 units: the cut would start on the emoji's low surrogate.
    const { summary } = draftFromChat([you(`p\u{1F600}${'x'.repeat(1_998)}`)]);
    expect(summary).toBe(`…${'x'.repeat(1_998)}`);
    expect(summary.length).toBeLessThanOrEqual(PROPOSAL_SUMMARY_MAX);
    // An emoji whose two halves both fit is kept.
    const fits = draftFromChat([you(`pp\u{1F600}${'x'.repeat(1_997)}`)]).summary;
    expect(fits).toBe(`…\u{1F600}${'x'.repeat(1_997)}`);
  });

  it('ignores proposal and tool rows', () => {
    const messages = [
      { role: 'request_proposal', content: 'proposal row' },
      { role: 'tool_use', content: 'tool row' },
      you('Printer offline'),
      { role: 'tool_use', content: 'later tool row' },
      { role: 'request_proposal', content: 'later proposal' },
    ];
    expect(draftFromChat(messages)).toEqual({ subject: 'Printer offline', summary: 'Printer offline' });
  });

  it('keeps the subject within the proposal limit when it is written in astral characters', () => {
    const { subject } = draftFromChat([you('\u{1F5A8}'.repeat(90))]);
    expect(subject.length).toBeLessThanOrEqual(PROPOSAL_SUBJECT_MAX);
    expect(subject).toBe('\u{1F5A8}'.repeat(PROPOSAL_SUBJECT_MAX / 2));
  });

  it('applies the proposal parser normalisation, so what is shown is what is sent', () => {
    const messages = [you('\u202ePrinter\u200b  offline\u2066 now\u2069'), you('line one\u200b\nline two\u202c')];
    const draft = draftFromChat(messages);
    expect(draft.subject).toBe('Printer offline now');
    expect(draft.summary).toBe('Printer  offline now\n\nline one\nline two');
    const checked = checkRequestProposal({
      type: 'request_proposal',
      proposalId: '3f2a8c1e-5b7d-4e9f-a1c2-0d4b6e8f9a7c',
      wantsPerson: true,
      ...draft,
    });
    expect(checked).toEqual({ ok: true, proposal: expect.objectContaining(draft) });
  });

  it('skips messages that are empty once cleaned', () => {
    expect(draftFromChat([you('\u200b  '), you('Printer offline')])).toEqual({
      subject: 'Printer offline',
      summary: 'Printer offline',
    });
    expect(personWrote([you('\u200b'), assistant('hi')])).toBe(false);
    expect(personWrote([assistant('hi'), you('help')])).toBe(true);
  });
});
