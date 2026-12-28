/**
 * Huntress sync links an incident to a device of the incident's own
 * organization only. An incident's agent id is looked up among the agents of
 * the organization the incident was mapped to; an agent that belongs to
 * another organization of the same partner is not used, and the
 * organization-scoped hostname match applies instead. Real Postgres; the
 * webhook payload path makes no vendor call. Event publishing is captured.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

const published = vi.hoisted(() => [] as Array<{ type: string; orgId: string; payload: Record<string, unknown> }>);
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async (type: string, orgId: string, payload: Record<string, unknown>) => {
    published.push({ type, orgId, payload });
  }),
}));

import { devices, huntressAgents, huntressIncidents, huntressIntegrations, huntressOrgMappings } from '../../db/schema';
import { encryptSecret } from '../../services/secretCrypto';
import type { HuntressAgentRecord, HuntressIncidentRecord } from '../../services/huntressClient';
import { syncIntegrationById } from '../../jobs/huntressSync';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const tdb = () => getTestDb() as any;

function agent(id: string, huntressOrgId: string, hostname: string | null): HuntressAgentRecord {
  return { huntressAgentId: id, organizationId: huntressOrgId, accountId: null, hostname, platform: 'windows', status: 'online', lastSeenAt: new Date(), metadata: {} };
}

function incident(id: string, huntressOrgId: string, agentId: string | null, hostname: string | null): HuntressIncidentRecord {
  return {
    huntressIncidentId: id, organizationId: huntressOrgId, accountId: null, severity: 'high', category: 'footholds',
    title: 'Footholds found', description: null, recommendation: null, status: 'open', reportedAt: new Date(),
    resolvedAt: null, huntressAgentId: agentId, hostname, details: {},
  };
}

async function seed() {
  const tag = randomUUID().slice(0, 8);
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const deviceA = await createDevice({ orgId: orgA.id, siteId: siteA.id, hostname: `ws-a-${tag}` });
  const deviceB = await createDevice({ orgId: orgB.id, siteId: siteB.id, hostname: `ws-b-${tag}` });
  const [integration] = await tdb().insert(huntressIntegrations).values({
    partnerId: partner.id,
    name: `Huntress ${tag}`,
    apiKeyEncrypted: encryptSecret(`hk-${tag}`),
    accountId: `acct-${tag}`,
    isActive: true,
  }).returning();
  const hOrgA = `h-a-${tag}`;
  const hOrgB = `h-b-${tag}`;
  await tdb().insert(huntressOrgMappings).values([
    { integrationId: integration.id, partnerId: partner.id, huntressOrgId: hOrgA, huntressOrgName: 'Customer A', orgId: orgA.id },
    { integrationId: integration.id, partnerId: partner.id, huntressOrgId: hOrgB, huntressOrgName: 'Customer B', orgId: orgB.id },
  ]);
  // Agent X belongs to organization B and is linked to B's device.
  const agentX = `agent-x-${tag}`;
  await syncIntegrationById(integration.id, 'webhook', { agents: [agent(agentX, hOrgB, `ws-b-${tag}`)], incidents: [] });
  const [agentRow] = await tdb().select().from(huntressAgents)
    .where(and(eq(huntressAgents.integrationId, integration.id), eq(huntressAgents.huntressAgentId, agentX)));
  expect(agentRow).toMatchObject({ orgId: orgB.id, deviceId: deviceB.id });
  return { tag, partner, integration, orgA, orgB, siteA, siteB, deviceA, deviceB, hOrgA, hOrgB, agentX };
}

/** Agent Y belongs to organization A and is linked to A's device. */
async function seedOrgAAgent(s: Awaited<ReturnType<typeof seed>>) {
  const agentY = `agent-y-${s.tag}`;
  await syncIntegrationById(s.integration.id, 'webhook', { agents: [agent(agentY, s.hOrgA, `ws-a-${s.tag}`)], incidents: [] });
  const [agentRow] = await tdb().select().from(huntressAgents)
    .where(and(eq(huntressAgents.integrationId, s.integration.id), eq(huntressAgents.huntressAgentId, agentY)));
  expect(agentRow).toMatchObject({ orgId: s.orgA.id, deviceId: s.deviceA.id });
  return agentY;
}

