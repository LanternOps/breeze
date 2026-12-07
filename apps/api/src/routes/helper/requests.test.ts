import { Hono, type MiddlewareHandler } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { helperRoutes } from './index';
import { __resetInMemoryCountersForTests } from '../../middleware/rateLimitBudget';

const { authenticate, create, list, reply } = vi.hoisted(() => ({
  authenticate: vi.fn<MiddlewareHandler>(), create: vi.fn(), list: vi.fn(), reply: vi.fn(),
}));
vi.mock('../../middleware/helperAuth', async original => ({
  ...await original<typeof import('../../middleware/helperAuth')>(), helperAuth: authenticate,
}));
vi.mock('../../services/assistRequests/create', () => ({ createAssistRequest: create }));
vi.mock('../../services/assistRequests/list', () => ({ listAssistRequests: list }));
vi.mock('../../services/assistRequests/reply', () => ({ replyToAssistRequest: reply }));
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
it('answers a missing or foreign chat session with 404', async () => {
  create.mockResolvedValue(null);
  const res = await post({ entryPoint: 'chat', sessionId: crypto.randomUUID() });
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: 'Request not found' });
});

it.each([['GET',''], ['POST',''], ['GET','/:id'], ['POST','/:id/read'], ['POST','/:id/replies']])(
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
  expect(await limited.json()).toEqual({ error: 'Too many requests' });
  auth({ ...principal, principalKey: 'win:other' });
  expect((await send()).status).toBe(201);
});
