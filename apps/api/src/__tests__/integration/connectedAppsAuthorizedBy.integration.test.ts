/**
 * Who authorized a connected app (`authorized_by`) and how many people a
 * disconnect affects (`affected_people`), through the real routes on real
 * Postgres. An OAuth client is shared between partners, so every case reads
 * what one partner is shown while another uses the same client.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { and, eq, isNull } from 'drizzle-orm';
import { auditLogs, oauthClientPartnerGrants, oauthClients, oauthGrants, oauthRefreshTokens } from '../../db/schema';
import { connectedAppsRoutes } from '../../routes/connectedApps';
import {
  assignUserToPartner, createIntegrationTestClient, createRole, createUser, type IntegrationTestClient,
} from './db-utils';
import { getTestDb } from './setup';

const HOUR = 3600_000;
const T0 = Date.now() - 100 * HOUR;
/** A whole-second instant, `hours` after a fixed start in the past. */
const at = (hours: number) => new Date(Math.floor(T0 / 1000) * 1000 + hours * HOUR);

function app() {
  const a = new Hono();
  a.route('/settings/connected-apps', connectedAppsRoutes);
  a.onError((err, c) => (err instanceof HTTPException ? c.json({ message: err.message }, err.status) : c.json({ message: String(err) }, 500)));
  return a;
}

async function newApp(...partnerIds: string[]) {
  const id = `client-${randomUUID()}`;
  await getTestDb().insert(oauthClients).values({ id, metadata: { client_name: 'Shared app' } });
  for (const partnerId of partnerIds) await getTestDb().insert(oauthClientPartnerGrants).values({ clientId: id, partnerId });
  return id;
}

async function connect(o: {
  user: string; client: string; partner: string; createdAt?: Date; revoked?: boolean; expired?: boolean;
}) {
  const id = `grant-${randomUUID()}`;
  await getTestDb().insert(oauthGrants).values({
    id, accountId: o.user, clientId: o.client, partnerId: o.partner,
    payload: { note: 'payload-canary' },
    createdAt: o.createdAt ?? at(1),
    expiresAt: new Date(Date.now() + (o.expired ? -HOUR : HOUR)),
    revokedAt: o.revoked ? new Date() : null,
  });
  return id;
}

async function token(o: { grant: string; user: string; client: string; partner: string; createdAt: Date; rotated?: boolean }) {
  const id = createHash('sha256').update(randomUUID()).digest('hex');
  await getTestDb().insert(oauthRefreshTokens).values({
    id, userId: o.user, clientId: o.client, partnerId: o.partner,
    payload: { grantId: o.grant }, createdAt: o.createdAt,
    expiresAt: new Date(Date.now() + HOUR),
    ...(o.rotated ? { revokedAt: new Date(), rotatedAt: new Date() } : {}),
  });
  return id;
}

const person = (partnerId: string, name: string) =>
  createUser({ partnerId, name, email: `p-${randomUUID()}@example.test` });

let adminA: IntegrationTestClient;
let adminB: IntegrationTestClient;
let partnerA: string;
let partnerB: string;

beforeEach(async () => {
  adminA = await createIntegrationTestClient(app(), { scope: 'partner', sessionWithSecondFactor: true });
  adminB = await createIntegrationTestClient(app(), { scope: 'partner', sessionWithSecondFactor: true });
  partnerA = adminA.env.partner.id;
  partnerB = adminB.env.partner.id;
});

async function listed(admin: IntegrationTestClient, clientId: string) {
  const res = await admin.get('/settings/connected-apps');
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const entry = (JSON.parse(text) as { clients: any[] }).clients.find((c) => c.client_id === clientId);
  return { entry, text };
}
const names = (entry: any) => entry.authorized_by.map((p: any) => p.name);

