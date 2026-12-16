import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { __resetInMemoryCountersForTests } from '../../middleware/rateLimitBudget';
import type { UserPermissions } from '../../services/permissions';
import { ticketsRoutes } from './index';

const { lookup, limit, where, grants, join, leave, budget } = vi.hoisted(() => ({
  lookup: vi.fn<typeof import('./tickets').getScopedTicketOr404>(),
  limit: vi.fn<(_limit: number) => Promise<{ id: string }[]>>(),
  where: vi.fn<(_condition: SQL) => unknown>(),
  grants: vi.fn<typeof import('../../services/permissions').getUserPermissions>(),
  join: vi.fn<typeof import('../../services/assistRequests/presence').setAssistPresence>(),
  leave: vi.fn<typeof import('../../services/assistRequests/presence').clearAssistPresence>(),
  budget: { unavailable: false },
}));

vi.mock('./tickets', async original => ({
  ...await original<typeof import('./tickets')>(), getScopedTicketOr404: lookup,
}));
vi.mock('../../services/permissions', async original => ({
  ...await original<typeof import('../../services/permissions')>(), getUserPermissions: grants,
}));
vi.mock('../../db', async original => ({
  ...await original<typeof import('../../db')>(),
  db: { select: () => ({ from: () => ({ where }) }) },
}));
vi.mock('../../middleware/auth', async original => ({
  ...await original<typeof import('../../middleware/auth')>(),
  withAuthDbAccessContext: vi.fn(<T>(_auth: AuthContext, fn: () => Promise<T>) => fn()),
}));
vi.mock('../../services/assistRequests/presence', () => ({
  setAssistPresence: join, clearAssistPresence: leave,
}));
vi.mock('../../services/redis', async original => ({
  ...await original<typeof import('../../services/redis')>(), getRedis: () => null,
}));
vi.mock('../../middleware/rateLimitBudget', async original => {
  const actual = await original<typeof import('../../middleware/rateLimitBudget')>();
  // Exercise the real per-key counters and Retry-After headers with the unit store.
  const spendFromBucket: typeof actual.spendFromBucket = (c, key, max, seconds, options) =>
    actual.spendFromBucket(c, key, max, seconds, budget.unavailable ? options : { refundOnReject: options?.refundOnReject });
  return { ...actual, spendFromBucket };
});

const ticketId = '01000000-0000-4000-8000-0000000000aa';
const orgId = crypto.randomUUID();
const userId = crypto.randomUUID();
const auth: AuthContext = {
  principal: { kind: 'user_session' }, user: { id: userId, name: 'Pat', email: 'pat@example.com', isPlatformAdmin: false },
  token: null, scope: 'organization', orgId, partnerId: null, accessibleOrgIds: [orgId],
  orgCondition: () => sql`true`, canAccessOrg: org => org === orgId,
};
const permissions: UserPermissions = {
  scope: 'organization', orgId, partnerId: null, roleId: crypto.randomUUID(),
  permissions: [{ resource: 'tickets', action: 'write' }],
};
const app = new Hono();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/api/v1/tickets', ticketsRoutes);
const send = (method: 'PUT' | 'DELETE', id = ticketId, query = '') => app.request(`/api/v1/tickets/${id}/assist-presence${query}`, { method });

function visibleTicket(id = ticketId, status: 'open' | 'closed' = 'open') {
  return { id, orgId, status } as NonNullable<Awaited<ReturnType<typeof lookup>>>;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetInMemoryCountersForTests();
  budget.unavailable = false;
  auth.principal = { kind: 'user_session' };
  auth.user.id = userId;
  auth.user.name = 'Pat';
  auth.orgId = orgId;
  grants.mockResolvedValue(permissions);
  lookup.mockResolvedValue(visibleTicket());
  where.mockReturnValue({ limit });
  limit.mockResolvedValue([{ id: crypto.randomUUID() }]);
  join.mockImplementation(async (_ticketId, _userId, name, _mode) => ({ claimId: null, live: { name }, previous: null, expiresInMs: 45000 }));
  leave.mockResolvedValue(undefined);
});

