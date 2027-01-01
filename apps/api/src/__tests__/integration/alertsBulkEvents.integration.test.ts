/**
 * POST /alerts/bulk stores the events of an acknowledge or resolve in the request
 * transaction and publishes them after the commit, in the order the route handled the alerts.
 *
 * Real Postgres (as breeze_app) and Redis: the commit, the rollback and the row
 * policies on event_delivery_receipts are what is under test.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ failAfterStage: false, dropPublish: false }));

vi.mock('../../db', async (original) => {
  const actual = await original<typeof import('../../db')>();
  return {
    ...actual,
    // A process that dies between the commit and the publish.
    runAfterDbContextCommit: ((label: string, work: () => unknown) => {
      if (h.dropPublish && label === 'eventOutbox.publishStaged') return;
      return actual.runAfterDbContextCommit(label, work);
    }) as typeof actual.runAfterDbContextCommit,
  };
});
vi.mock('../../services/eventOutbox', async (original) => {
  const actual = await original<typeof import('../../services/eventOutbox')>();
  return {
    ...actual,
    stageEvents: async (events: Parameters<typeof actual.stageEvents>[0]) => {
      await actual.stageEvents(events);
      if (h.failAfterStage) await db.execute(sql`SELECT 1 / 0`);
    },
  };
});

import { db } from '../../db';
import { alerts, devices, eventDeliveryReceipts } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { getEventBus, type BreezeEvent } from '../../services/eventBus';
import { runOwedDeliveries } from '../../services/eventOutbox';
import { _resetEventSubscriberRegistryForTests, registerEventSubscriber } from '../../services/eventSubscriberRegistry';
import { RedisUnavailableError } from '../../services/redisWait';
import { createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { getAppDb, getTestDb } from './setup';

const app = new Hono().route('/alerts', alertRoutes);

// Any two registered ids do; the handlers are the test's own.
const RECORDER = 'webhook-delivery' as const;
const FAILING = 'fix-memory-attach' as const;

/** What the recorder saw, with the alert's status as another connection reads it then. */
let seen: Array<{ event: BreezeEvent; status: string }>;
let failFor: string | null;

const alertIdOf = (event: BreezeEvent) => (event.payload as { alertId: string }).alertId;
const statusOf = async (id: string) =>
  (await getTestDb().select({ status: alerts.status }).from(alerts).where(eq(alerts.id, id)))[0]!.status;
const receipts = () => getTestDb().select().from(eventDeliveryReceipts);
const makeDue = () => getTestDb().update(eventDeliveryReceipts).set({ nextAttemptAt: sql`now()` });
const published = (count: number) => vi.waitFor(async () => {
  expect(seen).toHaveLength(count);
  expect((await receipts()).filter((row) => row.subscriberId === '*')).toHaveLength(0);
}, { timeout: 10_000 });

async function seedAlerts(orgId: string, siteId: string, count: number, status: 'active' | 'resolved' = 'active'): Promise<string[]> {
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: randomUUID(), hostname: `bulk-${randomUUID().slice(0, 8)}`, status: 'online',
    osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', lastSeenAt: new Date(),
  }).returning({ id: devices.id });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const [alert] = await getTestDb().insert(alerts).values({
      orgId, deviceId: device!.id, status, severity: 'high', title: `Alert ${i}`, message: 'Disk is full',
    }).returning({ id: alerts.id });
    ids.push(alert!.id);
  }
  return ids;
}

const ownAlerts = (client: IntegrationTestClient, count: number, status?: 'resolved') =>
  seedAlerts(client.env.organization.id, client.env.site.id, count, status);