/**
 * Stores an agent row of organization A whose device is in organization B: the
 * state left when a device changes organization while an agent sync that had
 * already matched it by hostname is still writing. (A plain device move carries
 * its agent rows along, so the row is written directly here.)
 */
async function storeOrgAAgentWithOrgBDevice(s: Awaited<ReturnType<typeof seed>>) {
  const agentZ = `agent-z-${s.tag}`;
  await tdb().insert(huntressAgents).values({
    orgId: s.orgA.id, integrationId: s.integration.id, huntressAgentId: agentZ, deviceId: s.deviceB.id,
    hostname: `ws-b-${s.tag}`, platform: 'windows', status: 'online', lastSeenAt: new Date(), metadata: {},
  });
  return agentZ;
}

/** Moves organization A's device to organization B (the database carries its dependent rows along). */
async function moveDeviceAToOrgB(s: Awaited<ReturnType<typeof seed>>) {
  await tdb().update(devices).set({ orgId: s.orgB.id, siteId: s.siteB.id }).where(eq(devices.id, s.deviceA.id));
}

async function incidentRow(integrationId: string, huntressIncidentId: string) {
  const [row] = await tdb().select().from(huntressIncidents)
    .where(and(eq(huntressIncidents.integrationId, integrationId), eq(huntressIncidents.huntressIncidentId, huntressIncidentId)));
  return row as { orgId: string; deviceId: string | null };
}

describe('Huntress incident device stays within the incident organization (real Postgres)', () => {
  beforeEach(() => { published.length = 0; });

  runDb('an agent id of another organization is not used; the hostname match of the incident organization applies', async () => {
    const s = await seed();
    await syncIntegrationById(s.integration.id, 'webhook', {
      agents: [],
      incidents: [incident(`inc-1-${s.tag}`, s.hOrgA, s.agentX, `ws-a-${s.tag}`)],
    });
    const row = await incidentRow(s.integration.id, `inc-1-${s.tag}`);
    expect(row.orgId).toBe(s.orgA.id);
    expect(row.deviceId).toBe(s.deviceA.id);
    const created = published.find((e) => e.type === 'huntress.incident_created');
    expect(created).toMatchObject({ orgId: s.orgA.id, payload: { deviceId: s.deviceA.id } });
  });

  runDb('an agent id of another organization with no hostname match links no device', async () => {
    const s = await seed();
    await syncIntegrationById(s.integration.id, 'webhook', {
      agents: [],
      incidents: [incident(`inc-2-${s.tag}`, s.hOrgA, s.agentX, null)],
    });
    const row = await incidentRow(s.integration.id, `inc-2-${s.tag}`);
    expect(row.orgId).toBe(s.orgA.id);
    expect(row.deviceId).toBeNull();
    expect(JSON.stringify(published)).not.toContain(s.deviceB.id);
  });

  runDb('an agent id of the incident organization still links its device, ahead of the hostname match', async () => {
    const s = await seed();
    await syncIntegrationById(s.integration.id, 'webhook', {
      agents: [],
      incidents: [incident(`inc-3-${s.tag}`, s.hOrgB, s.agentX, `unknown-host-${s.tag}`)],
    });
    const row = await incidentRow(s.integration.id, `inc-3-${s.tag}`);
    expect(row.orgId).toBe(s.orgB.id);
    expect(row.deviceId).toBe(s.deviceB.id);
  });

  runDb('an agent of the incident organization whose device is still in that organization links its device', async () => {
    const s = await seed();
    const agentY = await seedOrgAAgent(s);
    await syncIntegrationById(s.integration.id, 'webhook', {
      agents: [],
      incidents: [incident(`inc-4-${s.tag}`, s.hOrgA, agentY, `unknown-host-${s.tag}`)],
    });
    const row = await incidentRow(s.integration.id, `inc-4-${s.tag}`);
    expect(row.orgId).toBe(s.orgA.id);
    expect(row.deviceId).toBe(s.deviceA.id);
  });

  runDb('an agent row of the incident organization whose stored device is in another organization links no device', async () => {
    const s = await seed();
    const agentZ = await storeOrgAAgentWithOrgBDevice(s);
    await syncIntegrationById(s.integration.id, 'webhook', {
      agents: [],
      incidents: [incident(`inc-5-${s.tag}`, s.hOrgA, agentZ, null)],
    });
    const row = await incidentRow(s.integration.id, `inc-5-${s.tag}`);
    expect(row.orgId).toBe(s.orgA.id);
    expect(row.deviceId).toBeNull();
    const created = published.find((e) => e.type === 'huntress.incident_created');
    expect(created).toMatchObject({ orgId: s.orgA.id, payload: { deviceId: null } });
    expect(JSON.stringify(published)).not.toContain(s.deviceB.id);
  });

  runDb('an agent row whose stored device is in another organization falls back to the hostname match of the incident organization', async () => {
    const s = await seed();
    const agentZ = await storeOrgAAgentWithOrgBDevice(s);
    await syncIntegrationById(s.integration.id, 'webhook', {
      agents: [],
      incidents: [incident(`inc-6-${s.tag}`, s.hOrgA, agentZ, `ws-a-${s.tag}`)],
    });
    const row = await incidentRow(s.integration.id, `inc-6-${s.tag}`);
    expect(row.orgId).toBe(s.orgA.id);
    expect(row.deviceId).toBe(s.deviceA.id);
  });
});

