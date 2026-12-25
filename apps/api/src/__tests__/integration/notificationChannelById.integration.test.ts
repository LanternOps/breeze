/**
 * `GET /alerts/channels/:id` on real Postgres: it returns the channels that
 * `GET /alerts/channels` lists, in the same form, and answers 404 for all others.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { notificationChannels, partnerUsers } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { encryptNotificationChannelConfig } from '../../services/notificationChannelSecrets';
import { writeNotificationChannelConfig } from '../../services/notificationChannelConfig';
import { createIntegrationTestClient, createOrganization, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/alerts', alertRoutes);
const NOT_FOUND = { error: 'Notification channel not found' };
const SECRET = 'https://hooks.example.com/services/very-secret-path';

async function addChannel(owner: { orgId: string } | { partnerId: string }, name: string) {
  const [channel] = await getTestDb().insert(notificationChannels).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    name,
    type: 'slack',
  }).returning({ id: notificationChannels.id });
  await withSystemDbAccessContext(() => writeNotificationChannelConfig(
    channel!.id,
    encryptNotificationChannelConfig('slack', { webhookUrl: SECRET, channel: '#alerts' }),
  ));
  return channel!.id;
}

async function listed(client: IntegrationTestClient) {
  const res = await client.get('/alerts/channels');
  expect(res.status).toBe(200);
  const { data } = await res.json() as { data: Array<{ id: string }> };
  return new Map(data.map((channel) => [channel.id, channel]));
}

/** Reads each channel by its id and compares with the list: the same row, or 404 when it is not listed. */
async function expectSameAsList(client: IntegrationTestClient, ids: string[], visible: string[]) {
  const list = await listed(client);
  expect([...list.keys()].sort()).toEqual([...visible].sort());
  for (const id of ids) {
    const res = await client.get(`/alerts/channels/${id}`);
    if (visible.includes(id)) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(list.get(id));
    } else {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
    }
  }
}

async function seed(scope: 'organization' | 'partner', rolePermissions?: Array<{ resource: string; action: string }>) {
  const client = await createIntegrationTestClient(app, { scope, rolePermissions });
  const stranger = await createIntegrationTestClient(app);
  const sibling = await createOrganization({ partnerId: client.env.partner.id });
  const own = await addChannel({ orgId: client.env.organization.id }, 'own');
  const siblingOrg = await addChannel({ orgId: sibling.id }, 'sibling organization');
  const partnerWide = await addChannel({ partnerId: client.env.partner.id }, 'partner-wide');
  const foreign = await addChannel({ orgId: stranger.env.organization.id }, 'other organization');
  const foreignPartnerWide = await addChannel({ partnerId: stranger.env.partner.id }, 'other partner-wide');
  return { client, own, siblingOrg, partnerWide, foreign, foreignPartnerWide, all: [own, siblingOrg, partnerWide, foreign, foreignPartnerWide] };
}

describe('GET /alerts/channels/:id', () => {
  runDb('for an organization user: the channels of the own organization', async () => {
    const f = await seed('organization');
    await expectSameAsList(f.client, f.all, [f.own]);
  });

  runDb('for a partner user: the channels of its organizations and the partner-wide ones', async () => {
    const f = await seed('partner');
    await expectSameAsList(f.client, f.all, [f.own, f.siblingOrg, f.partnerWide]);
  });

  runDb('for a partner user with selected organizations: those and the partner-wide ones', async () => {
    const f = await seed('partner');
    await getTestDb().update(partnerUsers)
      .set({ orgAccess: 'selected', orgIds: [f.client.env.organization.id] })
      .where(eq(partnerUsers.userId, f.client.env.user.id));
    await expectSameAsList(f.client, f.all, [f.own, f.partnerWide]);
  });

  runDb('never sends a secret', async () => {
    const f = await seed('organization');
    const res = await f.client.get(`/alerts/channels/${f.own}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('very-secret-path');
    expect(JSON.parse(text)).toMatchObject({
      id: f.own, name: 'own', type: 'slack',
      config: { channel: '#alerts', webhookUrl: { redacted: true, hasSecret: true } },
    });
  });

  runDb('answers 404 for an id that does not exist and for a text that is no id', async () => {
    const { client } = await seed('organization');
    for (const id of [randomUUID(), 'nope']) {
      const res = await client.get(`/alerts/channels/${id}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(NOT_FOUND);
    }
  });

  runDb('needs the permission that the list needs', async () => {
    const { client, own } = await seed('organization', [{ resource: 'devices', action: 'read' }]);
    expect((await client.get('/alerts/channels')).status).toBe(403);
    expect((await client.get(`/alerts/channels/${own}`)).status).toBe(403);
  });
});
