import { Hono, type MiddlewareHandler } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { helperRoutes } from './index';
import { __resetInMemoryCountersForTests } from '../../middleware/rateLimitBudget';

const { authenticate, create, list, reply, thread, read, unread } = vi.hoisted(() => ({
  authenticate: vi.fn<MiddlewareHandler>(), create: vi.fn(), list: vi.fn(), reply: vi.fn(), thread: vi.fn(), read: vi.fn(),
  unread: vi.fn<typeof import('../../services/assistRequests/unread').getAssistRequestsUnread>(),
}));
vi.mock('../../middleware/helperAuth', async original => ({
  ...await original<typeof import('../../middleware/helperAuth')>(), helperAuth: authenticate,
}));
vi.mock('../../services/assistRequests/create', () => ({ createAssistRequest: create }));
vi.mock('../../services/assistRequests/list', () => ({ listAssistRequests: list }));
vi.mock('../../services/assistRequests/reply', () => ({ replyToAssistRequest: reply, readAssistRequest: read }));
vi.mock('../../services/assistRequests/thread', () => ({ getAssistRequestThread: thread }));
vi.mock('../../services/assistRequests/unread', () => ({ getAssistRequestsUnread: unread }));
// Exercise the limiter's in-memory counters for route budgets in this unit suite.
vi.mock('../../middleware/rateLimitBudget', async original => {
  const actual = await original<typeof import('../../middleware/rateLimitBudget')>();
  const spendFromBucket: typeof actual.spendFromBucket = (c, key, limit, seconds, options) =>
    actual.spendFromBucket(c, key, limit, seconds, { refundOnReject: options?.refundOnReject });
  return { ...actual, spendFromBucket };
});
vi.mock('../../services/redis', async original => ({
  ...await original<typeof import('../../services/redis')>(), getRedis: () => null,
}));

const device = { id: crypto.randomUUID(), agentId: 'agent', ownershipEpoch: 4, orgId: crypto.randomUUID() };
const principal = { principalKey: 'win:Alice', principalKind: 'windows_sid' as const, displayUsername: 'Alice', id: crypto.randomUUID() };
const app = new Hono().route('/helper', helperRoutes);
const request = { id: crypto.randomUUID() };
function auth(owner: typeof principal | null, show = true, mode = 'native') {
  authenticate.mockImplementation(async (c, next) => {
    c.set('helperDevice', { ...device, serviceManagementMode: mode } as never);
    c.set('helperPrincipal', owner);
    c.set('helperSettings', { showRequestSupport: show } as never);
    c.set('auth', { helperDevicePartnerId: 'partner' } as never);
    await next();
  });
}
function post(body: Record<string, unknown> = {}) {
  return app.request('/helper/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entryPoint: 'form', text: 'Help', clientNonce: crypto.randomUUID(), ...body }) });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
  vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
  __resetInMemoryCountersForTests();
  auth(principal);
  create.mockResolvedValue({ request, created: true });
  list.mockResolvedValue([request]);
  unread.mockResolvedValue({ count: 0, open: 0, unread: [] });
});
it.each(['principal', 'rollout', 'policy', 'service management'])('refuses creation when %s is unavailable', async reason => {
  if (reason === 'principal') auth(null);
  if (reason === 'rollout') vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
  if (reason === 'policy') auth(principal, false);
  if (reason === 'service management') auth(principal, true, 'off');
  const response = await post();
  expect(response.status).toBe(reason === 'service management' ? 409 : 403);
  expect(await response.json()).toEqual({ code: reason === 'service management' ? 'service_management_off' : 'requests_unavailable' });
  expect(create).not.toHaveBeenCalled();
});
it('creates with the authenticated owner and strips client ownership fields', async () => {
  const forged = { ownerKey: 'fake', deviceId: 'fake', orgId: 'fake', principalKey: 'fake', agentId: 'fake' };
  const res = await post(forged);
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual(request);
  const args = create.mock.calls[0]!;
  expect(args[0]).toMatchObject(device);
  expect(args[1]).toEqual(principal);
  for (const key of Object.keys(forged)) expect(args[2]).not.toHaveProperty(key);
});
it('returns the first summary on a replay', async () => {
  create.mockResolvedValue({ request, created: false });
  expect((await post()).status).toBe(200);
});
it('returns the standard rate limit on the sixth create in ten minutes', async () => {
  for (let n = 0; n < 5; n++) expect((await post()).status).toBe(201);
  const res = await post();
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({ error: 'Too many requests' });
});
it('passes only the credential identity to list', async () => {
  const res = await app.request('/helper/requests?ownerKey=fake&deviceId=fake&principalKey=fake&orgId=fake&agentId=fake');
  expect(await res.json()).toEqual({ requests: [request] });
  expect(list).toHaveBeenCalledWith(expect.objectContaining(device), principal);
});
it('routes GET /requests/unread to the authenticated owner’s unread summary', async () => {
  const summary = { count: 1, open: 2, revision: 'deadbeef'.repeat(4), unread: [{ id: request.id, activitySeq: '9007199254740993' }] };
  unread.mockResolvedValue(summary);
  const res = await app.request('/helper/requests/unread?ownerKey=other&deviceId=other');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(summary);
  expect(unread).toHaveBeenCalledWith(expect.objectContaining(device), principal);
});