describe('Huntress sync corrects stored incident device links outside the incident organization (real Postgres)', () => {
  beforeEach(() => { published.length = 0; });

  async function storeIncident(integrationId: string, orgId: string, huntressIncidentId: string, deviceId: string | null) {
    await tdb().insert(huntressIncidents).values({
      orgId, integrationId, deviceId, huntressIncidentId, severity: 'high', category: 'footholds',
      title: 'Footholds found', status: 'open', reportedAt: new Date(), details: {},
    });
  }

  runDb('a sync that returns nothing unlinks a stored device of another organization and keeps a correct link', async () => {
    const s = await seed();
    // Organization C belongs to another integration and also holds a stored
    // link to a device outside it; this integration's sync does not touch it.
    const partnerC = await createPartner();
    const orgC = await createOrganization({ partnerId: partnerC.id });
    const [integrationC] = await tdb().insert(huntressIntegrations).values({
      partnerId: partnerC.id, name: `Huntress C ${s.tag}`, apiKeyEncrypted: encryptSecret(`hk-c-${s.tag}`),
      accountId: `acct-c-${s.tag}`, isActive: true,
    }).returning();

    await storeIncident(s.integration.id, s.orgA.id, `stored-wrong-${s.tag}`, s.deviceB.id);
    await storeIncident(s.integration.id, s.orgA.id, `stored-right-${s.tag}`, s.deviceA.id);
    await storeIncident(s.integration.id, s.orgA.id, `stored-none-${s.tag}`, null);
    await storeIncident(integrationC.id, orgC.id, `stored-other-${s.tag}`, s.deviceB.id);

    await syncIntegrationById(s.integration.id, 'webhook', { agents: [], incidents: [] });

    expect((await incidentRow(s.integration.id, `stored-wrong-${s.tag}`)).deviceId).toBeNull();
    expect((await incidentRow(s.integration.id, `stored-right-${s.tag}`)).deviceId).toBe(s.deviceA.id);
    expect((await incidentRow(s.integration.id, `stored-none-${s.tag}`)).deviceId).toBeNull();
    expect((await incidentRow(integrationC.id, `stored-other-${s.tag}`)).deviceId).toBe(s.deviceB.id);
  });

  runDb('an incident carried to another organization with its device keeps its device at the next sync', async () => {
    const s = await seed();
    await storeIncident(s.integration.id, s.orgA.id, `stored-moved-${s.tag}`, s.deviceA.id);
    await moveDeviceAToOrgB(s);
    expect(await incidentRow(s.integration.id, `stored-moved-${s.tag}`)).toMatchObject({ orgId: s.orgB.id, deviceId: s.deviceA.id });

    await syncIntegrationById(s.integration.id, 'webhook', { agents: [], incidents: [] });

    expect(await incidentRow(s.integration.id, `stored-moved-${s.tag}`)).toMatchObject({ orgId: s.orgB.id, deviceId: s.deviceA.id });
  });
});
