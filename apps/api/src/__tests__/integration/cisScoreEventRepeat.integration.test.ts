/**
 * The hourly CIS score job announces a change of an organization's average once.
 *
 * It compares the two newest results of each device every hour, so without a new
 * scan it finds the same change again. Real Postgres and Redis, the real CIS and
 * automation workers, and the real webhook and automation subscribers.
 */
import './setup';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { automationRuns, automations, cisBaselineResults, cisBaselines, webhookDeliveries, webhooks } from '../../db/schema';
import { getAutomationQueue, createAutomationWorker, handleAutomationEvent, shutdownAutomationWorker } from '../../jobs/automationWorker';
import { getCisQueue, initializeCisJobs, shutdownCisJobs } from '../../jobs/cisJobs';
import { _resetEventSubscriberRegistryForTests, registerEventSubscriber } from '../../services/eventSubscriberRegistry';
import { closeRedis } from '../../services/redis';
import { buildWebhookFanoutDeps } from '../../services/webhookFanoutDeps';
import { configureWebhookFanout, handleWebhookFanoutEvent } from '../../workers/webhookDelivery';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { recordPublishedEvents } from './helpers/publishedEvents';
import { getTestDb } from './setup';

const EVENT = 'compliance.cis_score_changed';
const DAY_MS = 86_400_000;

let published: ReturnType<typeof recordPublishedEvents>;
let automationWorker: ReturnType<typeof createAutomationWorker>;
let orgId: string;
let baselineId: string;
let automationId: string;
let deviceIds: string[];

beforeAll(async () => {
  _resetEventSubscriberRegistryForTests();
  configureWebhookFanout(buildWebhookFanoutDeps());
  registerEventSubscriber({ id: 'webhook-delivery', eventTypes: '*', handler: handleWebhookFanoutEvent });
  registerEventSubscriber({ id: 'automation-worker', eventTypes: '*', handler: handleAutomationEvent });
  published = recordPublishedEvents();
  await initializeCisJobs();
  automationWorker = createAutomationWorker();
});

beforeEach(async () => {
  published.clear();
  const partner = await createPartner();
  orgId = (await createOrganization({ partnerId: partner.id })).id;
  const site = await createSite({ orgId });
  deviceIds = [];
  for (let i = 0; i < 3; i++) deviceIds.push((await createDevice({ orgId, siteId: site.id })).id);
  const db = getTestDb();
  const [baseline] = await db.insert(cisBaselines)
    .values({ orgId, name: 'baseline', osType: 'windows', benchmarkVersion: '1', level: 'l1' }).returning({ id: cisBaselines.id });
  baselineId = baseline!.id;
  await db.insert(webhooks).values([['*'], [EVENT]].map((events) => ({
    orgId, name: 'Hook', url: 'https://example.test/hook', events, secret: 'shh',
  })));
  const [automation] = await db.insert(automations).values({
    orgId, name: 'On a new score', enabled: true, trigger: { type: 'event', eventType: EVENT },
    conditions: { type: 'devices', deviceIds: [deviceIds[0]!] },
    actions: [{ type: 'execute_command', command: 'synthetic' }], onFailure: 'stop',
  }).returning({ id: automations.id });
  automationId = automation!.id;
});

afterAll(async () => {
  published.stop();
  _resetEventSubscriberRegistryForTests();
  await automationWorker.close();
  await shutdownAutomationWorker();
  await shutdownCisJobs();
  await closeRedis();
});

/** A device's clock sets `checkedAt`; the database sets `createdAt`. */
async function scan(score: number, devices = deviceIds, checkedAt = new Date()) {
  await getTestDb().insert(cisBaselineResults).values(devices.map((deviceId) => ({
    orgId, deviceId, baselineId, checkedAt, totalChecks: 100, passedChecks: score, failedChecks: 100 - score, score,
  })));
}

/** The hourly job, and every automation job it leads to. */
async function hourlyRun(times = 1) {
  for (let i = 0; i < times; i++) {
    const job = await getCisQueue().add('aggregate-scores', { type: 'aggregate-scores' });
    await vi.waitFor(async () => expect(await job.getState()).toBe('completed'), { timeout: 20_000, interval: 25 });
    await vi.waitFor(async () => expect(
      await getAutomationQueue().getJobCountByTypes('waiting', 'active', 'delayed', 'prioritized'),
    ).toBe(0), { timeout: 20_000, interval: 25 });
  }
}

/** There are two matching webhooks and one matching automation. */
async function outcome() {
  const deliveries = await getTestDb().select().from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.orgId, orgId), eq(webhookDeliveries.eventType, EVENT)));
  const runs = await getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, automationId));
  const events = published.of(orgId).filter((event) => event.type === EVENT);
  return { events: new Set(events.map((event) => event.id)).size, deliveries: deliveries.length, runs: runs.length };
}

describe('the hourly CIS score job', { timeout: 120_000 }, () => {
  it('announces one change once, however often it runs', async () => {
    await scan(70);
    await scan(80);
    await hourlyRun(2);
    expect(await outcome()).toEqual({ events: 1, deliveries: 2, runs: 1 });
    await hourlyRun(2);
    expect(await outcome()).toEqual({ events: 1, deliveries: 2, runs: 1 });
  });

  it('announces a new average after a new scan', async () => {
    await scan(70);
    await scan(80);
    await hourlyRun(2);
    await scan(90);
    await hourlyRun(2);
    expect(await outcome()).toEqual({ events: 2, deliveries: 4, runs: 2 });
  });

  it('announces a change that repeats an earlier one', async () => {
    await scan(70);
    for (const score of [80, 70, 80]) {
      await scan(score);
      await hourlyRun(2);
    }
    expect(await outcome()).toEqual({ events: 3, deliveries: 6, runs: 3 });
  });

  it('announces it also when the clock of another device runs ahead', async () => {
    const [ahead, ...others] = deviceIds;
    await scan(70, [ahead!], new Date(Date.now() + 29 * DAY_MS));
    await scan(70, [ahead!], new Date(Date.now() + 30 * DAY_MS));
    await scan(70, others);
    for (const score of [80, 70, 80]) {
      await scan(score, others);
      await hourlyRun(2);
    }
    expect(await outcome()).toEqual({ events: 3, deliveries: 6, runs: 3 });
  });

  it('says nothing when the average stays the same', async () => {
    await scan(80);
    await scan(80);
    await hourlyRun(2);
    expect(await outcome()).toEqual({ events: 0, deliveries: 0, runs: 0 });
  });
});
