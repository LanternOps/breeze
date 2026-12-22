import { inspect } from 'node:util';
import { DbPoolAcquireTimeoutError } from '../../db/prologueDeadline';
import { Hono, type Context, type Next } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '../../services/permissions';
import { assistStartRoutes } from './assistStart';

const m = vi.hoisted(() => ({
  auth: vi.fn(), permissions: vi.fn(), device: vi.fn(), budget: vi.fn(), settings: vi.fn(),
  binding: vi.fn(), mode: vi.fn(), rollout: vi.fn(), list: vi.fn(), start: vi.fn(), audit: vi.fn(),
}));
vi.mock('../../routes/auth/schemas', async load => ({
  ...await load<typeof import('../../routes/auth/schemas')>(), ENABLE_2FA: true,
}));
vi.mock('../../middleware/auth', async load => ({
  ...await load<typeof import('../../middleware/auth')>(),
  authMiddleware: async (c: Context, next: Next) => { c.set('auth', m.auth()); await next(); },
}));
vi.mock('../../services/permissions', async load => ({
  ...await load<typeof import('../../services/permissions')>(), getUserPermissions: m.permissions,
}));
vi.mock('../../db', async load => ({
  ...await load<typeof import('../../db')>(), withDbTransaction: (work: () => Promise<unknown>) => work(),
}));
vi.mock('./helpers', () => ({ getDeviceWithOrgCheck: m.device }));
vi.mock('../../middleware/rateLimitBudget', () => ({ spendFromBucket: m.budget }));
vi.mock('../../services/helperSettings', () => ({ buildHelperConfigUpdate: m.settings }));
vi.mock('../../services/assistRequests/access', () => ({ readAssistDeviceBinding: m.binding }));
vi.mock('../../services/serviceManagement', () => ({ getServiceManagementMode: m.mode }));
vi.mock('../../services/assistRollout', () => ({ assistRequestsStage: m.rollout }));
vi.mock('../../services/assistRequests/recipients', () => ({ listAssistRecipients: m.list }));
vi.mock('../../services/assistRequests/start', () => ({ startTechnicianAssistRequest: m.start }));
vi.mock('../../services/auditEvents', () => ({ writeAuditEventAsync: m.audit }));

const app = new Hono().route('/devices', assistStartRoutes);
const auth = { scope: 'organization', orgId: 'org', user: { id: 'tech' }, token: { mfa: true },
  principal: { kind: 'user_session' } };
const device = { id: 'd839cb18-e287-45e8-b93e-bcde4bfe4313', siteId: 'site', orgId: 'org',
  assistIdentityEnforcedAt: new Date(), assistPrincipalProtocolVersion: 1, agentVersion: '0.132.0',
  status: 'online', agentTokenSuspendedAt: null };
const input = { recipientRef: 'opaque', subject: 'Private subject', message: 'Private text',
  clientNonce: '9da20723-60bc-4b02-a6e2-c2c7aaaa23d3' };
const recipient = { ref: 'opaque', displayName: 'Sam', signedInNow: true, openRequests: [] };
const get = () => app.request('/devices/' + device.id + '/assist-recipients');
const post = (body: unknown = input) => app.request('/devices/' + device.id + '/assist-requests', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const grants = [PERMISSIONS.ENDPOINT_MESSAGES_SEND, PERMISSIONS.TICKETS_WRITE];
beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockReturnValue(auth);
  m.permissions.mockResolvedValue({ permissions: grants, allowedSiteIds: ['site'] });
  m.budget.mockResolvedValue(true);
  m.device.mockResolvedValue(device);
  m.binding.mockResolvedValue({ partnerId: 'partner' });
  m.mode.mockResolvedValue('native');
  m.rollout.mockReturnValue(true);
  m.settings.mockResolvedValue({ enabled: true, showRequestSupport: true, endpointMessaging: { enabled: true } });
  m.list.mockResolvedValue([{ ...recipient, principalKey: 'private', sid: 'private' }]);
});

it.each(['ai_agent', 'api_key'])('refuses recipient discovery for %s before looking up the device', async kind => {
  m.auth.mockReturnValue({ ...auth, principal: { kind } });
  const response = await get();
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: 'human_session_required' });
  expect(m.device).not.toHaveBeenCalled();
});

it('passes the permission site allowlist and session device scope to recipient discovery', async () => {
  m.auth.mockReturnValue({ ...auth, allowedDeviceIds: [device.id] });
  expect((await get()).status).toBe(200);
  expect(m.list).toHaveBeenCalledWith(device, { allowedSiteIds: ['site'], allowedDeviceIds: [device.id] });
});