describe('GET /settings/connected-apps: authorized_by', () => {
  it('one app, two partners: each sees its own people only, in the list and in the count', async () => {
    const client = await newApp(partnerA, partnerB);
    const [zoe, adam] = [await person(partnerA, 'Zoe'), await person(partnerA, 'adam')];
    const foreign = await person(partnerB, 'Foreign');
    await connect({ user: zoe.id, client, partner: partnerA, createdAt: at(2) });
    await connect({ user: adam.id, client, partner: partnerA, createdAt: at(3) });
    await connect({ user: foreign.id, client, partner: partnerB, createdAt: at(4) });

    const a = await listed(adminA, client);
    expect(a.entry.authorized_by).toEqual([
      { id: adam.id, name: 'adam', email: adam.email, authorized_at: at(3).toISOString(), last_used_at: null },
      { id: zoe.id, name: 'Zoe', email: zoe.email, authorized_at: at(2).toISOString(), last_used_at: null },
    ]);
    expect(a.entry.authorized_by_count).toBe(2);
    expect(a.text).not.toContain(foreign.id);
    expect(a.text).not.toContain(foreign.email);

    const b = await listed(adminB, client);
    expect(names(b.entry)).toEqual(['Foreign']);
    expect(b.entry.authorized_by_count).toBe(1);
  });

  it('a person of the other partner only is left out even when the connection is filed under this partner', async () => {
    const client = await newApp(partnerA, partnerB);
    const [own, foreign, both] = [await person(partnerA, 'Own'), await person(partnerB, 'Foreign'), await person(partnerB, 'Both')];
    const role = await createRole({ scope: 'partner', partnerId: partnerA });
    await assignUserToPartner(both.id, partnerA, role.id, 'all');
    for (const u of [own, foreign, both]) await connect({ user: u.id, client, partner: partnerA });

    const { entry, text } = await listed(adminA, client);
    // `Both` belongs to the other partner and is a member here: one of this partner's people.
    expect(names(entry)).toEqual(['Both', 'Own']);
    expect(entry.authorized_by_count).toBe(2);
    expect(text).not.toContain(foreign.email);

    const res = await adminA.delete(`/settings/connected-apps/${client}`);
    expect(await res.json()).toEqual({ affected_people: 2 });
  });

  it('a member of both partners shows each partner the dates of the connection made there', async () => {
    const client = await newApp(partnerA, partnerB);
    const both = await person(partnerA, 'Both');
    const role = await createRole({ scope: 'partner', partnerId: partnerB });
    await assignUserToPartner(both.id, partnerB, role.id, 'all');
    const inA = await connect({ user: both.id, client, partner: partnerA, createdAt: at(1) });
    const inB = await connect({ user: both.id, client, partner: partnerB, createdAt: at(5) });
    await token({ grant: inA, user: both.id, client, partner: partnerA, createdAt: at(2) });
    await token({ grant: inB, user: both.id, client, partner: partnerB, createdAt: at(6) });

    expect((await listed(adminA, client)).entry.authorized_by).toEqual([
      expect.objectContaining({ authorized_at: at(1).toISOString(), last_used_at: at(2).toISOString() }),
    ]);
    expect((await listed(adminB, client)).entry.authorized_by).toEqual([
      expect.objectContaining({ authorized_at: at(5).toISOString(), last_used_at: at(6).toISOString() }),
    ]);
  });

  it('a revoked or expired connection does not count; an app without a living one has nobody', async () => {
    const [client, ended] = [await newApp(partnerA), await newApp(partnerA)];
    const [live, revoked, expired] = [await person(partnerA, 'Live'), await person(partnerA, 'Revoked'), await person(partnerA, 'Expired')];
    await connect({ user: live.id, client, partner: partnerA });
    await connect({ user: revoked.id, client, partner: partnerA, revoked: true });
    await connect({ user: expired.id, client, partner: partnerA, expired: true });
    await connect({ user: revoked.id, client: ended, partner: partnerA, revoked: true });

    const first = await listed(adminA, client);
    expect(names(first.entry)).toEqual(['Live']);
    expect(first.entry.authorized_by_count).toBe(1);
    const second = await listed(adminA, ended);
    expect(second.entry).toMatchObject({ authorized_by: [], authorized_by_count: 0 });
  });

  it('several connections of one person are one entry with the newest dates, and no payload, token or grant id', async () => {
    const client = await newApp(partnerA);
    const u = await person(partnerA, 'Many');
    const older = await connect({ user: u.id, client, partner: partnerA, createdAt: at(1) });
    const newer = await connect({ user: u.id, client, partner: partnerA, createdAt: at(10) });
    const ended = await connect({ user: u.id, client, partner: partnerA, createdAt: at(20), revoked: true });
    const tokens = [
      await token({ grant: older, user: u.id, client, partner: partnerA, createdAt: at(1), rotated: true }),
      await token({ grant: older, user: u.id, client, partner: partnerA, createdAt: at(15) }),
      await token({ grant: newer, user: u.id, client, partner: partnerA, createdAt: at(10) }),
      // Belongs to the connection that no longer works.
      await token({ grant: ended, user: u.id, client, partner: partnerA, createdAt: at(30), rotated: true }),
    ];

    const { entry, text } = await listed(adminA, client);
    expect(entry.authorized_by).toEqual([
      { id: u.id, name: 'Many', email: u.email, authorized_at: at(10).toISOString(), last_used_at: at(15).toISOString() },
    ]);
    expect(entry.authorized_by_count).toBe(1);
    for (const secret of [older, newer, ended, ...tokens, 'payload-canary']) expect(text).not.toContain(secret);
  });

  it('names at most 50 people per app; the count is the real one, and a second app is not cut by the first', async () => {
    const [big, small] = [await newApp(partnerA), await newApp(partnerA)];
    // One password hash per createUser: made in parallel, in small groups.
    const people: Array<{ id: string }> = [];
    for (let i = 0; i < 52; i += 13) {
      people.push(...await Promise.all(Array.from({ length: 13 }, (_, k) => person(partnerA, `Person ${String(i + k).padStart(2, '0')}`))));
    }
    for (const u of people) await connect({ user: u.id, client: big, partner: partnerA });
    await connect({ user: people[51]!.id, client: small, partner: partnerA });

    const { entry } = await listed(adminA, big);
    expect(entry.authorized_by).toHaveLength(50);
    expect(names(entry)[0]).toBe('Person 00');
    expect(names(entry)[49]).toBe('Person 49');
    expect(entry.authorized_by_count).toBe(52);
    expect(names((await listed(adminA, small)).entry)).toEqual(['Person 51']);
  });
});

