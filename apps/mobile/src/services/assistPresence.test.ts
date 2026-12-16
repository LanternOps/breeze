import { beforeEach, expect, it, vi } from 'vitest';
import { joinPresence, leavePresence, renewPresence } from './assistPresence';

const coreRequest = vi.fn();
vi.mock('./api', () => ({ coreRequest: (...args: unknown[]) => coreRequest(...args) }));

const response = { claimId: 'c1', live: { name: 'Dana' }, previous: null, expiresInMs: 45000 };
const success = { ok: true, claimId: 'c1', liveName: 'Dana', previousName: null, expiresInMs: 45000 };
const path = '/tickets/t1/assist-presence?';

beforeEach(() => {
  coreRequest.mockReset().mockResolvedValue(response);
});

it('joins on mobile and only sends explicitly requested flags', async () => {
  expect(await joinPresence('t1')).toEqual(success);
  coreRequest.mockResolvedValueOnce({ ...response, previous: { name: 'Sam' } });
  expect(await joinPresence('t1', { takeover: true })).toEqual({ ...success, previousName: 'Sam' });
  await joinPresence('t1', { switchTicket: true });
  expect(coreRequest.mock.calls).toEqual([
    [path + 'client=mobile', { method: 'PUT' }],
    [path + 'client=mobile&takeover=1', { method: 'PUT' }],
    [path + 'client=mobile&switch=1', { method: 'PUT' }],
  ]);
});

it('renews and leaves with the claim alone', async () => {
  expect(await renewPresence('t1', 'c1')).toEqual(success);
  coreRequest.mockResolvedValueOnce({});
  expect(await leavePresence('t1', 'c1')).toBeUndefined();
  expect(coreRequest.mock.calls).toEqual([
    [path + 'renew=1&claim=c1', { method: 'PUT' }],
    [path + 'claim=c1', { method: 'DELETE' }],
  ]);
});

it.each(['presence_held', 'presence_moved', 'presence_taken'])('maps %s with the name', async code => {
  coreRequest.mockRejectedValueOnce({ statusCode: 409, body: { code, live: { name: 'Sam' } } });
  expect(await joinPresence('t1')).toEqual({ ok: false, code, liveName: 'Sam' });
});

it.each([{ id: 't2', number: 'T-1001' }, null])('respects other ticket visibility (%j)', async ticket => {
  coreRequest.mockRejectedValueOnce({ statusCode: 409, body: { code: 'live_elsewhere', ticket } });
  expect(await joinPresence('t1')).toEqual({
    ok: false, code: 'live_elsewhere', ticketId: ticket?.id ?? null, ticketNumber: ticket?.number ?? null,
  });
});

it.each([
  [409, { code: 'ticket_closed' }, 'ticket_closed'],
  [409, { code: 'not_assist_ticket' }, 'not_assist_ticket'],
  [503, { code: 'presence_unavailable' }, 'unavailable'],
  [404, { code: 'not_found' }, 'error'],
  [429, { error: 'slow down' }, 'error'],
  [409, { error: 'ticket_closed' }, 'error'],
  [409, { code: 'presence_held' }, 'presence_held'],
] as const)('maps %i %j to %s', async (statusCode, body, code) => {
  coreRequest.mockRejectedValueOnce({ statusCode, body });
  expect(await renewPresence('t1', 'c1')).toEqual({
    ok: false, code, ...(code === 'presence_held' && { liveName: '' }),
  });
});

it('handles network failures', async () => {
  coreRequest.mockRejectedValueOnce(new Error('offline'));
  expect(await joinPresence('t1')).toEqual({ ok: false, code: 'error' });
});

// Exercise the real error boundary separately from the mocked service calls.
vi.mock('expo-secure-store', () => ({ getItemAsync: async () => null }));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn() }));
vi.mock('./serverConfig', () => ({ getServerUrl: async () => 'https://api.example.test' }));
vi.mock('./installationId', () => ({ getOrCreateInstallationId: async () => 'install-1' }));
vi.mock('./csrfToken', () => ({
  applyCsrfSignal: vi.fn(), readCsrfCookie: vi.fn(), getCsrfHeaderValue: async () => 'csrf',
}));
const fetchWithTimeout = vi.fn();
vi.mock('./fetchWithTimeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

it('preserves the parsed refusal alongside existing ApiError fields', async () => {
  const api = await vi.importActual<typeof import('./api')>('./api');
  const body = { code: 'presence_held', live: { name: 'Sam' } };
  fetchWithTimeout.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 409 }));
  await expect(api.coreRequest(path + 'client=mobile', { method: 'PUT' })).rejects.toMatchObject({
    name: 'ApiError', message: 'An error occurred', statusCode: 409, code: body.code, body,
  });
});

it('can confirm both conflicts in a single join', async () => {
  await joinPresence('t1', { takeover: true, switchTicket: true });
  expect(coreRequest).toHaveBeenCalledWith(path + 'client=mobile&takeover=1&switch=1', { method: 'PUT' });
});

it.each([
  {},
  { live: response.live, expiresInMs: 45000, previous: null },
  { ...response, live: {} },
  { ...response, expiresInMs: '45' },
  { ...response, previous: {} },
])('rejects malformed success %j', async body => {
  coreRequest.mockResolvedValueOnce(body);
  expect(await joinPresence('t1')).toEqual({ ok: false, code: 'error' });
});

it('accepts an omitted previous holder', async () => {
  coreRequest.mockResolvedValueOnce({ claimId: 'c1', live: response.live, expiresInMs: 45000 });
  expect(await joinPresence('t1')).toEqual(success);
});

it.each([
  { code: 'presence_held' },
  { code: 'presence_taken', live: {} },
  { code: 'presence_moved', live: { name: 42 } },
])('preserves a nameless conflict %j', async body => {
  coreRequest.mockRejectedValueOnce({ statusCode: 409, body });
  expect(await joinPresence('t1')).toEqual({ ok: false, code: body.code, liveName: '' });
});
