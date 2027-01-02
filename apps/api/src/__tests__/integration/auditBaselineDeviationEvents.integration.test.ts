/**
 * The hourly audit drift evaluator queues webhook deliveries for a failing
 * device once, not on every pass, and still records every pass. Real Postgres
 * and Redis: the previous deviations are compared after a jsonb round trip.
 */
import './setup';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext as system } from '../../db';
import { auditBaselineResults, auditBaselines, auditPolicyStates, webhookDeliveries, webhooks } from '../../db/schema';
import { closeWebhookDeliveryQueue, getWebhookDeliveryQueue, webhookAttemptJobId } from '../../jobs/webhookDeliveryQueue';
import { evaluateAuditBaselineDrift } from '../../services/auditBaselineService';
import { registerEventSubscriber } from '../../services/eventSubscriberRegistry';
import { closeRedis } from '../../services/redis';
import { buildWebhookFanoutDeps } from '../../services/webhookFanoutDeps';
import { configureWebhookFanout, handleWebhookFanoutEvent } from '../../workers/webhookDelivery';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';

const DEVICES = 20;
const jobs: string[] = [];

beforeAll(() => {
  configureWebhookFanout(buildWebhookFanoutDeps());
  registerEventSubscriber({
    id: 'webhook-delivery', eventTypes: '*', handler: handleWebhookFanoutEvent, retry: { attempts: 1, backoffMs: 0 },
  });
});
afterAll(async () => {
  const queue = getWebhookDeliveryQueue();
  for (const id of jobs) await (await queue.getJob(id))?.remove();
  await closeWebhookDeliveryQueue();
  await closeRedis();
});

it('queues one delivery per failing device over three unchanged passes and records all of them', async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const devices: string[] = [];
  for (let i = 0; i < DEVICES; i += 1) devices.push((await createDevice({ orgId: org.id, siteId: site!.id })).id);
  const hook = await system(async () => {
    await db.insert(auditBaselines).values({
      orgId: org.id, name: 'Windows audit', osType: 'windows', profile: 'custom',
      settings: { 'auditpol:logon': { op: 'in', values: ['success', 'success_and_failure'] }, 'auditpol:a': 'success' },
    });
    await db.insert(auditPolicyStates).values(devices.map((deviceId) => ({
      orgId: org.id, deviceId, osType: 'windows', settings: { 'auditpol:logon': 'no_auditing' }, collectedAt: new Date(),
    })));
    const [row] = await db.insert(webhooks).values({
      orgId: org.id, name: 'All events', url: 'https://example.test/hook', events: ['*'],
    }).returning();
    return row!;
  });

  const queued: number[] = [];
  const recorded: number[] = [];
  for (let pass = 0; pass < 3; pass += 1) {
    expect(await system(() => evaluateAuditBaselineDrift({ orgId: org.id }))).toMatchObject({ nonCompliant: DEVICES });
    const deliveries = await system(() => db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, hook.id)));
    const results = await system(() => db.select().from(auditBaselineResults).where(eq(auditBaselineResults.orgId, org.id)));
    queued.push(deliveries.length);
    recorded.push(results.length);
    jobs.splice(0, jobs.length, ...deliveries.map((row) => webhookAttemptJobId(row.id, 0)));
  }

  expect(recorded).toEqual([DEVICES, DEVICES * 2, DEVICES * 3]);
  expect(queued).toEqual([DEVICES, DEVICES, DEVICES]);
});
