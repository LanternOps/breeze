/** The rules behind the pane that have no screen of their own. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@breeze/office-addin-core';
import { TechApiError, type ContactCandidate } from './api';
import { contactInEffect, peopleOf } from './contactChoice';
import { describeError, isOutcomeUnknown, ticketStatusLabel } from './messages';
import { EMPTY_EMAIL_UI, leaveEmail, type EmailUi } from './paneMemory';
import { newTicketDraft } from './ticketDraft';
import { DESCRIPTION_MAX, firstCharacters, fitEmail, summaryAbove, ticketDescription } from './ticketText';
import { EMPTY_TIME_DRAFT, timeWindow } from './timeDraft';

const say = { failed: 'The ticket could not be created.', unknown: 'It is not known.', forbidden: 'You may not.' };

describe('describeError', () => {
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  it.each([
    ['no answer at all', new TypeError('Failed to fetch'), 'It is not known.'],
    ['a gateway timeout', new TechApiError(504, 'http_504'), 'It is not known.'],
    ['a proxy page in place of an answer', new TechApiError(500, 'http_500'), 'It is not known.'],
    ['a missing permission', new TechApiError(403, 'forbidden'), 'You may not.'],
    ['a refusal with its own sentence', new TechApiError(403, 'your address is not allowed'), 'Your address is not allowed.'],
    ['a known code', new TechApiError(409, 'ticket_closed'), 'This ticket is closed.'],
    ['a code named like an object member', new TechApiError(400, 'constructor'), say.failed],
  ])('%s', (_name, err, sentence) => {
    expect(describeError(err, say)).toContain(sentence);
  });

  it('an ended sign-in is no doubt about the outcome', () => {
    const err = new ApiError(401, 'expired');
    expect(isOutcomeUnknown(err)).toBe(false);
    expect(describeError(err, say)).toBe('You were signed out, so nothing was sent. Sign in again, then repeat.');
  });

  it('a refused field shows neither its path nor the rule', () => {
    const err = new TechApiError(400, 'subject: Too big', { error: 'subject: Too big', details: {} });
    expect(describeError(err, say)).toBe(
      'The ticket could not be created. Breeze did not accept the entries. Check them and try again.',
    );
  });
});

it('a status the pane does not know still reads as words', () => {
  expect(ticketStatusLabel('on_hold')).toBe('On hold');
  expect(ticketStatusLabel('waiting_for_parts')).toBe('Waiting for parts');
});

describe('ticket text', () => {
  it('stays within the limit with a summary on top, and says where it was cut', () => {
    const { text, cut } = ticketDescription('x'.repeat(150_000), 'Short.');
    expect(text.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
    expect(text).toMatch(/^Summary:\nShort\.\n\nEmail:\nx/);
    expect(text).toMatch(/\[The email was cut here: [\d,]+ of 150,000 characters\.\]$/);
    expect(cut?.total).toBe(150_000);
  });

  it('an email that just fits is not touched, and no character is split', () => {
    expect(fitEmail('x'.repeat(DESCRIPTION_MAX), DESCRIPTION_MAX).cut).toBeNull();
    expect(firstCharacters('ab😀', 3)).toBe('ab');
  });

  it('offers no summary that would push typed text over the limit', () => {
    expect(summaryAbove('s', 'x'.repeat(DESCRIPTION_MAX))).toBeNull();
  });
});

describe('people', () => {
  const person = (kind: ContactCandidate['kind'], id: string, name: string): ContactCandidate => ({
    kind, id, name, email: 'shared@example.com', orgId: 'org-1', provenance: 'address_match',
  });

  it('a record under another name on the same address stays, and nobody is guessed', () => {
    const people = peopleOf([person('portal_user', '1', 'One'), person('contact', '2', 'Two')], 'org-1');
    expect(people).toHaveLength(2);
    expect(contactInEffect(people, null)).toBeNull();
  });

  it('a choice from another organization no longer counts', () => {
    expect(contactInEffect([], person('portal_user', '1', 'One'))).toBeNull();
  });
});

describe('leaveEmail', () => {
  const leave = (ui: Partial<EmailUi>) => leaveEmail({ a: { ...EMPTY_EMAIL_UI, ...ui } }, 'a').a;
  const draft = newTicketDraft(
    { subject: 'S', from: null } as unknown as Parameters<typeof newTicketDraft>[0],
    'body',
  );

  it('forgets an email on which nothing was done', () => {
    expect(leave({ ticketDraft: draft, formOpen: true })).toBeUndefined();
  });

  it('keeps typed text and drops a message that was seen', () => {
    const kept = leave({
      ticketDraft: { ...draft, subject: 'Mine', subjectDirty: true },
      notice: { tone: 'error', text: 'x' },
    });
    expect(kept).toMatchObject({ ticketRestored: true, timeRestored: false, notice: null });
  });
});

describe('timeWindow', () => {
  const now = new Date('2026-08-15T12:00:00.000Z');
  it.each([
    ['24 hours pass', { duration: '1440' }, 'startedAt'],
    ['more than 24 hours do not', { duration: '1441' }, 'problem'],
    ['zero does not', { duration: '0' }, 'problem'],
    ['an end before the start does not', { mode: 'range' as const, rangeStart: '2026-08-15T11:00', rangeEnd: '2026-08-15T10:00' }, 'problem'],
  ])('%s', (_name, fields, key) => {
    expect(timeWindow({ ...EMPTY_TIME_DRAFT, ...fields }, now)).toHaveProperty(key, expect.any(String));
  });
});
