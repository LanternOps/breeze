/**
 * `GET /alerts/delivery/rails?rail=routing` on real Postgres: which channels of a rule do not exist. A
 * channel that exists is never named as missing, whoever owns it. Only ids that stand in the rule are named.
 */
import './setup';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { notificationChannels, notificationRoutingRules, organizations } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { createIntegrationTestClient, createOrganization, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/alerts', alertRoutes);
type Owner = { orgId: string } | { partnerId: string };
const axis = (owner: Owner) => ({ orgId: 'orgId' in owner ? owner.orgId : null, partnerId: 'partnerId' in owner ? owner.partnerId : null });

async function addChannel(owner: Owner, name = 'NOC') {
  const [row] = await getTestDb().insert(notificationChannels).values({ ...axis(owner), name, type: 'slack' }).returning();
  return row!.id;
}
async function deletedChannel(owner: Owner) {
  const id = await addChannel(owner, 'Gone');
  await getTestDb().delete(notificationChannels).where(eq(notificationChannels.id, id));
  return id;
}
const addRule = (owner: Owner, name: string, channelIds: unknown, isDefault = false) => getTestDb().insert(notificationRoutingRules)
  .values({ ...axis(owner), name, priority: 1, conditions: {}, channelIds: channelIds as string[], enabled: true, isDefault });

type Rule = { name: string; inherited?: true; channelIds: string[]; missingChannelIds: string[] };
async function rail(client: IntegrationTestClient, orgId?: string): Promise<Record<string, Rule>> {
  const res = await client.get(`/alerts/delivery/rails?rail=routing${orgId ? `&orgId=${orgId}` : ''}`);
  expect(res.status).toBe(200);
  return Object.fromEntries((await res.json() as { data: Rule[] }).data.map((rule) => [rule.name, rule]));
}

/** Two organizations of one partner (one of them suspended) and a second partner, each with a live channel. */
async function scene(client: IntegrationTestClient) {
  const { partner, organization } = client.env;
  const suspended = await createOrganization({ partnerId: partner.id });
  const stranger = await createIntegrationTestClient(app);
  const gone = await deletedChannel({ partnerId: partner.id });
  const own = await addChannel({ partnerId: partner.id });
  const ofOrganization = await addChannel({ orgId: organization.id });
  const ofSuspended = await addChannel({ orgId: suspended.id });
  const ofStranger = await addChannel({ orgId: stranger.env.organization.id });
  await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, suspended.id));
  await addRule({ partnerId: partner.id }, 'Wide', [own, gone, ofOrganization, ofSuspended, ofStranger]);
  await addRule({ partnerId: partner.id }, 'Everything else', [ofSuspended], true);
  await addRule({ orgId: stranger.env.organization.id }, 'Of a stranger', [gone]);
  return { gone, own };
}

describe('GET /alerts/delivery/rails?rail=routing: missing channels', () => {
  runDb('names the deleted channel, and none that exists: of an organization, of a suspended one, of another partner', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const { gone } = await scene(client);
    await addRule({ partnerId: client.env.partner.id }, 'Empty', []);
    // What was stored in an old form names no channel, and breaks nothing.
    await addRule({ partnerId: client.env.partner.id }, 'Old form', { length: 1 });
    await addRule({ partnerId: client.env.partner.id }, 'Old ids', [7, null, 'not-an-id', gone.toUpperCase()]);

    const rules = await rail(client);
    expect(Object.keys(rules).sort()).toEqual(['Empty', 'Everything else', 'Old form', 'Old ids', 'Wide']);
    expect(rules.Wide!.missingChannelIds).toEqual([gone]);
    expect(rules['Everything else']!.missingChannelIds).toEqual([]);
    expect(rules.Empty!.missingChannelIds).toEqual([]);
    expect(rules['Old form']!.missingChannelIds).toEqual([]);
    expect(rules['Old ids']!.missingChannelIds).toEqual(['not-an-id', gone.toUpperCase()]);
  });

  runDb('an inherited rule says it too, for the ids that it carries anyway', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { gone, own } = await scene(client);
    await addRule({ orgId: client.env.organization.id }, 'Own', [gone, own]);
    await addRule({ orgId: client.env.organization.id }, 'Own, live', [own.toUpperCase()]);

    const rules = await rail(client);
    expect(rules.Own!.missingChannelIds).toEqual([gone]);
    expect(rules['Own, live']!.missingChannelIds).toEqual([]);
    expect(rules.Wide).toMatchObject({ inherited: true, missingChannelIds: [gone] });
    for (const rule of Object.values(rules)) for (const id of rule.missingChannelIds) expect(rule.channelIds).toContain(id);
    expect(rules['Of a stranger']).toBeUndefined();
  });
});
