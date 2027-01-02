/**
 * `GET /alerts/delivery/rails?rail=escalation` on real Postgres: which steps of a policy send to a channel
 * that does not exist. A channel that exists is never named as missing, whoever owns it, and the answer
 * says no more about it. Ids go only to a caller who may edit the policy; an inherited one has numbers only.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { escalationPolicies, notificationChannels, organizations, partnerUsers } from '../../db/schema';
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
const addPolicy = (owner: Owner, name: string, steps: unknown) =>
  getTestDb().insert(escalationPolicies).values({ ...axis(owner), name, steps });
const step = (...channelIds: unknown[]) => ({ delayMinutes: 5, channelIds, userIds: [] });

type Policy = { name: string; inherited?: true; missingChannelSteps: number[]; missingChannelIds?: string[] };
async function rail(client: IntegrationTestClient, orgId?: string): Promise<Policy[]> {
  const res = await client.get(`/alerts/delivery/rails?rail=escalation${orgId ? `&orgId=${orgId}` : ''}`);
  expect(res.status).toBe(200);
  return (await res.json() as { data: Policy[] }).data;
}

/** A policy of the partner: a deleted channel, and live ones of an organization, a suspended one and another partner. */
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
  await addPolicy({ partnerId: partner.id }, 'Wide', [
    step(own, ofOrganization), step(ofSuspended), step(ofStranger), step(own, gone), step(gone),
  ]);
  return { gone, others: [own, ofOrganization, ofSuspended, ofStranger] };
}

describe('GET /alerts/delivery/rails?rail=escalation: missing channels', () => {
  runDb('names the deleted channel, and none that exists: of an organization, of a suspended one, of another partner', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const { gone } = await scene(client);
    await addPolicy({ partnerId: client.env.partner.id }, 'Whole', [step()]);
    // Steps that were stored in an old form name no channel, and break nothing.
    await addPolicy({ partnerId: client.env.partner.id }, 'Old form', { length: 1 });
    await addPolicy({ partnerId: client.env.partner.id }, 'Old step', [null, { channelIds: 7 }, step(7, 'not-an-id')]);

    const rows = Object.fromEntries((await rail(client)).map((row) => [row.name, row]));
    expect(rows.Wide).toMatchObject({ missingChannelSteps: [4, 5], missingChannelIds: [gone] });
    expect(rows.Whole).toMatchObject({ missingChannelSteps: [], missingChannelIds: [] });
    expect(rows['Old form']).toMatchObject({ missingChannelSteps: [], missingChannelIds: [] });
    expect(rows['Old step']).toMatchObject({ missingChannelSteps: [3], missingChannelIds: ['not-an-id'] });
  });

  runDb('an inherited policy carries the numbers of its steps, no id and no name', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization } = client.env;
    const { gone, others } = await scene(client);
    await addPolicy({ orgId: organization.id }, 'Own', [step(gone)]);

    const rows = await rail(client);
    expect(rows.find((row) => row.name === 'Own')).toMatchObject({ missingChannelSteps: [1], missingChannelIds: [gone] });
    const inherited = rows.find((row) => row.name === 'Wide')!;
    expect(Object.keys(inherited).sort()).toEqual(['id', 'inherited', 'missingChannelSteps', 'name', 'stepCount']);
    expect(inherited.missingChannelSteps).toEqual([4, 5]);
    for (const id of [gone, ...others]) expect(JSON.stringify(inherited)).not.toContain(id);
  });

  runDb('who may not edit the policy gets the numbers and no ids', async () => {
    const reader = await createIntegrationTestClient(app, { scope: 'partner', rolePermissions: [{ resource: 'alerts', action: 'read' }] });
    await scene(reader);
    const [read] = await rail(reader);
    expect(read!.missingChannelSteps).toEqual([4, 5]);
    expect(read).not.toHaveProperty('missingChannelIds');

    const limited = await createIntegrationTestClient(app, { scope: 'partner' });
    await scene(limited);
    await addPolicy({ orgId: limited.env.organization.id }, 'Of the organization', [step(randomUUID())]);
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [limited.env.organization.id] })
      .where(eq(partnerUsers.userId, limited.env.user.id));
    const [wide] = await rail(limited);
    expect(wide!.missingChannelSteps).toEqual([4, 5]);
    expect(wide).not.toHaveProperty('missingChannelIds');
    // The policy of the organization this person works for is theirs to edit.
    const own = (await rail(limited, limited.env.organization.id)).find((row) => row.name === 'Of the organization')!;
    expect(own.missingChannelIds).toHaveLength(1);
  });
});
