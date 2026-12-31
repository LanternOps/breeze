/**
 * An event that is published again is the same event to every consumer.
 *
 * A publisher that ends between the publish and its mark sends the event again.
 * Real Postgres; the real ticket outbox publisher, the real webhook fan-out and
 * the real automation fan-out and admission. BullMQ only records what is queued.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const { queueAdds } = vi.hoisted(() => ({ queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }> }));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data });
      return { id: opts?.jobId ?? randomUUID() };
    };
    close = async () => undefined;
  },
}));

import { withSystemDbAccessContext, db } from '../../db';
import { automationRuns, automations, eventDeliveryReceipts, huntressIncidents, huntressIntegrations, huntressOrgMappings, migrationWindows, partnerServicePrincipals, ticketOutbox, tickets, webhookDeliveries, webhooks } from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import { publishOutboxRows } from '../../jobs/ticketOutboxPublisher';
import { syncIntegrationById } from '../../jobs/huntressSync';
import { _resetEventSubscriberRegistryForTests, registerEventSubscriber } from '../../services/eventSubscriberRegistry';
import { publishPendingWindowSummaries } from '../../services/migrationWindows';
import { encryptSecret } from '../../services/secretCrypto';
import type { BreezeEvent } from '../../services/eventBus';
import type { HuntressIncidentRecord } from '../../services/huntressClient';
import { buildWebhookFanoutDeps } from '../../services/webhookFanoutDeps';
import { configureWebhookFanout, handleWebhookFanoutEvent } from '../../workers/webhookDelivery';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const seen: BreezeEvent[] = [];

async function seedWebhook(orgId: string, events: string[]) {
  const [row] = await sys(() => db.insert(webhooks).values({
    orgId, name: 'Hook', url: 'https://example.test/hook', events, secret: 'shh',
  }).returning({ id: webhooks.id }));
  return row!.id;
}
const deliveriesOf = (webhookId: string) => sys(() => db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, webhookId)));

beforeEach(() => {
  queueAdds.length = 0;
  seen.length = 0;
  _resetEventSubscriberRegistryForTests();
  configureWebhookFanout(buildWebhookFanoutDeps());
  registerEventSubscriber({ id: 'webhook-delivery', eventTypes: '*', handler: handleWebhookFanoutEvent });
  registerEventSubscriber({ id: 'automation-worker', eventTypes: '*', handler: handleAutomationEvent });
  registerEventSubscriber({
    id: 'wisp-wake', eventTypes: ['ticket.status_changed', 'huntress.incident_created', 'huntress.incident_updated'],
    handler: async (event) => { seen.push(event); },
  });
});
afterAll(() => _resetEventSubscriberRegistryForTests());

describe('a ticket event that is published again', () => {
  async function seed() {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site!.id });
    const ticketId = await sys(async () => (await db.insert(tickets).values({
      orgId: org.id, partnerId: partner.id, ticketNumber: `RP-${randomUUID().slice(0, 12)}`, subject: 'Printer', source: 'portal',
    }).returning({ id: tickets.id }))[0]!.id);
    const [automation] = await getTestDb().insert(automations).values({
      orgId: org.id, name: 'On a new ticket', enabled: true,
      trigger: { type: 'event', eventType: 'ticket.status_changed' },
      conditions: { type: 'devices', deviceIds: [device.id] },
      actions: [{ type: 'execute_command', command: 'synthetic' }], onFailure: 'stop',
    }).returning();
    return { orgId: org.id, ticketId, automationId: automation!.id, webhookId: await seedWebhook(org.id, ['ticket.status_changed']) };
  }
  const addRow = (orgId: string, ticketId: string, to: string) => sys(async () => (await db.insert(ticketOutbox)
    .values({ orgId, ticketId, eventType: 'ticket.status_changed', payload: { from: 'open', to } }).returning({ id: ticketOutbox.id }))[0]!.id);
  /** What a worker leaves that ended after the publish and before the mark. */
  const forgetPublish = () => sys(() => db.execute(sql`UPDATE ticket_outbox SET published_at = NULL, publish_attempts = 1`));
  async function admitAll() {
    for (const job of queueAdds.splice(0).filter((add) => add.name === 'trigger-event')) {
      await __testOnly.processTriggerEvent(job.data as never);
    }
  }

  it('starts an automation once and is sent to a webhook once', async () => {
    const t = await seed();
    await addRow(t.orgId, t.ticketId, 'pending');
    await publishOutboxRows();
    await admitAll();
    await forgetPublish();
    await publishOutboxRows();
    await admitAll();

    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(await deliveriesOf(t.webhookId)).toHaveLength(1);
    expect(await getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, t.automationId))).toHaveLength(1);
  });

  it('two changes of one ticket stay two events', async () => {
    const t = await seed();
    await addRow(t.orgId, t.ticketId, 'pending');
    await addRow(t.orgId, t.ticketId, 'pending');
    await publishOutboxRows();
    await admitAll();
    expect(new Set(seen.map((event) => event.id)).size).toBe(2);
    expect(await deliveriesOf(t.webhookId)).toHaveLength(2);
    expect(await getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, t.automationId))).toHaveLength(2);
  });
});

