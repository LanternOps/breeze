/**
 * A changed peripheral policy asks for delivery only once the change is
 * committed (#15924). Queued inside the request's transaction, the worker could
 * read the old row, find nothing to send, and leave the change to the
 * 15-minute sweep. Real Postgres and Redis.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devices, peripheralPolicies } from '../../db/schema';
import { getPeripheralPolicyDistributionQueue } from '../../jobs/peripheralJobs';
import { peripheralControlRoutes } from '../../routes/peripheralControl';
import { schedulePeripheralPolicyDevicesAfterCommit } from '../../services/peripheralPolicyDelivery';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
  const [device] = await getTestDb().insert(devices).values({
    orgId: env.organization.id,
    siteId: env.site.id,
    agentId: `agent-15924-${randomUUID()}`,
    hostname: 'usb-box',
    osType: 'windows',
    osVersion: '11',
    architecture: 'amd64',
    agentVersion: '1.0.0',
    status: 'online',
  }).returning({ id: devices.id });
  const [policy] = await getTestDb().insert(peripheralPolicies).values({
    orgId: env.organization.id,
    name: 'USB storage',
    deviceClass: 'storage',
    action: 'alert',
    targetType: 'organization',
    createdBy: env.user.id,
  }).returning();
  return { env, deviceId: device!.id, policy: policy! };
}

/** The policy's committed action at the moment each delivery job is queued. */
function watchQueue(policyId: string) {
  const queue = getPeripheralPolicyDistributionQueue();
  const add = queue.add.bind(queue);
  const seen: Array<{ reason: string; committedAction: string }> = [];
  vi.spyOn(queue, 'add').mockImplementation(async (name, data, opts) => {
    // The test connection is outside the request, so it reads committed rows only.
    const [row] = await getTestDb().select({ action: peripheralPolicies.action })
      .from(peripheralPolicies).where(eq(peripheralPolicies.id, policyId));
    seen.push({ reason: (data as { reason: string }).reason, committedAction: row!.action });
    return add(name, data, opts);
  });
  return seen;
}

describe('peripheral policy change delivery (#15924)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('queues the delivery after the change made through the route is committed', async () => {
    const { env, deviceId, policy } = await seed();
    const queued = watchQueue(policy.id);
    const app = new Hono();
    app.route('/peripherals', peripheralControlRoutes);

    const res = await app.request('/peripherals/policies', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: policy.id, name: policy.name, deviceClass: 'storage', action: 'block', targetType: 'organization' }),
    });

    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(queued).toHaveLength(1));
    expect(queued[0]).toEqual({ reason: 'policy-updated', committedAction: 'block' });
    await vi.waitFor(async () =>
      expect(await getPeripheralPolicyDistributionQueue().getJob(`policy-reconciliation-${deviceId}`)).toBeTruthy());
  });

  it('queues nothing when the change is rolled back', async () => {
    const { deviceId, policy } = await seed();
    const queued = watchQueue(policy.id);

    await expect(runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      schedulePeripheralPolicyDevicesAfterCommit([deviceId], 'policy-updated');
      throw new Error('rolled back');
    }))).rejects.toThrow('rolled back');

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(queued).toEqual([]);
  });
});