describe('DELETE /settings/connected-apps/:clientId: affected_people', () => {
  it('counts the people who lost a working connection, leaves the other partner alone, and audits the number', async () => {
    const client = await newApp(partnerA, partnerB);
    const [one, two, gone, foreign] = [
      await person(partnerA, 'One'), await person(partnerA, 'Two'), await person(partnerA, 'Gone'), await person(partnerB, 'Foreign'),
    ];
    await connect({ user: one.id, client, partner: partnerA });
    await connect({ user: one.id, client, partner: partnerA });
    await connect({ user: two.id, client, partner: partnerA });
    await connect({ user: gone.id, client, partner: partnerA, expired: true });
    await connect({ user: foreign.id, client, partner: partnerB });

    const res = await adminA.delete(`/settings/connected-apps/${client}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ affected_people: 2 });

    const alive = await getTestDb().select({ accountId: oauthGrants.accountId }).from(oauthGrants)
      .where(and(eq(oauthGrants.clientId, client), isNull(oauthGrants.revokedAt)));
    expect(alive).toEqual([{ accountId: foreign.id }]);
    expect((await listed(adminA, client)).entry).toBeUndefined();
    expect((await listed(adminB, client)).entry.authorized_by_count).toBe(1);

    await vi.waitFor(async () => {
      const rows = await getTestDb().select().from(auditLogs).where(eq(auditLogs.action, 'oauth.client.partner_revoke'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: adminA.env.user.id, partnerId: partnerA, orgId: null, resourceType: 'oauth_client', result: 'success' });
      expect(rows[0]!.details).toMatchObject({ rawResourceId: client, affectedPeople: 2, grantsRevoked: 4 });
    }, { timeout: 5000 });
  });

  it('answers 0 for an app nobody has a working connection to', async () => {
    const client = await newApp(partnerA);
    const res = await adminA.delete(`/settings/connected-apps/${client}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ affected_people: 0 });
  });
});
