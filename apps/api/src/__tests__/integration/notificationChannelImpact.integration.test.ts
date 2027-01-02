/**
 * `GET /alerts/channels/:id/routing-impact` on real Postgres: what the question before the delete of a
 * channel names. A rule and an escalation policy carry their organization; a policy that the caller may
 * not see is counted and not named; what does not use the channel is neither. A rule that the delete
 * changes and the caller may not see is counted as well.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { escalationPolicies, notificationChannels, notificationRoutingRules, organizations, partnerUsers } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { createIntegrationTestClient, createOrganization, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/alerts', alertRoutes);
type Owner = { orgId: string } | { partnerId: string };
const axis = (owner: Owner) => ({ orgId: 'orgId' in owner ? owner.orgId : null, partnerId: 'partnerId' in owner ? owner.partnerId : null });

async function addChannel(owner: Owner) {
  const [row] = await getTestDb().insert(notificationChannels).values({ ...axis(owner), name: 'NOC', type: 'slack' }).returning();
  return row!.id;
}
async function addPolicy(owner: Owner, name: string, steps: unknown) {
  const [row] = await getTestDb().insert(escalationPolicies).values({ ...axis(owner), name, steps }).returning();
  return row!.id;
}
const addRule = (owner: Owner, name: string, channelIds: string[]) => getTestDb().insert(notificationRoutingRules)
  .values({ ...axis(owner), name, priority: 1, conditions: {}, channelIds, enabled: true });
const channelsOf = async (name: string) => (await getTestDb().select({ channelIds: notificationRoutingRules.channelIds })
  .from(notificationRoutingRules).where(eq(notificationRoutingRules.name, name)))[0]!.channelIds;
const step = (...channelIds: string[]) => ({ delayMinutes: 5, channelIds, userIds: [] });

async function impact(client: IntegrationTestClient, channelId: string) {
  const res = await client.get(`/alerts/channels/${channelId}/routing-impact`);
  expect(res.status).toBe(200);
  return (await res.json() as { data: {
    emptied: Array<{ name: string; orgName: string | null }>; reduced: Array<{ name: string; orgName: string | null }>; hiddenRules: number;
    escalation: { policies: Array<{ name: string; orgId: string | null; orgName: string | null }>; hidden: number };
  } }).data;
}

describe('GET /alerts/channels/:id/routing-impact', () => {
  runDb('a channel of the partner: names the policies of two organizations and of the partner, and only those with a step that uses it', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const { partner, organization: first } = client.env;
    const second = await createOrganization({ partnerId: partner.id });
    const stranger = await createIntegrationTestClient(app);
    const channel = await addChannel({ partnerId: partner.id });
    await addRule({ orgId: first.id }, 'Rule one', [channel]);
    await addRule({ orgId: second.id }, 'Rule two', [channel, randomUUID()]);
    await addPolicy({ orgId: first.id }, 'A first', [step(randomUUID()), step(randomUUID(), channel)]);
    await addPolicy({ orgId: second.id }, 'B second', [step(channel)]);
    await addPolicy({ partnerId: partner.id }, 'C partner', [step(channel)]);
    await addPolicy({ orgId: first.id }, 'Other channel', [step(randomUUID())]);
    // Steps that were stored in an old form use no channel, and break nothing.
    await addPolicy({ orgId: first.id }, 'Old form', { length: 1 });
    await addPolicy({ orgId: first.id }, 'Old step', [null, { channelIds: 7 }]);
    await addPolicy({ orgId: stranger.env.organization.id }, 'Other partner', [step(channel)]);

    const data = await impact(client, channel);
    expect(data.emptied).toEqual([expect.objectContaining({ name: 'Rule one', orgName: first.name })]);
    expect(data.reduced).toEqual([expect.objectContaining({ name: 'Rule two', orgName: second.name })]);
    expect(data.escalation.policies.map(({ name, orgId, orgName }) => [name, orgId, orgName])).toEqual([
      ['A first', first.id, first.name], ['B second', second.id, second.name], ['C partner', null, null],
    ]);
    expect(data.escalation.hidden).toBe(0);
  });

  runDb('counts the policy of an organization that is out of reach, and does not name it', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const { partner, organization } = client.env;
    const suspended = await createOrganization({ partnerId: partner.id });
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, suspended.id));
    const channel = await addChannel({ partnerId: partner.id });
    await addPolicy({ orgId: organization.id }, 'In reach', [step(channel)]);
    await addPolicy({ orgId: suspended.id }, 'Out of reach', [step(channel)]);

    const data = await impact(client, channel);
    expect(data.escalation).toMatchObject({ policies: [{ name: 'In reach' }], hidden: 1 });
    expect(JSON.stringify(data)).not.toContain('Out of reach');
  });

  runDb('a channel of an organization, asked by its own user: the policy of the partner is counted, the one of a sibling is not', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization', sessionWithSecondFactor: true });
    const { partner, organization } = client.env;
    const sibling = await createOrganization({ partnerId: partner.id });
    const channel = await addChannel({ orgId: organization.id });
    await addPolicy({ orgId: organization.id }, 'Own', [step(channel)]);
    await addPolicy({ partnerId: partner.id }, 'Partner wide', [step(channel)]);
    // An alert of this organization never runs it.
    await addPolicy({ orgId: sibling.id }, 'Sibling', [step(channel)]);

    const data = await impact(client, channel);
    expect(data.escalation).toMatchObject({ policies: [{ name: 'Own', orgName: organization.name }], hidden: 1 });
    expect(JSON.stringify(data)).not.toMatch(/Partner wide|Sibling/);
  });

  runDb('a partner user with selected organizations reads it for a channel of one of them, not for another', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const { partner, organization, user } = client.env;
    const other = await createOrganization({ partnerId: partner.id });
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [organization.id] }).where(eq(partnerUsers.userId, user.id));
    const mine = await addChannel({ orgId: organization.id });
    const theirs = await addChannel({ orgId: other.id });
    await addPolicy({ partnerId: partner.id }, 'Partner wide', [step(mine)]);

    expect((await impact(client, mine)).escalation).toMatchObject({ policies: [{ name: 'Partner wide', orgId: null }], hidden: 0 });
    expect((await client.get(`/alerts/channels/${theirs}/routing-impact`)).status).toBe(404);
  });

  runDb('a person who may change alerts and not read them gets the number of the policies only', async () => {
    const client = await createIntegrationTestClient(app, {
      scope: 'partner', sessionWithSecondFactor: true, rolePermissions: [{ resource: 'alerts', action: 'write' }],
    });
    const { partner, organization } = client.env;
    const channel = await addChannel({ partnerId: partner.id });
    await addPolicy({ orgId: organization.id }, 'Night shift', [step(channel)]);
    await addPolicy({ partnerId: partner.id }, 'Everywhere', [step(channel)]);

    const data = await impact(client, channel);
    expect(data.escalation).toEqual({ policies: [], hidden: 2 });
    expect(JSON.stringify(data)).not.toMatch(/Night shift|Everywhere/);
  });

  runDb('a channel of the partner: counts the rules out of reach that the delete changes, and the delete changes exactly those', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const { partner, organization } = client.env;
    const suspended = await createOrganization({ partnerId: partner.id });
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, suspended.id));
    const stranger = await createIntegrationTestClient(app);
    const channel = await addChannel({ partnerId: partner.id });
    const other = randomUUID();
    await addRule({ orgId: organization.id }, 'In reach', [channel]);
    await addRule({ partnerId: partner.id }, 'Of the partner', [channel, other]);
    await addRule({ orgId: suspended.id }, 'Hidden one', [channel]);
    await addRule({ orgId: suspended.id }, 'Hidden two', [other, channel]);
    await addRule({ orgId: suspended.id }, 'Hidden, another channel', [other]);
    await addRule({ orgId: stranger.env.organization.id }, 'Stranger', [channel]);

    const data = await impact(client, channel);
    expect(data.emptied.map((rule) => rule.name)).toEqual(['In reach']);
    expect(data.reduced.map((rule) => rule.name)).toEqual(['Of the partner']);
    expect(data.hiddenRules).toBe(2);
    expect(JSON.stringify(data)).not.toMatch(/Hidden|Stranger/);

    expect((await client.delete(`/alerts/channels/${channel}`)).status).toBe(200);
    expect(await channelsOf('Hidden one')).toEqual([]);
    expect(await channelsOf('Hidden two')).toEqual([other]);
    expect(await channelsOf('Hidden, another channel')).toEqual([other]);
    expect(await channelsOf('Stranger')).toEqual([channel]);
  });

  runDb('a channel of an organization: counts no rule that the delete leaves as it is', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization', sessionWithSecondFactor: true });
    const { partner, organization } = client.env;
    const channel = await addChannel({ orgId: organization.id });
    await addRule({ orgId: organization.id }, 'Own', [channel]);
    await addRule({ partnerId: partner.id }, 'Partner wide', [channel]);

    const data = await impact(client, channel);
    expect(data.emptied.map((rule) => rule.name)).toEqual(['Own']);
    expect(data.hiddenRules).toBe(0);
    expect((await client.delete(`/alerts/channels/${channel}`)).status).toBe(200);
    expect(await channelsOf('Own')).toEqual([]);
    expect(await channelsOf('Partner wide')).toEqual([channel]);
  });
});