it('only projects public fields and never spends the send budget on discovery', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ available: true, recipients: [recipient] });
  expect(m.budget).not.toHaveBeenCalled();
  expect(m.mode).toHaveBeenCalledWith('partner');
});

it.each(['org', 'site'])('hides a device outside the caller’s %s on both routes', async reason => {
  if (reason === 'org') m.device.mockResolvedValue(null);
  else m.permissions.mockResolvedValue({ permissions: grants, allowedSiteIds: [] });
  expect((await get()).status).toBe(404);
  expect((await post()).status).toBe(404);
  expect(m.list).not.toHaveBeenCalled();
  expect(m.start).not.toHaveBeenCalled();
});

it.each(grants)('needs a second grant alongside $resource', async grant => {
  m.permissions.mockResolvedValue({ permissions: [grant] });
  m.rollout.mockReturnValue(false);
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ available: false, reason: 'no_permission', recipients: [] });
  expect((await post()).status).toBe(403);
  expect(m.settings).not.toHaveBeenCalled();
});

it.each([['api_key', true], ['agent', true], ['user_session', false]] as const)(
  'rejects a %s with mfa=%s', async (kind, mfa) => {
    m.auth.mockReturnValue({ ...auth, principal: { kind }, token: { mfa } });
    expect((await post()).status).toBe(403);
    expect(m.device).not.toHaveBeenCalled();
  });

it('rejects unauthenticated requests and invalid messages', async () => {
  m.auth.mockReturnValueOnce(undefined).mockReturnValueOnce(undefined);
  expect((await get()).status).toBe(401);
  expect((await post()).status).toBe(401);
  expect((await post({ ...input, message: ' ' })).status).toBe(400);
  expect(m.start).not.toHaveBeenCalled();
});

it.each([
  ['requests_off', () => m.settings.mockResolvedValue({ showRequestSupport: false })],
  ['requests_off', () => m.mode.mockResolvedValue('off')],
  ['requests_off', () => m.rollout.mockReturnValue(false)],
  ['messaging_off', () => {
    m.settings.mockResolvedValue({ enabled: true, showRequestSupport: true });
    m.device.mockResolvedValue({ ...device, agentVersion: null });
  }],
  ['agent_unsupported', () => m.device.mockResolvedValue({ ...device, agentVersion: '0.131.9' })],
  ['agent_unsupported', () => m.device.mockResolvedValue({ ...device, assistPrincipalProtocolVersion: 0 })],
] as const)('checks %s before recipients on both routes', async (reason, setup) => {
  setup();
  m.list.mockResolvedValue([]);
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ available: false, reason, recipients: [] });
  const denied = await post();
  expect(denied.status).toBe(409);
  expect(await denied.json()).toEqual({ error: reason });
  expect(m.list).not.toHaveBeenCalled();
  expect(m.start).not.toHaveBeenCalled();
});

it.each([
  ['quarantined', { status: 'quarantined' }],
  ['decommissioned', { status: 'decommissioned' }],
  ['token-suspended', { agentTokenSuspendedAt: new Date() }],
] as const)('answers device_unreachable, not no_recipient, for a %s device', async (_, change) => {
  m.device.mockResolvedValue({ ...device, ...change });
  m.list.mockResolvedValue([]);
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ available: false, reason: 'device_unreachable', recipients: [] });
  expect(m.list).not.toHaveBeenCalled();
});

it('keeps an offline device available: the request waits for it', async () => {
  m.device.mockResolvedValue({ ...device, status: 'offline' });
  expect(await (await get()).json()).toEqual({ available: true, recipients: [recipient] });
});

it('reports an old agent before an unreachable device', async () => {
  m.device.mockResolvedValue({ ...device, status: 'quarantined', agentVersion: '0.131.9' });
  expect(await (await get()).json()).toEqual({ available: false, reason: 'agent_unsupported', recipients: [] });
});

it('leaves the unreachable check on POST to the start transaction so a retry still reaches nonce replay', async () => {
  m.device.mockResolvedValue({ ...device, status: 'quarantined' });
  m.start.mockResolvedValue({ created: false, ticketId: 'ticket', ticketNumber: 'T-1', requestId: 'r', commentId: 'c' });
  expect((await post()).status).toBe(200);
  expect(m.start).toHaveBeenCalledOnce();
});

it('reports no_recipient only on discovery so a retry still reaches nonce replay', async () => {
  m.list.mockResolvedValue([]);
  const res = await get();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ available: false, reason: 'no_recipient', recipients: [] });
});

it('spends a per-user budget before permission and device lookups', async () => {
  m.budget.mockResolvedValue(false);
  const res = await post();
  expect(res.status).toBe(429);
  expect(await res.json()).toEqual({ error: 'rate_limited' });
  expect(m.budget).toHaveBeenCalledWith(expect.anything(), 'assist-start:tech', 10, 60);
  expect(m.permissions).not.toHaveBeenCalled();
  expect(m.device).not.toHaveBeenCalled();
});

