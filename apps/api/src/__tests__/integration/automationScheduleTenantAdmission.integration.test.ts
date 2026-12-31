/**
 * Scheduled automation admission and the tenant's status, against real
 * PostgreSQL: the real status reads, the real run creation and the real
 * admission transaction. A suspended organization gets no run record; an
 * active or trial organization gets one; a partner-wide automation targets
 * only the devices of its active organizations. The webhook of a
 * partner-wide automation none of whose target organizations is active is
 * refused with no run record and one denied audit entry naming the partner.
 *
 * The queue and event publishing are replaced, so nothing is executed: the
 * test reads the run records and the execute-run jobs the admission asked for.
 * All tenants and devices are synthetic.
 */
import './setup';

import { createHmac, randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLogs, automationRuns, automations, devices } from '../../db/schema';
import { __testOnly } from '../../jobs/automationWorker';
import { automationWebhookRoutes } from '../../routes/automations';
import { formatScheduleTriggerKey } from '../../services/automationRuntime';
import { encryptSecret } from '../../services/secretCrypto';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const { addMock } = vi.hoisted(() => ({ addMock: vi.fn() }));
vi.mock('bullmq', () => ({
  Queue: class {
    add = addMock;
    getJob = vi.fn(async () => null);
    close = vi.fn();
  },
  Worker: class {
    close = vi.fn();
    on = vi.fn();
  },
  Job: class {},
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => 'event-id'),
}));

const runDb = it.runIf(!!process.env.DATABASE_URL);

const EVERY_MINUTE = { type: 'schedule', cronExpression: '* * * * *', timezone: 'UTC' };

async function seedDevice(orgId: string) {
  const site = await createSite({ orgId });
  const [row] = await getTestDb().insert(devices).values({
    orgId,
    siteId: site!.id,
    agentId: `schedule-tenant-${randomUUID()}`,
    hostname: `schedule-tenant-${randomUUID().slice(0, 8)}`,
    osType: 'linux',
    osVersion: 'test',
    architecture: 'amd64',
    agentVersion: 'test',
    status: 'online',
  }).returning({ id: devices.id });
  return row!.id;
}

async function seedAutomation(owner: { orgId: string | null; partnerId: string | null }, conditions: unknown) {
  const [row] = await getTestDb().insert(automations).values({
    orgId: owner.orgId,
    partnerId: owner.partnerId,
    name: `Scheduled admission ${randomUUID()}`,
    enabled: true,
    trigger: EVERY_MINUTE,
    conditions,
    actions: [{ type: 'execute_command', command: 'synthetic-schedule-admission' }],
    onFailure: 'stop',
  } as never).returning({ id: automations.id });
  return row!.id;
}

async function admit(automationId: string, now = new Date()) {
  return __testOnly.processTriggerSchedule({
    type: 'trigger-schedule',
    automationId,
    slotKey: formatScheduleTriggerKey(now),
    scanAt: now.toISOString(),
  });
}

async function runsOf(automationId: string) {
  return getTestDb()
    .select({ id: automationRuns.id, status: automationRuns.status, devicesTargeted: automationRuns.devicesTargeted })
    .from(automationRuns)
    .where(eq(automationRuns.automationId, automationId));
}

function executeRunJobs() {
  return addMock.mock.calls
    .filter((call) => call[0] === 'execute-run')
    .map((call) => call[1] as { runId: string; targetDeviceIds: string[] });
}

beforeEach(() => {
  addMock.mockReset();
  addMock.mockResolvedValue({ id: 'job-1' });
});

describe('scheduled automation admission and tenant status (real PostgreSQL)', () => {
  runDb('a suspended organization gets no run record and no job', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, status: 'suspended' });
    const deviceId = await seedDevice(org!.id);
    const automationId = await seedAutomation({ orgId: org!.id, partnerId: null }, { type: 'devices', deviceIds: [deviceId] });

    const result = await admit(automationId);

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(await runsOf(automationId)).toEqual([]);
    expect(executeRunJobs()).toEqual([]);
  });

  runDb.each(['active', 'trial'] as const)('an organization that is %s gets a run record for its device', async (status) => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, status });
    const deviceId = await seedDevice(org!.id);
    const automationId = await seedAutomation({ orgId: org!.id, partnerId: null }, { type: 'devices', deviceIds: [deviceId] });

    const result = await admit(automationId);

    const runs = await runsOf(automationId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'running', devicesTargeted: 1 });
    expect(result).toEqual({ runId: runs[0]!.id });
    expect(executeRunJobs()).toEqual([expect.objectContaining({ runId: runs[0]!.id, targetDeviceIds: [deviceId] })]);
  });

  runDb('a partner-wide automation targets only the device of the active organization', async () => {
    const partner = await createPartner();
    const activeOrg = await createOrganization({ partnerId: partner.id, status: 'active' });
    const suspendedOrg = await createOrganization({ partnerId: partner.id, status: 'suspended' });
    const activeDevice = await seedDevice(activeOrg!.id);
    await seedDevice(suspendedOrg!.id);
    const automationId = await seedAutomation({ orgId: null, partnerId: partner.id }, { type: 'all' });

    const result = await admit(automationId);

    const runs = await runsOf(automationId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'running', devicesTargeted: 1 });
    expect(result).toEqual({ runId: runs[0]!.id });
    expect(executeRunJobs()).toEqual([expect.objectContaining({ runId: runs[0]!.id, targetDeviceIds: [activeDevice] })]);
  });
});