beforeEach(async () => {
  Object.assign(h, { failAfterStage: false, dropPublish: false });
  seen = [];
  failFor = null;
  await getTestDb().delete(eventDeliveryReceipts);
  _resetEventSubscriberRegistryForTests();
  registerEventSubscriber({ id: FAILING, eventTypes: '*', handler: async (event) => {
    if (alertIdOf(event) === failFor) throw new Error('handler failed');
  } });
  registerEventSubscriber({ id: RECORDER, eventTypes: '*', handler: async (event) => {
    seen.push({ event, status: await statusOf(alertIdOf(event)) });
  } });
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => _resetEventSubscriberRegistryForTests());

describe('POST /alerts/bulk events', () => {
  it('runs as the unprivileged role', async () => {
    const [row] = await getAppDb().execute<{ role: string; rolsuper: boolean; rolbypassrls: boolean }>(
      sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(row).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  it.each([
    ['acknowledge', 'alert.acknowledged', 'acknowledged'],
    ['resolve', 'alert.resolved', 'resolved'],
  ] as const)('%s publishes after the commit, in order, and nothing for a skipped alert', async (action, type, status) => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const open = await ownAlerts(client, 6);
    const [skipped] = await ownAlerts(client, 1, 'resolved');

    const response = await client.post('/alerts/bulk', { alertIds: [skipped, ...open], action });
    expect(response.status).toBe(200);
    const { updatedIds, skippedIds } = (await response.json()) as { updatedIds: string[]; skippedIds: string[] };
    await published(6);

    expect(skippedIds).toEqual([skipped]);
    expect(new Set(updatedIds)).toEqual(new Set(open));
    expect(seen.map(({ event }) => event.type)).toEqual(Array(6).fill(type));
    // Another connection already reads the new status while the handler runs.
    expect(seen.map((entry) => entry.status)).toEqual(Array(6).fill(status));
    expect(seen.map(({ event }) => alertIdOf(event))).toEqual(updatedIds);
    expect(seen[0]!.event).toMatchObject({ orgId: client.env.organization.id, source: 'alerts-route' });
    expect(await receipts()).toHaveLength(0);
  });

  it('stages nothing when every alert is skipped', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    h.dropPublish = true;
    const response = await client.post('/alerts/bulk', { alertIds: await ownAlerts(client, 2, 'resolved'), action: 'acknowledge' });
    expect(response.status).toBe(200);
    expect(await receipts()).toHaveLength(0);
  });

  it('a partner user can mix organizations; each event carries its own', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const other = await createOrganization({ partnerId: client.env.partner.id });
    const site = await createSite({ orgId: other.id });
    const [a, c] = await ownAlerts(client, 2);
    const [b] = await seedAlerts(other.id, site.id, 1);

    expect((await client.post('/alerts/bulk', { alertIds: [a, b, c], action: 'acknowledge' })).status).toBe(200);
    await published(3);
    expect(new Map(seen.map(({ event }) => [alertIdOf(event), event.orgId]))).toEqual(new Map([
      [a, client.env.organization.id], [b, other.id], [c, client.env.organization.id],
    ]));
  });

  it('a failing handler does not stop the rest, and only that handler is owed', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const ids = await ownAlerts(client, 3);
    failFor = ids[0]!;
    expect((await client.post('/alerts/bulk', { alertIds: ids, action: 'acknowledge' })).status).toBe(200);
    await published(3);
    expect(new Set(seen.map(({ event }) => alertIdOf(event)))).toEqual(new Set(ids));
    const owed = await receipts();
    expect(owed).toHaveLength(1);
    expect(owed[0]).toMatchObject({ subscriberId: FAILING, status: 'failed', eventId: seen.find(({ event }) => alertIdOf(event) === failFor)!.event.id });
  });

  it('an event that cannot be published at all does not stop the rest', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const ids = await ownAlerts(client, 3);
    vi.spyOn(getEventBus(), 'publishStored').mockRejectedValueOnce(new Error('publish failed'));
    expect((await client.post('/alerts/bulk', { alertIds: ids, action: 'acknowledge' })).status).toBe(200);
    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 10_000 });
    await vi.waitFor(async () => expect(await receipts()).toEqual([expect.objectContaining({ subscriberId: '*', status: 'failed' })]));
    await makeDue();
    expect(await runOwedDeliveries()).toMatchObject({ delivered: 1 });
    expect(new Set(seen.map(({ event }) => alertIdOf(event)))).toEqual(new Set(ids));
  });

  it('a failed insert fails the request: no alert change, no event, nothing published', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const ids = await ownAlerts(client, 2);
    h.failAfterStage = true;
    expect((await client.post('/alerts/bulk', { alertIds: ids, action: 'resolve' })).status).toBe(500);
    expect(await Promise.all(ids.map(statusOf))).toEqual(['active', 'active']);
    expect(await receipts()).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it('the worker pass sends events whose publish never ran', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const ids = await ownAlerts(client, 3);
    h.dropPublish = true;
    expect((await client.post('/alerts/bulk', { alertIds: ids, action: 'acknowledge' })).status).toBe(200);
    expect((await receipts()).map((row) => row.status)).toEqual(['planned', 'planned', 'planned']);
    expect(seen).toHaveLength(0);

    await makeDue();
    expect(await runOwedDeliveries()).toEqual({ delivered: 3, failed: 0, givenUp: 0 });
    expect(new Set(seen.map(({ event }) => alertIdOf(event)))).toEqual(new Set(ids));
    expect(await receipts()).toHaveLength(0);
  });

  it('with Redis away the change is saved and the events wait in the database', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const ids = await ownAlerts(client, 2);
    const publish = vi.spyOn(getEventBus(), 'publishStored').mockRejectedValue(new RedisUnavailableError('test'));
    expect((await client.post('/alerts/bulk', { alertIds: ids, action: 'acknowledge' })).status).toBe(200);
    await vi.waitFor(async () => {
      expect(publish).toHaveBeenCalledTimes(1);
      expect((await receipts()).map((row) => [row.status, row.attempts])).toEqual([['planned', 0], ['planned', 0]]);
    });
    expect(await Promise.all(ids.map(statusOf))).toEqual(['acknowledged', 'acknowledged']);

    publish.mockRestore();
    await makeDue();
    expect(await runOwedDeliveries()).toMatchObject({ delivered: 2 });
    expect(seen).toHaveLength(2);
  });
});