it.each(['recipient_changed', 'nonce_conflict', 'device_unreachable'])('maps %s to conflict', async code => {
  m.start.mockResolvedValue({ code });
  const res = await post();
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: code });
  expect(m.audit).not.toHaveBeenCalled();
});

it.each([true, false])('returns created=%s and audits only new starts with ids', async created => {
  const result = { created, ticketId: 'ticket', ticketNumber: 'T-1', requestId: 'request', commentId: 'comment' };
  m.start.mockResolvedValue(result);
  const res = await post();
  expect(res.status).toBe(created ? 201 : 200);
  expect(await res.json()).toEqual(result);
  expect(m.start).toHaveBeenCalledWith(auth, device, input);
  expect(m.list).not.toHaveBeenCalled();
  expect(m.audit).toHaveBeenCalledTimes(created ? 1 : 0);
  if (created) expect(m.audit.mock.calls[0]![1]).toEqual({
    actorType: 'user', actorId: 'tech', action: 'assist_request.start', resourceType: 'ticket',
    resourceId: 'ticket', orgId: 'org', details: { deviceId: device.id, requestId: 'request', commentId: 'comment' },
  });
});

it('passes the original database timeouts to onError on both routes', async () => {
  const pool = new DbPoolAcquireTimeoutError({ contextLabel: 'request', elapsedMs: 10, timeoutMs: 10 });
  const timeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
  const errors: Error[] = [];
  const isolated = new Hono().route('/devices', assistStartRoutes);
  isolated.onError((error, c) => {
    errors.push(error);
    return c.json({ error: 'busy' }, 503);
  });
  m.list.mockRejectedValue(pool);
  m.start.mockRejectedValue(timeout);
  const path = '/devices/' + device.id;
  await isolated.request(path + '/assist-recipients');
  await isolated.request(path + '/assist-requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  expect(errors[0]).toBe(pool);
  expect(errors[1]).toBe(timeout);
});

it('keeps private query parameters out of the global error handler', async () => {
  const parameters = [input.message, input.subject, 'win:S-1-5-21-123'];
  const sensitive = new Error('params: ' + parameters.join(', '), {
    cause: { code: '23505', constraint_name: 'nonce_uq', parameters, detail: input.message },
  });
  const errors: Error[] = [];
  const isolated = new Hono().route('/devices', assistStartRoutes);
  isolated.onError((error, c) => {
    errors.push(error);
    return c.json({ error: 'internal' }, 500);
  });
  m.list.mockRejectedValue(sensitive);
  m.start.mockRejectedValue(sensitive);
  const path = '/devices/' + device.id;
  expect((await isolated.request(path + '/assist-recipients')).status).toBe(500);
  expect((await isolated.request(path + '/assist-requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  })).status).toBe(500);
  expect(errors).toHaveLength(2);
  for (const error of errors) {
    expect(error.message).not.toContain(input.message);
    expect(error.message).not.toContain(input.subject);
    expect(error.message).not.toContain('win:');
    expect(error.cause).toEqual({ name: 'Error', code: '23505', constraint_name: 'nonce_uq' });
    for (const secret of [input.message, input.subject, 'win:']) {
      expect(inspect(error)).not.toContain(secret);
      expect(inspect(error.cause)).not.toContain(secret);
    }
  }
});

it('returns requests_off if Service Management switches off during creation', async () => {
  const { TicketServiceError } = await import('../../services/ticketService');
  m.start.mockRejectedValue(new TicketServiceError('off', 409, 'service_management_off'));
  const res = await post();
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: 'requests_off' });
});

it('keeps a ticket rule refusal status instead of answering 500', async () => {
  const { TicketServiceError } = await import('../../services/ticketService');
  m.start.mockRejectedValue(new TicketServiceError('Assignee cannot access this organization', 403));
  const res = await post();
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: 'Assignee cannot access this organization' });
});

it('keeps bound query parameters out of the global error handler', async () => {
  const errors: Error[] = [];
  const isolated = new Hono().route('/devices', assistStartRoutes);
  isolated.onError((error, c) => {
    errors.push(error);
    return c.json({ error: 'failed' }, 500);
  });
  m.start.mockRejectedValue(new Error('Failed query: INSERT INTO tickets ...\nparams: ' + input.subject + ', ' + input.message));
  const res = await isolated.request('/devices/' + device.id + '/assist-requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  expect(res.status).toBe(500);
  expect(errors.map(error => error.message).join()).not.toContain(input.message);
  expect(errors.map(error => error.message).join()).not.toContain(input.subject);
});
