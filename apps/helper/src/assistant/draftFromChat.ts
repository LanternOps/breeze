import { subjectFromText } from '@breeze-assist-subject';

import { PROPOSAL_SUBJECT_MAX, PROPOSAL_SUMMARY_MAX, proposalSubjectText, proposalSummaryText } from './requestProposal';

/*
 * Talk to a person (#13240 W07, Task 31): a request drafted from the chat
 * itself, with no model call. The subject comes from the first message the
 * person wrote; the summary is their last three messages, oldest first and
 * joined by blank lines. Over 2,000 units the summary keeps the newest text:
 * the front is dropped and the summary starts with `…`, within the limit.
 * The subject also stays within the proposal's 120 units when it is written
 * in astral characters. Both go through the proposal parser's normalisation, so the card shows
 * exactly what Send sends.
 */

interface ChatLine {
  role: string;
  content: string;
}

const SUMMARY_MESSAGES = 3;

/** What the person wrote, cleaned, oldest first; empty messages are skipped. */
function personMessages(messages: readonly ChatLine[]): string[] {
  return messages
    .filter((m) => m.role === 'user')
    .map((m) => proposalSummaryText(m.content).trim())
    .filter(Boolean);
}

/** The chat has at least one message from the person. */
export function personWrote(messages: readonly ChatLine[]): boolean {
  return personMessages(messages).length > 0;
}

const isLow = (unit: string | undefined) => !!unit && /[\udc00-\udfff]/.test(unit);

/** The end of `text` within `max` units, after `…`; never starts on a low surrogate or a blank line. */
function keepEnd(text: string, max: number): string {
  if (text.length <= max) return text;
  let start = text.length - (max - 1);
  if (isLow(text[start])) start += 1;
  return `…${text.slice(start).trimStart()}`.trimEnd();
}

/** Cut at `max` UTF-16 units, never between the halves of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\ud800-\udbff]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end);
}

export function draftFromChat(messages: readonly ChatLine[]): { subject: string; summary: string } {
  const written = personMessages(messages);
  if (written.length === 0) return { subject: '', summary: '' };
  return {
    subject: proposalSubjectText(cut(subjectFromText(written[0]), PROPOSAL_SUBJECT_MAX)),
    summary: keepEnd(written.slice(-SUMMARY_MESSAGES).join('\n\n'), PROPOSAL_SUMMARY_MAX),
  };
}
