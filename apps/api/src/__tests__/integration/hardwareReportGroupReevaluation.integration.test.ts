/**
 * #13916: a dynamic group whose rule reads a `hardware.*` field follows the
 * hardware report. Real Postgres under the agent's org-scoped RLS context,
 * real Redis and BullMQ queue, the real filter engine and the real job body
 * (`runDeviceGroupReevaluationJob`, what the worker runs):
 *
 *   1. a report that lowers RAM below the rule's threshold queues a job naming
 *      the changed fields, and running it adds the device; a report that raises
 *      it queues a job that removes the device;
 *   2. a report that changes no filterable value queues nothing, while one that
 *      does still queues (positive control in the same test);
 *   3. the job carries only the changed field, so a group on another hardware
 *      field is not touched by it.
 */
import './setup';

import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import {
  deviceGroupReevaluationJobId,
  getDeviceGroupReevaluationQueue,
  runDeviceGroupReevaluationJob,
} from '../../jobs/deviceGroupJobs';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../../services/filterEngine';
import { inventoryRoutes } from '../../routes/agents/inventory';
import { setupTestEnvironment } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const LOW_RAM: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hardware.ramTotalMb', operator: 'lessThan', value: 16384 }],
};

/** The RLS context agentAuthMiddleware gives an org-scoped agent route. */
function agentRequestContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: null };
}

async function seedDevice(orgId: string, siteId: string): Promise<{ id: string; agentId: string }> {
  const agentId = `agent-hw-${randomUUID()}`;
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(devices)
      .values({
        orgId, siteId, agentId, hostname: `hw-${agentId.slice(-8)}`,
        osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
      })
      .returning({ id: devices.id });
    return { id: row!.id, agentId };
  });
}

async function seedDynamicGroup(orgId: string, filter: FilterConditionGroup): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(deviceGroups)
      .values({
        orgId,
        name: `hw ${randomUUID().slice(0, 8)}`,
        type: 'dynamic',
        filterConditions: filter,
        // Derived exactly as the group routes derive it on save.
        filterFieldsUsed: extractFieldsFromFilter(filter),
      })
      .returning({ id: deviceGroups.id });
    return row!.id;
  });
}

async function memberDeviceIds(groupId: string): Promise<string[]> {
  const rows = await withSystemDbAccessContext(() =>
    db.select({ deviceId: deviceGroupMemberships.deviceId })
      .from(deviceGroupMemberships)
      .where(eq(deviceGroupMemberships.groupId, groupId)));
  return rows.map((row) => row.deviceId).sort();
}

/** Sends a hardware report through the real handler, inside the agent's request context. */
async function reportHardware(orgId: string, agentId: string, body: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('agent', { orgId, agentId, role: 'agent' });
    await next();
  });
  app.route('/agents', inventoryRoutes);
  const res = await withDbAccessContext(agentRequestContext(orgId), async () =>
    app.request(`/agents/${agentId}/hardware`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
  expect(res.status).toBe(200);
}

async function awaitQueuedJob(deviceId: string) {
  const queue = getDeviceGroupReevaluationQueue();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = await queue.getJob(deviceGroupReevaluationJobId(deviceId));
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no re-evaluation job was enqueued for device ${deviceId}`);
}

async function expectNoQueuedJob(deviceId: string) {
  // The enqueue runs after the request commits; give it time to have happened.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await getDeviceGroupReevaluationQueue().getJob(deviceGroupReevaluationJobId(deviceId))).toBeUndefined();
}

describe('hardware reports re-evaluate dynamic groups on hardware fields (#13916)', () => {
  afterEach(async () => {
    await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
  });

  runDb('a device joins a low-RAM group when a report lowers its RAM and leaves it when a report raises it', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const groupId = await seedDynamicGroup(orgId, LOW_RAM);
    const device = await seedDevice(orgId, env.site.id);

    // First report: no hardware row yet, so every reported filterable field changed.
    await reportHardware(orgId, device.agentId, { manufacturer: 'Contoso', cpuModel: 'Test CPU', ramTotalMb: 8192 });
    const added = await awaitQueuedJob(device.id);
    expect(added.data).toMatchObject({ eventType: 'device.updated', orgId, reason: 'hardware_inventory_change' });
    expect([...added.data.changedFields].sort()).toEqual(['hardware.cpuModel', 'hardware.manufacturer', 'hardware.ramTotalMb']);
    // The report only queues; membership changes when the job runs.
    expect(await memberDeviceIds(groupId)).toEqual([]);
    await runDeviceGroupReevaluationJob(added.data);
    expect(await memberDeviceIds(groupId)).toEqual([device.id]);
    await added.remove();

    // Upgrade to 32 GB: only RAM changed.
    await reportHardware(orgId, device.agentId, { manufacturer: 'Contoso', cpuModel: 'Test CPU', ramTotalMb: 32768 });
    const removed = await awaitQueuedJob(device.id);
    expect(removed.data.changedFields).toEqual(['hardware.ramTotalMb']);
    await runDeviceGroupReevaluationJob(removed.data);
    expect(await memberDeviceIds(groupId)).toEqual([]);
  }, 30_000);

  runDb('an unchanged report queues nothing; a changed one still does', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    await seedDynamicGroup(orgId, LOW_RAM);
    const device = await seedDevice(orgId, env.site.id);
    const report = { manufacturer: 'Contoso', model: 'M1', cpuCores: 4, ramTotalMb: 8192, biosVersion: '1.0' };

    await reportHardware(orgId, device.agentId, report);
    await (await awaitQueuedJob(device.id)).remove();

    // Same filterable values; a field no rule can read changed.
    await reportHardware(orgId, device.agentId, { ...report, biosVersion: '1.1', cpuThreads: 8 });
    await expectNoQueuedJob(device.id);

    // Positive control on the same device.
    await reportHardware(orgId, device.agentId, { ...report, cpuCores: 8 });
    expect((await awaitQueuedJob(device.id)).data.changedFields).toEqual(['hardware.cpuCores']);
  }, 30_000);

  runDb('a job for a RAM change leaves a group on another hardware field as it was', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const contosoGroupId = await seedDynamicGroup(orgId, {
      operator: 'AND',
      conditions: [{ field: 'hardware.manufacturer', operator: 'equals', value: 'Contoso' }],
    });
    const device = await seedDevice(orgId, env.site.id);

    await reportHardware(orgId, device.agentId, { manufacturer: 'Contoso', ramTotalMb: 8192 });
    const first = await awaitQueuedJob(device.id);
    await runDeviceGroupReevaluationJob(first.data);
    expect(await memberDeviceIds(contosoGroupId)).toEqual([device.id]);
    await first.remove();

    // Simulate a membership the manufacturer group would no longer compute, then
    // send a RAM-only change: the job must not evaluate the manufacturer group.
    await withSystemDbAccessContext(() =>
      db.delete(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, contosoGroupId)));
    await reportHardware(orgId, device.agentId, { manufacturer: 'Contoso', ramTotalMb: 16384 });
    const ramOnly = await awaitQueuedJob(device.id);
    expect(ramOnly.data.changedFields).toEqual(['hardware.ramTotalMb']);
    await runDeviceGroupReevaluationJob(ramOnly.data);
    expect(await memberDeviceIds(contosoGroupId)).toEqual([]);
  }, 30_000);
});