describe('ticket Assist presence', () => {
  it('presence can be set only on a ticket with a request row', async () => {
    const response = await send('PUT');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ claimId: null, live: { name: 'Pat' }, previous: null, expiresInMs: 45000 });
    expect(join).toHaveBeenCalledWith(ticketId, userId, 'Pat', { mode: 'join', takeover: false, switchTicket: false, client: null });
    expect(lookup).toHaveBeenCalledWith(auth, ticketId);
    const query = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(query.params).toEqual([ticketId, orgId]);
    expect(query.sql).toContain('"assist_requests"."folded_into_request_id" is null');

    limit.mockResolvedValue([]);
    const missing = await send('PUT');
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ code: 'not_assist_ticket' });
    expect(join).toHaveBeenCalledTimes(1);
  });

  it('returns ticket_closed on a closed Assist ticket', async () => {
    lookup.mockResolvedValue(visibleTicket(ticketId, 'closed'));
    const res = await send('PUT');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'ticket_closed' });
    expect(join).not.toHaveBeenCalled();
  });

  it.each(['PUT', 'DELETE'] as const)('requires a visible ticket for %s', async method => {
    lookup.mockResolvedValue(null);
    const res = await send(method);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'not_found' });
    expect(join).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
  });

  it('a technician without write access cannot join', async () => {
    grants.mockResolvedValue({ ...permissions, permissions: [{ resource: 'tickets', action: 'read' }] });
    expect((await send('PUT')).status).toBe(403);
    expect((await send('DELETE')).status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['PUT', 'DELETE'] as const)('requires the caller’s organization context for %s', async method => {
    auth.orgId = null;
    expect((await send(method)).status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('requires an interactive console session to publish a technician’s presence', async () => {
    auth.principal = { kind: 'api_key' };
    expect((await send('PUT')).status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('sets presence to the newest technician’s public reply name', async () => {
    expect((await send('PUT')).status).toBe(200);
    auth.user.id = crypto.randomUUID();
    auth.user.name = 'Sam\u202E\u0007';
    const takeover = { claimId: null, live: { name: 'Sam' }, previous: { name: 'Pat' }, expiresInMs: 45000 };
    join.mockResolvedValueOnce(takeover);
    const res = await send('PUT');
    expect(await res.json()).toEqual(takeover);
    expect(join).toHaveBeenLastCalledWith(ticketId, auth.user.id, 'Sam', { mode: 'join', takeover: false, switchTicket: false, client: null });
  });

  it('renews the caller or returns the technician who took over', async () => {
    const renewed = await send('PUT', ticketId, '?renew=1');
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toEqual({ claimId: null, live: { name: 'Pat' }, previous: null, expiresInMs: 45000 });
    expect(join).toHaveBeenCalledWith(ticketId, userId, 'Pat', { mode: 'renew', claimId: null });
    const taken = { code: 'presence_taken' as const, live: { name: 'Sam' } };
    join.mockResolvedValueOnce(taken);
    const conflict = await send('PUT', ticketId, '?renew=1');
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual(taken);
  });

  it.each(['Microsoft Support', 'P\u0430t', '\u202e'])('joins with an empty public name for a refused or empty display name (%#)', async raw => {
    auth.user.name = raw;
    const res = await send('PUT');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ claimId: null, live: { name: '' }, previous: null, expiresInMs: 45000 });
    expect(join).toHaveBeenCalledWith(ticketId, userId, '', { mode: 'join', takeover: false, switchTicket: false, client: null });
  });

  it.each(['?renew=2', '?renew=', '?renew=true', '?renew=1&renew=2'])('validates the literal renew query for %s', async query => {
    expect((await send('PUT', ticketId, query)).status).toBe(400);
    expect(join).not.toHaveBeenCalled();
  });

  const claimId = crypto.randomUUID();

  it.each([
    'client=desktop', 'client=web&client=mobile', 'client=web&takeover=0', 'client=mobile&switch=true',
    'renew=1&claim=invalid', `renew=1&claim=${claimId}&claim=${claimId}`,
    `renew=1&claim=${claimId}&client=web&takeover=1`, `renew=1&claim=${claimId}&client=web&switch=1`,
    `claim=${claimId}`, 'takeover=1', 'switch=1', 'renew=1&client=mobile',
  ])('rejects invalid presence query %s', async query => {
    const res = await send('PUT', ticketId, '?' + query);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.any(String), details: expect.any(Object) });
    expect(join).not.toHaveBeenCalled();
  });

  it.each([
    ['client=web', { mode: 'join', client: 'web', takeover: false, switchTicket: false }],
    ['client=mobile&takeover=1', { mode: 'join', client: 'mobile', takeover: true, switchTicket: false }],
    ['client=web&switch=1', { mode: 'join', client: 'web', takeover: false, switchTicket: true }],
    ['client=mobile&switch=1&takeover=1', { mode: 'join', client: 'mobile', takeover: true, switchTicket: true }],
    [`renew=1&claim=${claimId}`, { mode: 'renew', claimId }],
    [`renew=1&claim=${claimId}&client=web`, { mode: 'renew', claimId }],
  ] as const)('maps %s and returns the service claim', async (query, op) => {
    const result = { claimId, live: { name: 'Pat' }, previous: null, expiresInMs: 45000 };
    join.mockResolvedValueOnce(result);
    const res = await send('PUT', ticketId, '?' + query);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
    expect(join).toHaveBeenCalledWith(ticketId, userId, 'Pat', op);
  });

  it.each(['presence_held', 'presence_taken', 'presence_moved'] as const)('returns 409 for %s', async code => {
    const refusal = { code, live: { name: 'Sam' } };
    join.mockResolvedValueOnce(refusal);
    const res = await send('PUT', ticketId, code === 'presence_held' ? '?client=web' : `?renew=1&claim=${claimId}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(refusal);
  });

  it.each([true, false])('scopes the other ticket after Redis (visible=%s)', async visible => {
    const otherId = crypto.randomUUID();
    const other = { ...visibleTicket(otherId), ticketNumber: 'T-42' };
    lookup.mockResolvedValueOnce(visibleTicket()).mockResolvedValueOnce(visible ? other : null);
    join.mockResolvedValueOnce({ code: 'live_elsewhere', ticketId: otherId });
    const res = await send('PUT', ticketId, '?client=web');
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ code: 'live_elsewhere', ticket: visible ? { id: otherId, number: 'T-42' } : null });
    if (!visible) expect(JSON.stringify(body)).not.toContain(otherId);
    expect(lookup).toHaveBeenNthCalledWith(2, auth, otherId);
    expect(withAuthDbAccessContext).toHaveBeenNthCalledWith(2, auth, expect.any(Function));
    const secondContext = vi.mocked(withAuthDbAccessContext).mock.invocationCallOrder[1]!;
    expect(secondContext).toBeGreaterThan(join.mock.invocationCallOrder[0]!);
    expect(secondContext).toBeLessThan(lookup.mock.invocationCallOrder[1]!);
  });

  it.each(['invalid', `${claimId}&claim=${claimId}`])('rejects an invalid DELETE claim %s', async claim => {
    expect((await send('DELETE', ticketId, '?claim=' + claim)).status).toBe(400);
    expect(leave).not.toHaveBeenCalled();
  });

  it('leaves with the supplied claim', async () => {
    expect((await send('DELETE', ticketId, '?claim=' + claimId)).status).toBe(204);
    expect(leave).toHaveBeenCalledWith(ticketId, userId, claimId);
  });

  it('leaves a writable ticket idempotently, including closed and ordinary tickets', async () => {
    lookup.mockResolvedValue(visibleTicket(ticketId, 'closed'));
    limit.mockResolvedValue([]);
    for (let i = 0; i < 2; i++) {
      const res = await send('DELETE');
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
    }
    expect(leave).toHaveBeenCalledWith(ticketId, userId, null);
    expect(join).not.toHaveBeenCalled();
  });

  it.each(['meter', 'presence'] as const)('returns a 30-second retry when the %s store is unavailable', async store => {
    budget.unavailable = store === 'meter';
    join.mockResolvedValue(null);
    const res = await send('PUT');
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect(await res.json()).toEqual({ code: 'presence_unavailable' });
    expect((await send('DELETE')).status).toBe(204);
  });

  it('shares twelve joins and renewals per minute for each user and ticket', async () => {
    for (let i = 0; i < 12; i++) expect((await send('PUT', ticketId, i % 2 ? '?renew=1' : '')).status).toBe(200);
    const limited = await send('PUT', ticketId.toUpperCase());
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    const otherTicket = crypto.randomUUID();
    lookup.mockResolvedValue(visibleTicket(otherTicket));
    expect((await send('PUT', otherTicket)).status).toBe(200);
    auth.user.id = crypto.randomUUID();
    lookup.mockResolvedValue(visibleTicket());
    expect((await send('PUT')).status).toBe(200);
    expect((await send('DELETE')).status).toBe(204);
  });
});
