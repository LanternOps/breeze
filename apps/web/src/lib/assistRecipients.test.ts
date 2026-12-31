import { beforeEach, expect, it, vi } from 'vitest';
import { showToast } from '@/components/shared/Toast';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError } from './runAction';
import { getAssistRecipients, startAssistRequest } from './assistRecipients';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
const body = {
  recipientRef: 'opaque', subject: '', message: 'Private',
  clientNonce: 'a9aa3566-f6df-406c-8511-e23335531a2e',
};
beforeEach(() => { vi.clearAllMocks(); });

it.each([
  { available: false, reason: 'no_recipient', recipients: [] },
  { available: true, recipients: [{ ref: 'opaque', displayName: 'Pat', openRequests: [] }] },
])('reads availability and accounts', async data => {
  request.mockResolvedValueOnce(Response.json(data));
  await expect(getAssistRecipients('d')).resolves.toEqual(data);
  expect(request).toHaveBeenCalledWith('/devices/d/assist-recipients');
});

it.each([403, 404, 500])('preserves GET status %i', async status => {
  request.mockResolvedValueOnce(new Response(null, { status }));
  await expect(getAssistRecipients('d')).rejects.toMatchObject({ status });
});

it.each([201, 200])('posts the supplied nonce without a success toast (%i)', async status => {
  const result = { ticketId: 't', ticketNumber: '42', commentId: 'c', requestId: 'r', created: status === 201 };
  request.mockResolvedValueOnce(Response.json(result, { status }));
  await expect(startAssistRequest('d', body)).resolves.toEqual({ ok: true, result });
  expect(request).toHaveBeenCalledWith('/devices/d/assist-requests', expect.objectContaining({
    method: 'POST', body: JSON.stringify(body),
  }));
  expect(showToast).not.toHaveBeenCalled();
});

it.each(['requests_off', 'messaging_off', 'agent_unsupported', 'recipient_changed', 'nonce_conflict', 'rate_limited'])(
  'maps %s from error and toasts only a nonce conflict', async reason => {
    request.mockResolvedValueOnce(Response.json({ error: reason }, { status: reason === 'rate_limited' ? 429 : 409 }));
    await expect(startAssistRequest('d', body)).resolves.toEqual({ ok: false, reason });
    if (reason === 'nonce_conflict') {
      expect(showToast).toHaveBeenCalledWith({ type: 'error', message: expect.not.stringContaining(reason) });
    } else expect(showToast).not.toHaveBeenCalled();
  },
);

it.each([0, 401, 403, 404, 409, 500])('propagates unexpected failures through runAction (%i)', async status => {
  if (status) request.mockResolvedValueOnce(Response.json({ code: 'recipient_changed', error: 'unknown' }, { status }));
  else request.mockRejectedValueOnce(new Error('offline'));
  const send = startAssistRequest('d', body);
  await expect(send).rejects.toBeInstanceOf(ActionError);
  await expect(send).rejects.toMatchObject({ status });
  expect(showToast).toHaveBeenCalledTimes(status === 401 ? 0 : 1);
});
