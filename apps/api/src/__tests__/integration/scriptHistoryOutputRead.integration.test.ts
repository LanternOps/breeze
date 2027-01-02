/**
 * The device Scripts tab lists runs with `?output=excerpt` and reads the full
 * output from GET /scripts/executions/:id. Whoever sees a run in the list must
 * be able to read it there, so this drives both routes on real Postgres.
 */
import './setup';
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { devices, organizationUsers, scriptExecutions, scriptProposals, scripts } from '../../db/schema';
import { scriptsRoutes as deviceScriptsRoutes } from '../../routes/devices/scripts';
import { scriptRoutes } from '../../routes/scripts';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono();
app.route('/devices', deviceScriptsRoutes);
app.route('/scripts', scriptRoutes);

const STDOUT = `first\n${'x'.repeat(5000)}\nsummary line\n`;

async function seedDevice(orgId: string, siteId: string, isEphemeral = false) {
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId, isEphemeral, agentId: randomUUID(), hostname: `output-${randomUUID().slice(0, 8)}`,
    osType: 'linux', osVersion: '24.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
    enrolledAt: new Date(),
  }).returning();
  return device!.id;
}

async function seedRun(orgId: string, deviceId: string, source: 'library' | 'proposal' = 'library') {
  const db = getTestDb();
  const values = { orgId, deviceId, status: 'completed' as const, exitCode: 0, stdout: STDOUT, stderr: 'warned', triggerType: 'manual' as const };
  if (source === 'proposal') {
    const [proposal] = await db.insert(scriptProposals).values({
      orgId, authorKind: 'chat_session', language: 'bash', content: 'true', contentDigest: 'a'.repeat(64),
      timeoutSeconds: 300, goal: 'g', expectedEffect: 'e', verification: { kind: 'exit_code', equals: 0 },
      targetDeviceIds: [deviceId], scannerVersion: '1',
    }).returning();
    await db.insert(scriptExecutions).values({ ...values, sourceKind: 'proposal', proposalId: proposal!.id });
    return;
  }
  const [script] = await db.insert(scripts).values({
    orgId, name: 's', osTypes: ['linux'], language: 'bash', content: 'true', runAs: 'system', timeoutSeconds: 300,
  }).returning();
  await db.insert(scriptExecutions).values({ ...values, scriptId: script!.id });
}

async function expectListedRunIsReadable(client: IntegrationTestClient, deviceId: string) {
  const list = await client.get(`/devices/${deviceId}/scripts?output=excerpt`);
  expect(list.status).toBe(200);
  const { data } = await list.json();
  expect(data).toHaveLength(1);
  expect(data[0]).toMatchObject({ excerpt: 'summary line', exitCode: 0 });
  expect(data[0]).not.toHaveProperty('stdout');
  expect(data[0]).not.toHaveProperty('stderr');

  const details = await client.get(`/scripts/executions/${data[0].id}`);
  expect(details.status).toBe(200);
  expect(await details.json()).toMatchObject({ id: data[0].id, stdout: STDOUT, stderr: 'warned', status: 'completed' });
  return data[0].id as string;
}

describe('a run in the device script history can be read in full', () => {
  it('by a user limited to the site of the device, and by nobody limited to another site', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site, user } = client.env;
    const otherSite = await createSite({ orgId: organization.id });
    const deviceId = await seedDevice(organization.id, site.id);
    await seedRun(organization.id, deviceId);
    const limitTo = async (siteId: string) => {
      await getTestDb().update(organizationUsers).set({ siteIds: [siteId] })
        .where(and(eq(organizationUsers.userId, user.id), eq(organizationUsers.orgId, organization.id)));
      await clearPermissionCache(user.id);
    };

    await limitTo(site.id);
    const runId = await expectListedRunIsReadable(client, deviceId);

    await limitTo(otherSite!.id);
    expect((await client.get(`/devices/${deviceId}/scripts?output=excerpt`)).status).toBe(403);
    expect((await client.get(`/scripts/executions/${runId}`)).status).toBe(403);
  });

  it('when it ran without a saved script', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site } = client.env;
    const deviceId = await seedDevice(organization.id, site.id);
    await seedRun(organization.id, deviceId, 'proposal');
    await expectListedRunIsReadable(client, deviceId);
  });

  it('on a quick support device', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const quick = await createOrganization({ partnerId: client.env.partner.id, type: 'quick_support' });
    const site = await createSite({ orgId: quick!.id });
    const deviceId = await seedDevice(quick!.id, site!.id, true);
    await seedRun(quick!.id, deviceId);
    await expectListedRunIsReadable(client, deviceId);
  });

  it('by its own tenant only', async () => {
    const owner = await createIntegrationTestClient(app, { scope: 'organization' });
    const stranger = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site } = owner.env;
    const deviceId = await seedDevice(organization.id, site.id);
    await seedRun(organization.id, deviceId);
    const runId = await expectListedRunIsReadable(owner, deviceId);
    expect((await stranger.get(`/devices/${deviceId}/scripts?output=excerpt`)).status).toBe(404);
    expect((await stranger.get(`/scripts/executions/${runId}`)).status).toBe(404);
  });
});
