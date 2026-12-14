import './setup';
import { randomUUID } from 'node:crypto';
import type { AssistRequestThread } from '@breeze/shared';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { withDbAccessContext } from '../../db';
import { assistRequests, devices, organizations, organizationUsers, tickets } from '../../db/schema';
import { helperRoutes } from '../../routes/helper';
import { ticketsRoutes } from '../../routes/tickets';
import { createAssistRequest } from '../../services/assistRequests/create';
import { clearAssistPresence, readAssistPresence, readAssistPresenceHolder, setAssistPresence } from '../../services/assistRequests/presence';
import { mintPrincipalToken } from '../../services/helperPrincipalTokens';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, createDevice, createOrganization, createSite, createUser, setupTestEnvironment } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const app = new Hono().route('/api/v1/tickets', ticketsRoutes).route('/api/v1/helper', helperRoutes);
const principal = { principalKind: 'windows_sid' as const, principalKey: 'win:S-1-5-21-101', displayUsername: 'Dana' };

async function openRequest(partnerId: string, orgId: string, siteId: string) {
  const enrolled = await createDevice({ orgId, siteId });
  const [device] = await getTestDb().select({
    id: devices.id, agentId: devices.agentId, orgId: devices.orgId, ownershipEpoch: devices.ownershipEpoch,
  }).from(devices).where(eq(devices.id, enrolled.id));
  if (!device) throw new Error('Expected an enrolled device');
  const inHelper = <T>(read: () => Promise<T>) => withDbAccessContext({
    scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [],
    currentPartnerId: partnerId, userId: null,
  }, read);
  const send = async () => {
    const created = await createAssistRequest(device, principal, {
      entryPoint: 'form', text: 'Printer offline', blocking: false, wantsPerson: true, clientNonce: randomUUID(),
    }, inHelper);
    if (!created) throw new Error('Expected an Assist request');
    const [row] = await getTestDb().select({ id: assistRequests.id, ticketId: assistRequests.ticketId })
      .from(assistRequests).where(eq(assistRequests.id, created.request.id));
    if (!row) throw new Error('Expected a ticket for the request');
    return row;
  };
  return { ...await send(), device, inHelper, send };
}

function presence(token: string, ticketId: string, method: 'PUT' | 'DELETE', query = '') {
  return app.request(`/api/v1/tickets/${ticketId}/assist-presence${query}`, {
    method, headers: { Authorization: `Bearer ${token}` },
  });
}