async function huntressFixture() {
  const tag = randomUUID().slice(0, 8);
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [integration] = await getTestDb().insert(huntressIntegrations).values({
    partnerId: partner.id, name: `Huntress ${tag}`, apiKeyEncrypted: encryptSecret(`hk-${tag}`)!, accountId: `acct-${tag}`, isActive: true,
  }).returning();
  await getTestDb().insert(huntressOrgMappings).values({
    integrationId: integration!.id, partnerId: partner.id, huntressOrgId: `h-${tag}`, huntressOrgName: 'Customer', orgId: org.id,
  });
  const incident = (status: string): HuntressIncidentRecord => ({
    huntressIncidentId: `inc-${tag}`, organizationId: `h-${tag}`, accountId: null, severity: 'high', category: 'footholds',
    title: 'Footholds found', description: null, recommendation: null, status, reportedAt: new Date('2027-03-01T00:00:00Z'),
    resolvedAt: null, huntressAgentId: null, hostname: null, details: {},
  });
  /**
   * One sync, and everything it publishes. The events are stored with the sync
   * and published after its commit, which the sync does not wait for. An event's
   * row is settled once every handler has run, so the next sync cannot overtake it.
   */
  const sync = async (status: string) => {
    await syncIntegrationById(integration!.id, 'webhook', { agents: [], incidents: [incident(status)] });
    await vi.waitFor(async () => {
      const rows = await sys(() => db.select({ type: eventDeliveryReceipts.eventType, status: eventDeliveryReceipts.status })
        .from(eventDeliveryReceipts).where(eq(eventDeliveryReceipts.orgId, org.id)));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((row) => row.status !== 'delivered')).toEqual([]);
    }, { timeout: 20_000, interval: 25 });
  };
  const stored = () => getTestDb().select().from(huntressIncidents).where(eq(huntressIncidents.integrationId, integration!.id));
  const setStored = (values: Partial<typeof huntressIncidents.$inferInsert>) =>
    getTestDb().update(huntressIncidents).set(values).where(eq(huntressIncidents.integrationId, integration!.id));
  return { sync, stored, setStored, webhookId: await seedWebhook(org.id, ['huntress.incident_created', 'huntress.incident_updated']) };
}

describe('Huntress incidents', () => {
  it('announces each change once, also when the incident returns to an earlier state', { timeout: 120_000 }, async () => {
    const h = await huntressFixture();
    for (const status of ['open', 'closed', 'open', 'closed', 'closed']) await h.sync(status);
    expect(await deliveriesOf(h.webhookId)).toHaveLength(4);
    const types = seen.map((event) => [event.type, event.payload.status]);
    expect(types).toEqual([
      ['huntress.incident_created', 'open'], ['huntress.incident_updated', 'closed'],
      ['huntress.incident_updated', 'open'], ['huntress.incident_updated', 'closed'],
    ]);
  });
});

describe('Huntress changes that start from the same stored state', () => {
  it('are two events when they differ, and one when they are the same', { timeout: 120_000 }, async () => {
    const h = await huntressFixture();
    await h.sync('open');
    const [before] = await h.stored();
    // A webhook and the scheduled sync both read the incident before either wrote it.
    const again = async (status: string) => {
      await h.setStored({ status: before!.status, updatedAt: before!.updatedAt });
      await h.sync(status);
    };
    for (const status of ['in_progress', 'closed', 'closed']) await again(status);
    expect(await deliveriesOf(h.webhookId)).toHaveLength(3);
    expect(seen.map((event) => event.payload.status)).toEqual(['open', 'in_progress', 'closed']);
  });
});

describe('the summary of a closed ticket migration window', () => {
  async function seedWindow(closedHoursAgo: number) {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, orgId: null, email: `mw-${randomUUID()}@example.test` });
    const orgs = [await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id })];
    const closedAt = new Date(Date.now() - closedHoursAgo * 3_600_000);
    const [principal] = await getTestDb().insert(partnerServicePrincipals).values({
      partnerId: partner.id, name: 'Import', scopes: ['tickets:read', 'tickets:write'], createdBy: user.id, updatedBy: user.id,
    }).returning();
    const [window] = await getTestDb().insert(migrationWindows).values({
      partnerId: partner.id, partnerServicePrincipalId: principal!.id, sourceLabel: 'Old PSA', status: 'closed', openedBy: user.id,
      writesPerHour: 1000, openerCredentialEpoch: 0, openerMfaEpoch: 0,
      openedAt: new Date(closedAt.getTime() - 3_600_000), endsAt: closedAt, closedAt, closedReason: 'expired',
      summary: { orgs: orgs.map((org) => ({ orgId: org.id, ticketsImported: 3, commentsImported: 1, attachmentsImported: 0 })) } as never,
    }).returning();
    return { window: window!, webhookIds: await Promise.all(orgs.map((org) => seedWebhook(org.id, ['migration.window_closed']))) };
  }

  it('reaches each organization once, also when the sweep repeats it', async () => {
    const { window, webhookIds } = await seedWindow(1);
    expect(await publishPendingWindowSummaries()).toBe(1);
    await getTestDb().update(migrationWindows).set({ summaryPublishedAt: null }).where(eq(migrationWindows.id, window.id));
    expect(await publishPendingWindowSummaries()).toBe(1);
    for (const id of webhookIds) expect(await deliveriesOf(id)).toHaveLength(1);
  });

  it('is not sent for a window that closed more than a day ago', async () => {
    const { webhookIds } = await seedWindow(25);
    expect(await publishPendingWindowSummaries()).toBe(0);
    for (const id of webhookIds) expect(await deliveriesOf(id)).toHaveLength(0);
  });
});