describe('a schedule that is made up for after its minute', () => {
  /** Two devices of one organization that have been in their place for an hour, and the minute five minutes ago. */
  async function lateSchedule(conditions: (deviceIds: string[]) => unknown) {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const deviceIds = [await seedDevice(org!.id), await seedDevice(org!.id)];
    await getTestDb().transaction(async (tx) => {
      // The time that a trigger keeps for the last change of a device's place, set back here.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.update(devices).set({ partnerExportUpdatedAt: new Date(Date.now() - 3_600_000) }).where(inArray(devices.id, deviceIds));
    });
    const automationId = await seedAutomation({ orgId: org!.id, partnerId: null }, conditions(deviceIds));
    const move = async (deviceId: string) => {
      const site = await createSite({ orgId: org!.id });
      await getTestDb().update(devices).set({ siteId: site!.id }).where(eq(devices.id, deviceId));
    };
    return { deviceIds, automationId, move, at: new Date(Date.now() - 5 * 60_000) };
  }

  runDb.each([
    ['named devices', (deviceIds: string[]) => ({ type: 'devices', deviceIds })],
    ['the whole organization', () => ({ type: 'all' })],
  ] as const)('leaves out a device that moved to another site since (%s)', async (_which, conditions) => {
    const { deviceIds: [moved, stayed], automationId, move, at } = await lateSchedule(conditions);
    await move(moved!);
    await admit(automationId, at);
    expect(executeRunJobs().map((job) => job.targetDeviceIds)).toEqual([[stayed]]);
  });

  runDb('starts nothing when every device moved since', async () => {
    const { deviceIds, automationId, move, at } = await lateSchedule((ids) => ({ type: 'devices', deviceIds: ids }));
    for (const id of deviceIds) await move(id);
    expect(await admit(automationId, at)).toEqual({ skipped: 'schedule_targets_all_moved_since' });
    expect(await runsOf(automationId)).toEqual([]);
  });
});

const WEBHOOK_SECRET = 'synthetic-webhook-secret';

async function seedPartnerWebhookAutomation(partnerId: string) {
  const [row] = await getTestDb().insert(automations).values({
    orgId: null,
    partnerId,
    name: `Webhook admission ${randomUUID()}`,
    enabled: true,
    trigger: { type: 'webhook', secret: encryptSecret(WEBHOOK_SECRET) },
    conditions: { type: 'all' },
    actions: [{ type: 'execute_command', command: 'synthetic-webhook-admission' }],
    onFailure: 'stop',
  } as never).returning({ id: automations.id });
  return row!.id;
}

function signedWebhook(automationId: string) {
  const rawBody = JSON.stringify({ ping: true });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${rawBody}`).digest('hex')}`;
  return new Hono()
    .route('/api/v1/automations/webhooks', automationWebhookRoutes)
    .request(`/api/v1/automations/webhooks/${automationId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-breeze-timestamp': timestamp,
        'x-breeze-signature': signature,
        'x-breeze-event-id': randomUUID(),
      },
      body: rawBody,
    });
}

/** The webhook audit entries of an automation; written after the response, so read until present. */
async function webhookAuditEntries(automationId: string) {
  const read = () => getTestDb()
    .select({ orgId: auditLogs.orgId, partnerId: auditLogs.partnerId, result: auditLogs.result, details: auditLogs.details })
    .from(auditLogs)
    .where(and(eq(auditLogs.resourceId, automationId), eq(auditLogs.action, 'automation.trigger.webhook')));
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows = await read();
    if (rows.length > 0) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return read();
}

describe('the webhook of a partner-wide automation and tenant status (real PostgreSQL)', () => {
  runDb('no active target organization: refused as an inactive owner, no run record, a denied entry naming the partner', async () => {
    const partner = await createPartner();
    const suspendedOrg = await createOrganization({ partnerId: partner.id, status: 'suspended' });
    const churnedOrg = await createOrganization({ partnerId: partner.id, status: 'churned' });
    await seedDevice(suspendedOrg!.id);
    await seedDevice(churnedOrg!.id);
    const automationId = await seedPartnerWebhookAutomation(partner.id);

    const res = await signedWebhook(automationId);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Automation owner is not active' });
    expect(await runsOf(automationId)).toEqual([]);
    expect(executeRunJobs()).toEqual([]);
    expect(await webhookAuditEntries(automationId)).toEqual([expect.objectContaining({
      orgId: null,
      partnerId: partner.id,
      result: 'denied',
      details: expect.objectContaining({ triggeredBy: 'webhook', reason: 'no_active_target_organization' }),
    })]);
  });

  runDb('one active organization: accepted, a run for its device only, the entry naming the partner', async () => {
    const partner = await createPartner();
    const activeOrg = await createOrganization({ partnerId: partner.id, status: 'active' });
    const suspendedOrg = await createOrganization({ partnerId: partner.id, status: 'suspended' });
    const activeDevice = await seedDevice(activeOrg!.id);
    await seedDevice(suspendedOrg!.id);
    const automationId = await seedPartnerWebhookAutomation(partner.id);

    const res = await signedWebhook(automationId);

    expect(res.status).toBe(202);
    const runs = await runsOf(automationId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'running', devicesTargeted: 1 });
    expect(executeRunJobs()).toEqual([expect.objectContaining({ runId: runs[0]!.id, targetDeviceIds: [activeDevice] })]);
    expect(await webhookAuditEntries(automationId)).toEqual([expect.objectContaining({
      orgId: null,
      partnerId: partner.id,
      result: 'success',
      details: expect.objectContaining({ runId: runs[0]!.id, devicesTargeted: 1 }),
    })]);
  });
});
