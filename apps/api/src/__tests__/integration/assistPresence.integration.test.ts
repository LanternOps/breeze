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
import { readAssistPresence, setAssistPresence } from '../../services/assistRequests/presence';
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

function presence(token: string, ticketId: string, method: 'PUT' | 'DELETE', renew = false) {
  return app.request(`/api/v1/tickets/${ticketId}/assist-presence${renew ? '?renew=1' : ''}`, {
    method, headers: { Authorization: `Bearer ${token}` },
  });
}

async function expectPresenceExpiry(key: string) {
  const ttl = await getTestRedis().pttl(key);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(45000);
}

describe('technician presence on an Assist ticket', () => {
  const legacyJoin = { mode: 'join', takeover: false, switchTicket: false, client: null } as const;
  const legacyRenew = { mode: 'renew', claimId: null } as const;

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
    const second = await createUser({ orgId, partnerId, name: 'Lee' });
    await assignUserToOrganization(second.id, orgId, env.role.id);
    const secondToken = await createAccessToken({
      sub: second.id, email: second.email, roleId: env.role.id, orgId, partnerId, scope: 'organization',
      mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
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
    const lateHeartbeat = await presence(env.token, ticketId, 'PUT', true);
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
    const renewal = await presence(secondToken, ticketId, 'PUT', true);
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
    const renewal = await presence(env.token, ticketId, 'PUT', true);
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
    expect(await setAssistPresence(ticketId, alex, 'Alex', web)).toEqual({
      code: 'presence_held', live: { name: 'Sam' },
    });
    expect(await readAssistPresence(ticketId)).toEqual({ name: 'Sam' });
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
});
