import { beforeEach, expect, it, vi } from 'vitest';
import { getAssistRecipients, startAssistRequest, startFailure } from './assistStart';
import { createStartChatDraft, editDraft, prepareSend } from '../screens/devices/startChatForm';

const coreRequest = vi.fn();
vi.mock('expo-secure-store', () => ({}));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn() }));
vi.mock('./serverConfig', () => ({ getServerUrl: vi.fn() }));
vi.mock('./installationId', () => ({ getOrCreateInstallationId: vi.fn() }));
vi.mock('./csrfToken', () => ({}));
vi.mock('./api', async importOriginal => ({
  ...await importOriginal<typeof import('./api')>(),
  coreRequest: (...args: unknown[]) => coreRequest(...args),
}));
beforeEach(() => { coreRequest.mockReset(); });

const body = {
  recipientRef: 'opaque', subject: 'Help', message: 'Help please',
  clientNonce: 'f430c690-29b0-41ef-879d-34dc718077e7',
};

it('reads device eligibility including refusals', async () => {
  const response = { available: false, reason: 'no_recipient', recipients: [] };
  coreRequest.mockResolvedValue(response);
  expect(await getAssistRecipients('d/1')).toEqual(response);
  expect(coreRequest).toHaveBeenCalledWith('/devices/d%2F1/assist-recipients');
});

it.each([true, false])('opens the ticket for created=%s', async created => {
  const ticket = { ticketId: 't1', ticketNumber: 'T-1' };
  coreRequest.mockResolvedValue({ ...ticket, created, requestId: 'r', commentId: 'c' });
  expect(await startAssistRequest('d/1', body)).toEqual({ ok: true, ...ticket });
  expect(coreRequest).toHaveBeenCalledWith('/devices/d%2F1/assist-requests', {
    method: 'POST', body: JSON.stringify(body),
  });
});

it.each([
  [409, 'requests_off'], [409, 'messaging_off'], [409, 'agent_unsupported'],
  [409, 'recipient_changed'], [409, 'nonce_conflict'], [409, 'device_unreachable'], [429, 'rate_limited'],
  [403, 'human_session_required'], [404, 'not_found'],
] as const)('reads %i body.error %s', async (statusCode, error) => {
  coreRequest.mockRejectedValue({ statusCode, body: { error, code: 'other' } });
  expect(await startAssistRequest('d', body)).toEqual({ ok: false, reason: error });
  expect(body.message).toBe('Help please');
});

it('distinguishes forbidden access from a ticket rule sentence', () => {
  expect(startFailure({ statusCode: 403, body: { error: 'Forbidden' } })).toEqual({
    ok: false, reason: 'no_permission',
  });
  const error = 'Select a category first.';
  expect(startFailure({ statusCode: 422, body: { error, code: 'rule' } })).toEqual({
    ok: false, reason: 'error', message: error,
  });
});

it('retries timeout and server failures with the original nonce', async () => {
  const generate = vi.fn(() => body.clientNonce);
  const draft = editDraft(createStartChatDraft('opaque'), { message: 'Hello' });
  coreRequest.mockRejectedValueOnce(new Error('timeout'))
    .mockRejectedValueOnce({ statusCode: 503, body: { error: 'internal detail' } });
  const first = prepareSend(draft, generate)!;
  expect(await startAssistRequest('d', first.body)).toEqual({ ok: false, reason: 'network' });
  const retry = prepareSend(first.draft, generate)!;
  expect(await startAssistRequest('d', retry.body)).toEqual({ ok: false, reason: 'error' });
  expect(prepareSend(retry.draft, generate)!.body).toEqual(first.body);
  expect(coreRequest.mock.calls[1]).toEqual(coreRequest.mock.calls[0]);
  expect(generate).toHaveBeenCalledTimes(1);
});

it.each([null, 'invalid', {}, { available: 'yes', recipients: [] }, { available: true, recipients: {} }])(
  'rejects malformed account data %j', async value => {
    coreRequest.mockResolvedValueOnce(value);
    await expect(getAssistRecipients('d')).rejects.toMatchObject({ name: 'ApiError', code: 'bad_response' });
  },
);