async function secondTechnicianToken(env: Awaited<ReturnType<typeof setupTestEnvironment>>) {
  const orgId = env.organization.id;
  const partnerId = env.partner.id;
  const second = await createUser({ orgId, partnerId, name: 'Lee' });
  await assignUserToOrganization(second.id, orgId, env.role.id);
  return createAccessToken({
    sub: second.id, email: second.email, roleId: env.role.id, orgId, partnerId, scope: 'organization',
    mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function expectPresenceExpiry(key: string) {
  const ttl = await getTestRedis().pttl(key);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(45000);
}

const legacyJoin = { mode: 'join', takeover: false, switchTicket: false, client: null } as const;
const legacyRenew = { mode: 'renew', claimId: null } as const;

describe('technician presence on an Assist ticket', () => {
  it('serves the ticket writer inside their site and returns the common missing response outside their site or org', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const partnerId = env.partner.id;
    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(eq(organizationUsers.userId, env.user.id));
    const inSite = await openRequest(partnerId, orgId, env.site.id);
    const outOfSite = await openRequest(partnerId, orgId, (await createSite({ orgId })).id);
    const otherOrg = await createOrganization({ partnerId });
    const outOfOrg = await openRequest(partnerId, otherOrg.id, (await createSite({ orgId: otherOrg.id })).id);
    expect((await presence(env.token, inSite.ticketId, 'PUT')).status).toBe(200);
    expect((await presence(env.token, inSite.ticketId, 'DELETE')).status).toBe(204);
    for (const ticketId of [randomUUID(), outOfSite.ticketId, outOfOrg.ticketId]) {
      for (const method of ['PUT', 'DELETE'] as const) {
        const response = await presence(env.token, ticketId, method);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ code: 'not_found' });
      }
    }
  });

  it('names the live technician on the ticket detail, with self only for the holder (#13986)', async () => {
    const env = await setupTestEnvironment({ userOptions: { name: 'Pat' } });
    const secondToken = await secondTechnicianToken(env);
    const { ticketId } = await openRequest(env.partner.id, env.organization.id, env.site.id);
    const detail = async (token: string) => {
      const response = await app.request(`/api/v1/tickets/${ticketId}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return (await response.json() as { data: { assist: { live: unknown } } }).data.assist;
    };
    expect((await detail(env.token)).live).toBeNull();
    expect((await presence(env.token, ticketId, 'PUT')).status).toBe(200);
    expect((await detail(env.token)).live).toEqual({ name: 'Pat', self: true });
    const seenByOther = await detail(secondToken);
    expect(seenByOther.live).toEqual({ name: 'Pat', self: false });
    expect(JSON.stringify(seenByOther)).not.toContain(env.user.id);
    expect((await presence(env.token, ticketId, 'DELETE')).status).toBe(204);
    expect((await detail(secondToken)).live).toBeNull();
  });

  it('requires a live request on an open ticket to join and accepts leave for each writable ticket', async () => {
    const env = await setupTestEnvironment();
    const head = await openRequest(env.partner.id, env.organization.id, env.site.id);
    const folded = await head.send();
    await getTestDb().update(assistRequests).set({ foldedIntoRequestId: head.id }).where(eq(assistRequests.id, folded.id));
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, head.ticketId));
    for (const [ticketId, code] of [[folded.ticketId, 'not_assist_ticket'], [head.ticketId, 'ticket_closed']] as const) {
      const response = await presence(env.token, ticketId, 'PUT');
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code });
      expect((await presence(env.token, ticketId, 'DELETE')).status).toBe(204);
    }
  });

  it('keeps the new holder and expiry when the previous technician sends a heartbeat or leaves', async () => {
    const env = await setupTestEnvironment({ userOptions: { name: 'Pat' } });
    const orgId = env.organization.id;
    const partnerId = env.partner.id;
    const secondToken = await secondTechnicianToken(env);
    const { ticketId } = await openRequest(partnerId, orgId, env.site.id);
    const key = `assist:presence:${ticketId}`;
    const redis = getTestRedis();
    const join = await presence(env.token, ticketId, 'PUT');
    expect(join.status).toBe(200);
    await expectPresenceExpiry(key);
    expect(await join.json()).toEqual({
      claimId: null, live: { name: 'Pat' }, previous: null, expiresInMs: 45000,
    });
    const takeover = await presence(secondToken, ticketId, 'PUT');
    expect(takeover.status).toBe(200);
    await expectPresenceExpiry(key);
    expect(await takeover.json()).toEqual({
      claimId: null, live: { name: 'Lee' }, previous: { name: 'Pat' }, expiresInMs: 45000,
    });
    await redis.pexpire(key, 15000);
    const valueBefore = await redis.get(key);
    const ttlBefore = await redis.pttl(key);
    const lateHeartbeat = await presence(env.token, ticketId, 'PUT', '?renew=1');
    expect(lateHeartbeat.status).toBe(409);
    expect(await lateHeartbeat.json()).toEqual({
      code: 'presence_taken', live: { name: 'Lee' },
    });
    const ttlAfter = await redis.pttl(key);
    expect(ttlAfter).toBeGreaterThan(0);
    expect(ttlAfter).toBeLessThanOrEqual(ttlBefore);
    expect(await redis.get(key)).toBe(valueBefore);
    expect((await presence(env.token, ticketId, 'DELETE')).status).toBe(204);
    expect(await readAssistPresence(ticketId)).toEqual({ name: 'Lee' });
    const renewal = await presence(secondToken, ticketId, 'PUT', '?renew=1');
    expect(renewal.status).toBe(200);
    expect(await renewal.json()).toEqual({ claimId: null, live: { name: 'Lee' }, previous: null, expiresInMs: 45000 });
    expect(await redis.pttl(key)).toBeGreaterThan(ttlBefore);
    expect(await redis.get(key)).toBe(valueBefore);
    expect((await presence(secondToken, ticketId, 'DELETE')).status).toBe(204);
    expect(await readAssistPresence(ticketId)).toBeNull();
  });

  it('a renewal on an empty ticket sets an expiring presence for an unnamed technician', async () => {
    const env = await setupTestEnvironment({ userOptions: { name: 'Microsoft Support' } });
    const { ticketId } = await openRequest(env.partner.id, env.organization.id, env.site.id);
    const key = `assist:presence:${ticketId}`;
    const other = randomUUID();
    const redis = getTestRedis();
    expect(await redis.exists(key)).toBe(0);
    const renewal = await presence(env.token, ticketId, 'PUT', '?renew=1');
    expect(renewal.status).toBe(200);
    await expectPresenceExpiry(key);
    expect(await renewal.json()).toEqual({
      claimId: null, live: { name: '' }, previous: null, expiresInMs: 45000,
    });
    expect(JSON.parse((await redis.get(key))!)).toEqual({ userId: env.user.id, name: '' });
    expect(await readAssistPresence(ticketId)).toEqual({ name: '' });
    expect(await setAssistPresence(ticketId, other, 'Pat', legacyRenew)).toEqual({
      code: 'presence_taken', live: { name: '' },
    });
    expect(await setAssistPresence(ticketId, other, 'Pat', legacyJoin)).toEqual({
      claimId: null, live: { name: 'Pat' }, previous: { name: '' }, expiresInMs: 45000,
    });
    await expectPresenceExpiry(key);
  });

  it('claims malformed Redis entries on both join and renewal', async () => {
    const ticketId = randomUUID();
    const userId = randomUUID();
    const key = `assist:presence:${ticketId}`;
    const redis = getTestRedis();
    const expected = { claimId: null, live: { name: 'Pat' }, previous: null, expiresInMs: 45000 };
    for (const mode of [legacyJoin, legacyRenew]) {
      for (const raw of ['{', 'null', '{}', JSON.stringify({ userId: 'other', name: 'Lee\u202e' })]) {
        await redis.set(key, raw);
        expect(await setAssistPresence(ticketId, userId, 'Pat', mode)).toEqual(expected);
        await expectPresenceExpiry(key);
      }
      await redis.del(key);
      await redis.lpush(key, 'malformed');
      expect(await setAssistPresence(ticketId, userId, 'Pat', mode)).toEqual(expected);
      await expectPresenceExpiry(key);
      expect(await readAssistPresence(ticketId)).toEqual(expected.live);
    }
  });

  it('uses the public reply name and preserves the ticket, conversation, activity and unread revision across join and leave', async ({ onTestFinished }) => {
    const name = 'Sa\u202em\u0007 ' + '🍀'.repeat(130);
    const env = await setupTestEnvironment({ userOptions: { name } });
    const f = await openRequest(env.partner.id, env.organization.id, env.site.id);
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await getTestDb().update(organizations).set({ settings: { helper: { enabled: true } } })
      .where(eq(organizations.id, env.organization.id));
    const { token } = await f.inHelper(() => mintPrincipalToken({
      ...f.device, ...principal, deviceId: f.device.id, winSessionId: null,
    }));
    const reply = await app.request(`/api/v1/tickets/${f.ticketId}/comments`, {
      method: 'POST', headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Checking the printer', isPublic: true }),
    });
    expect(reply.status).toBe(201);

    const helperGet = async (path: string) => {
      const response = await app.request(`/api/v1/helper/requests/${path}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
    const thread = async () => (await helperGet(f.id)) as AssistRequestThread;
    const snapshot = () => getTestDb().execute(sql`
      SELECT to_jsonb(t) AS ticket, to_jsonb(r) AS request,
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM ticket_comments c WHERE c.ticket_id=t.id) AS comments,
        (SELECT array_agg(o.id ORDER BY o.id) FROM ticket_outbox o WHERE o.ticket_id=t.id) AS events
      FROM tickets t JOIN assist_requests r ON r.ticket_id=t.id WHERE t.id=${f.ticketId}`);
    const beforeRows = await snapshot();
    const beforeUnread = await helperGet('unread');
    const before = await thread();
    const publicName = before.messages.find(message => message.from === 'staff')?.authorName;
    expect(publicName).toBe('Sam ' + '🍀'.repeat(116));
    expect(before.live).toBeNull();

    const joined = await presence(env.token, f.ticketId, 'PUT');
    expect(joined.status).toBe(200);
    expect(await joined.json()).toEqual({ claimId: null, live: { name: publicName }, previous: null, expiresInMs: 45000 });
    expect(await thread()).toEqual({ ...before, live: { name: publicName } });
    expect(await snapshot()).toEqual(beforeRows);
    expect(await helperGet('unread')).toEqual(beforeUnread);

    expect((await presence(env.token, f.ticketId, 'DELETE')).status).toBe(204);
    expect(await thread()).toEqual(before);
    expect(await snapshot()).toEqual(beforeRows);
    expect(await helperGet('unread')).toEqual(beforeUnread);
  });
});

describe('live claims', () => {
  const web = { mode: 'join', client: 'web', takeover: false, switchTicket: false } as const;

  async function joinWeb(ticketId: string, userId: string) {
    const joined = await setAssistPresence(ticketId, userId, 'Sam', web);
    expect(joined).toEqual({
      claimId: expect.any(String), live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    if (!joined || !('claimId' in joined) || !joined.claimId) throw new Error('Expected a web claim');
    return joined.claimId;
  }

  it('extends both expiries only for the current claim', async () => {
    const ticketId = randomUUID();
    const userId = randomUUID();
    const claimId = await joinWeb(ticketId, userId);
    const redis = getTestRedis();
    const ticketKey = `assist:presence:${ticketId}`;
    const userKey = `assist:presence:user:${userId}`;
    expect(JSON.parse((await redis.get(ticketKey))!)).toEqual({ userId, name: 'Sam', claimId, client: 'web' });
    expect(await redis.get(userKey)).toBe(ticketId);
    for (const key of [ticketKey, userKey]) {
      await expectPresenceExpiry(key);
      await redis.pexpire(key, 15000);
    }
    expect(await setAssistPresence(ticketId, userId, 'Updated', { mode: 'renew', claimId })).toEqual({
      claimId, live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    for (const key of [ticketKey, userKey]) {
      expect(await redis.pttl(key)).toBeGreaterThan(40000);
      await redis.pexpire(key, 15000);
    }
    expect(await setAssistPresence(ticketId, userId, 'Updated', { mode: 'renew', claimId: randomUUID() })).toEqual({
      code: 'presence_moved', live: { name: 'Sam' },
    });
    for (const key of [ticketKey, userKey]) {
      await expectPresenceExpiry(key);
      expect(await redis.pttl(key)).toBeLessThanOrEqual(15000);
    }
  });

  it('requires explicit takeover and tells the previous technician who took over', async () => {
    const ticketId = randomUUID();
    const sam = randomUUID();
    const alex = randomUUID();
    const claimId = await joinWeb(ticketId, sam);
    await expectUnchanged([ticketKey(ticketId), userKey(sam)], async () => {
      expect(await setAssistPresence(ticketId, alex, 'Alex', web)).toEqual({
        code: 'presence_held', live: { name: 'Sam' },
      });
      expect(await getTestRedis().exists(userKey(alex))).toBe(0);
    });
    expect(await setAssistPresence(ticketId, sam, 'Sam', { mode: 'renew', claimId })).toEqual({
      claimId, live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    expect(await setAssistPresence(ticketId, alex, 'Alex', { ...web, takeover: true })).toEqual({
      claimId: expect.any(String), live: { name: 'Alex' }, previous: { name: 'Sam' }, expiresInMs: 45000,
    });
    expect(await setAssistPresence(ticketId, sam, 'Sam', { mode: 'renew', claimId })).toEqual({
      code: 'presence_taken', live: { name: 'Alex' },
    });
  });

  it('moves the same technician from web to mobile with a fresh claim', async () => {
    const ticketId = randomUUID();
    const sam = randomUUID();
    const claimId = await joinWeb(ticketId, sam);
    const mobile = await setAssistPresence(ticketId, sam, 'Sam', { ...web, client: 'mobile' });
    expect(mobile).toEqual({
      claimId: expect.any(String), live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    if (!mobile || !('claimId' in mobile)) throw new Error('Expected a mobile claim');
    expect(mobile.claimId).not.toBe(claimId);
    expect(await setAssistPresence(ticketId, sam, 'Sam', { mode: 'renew', claimId })).toEqual({
      code: 'presence_moved', live: { name: 'Sam' },
    });
    const stored = await getTestRedis().get(`assist:presence:${ticketId}`);
    expect(JSON.parse(stored!)).toEqual({ userId: sam, name: 'Sam', client: 'mobile', claimId: mobile.claimId });
  });

  const ticketKey = (id: string) => `assist:presence:${id}`;
  const userKey = (id: string) => `assist:presence:user:${id}`;

  async function expectUnchanged(keys: string[], act: () => Promise<void>) {
    const redis = getTestRedis();
    const before = await redis.mget(...keys);
    for (const key of keys) expect(await redis.pexpire(key, 15000)).toBe(1);
    await act();
    expect(await redis.mget(...keys)).toEqual(before);
    for (const key of keys) {
      await expectPresenceExpiry(key);
      expect(await redis.pttl(key)).toBeLessThanOrEqual(15000);
    }
  }

  it('allows only one of two technicians joining an empty ticket together', async () => {
    const ticket = randomUUID();
    const users = [{ userId: randomUUID(), name: 'Sam' }, { userId: randomUUID(), name: 'Alex' }];
    const results = await Promise.all(users.map(u => setAssistPresence(ticket, u.userId, u.name, web)));
    const i = results.findIndex(result => result && 'claimId' in result);
    const winner = users[i]!;
    expect(i).toBeGreaterThanOrEqual(0);
    const stored = JSON.parse((await getTestRedis().get(ticketKey(ticket)))!);
    expect(stored).toEqual({ ...winner, claimId: expect.any(String), client: 'web' });
    expect(results[i]).toEqual({
      claimId: stored.claimId, live: { name: winner.name }, previous: null, expiresInMs: 45000,
    });
    expect(results[1 - i]).toEqual({ code: 'presence_held', live: { name: winner.name } });
  });

  it('allows only one of two tickets joined together by the same technician', async () => {
    const sam = randomUUID();
    const tickets = [randomUUID(), randomUUID()];
    const results = await Promise.all(tickets.map(id => setAssistPresence(id, sam, 'Sam', web)));
    const i = results.findIndex(result => result && 'claimId' in result);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(results[i]).toEqual({
      claimId: expect.any(String), live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    expect(results[1 - i]).toEqual({ code: 'live_elsewhere', ticketId: tickets[i] });
    expect(await getTestRedis().get(userKey(sam))).toBe(tickets[i]);
    expect(await readAssistPresence(tickets[i]!)).toEqual({ name: 'Sam' });
    expect(await readAssistPresence(tickets[1 - i]!)).toBeNull();
  });

  it('requires an explicit switch and stops a late heartbeat reclaiming the old ticket', async () => {
    const sam = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const claimId = await joinWeb(first, sam);
    await expectUnchanged([ticketKey(first), userKey(sam)], async () => {
      expect(await setAssistPresence(second, sam, 'Sam', web)).toEqual({ code: 'live_elsewhere', ticketId: first });
      expect(await readAssistPresence(second)).toBeNull();
    });
    expect(await setAssistPresence(second, sam, 'Samuel', { ...web, switchTicket: true })).toEqual({
      claimId: expect.any(String), live: { name: 'Samuel' }, previous: null, expiresInMs: 45000,
    });
    expect(await getTestRedis().get(ticketKey(first))).toBeNull();
    expect(await getTestRedis().get(userKey(sam))).toBe(second);
    await expectPresenceExpiry(userKey(sam));
    await expectUnchanged([ticketKey(second), userKey(sam)], async () => {
      expect(await setAssistPresence(first, sam, 'Sam', { mode: 'renew', claimId })).toEqual({
        code: 'presence_moved', live: { name: 'Samuel' },
      });
      expect(await readAssistPresence(first)).toBeNull();
    });
  });

  it('checks the destination before switching or reporting live_elsewhere', async () => {
    const sam = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    await joinWeb(first, sam);
    await setAssistPresence(second, randomUUID(), 'Alex', web);
    await expectUnchanged([ticketKey(first), userKey(sam), ticketKey(second)], async () => {
      for (const switchTicket of [false, true]) {
        expect(await setAssistPresence(second, sam, 'Sam', { ...web, switchTicket })).toEqual({
          code: 'presence_held', live: { name: 'Alex' },
        });
      }
      expect(await setAssistPresence(second, sam, 'Sam', { ...web, takeover: true })).toEqual({
        code: 'live_elsewhere', ticketId: first,
      });
    });
  });

  it('takes over one ticket and leaves another in the same join', async () => {
    const redis = getTestRedis();
    const sam = randomUUID();
    const alex = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    await setAssistPresence(first, alex, 'Alex', web);
    await joinWeb(second, sam);
    const joined = await setAssistPresence(second, alex, 'Alex', { ...web, takeover: true, switchTicket: true });
    expect(joined).toEqual({
      claimId: expect.any(String), live: { name: 'Alex' }, previous: { name: 'Sam' }, expiresInMs: 45000,
    });
    expect(await redis.get(ticketKey(first))).toBeNull();
    expect(await readAssistPresenceHolder(second)).toEqual({ userId: alex, name: 'Alex' });
    expect(await redis.get(userKey(alex))).toBe(second);
    await expectPresenceExpiry(userKey(alex));
  });

  it.each(['expired', 'taken over', 'invalid id', 'wrong ticket type'])(
    'removes a stale user key even on refusal (%s)', async state => {
      const redis = getTestRedis();
      const sam = randomUUID();
      const first = state === 'invalid id' ? 'x'.repeat(36) : randomUUID();
      const second = randomUUID();
      await joinWeb(first, sam);
      if (state === 'taken over') {
        await setAssistPresence(first, randomUUID(), 'Alex', { ...web, takeover: true });
        expect(await readAssistPresence(first)).toEqual({ name: 'Alex' });
      }
      if (state === 'expired' || state === 'wrong ticket type') await redis.del(ticketKey(first));
      if (state === 'wrong ticket type') await redis.lpush(ticketKey(first), 'bad');
      expect(await redis.get(userKey(sam))).toBe(first);
      await setAssistPresence(second, randomUUID(), 'Alex', web);
      expect(await setAssistPresence(second, sam, 'Sam', web)).toEqual({ code: 'presence_held', live: { name: 'Alex' } });
      expect(await redis.get(userKey(sam))).toBeNull();
      await joinWeb(randomUUID(), sam);
    },
  );

  it('re-establishes an expired claim without a client when the user key has the wrong type', async () => {
    const redis = getTestRedis();
    const sam = randomUUID();
    const ticket = randomUUID();
    const claimId = randomUUID();
    await redis.lpush(userKey(sam), 'bad');
    expect(await setAssistPresence(ticket, sam, 'Sam', { mode: 'renew', claimId })).toEqual({
      claimId, live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    expect(JSON.parse((await redis.get(ticketKey(ticket)))!)).toEqual({ userId: sam, name: 'Sam', claimId });
    expect(await redis.get(userKey(sam))).toBe(ticket);
    for (const key of [ticketKey(ticket), userKey(sam)]) await expectPresenceExpiry(key);
  });

  it('preserves both keys on stale leave after Continue live here and deletes both on current leave', async () => {
    const sam = randomUUID();
    const ticket = randomUUID();
    const stale = await joinWeb(ticket, sam);
    const current = await joinWeb(ticket, sam);
    expect(current).not.toBe(stale);
    const keys = [ticketKey(ticket), userKey(sam)];
    expect(await getTestRedis().mget(...keys)).toEqual([
      JSON.stringify({ userId: sam, name: 'Sam', claimId: current, client: 'web' }), ticket,
    ]);
    await expectUnchanged(keys, async () => {
      await clearAssistPresence(ticket, sam, stale);
      await clearAssistPresence(ticket, randomUUID(), current);
    });
    await clearAssistPresence(ticket, sam, current);
    expect(await getTestRedis().mget(...keys)).toEqual([null, null]);
  });

  it('projects only the public name to Assist and includes the user only in the holder read', async () => {
    const ticket = randomUUID();
    const sam = randomUUID();
    expect(await readAssistPresenceHolder(ticket)).toBeNull();
    for (const op of [legacyJoin, web]) {
      await setAssistPresence(ticket, sam, 'Sam', op);
      expect(await readAssistPresence(ticket)).toEqual({ name: 'Sam' });
      expect(await readAssistPresenceHolder(ticket)).toEqual({ userId: sam, name: 'Sam' });
    }
  });

  it.each([
    'broken JSON', 'null', '[]', '{}', '{"name":"Tess"}', '{"userId":1,"name":"Tess"}',
    '{"userId":"","name":"Tess"}', '{"userId":"tech-a","name":42}', '{"userId":"tech-a","name":" "}',
    JSON.stringify({ userId: 'tech-a', name: 'a'.repeat(121) }),
    JSON.stringify({ userId: 'tech-a', name: 'Tess\u0002' }),
    JSON.stringify({ userId: 'tech-a', name: 'Tess\u202e' }),
    '{"userId":"tech-a","name":"Tess","claimId":""}',
    '{"userId":"tech-a","name":"Tess","claimId":42}',
    '{"userId":"tech-a","name":"Tess","client":"desktop"}',
  ])('both readers reject malformed presence (case %#)', async raw => {
    const ticket = randomUUID();
    await getTestRedis().set(ticketKey(ticket), raw);
    expect(await readAssistPresence(ticket)).toBeNull();
    expect(await readAssistPresenceHolder(ticket)).toBeNull();
    await joinWeb(ticket, randomUUID());
  });

  it('lets a legacy join replace a claim without switching or touching either user key', async () => {
    const sam = randomUUID();
    const alex = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    await joinWeb(first, sam);
    await setAssistPresence(second, alex, 'Alex', web);
    await expectUnchanged([ticketKey(first), userKey(sam), userKey(alex)], async () => {
      expect(await setAssistPresence(second, sam, 'Sam', { ...legacyJoin, switchTicket: true })).toEqual({
        claimId: null, live: { name: 'Sam' }, previous: { name: 'Alex' }, expiresInMs: 45000,
      });
      expect(await getTestRedis().get(ticketKey(second))).toBe(JSON.stringify({ userId: sam, name: 'Sam' }));
      await clearAssistPresence(second, sam, null);
      expect(await readAssistPresence(second)).toBeNull();
    });
  });

  it('keeps a pre-deploy tab renewing its own legacy value and allows only its holder to leave', async () => {
    const redis = getTestRedis();
    const ticket = randomUUID();
    const sam = randomUUID();
    const alex = randomUUID();
    const key = ticketKey(ticket);
    const raw = JSON.stringify({ userId: sam, name: 'Sam' });
    await redis.set(key, raw, 'EX', 15);
    await expectUnchanged([key], async () => {
      expect(await setAssistPresence(ticket, alex, 'Alex', legacyRenew)).toEqual({
        code: 'presence_taken', live: { name: 'Sam' },
      });
      await clearAssistPresence(ticket, alex, null);
      for (const claimId of [randomUUID(), '']) {
        expect(await setAssistPresence(ticket, sam, 'Sam', { mode: 'renew', claimId })).toEqual({
          code: 'presence_moved', live: { name: 'Sam' },
        });
        await clearAssistPresence(ticket, sam, claimId);
      }
    });
    expect(await setAssistPresence(ticket, sam, 'Updated', legacyRenew)).toEqual({
      claimId: null, live: { name: 'Sam' }, previous: null, expiresInMs: 45000,
    });
    expect(await redis.pttl(key)).toBeGreaterThan(40000);
    expect(await redis.get(key)).toBe(raw);
    expect(await redis.get(userKey(sam))).toBeNull();
    // A same-user legacy join over a claim can leave this pointer behind.
    await redis.set(userKey(sam), ticket, 'EX', 45);
    await clearAssistPresence(ticket, sam, null);
    expect(await redis.get(key)).toBeNull();
    expect(await redis.get(userKey(sam))).toBeNull();
  });

  it('never lets a pre-deploy tab renew or release a newer claim, even for the same user', async () => {
    const sam = randomUUID();
    const ticket = randomUUID();
    await setAssistPresence(ticket, sam, 'Sam', legacyJoin);
    await joinWeb(ticket, sam);
    await expectUnchanged([ticketKey(ticket), userKey(sam)], async () => {
      for (const user of [sam, randomUUID()]) {
        expect(await setAssistPresence(ticket, user, 'Updated', legacyRenew)).toEqual({
          code: 'presence_taken', live: { name: 'Sam' },
        });
        await clearAssistPresence(ticket, user, null);
      }
    });
  });
});

describe('live claims through the route', () => {
  async function joinWeb(token: string, ticketId: string) {
    const response = await presence(token, ticketId, 'PUT', '?client=web');
    expect(response.status).toBe(200);
    const body = await response.json() as { claimId: string };
    expect(body).toEqual({
      claimId: expect.any(String), live: { name: 'Pat' }, previous: null, expiresInMs: 45000,
    });
    return body.claimId;
  }

  it('requires takeover and tells the original technician who took over on renewal', async () => {
    const env = await setupTestEnvironment({ userOptions: { name: 'Pat' } });
    const secondToken = await secondTechnicianToken(env);
    const { ticketId } = await openRequest(env.partner.id, env.organization.id, env.site.id);
    const claimId = await joinWeb(env.token, ticketId);
    const held = await presence(secondToken, ticketId, 'PUT', '?client=web');
    expect(held.status).toBe(409);
    expect(await held.json()).toEqual({ code: 'presence_held', live: { name: 'Pat' } });

    const takeover = await presence(secondToken, ticketId, 'PUT', '?client=web&takeover=1');
    expect(takeover.status).toBe(200);
    expect(await takeover.json()).toEqual({
      claimId: expect.any(String), live: { name: 'Lee' }, previous: { name: 'Pat' }, expiresInMs: 45000,
    });
    const taken = await presence(env.token, ticketId, 'PUT', `?renew=1&claim=${claimId}`);
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({ code: 'presence_taken', live: { name: 'Lee' } });
  });

  it('identifies the visible ticket where the caller is already live', async () => {
    const env = await setupTestEnvironment({ userOptions: { name: 'Pat' } });
    const first = await openRequest(env.partner.id, env.organization.id, env.site.id);
    const second = await first.send();
    const [ticket] = await getTestDb().select({ id: tickets.id, number: tickets.ticketNumber })
      .from(tickets).where(eq(tickets.id, first.ticketId));
    expect(ticket).toBeDefined();
    await joinWeb(env.token, first.ticketId);
    const response = await presence(env.token, second.ticketId, 'PUT', '?client=web');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'live_elsewhere', ticket });
  });

  it('hides the other ticket when the caller cannot access its organization', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const partnerId = env.partner.id;
    const org = await createOrganization({ partnerId });
    const first = await openRequest(partnerId, org.id, (await createSite({ orgId: org.id })).id);
    const second = await openRequest(partnerId, env.organization.id, env.site.id);
    expect(await setAssistPresence(first.ticketId, env.user.id, 'Pat', {
      mode: 'join', client: 'web', takeover: false, switchTicket: false,
    })).toMatchObject({ claimId: expect.any(String) });
    const response = await presence(env.token, second.ticketId, 'PUT', '?client=web');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'live_elsewhere', ticket: null });
  });

  it('keeps the holder on stale DELETE and clears it on current DELETE', async () => {
    const env = await setupTestEnvironment({ userOptions: { name: 'Pat' } });
    const { ticketId } = await openRequest(env.partner.id, env.organization.id, env.site.id);
    const stale = await joinWeb(env.token, ticketId);
    const current = await joinWeb(env.token, ticketId);
    expect(current).not.toBe(stale);
    expect((await presence(env.token, ticketId, 'DELETE', `?claim=${stale}`)).status).toBe(204);
    expect(await readAssistPresenceHolder(ticketId)).toEqual({ userId: env.user.id, name: 'Pat' });
    expect((await presence(env.token, ticketId, 'DELETE', `?claim=${current}`)).status).toBe(204);
    expect(await readAssistPresenceHolder(ticketId)).toBeNull();
  });
});
