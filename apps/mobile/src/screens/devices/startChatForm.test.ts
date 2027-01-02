import { expect, it } from 'vitest';
import {
  canSend, chatAvailability, createStartChatDraft, editDraft, initialRecipient, orderRecipients,
  planOutcome, prepareSend, reconcileRecipients, afterFailure, subjectFromMessage,
} from './startChatForm';
import { accountLabel, explanationSentence, loadErrorCopy, messageLimitCopy, refusalCopy, startErrorCopy } from './startChatCopy';

const dana = { ref: 'd', displayName: 'Dana', openRequests: [] };
const sam = { ref: 's', displayName: 'Sam', signedInNow: true, openRequests: [] };
const alex = { ...dana, ref: 'a', displayName: 'Alex' };
const draft = editDraft(createStartChatDraft('d'), { message: 'Hello\nSecond' });
const sent = prepareSend(draft, () => 'first')!.draft;

it('orders signed-in accounts first then by name, selecting only a sole account', () => {
  expect(orderRecipients([dana, sam, alex])).toEqual([sam, alex, dana]);
  expect(initialRecipient([])).toBeNull();
  expect(initialRecipient([dana])).toBe('d');
  expect(initialRecipient([sam, dana])).toBeNull();
});

it('suggests the first nonempty line until a manual subject edit', () => {
  expect(subjectFromMessage('  \n  Hello  \r\nSecond')).toBe('Hello');
  expect(subjectFromMessage('  ')).toBe('');
  expect(subjectFromMessage('a'.repeat(121))).toHaveLength(120);
  expect(draft.subject).toBe('Hello');
  expect(editDraft(draft, { message: 'New' }).subject).toBe('New');
  const manual = editDraft(draft, { subject: 'Custom' });
  expect(editDraft(manual, { message: 'New' }).subject).toBe('Custom');
});

it.each([{ recipientRef: 's' }, { message: 'Hello\nChanged' }, { subject: 'Changed' }])(
  'rotates the nonce after editing %j', change => {
    expect(prepareSend(editDraft(sent, change), () => 'next')!.body.clientNonce).toBe('next');
  },
);

it('rotates on nonce conflict and retains the draft on recipient refresh', () => {
  expect(prepareSend(afterFailure(sent, 'nonce_conflict'), () => 'next')!.body.clientNonce).toBe('next');
  const failed = afterFailure(sent, 'recipient_changed');
  expect(reconcileRecipients(failed, [sam, dana])).toEqual(sent);
  expect(reconcileRecipients(failed, [sam])).toMatchObject({
    recipientRef: null, message: 'Hello\nSecond', subject: 'Hello', clientNonce: null,
  });
});

it('gates submission on recipient, sending and message bounds', () => {
  const ready = { recipientRef: 'd', message: 'x', sending: false };
  expect(canSend(ready)).toBe(true);
  expect(canSend({ ...ready, sending: true })).toBe(false);
  expect(canSend({ ...ready, recipientRef: null })).toBe(false);
  expect(canSend({ ...ready, message: '' })).toBe(false);
  expect(canSend({ ...ready, message: '  ' })).toBe(false);
  expect(canSend({ ...ready, message: 'x'.repeat(10000) })).toBe(true);
  expect(canSend({ ...ready, message: 'x'.repeat(10001) })).toBe(false);
});

it('explains delivery and distinguishes all refusals', () => {
  const args = { name: 'Dana', hostname: 'DESK-014' };
  expect(explanationSentence({ ...args, offline: true })).toBe(
    'DESK-014 is offline. Dana will see this when it is next online.');
  expect(explanationSentence({ ...args, offline: false })).toBe(
    'Dana gets a notification on DESK-014 and this opens as a request in Breeze Assist. A ticket is created and assigned to you.');
  const reasons = ['requests_off', 'messaging_off', 'agent_unsupported', 'no_recipient',
    'recipient_changed', 'no_permission', 'rate_limited', 'device_unreachable'] as const;
  const extra = ['nonce_conflict', 'human_session_required', 'not_found', 'network', 'error'] as const;
  const sentences = [...reasons.map(refusalCopy), ...extra.map(reason => startErrorCopy({ ok: false, reason }))];
  expect(new Set(sentences).size).toBe(13);
  for (const sentence of sentences) expect(sentence).toMatch(/^[^—]+\.$/);
});

it('says a device that cannot be reached is not the same as nobody to write to', () => {
  expect(refusalCopy('device_unreachable')).toBe(
    'This device can’t be reached right now, so nobody on it would see a request. Try again when it is back in service.');
  expect(chatAvailability({ available: false, recipients: [], reason: 'device_unreachable' }))
    .toEqual({ enabled: false, reason: 'device_unreachable' });
});

it('explains a refusal this build does not know instead of showing nothing', () => {
  expect(refusalCopy('future_reason' as never)).toBe('Start chat is not available on this device.');
});

it('says signed in now only while the device is online', () => {
  expect(accountLabel(sam, false)).toBe('Sam · Signed in now');
  expect(accountLabel(sam, true)).toBe('Sam');
  expect(accountLabel(dana, false)).toBe('Dana');
});

it('keeps the action disabled until accounts arrive and exposes the no-account fallback', () => {
  expect(chatAvailability(null)).toEqual({ enabled: false, reason: null });
  expect(chatAvailability({ available: false, recipients: [], reason: 'no_permission' }))
    .toEqual({ enabled: false, reason: 'no_permission' });
  expect(chatAvailability({ available: true, recipients: [] }))
    .toEqual({ enabled: false, reason: 'no_recipient' });
  expect(chatAvailability({ available: true, recipients: [sam] })).toEqual({ enabled: true, reason: null });
});

it('explains an oversized paste without truncating the draft', () => {
  const message = 'a'.repeat(10001);
  const oversized = editDraft(draft, { message });
  expect(oversized.message).toBe(message);
  expect(prepareSend(oversized, () => 'unused')).toBeNull();
  expect(messageLimitCopy(oversized.message)).toContain('10,000');
  expect(messageLimitCopy(message.slice(1))).toBeNull();
});

const loadFallback = 'Could not load the OS accounts. Try again.';
it.each([
  [new Error('offline'), 'Check your connection and try again.'],
  [{ statusCode: 404 }, 'This device could not be found.'],
  [{ statusCode: 403, body: { error: 'human_session_required' } }, 'Sign in with a technician account to start a chat.'],
  [{ statusCode: 403 }, loadFallback],
  [{ statusCode: 500 }, loadFallback],
  [{ code: 'bad_response' }, loadFallback],
] as const)('explains account load failures %j', (error, expected) => {
  expect(loadErrorCopy(error)).toBe(expected);
});

it('opens a successful chat ready for a live reply', () => {
  expect(planOutcome({ draft: sent }, { ok: true, ticketId: 't1', ticketNumber: 'T-1' })).toStrictEqual({
    kind: 'open', ticketId: 't1', options: { composeMode: 'reply', focusComposer: true, joinLive: true },
  });
});

it.each(['recipient_changed', 'nonce_conflict', 'network', 'error'] as const)('plans a retry after %s', reason => {
  const failure = { ok: false, reason } as const;
  const expected = { ...sent, clientNonce: reason === 'nonce_conflict' ? null : 'first' };
  expect(planOutcome({ draft: sent }, failure)).toStrictEqual({
    kind: 'retry', draft: expected, error: startErrorCopy(failure), reload: reason === 'recipient_changed',
  });
});