it.each(['principal', 'rollout', 'policy', 'service management'])('requires %s availability for unread summaries', async reason => {
  if (reason === 'principal') auth(null);
  if (reason === 'rollout') vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
  if (reason === 'policy') auth(principal, false);
  if (reason === 'service management') auth(principal, true, 'off');
  const res = await app.request('/helper/requests/unread');
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ code: 'requests_unavailable' });
  expect(unread).not.toHaveBeenCalled();
});
it('answers a missing or foreign chat session with 404', async () => {
  create.mockResolvedValue(null);
  const res = await post({ entryPoint: 'chat', sessionId: crypto.randomUUID() });
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: 'Request not found' });
});

it.each([['GET',''], ['POST',''], ['GET','/:id'], ['POST','/:id/read'], ['POST','/:id/replies'], ['POST','/:id/attachments'], ['GET','/:id/attachments/file']])(
  'requires the person credential before validation for %s /requests%s', async (method, suffix) => {
    auth(null);
    const res = await app.request('/helper/requests' + suffix!.replace(':id', 'invalid'), { method });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({code:'requests_unavailable'});
  });

it('shares the twenty-create hourly device budget across owners', async () => {
  for (let n = 0; n < 21; n++) {
    auth({ ...principal, principalKey: 'win:owner-' + n });
    expect((await post()).status).toBe(n < 20 ? 201 : 429);
  }
});

it('meters thirty replies per owner and device over ten minutes', async () => {
  reply.mockResolvedValue({ status: 201, body: { comment: { id: request.id } } });
  const send = () => app.request('/helper/requests/' + request.id + '/replies', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'Help', clientNonce: crypto.randomUUID() }),
  });
  for (let n = 0; n < 30; n++) expect((await send()).status).toBe(201);
  const limited = await send();
  expect(limited.status).toBe(429);
  expect(limited.headers.get('Retry-After')).toBe('600');
  expect(await limited.json()).toEqual({ error: 'Too many requests' });
  auth({ ...principal, principalKey: 'win:other' });
  expect((await send()).status).toBe(201);
});

it('refuses NUL in create text with a validation response', async () => {
  expect((await post({ text: 'A\0B' })).status).toBe(400);
});

it('refuses NUL in a reply body with a validation response', async () => {
  reply.mockResolvedValue({ status: 201, body: { comment: { id: request.id } } });
  const res = await app.request('/helper/requests/' + request.id + '/replies', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'A\0B', clientNonce: crypto.randomUUID() }),
  });
  expect(res.status).toBe(400);
});

it.each(['-1', '1e3', '1'.repeat(20), '9223372036854775808'])(
  'requires throughSeq within the nonnegative bigint range (%s)', async throughSeq => {
    const res = await app.request('/helper/requests/' + request.id + '/read', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ throughSeq }),
    });
    expect(res.status).toBe(400);
  },
);

it('shares 120 views per minute across the owner’s list, threads and unread summaries', async () => {
  thread.mockResolvedValue({ request });
  const paths = ['/helper/requests', '/helper/requests/' + request.id, '/helper/requests/unread'];
  for (let i = 0; i < 120; i++) {
    const path = paths[i % paths.length]!;
    expect((await app.request(path)).status).toBe(200);
  }
  for (const path of paths) {
    const response = await app.request(path);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests' });
  }
  auth({ ...principal, principalKey: 'win:other' });
  expect((await app.request('/helper/requests/unread')).status).toBe(200);
});

it('meters 60 read acknowledgments per owner per minute', async () => {
  read.mockResolvedValue({ readSeq: '1' });
  const mark = () => app.request('/helper/requests/' + request.id + '/read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ throughSeq: '1' }),
  });
  for (let i = 0; i < 60; i++) expect((await mark()).status).toBe(200);
  const response = await mark();
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: 'Too many requests' });
  auth({ ...principal, principalKey: 'win:other' });
  expect((await mark()).status).toBe(200);
});

it('returns the current request to a reader of a folded request', async () => {
  const moved = { code: 'request_moved', request };
  read.mockResolvedValue(moved);
  const response = await app.request('/helper/requests/' + crypto.randomUUID() + '/read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ throughSeq: '1' }),
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual(moved);
});

it.each([undefined, '12'])('caps the streamed screenshot body with Content-Length %s', async declared => {
  const headers = new Headers({ 'Content-Type': 'image/png' });
  if (declared) headers.set('Content-Length', declared);
  const chunk = new Uint8Array(1024 * 1024);
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk);
      if (++chunks === 15) controller.close();
    },
  });
  const response = await app.request('/helper/requests/' + request.id + '/attachments', {
    method: 'POST', headers, body, duplex: 'half',
  } as RequestInit);
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ code: 'too_large', error: 'Attachment too large (max 10 MiB)' });
  expect(chunks).toBeLessThan(15);
});

it('budgets upload attempts per device and owner before consuming the body', async () => {
  const send = () => app.request('/helper/requests/' + request.id + '/attachments', {
    method: 'POST', headers: { 'Content-Length': String(11 * 1024 * 1024) }, body: 'x',
  });
  for (let i = 0; i < 30; i++) expect((await send()).status).toBe(413);
  const limited = await send();
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ code: 'rate_limited', error: 'Too many requests' });
  expect(limited.headers.get('Retry-After')).toBe('60');
  auth({ ...principal, principalKey: 'win:another' });
  expect((await send()).status).toBe(413);
});

it('returns the owned head and public messages for a folded thread GET', async () => {
  const family = { request: { ...request, activitySeq: '5' }, messages: [{ body: 'Public reply' }], live: { name: 'Pat' } };
  thread.mockResolvedValue(family);
  const res = await app.request('/helper/requests/' + crypto.randomUUID());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(family);
});
