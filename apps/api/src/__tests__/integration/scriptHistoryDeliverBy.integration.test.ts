/**
 * #13116 — GET /devices/:id/scripts returns `deliverBy` for a run that is still
 * queued for delivery. Real Postgres: the property lives in the correlated
 * subquery (command type/status, execution status, the payload executionId
 * join), none of which a mocked `db.select` executes.
 */
import './setup';
import { randomUUID } from 'crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { withSystemDbAccessContext } from '../../db';
import { getTestDb } from './setup';
import { deviceCommands, devices, scriptExecutions, scripts } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { dispatchScriptToDevice } from '../../services/scriptDispatch';
import { listDeviceScriptExecutions } from '../../routes/devices/scripts';

async function seedDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site!.id, agentId: randomUUID(), hostname: `deliverby-${randomUUID().slice(0, 8)}`,
    osType: 'linux', osVersion: '24.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
    enrolledAt: new Date(),
  }).returning();
  const [script] = await getTestDb().insert(scripts).values({
    orgId: org.id, name: `deliverby-${randomUUID().slice(0, 8)}`, osTypes: ['linux'], language: 'bash',
    content: '#!/bin/bash\necho ok', runAs: 'system', timeoutSeconds: 300,
  }).returning();
  return { device: device!, script: script! };
}

async function queueRun(d: Awaited<ReturnType<typeof seedDevice>>) {
  const { device, script } = d;
  const result = await withSystemDbAccessContext(() => dispatchScriptToDevice({
    device: {
      id: device.id, orgId: device.orgId, osType: device.osType, status: device.status,
      agentId: null as unknown as string, hostname: device.hostname, siteId: device.siteId,
      customFields: device.customFields,
    },
    source: { kind: 'saved', script },
    triggerType: 'manual',
  }));
  if (!result.ok || !result.executionId) throw new Error(`dispatch failed: ${JSON.stringify(result)}`);
  return { executionId: result.executionId, commandId: result.commandId };
}

const list = (deviceId: string) => withSystemDbAccessContext(() => listDeviceScriptExecutions(deviceId));

describe('device script history deliverBy (#13116)', () => {
  it('returns each queued run its own command deadline, and null once delivered or finished', async () => {
    const seeded = await seedDevice();
    const a = await queueRun(seeded);
    const b = await queueRun(seeded);
    const deadlineA = new Date(Date.now() + 3 * 24 * 3600 * 1000);
    const deadlineB = new Date(Date.now() + 5 * 24 * 3600 * 1000);
    const db = getTestDb();
    await db.update(deviceCommands).set({ deliverBy: deadlineA }).where(eq(deviceCommands.id, a.commandId));
    await db.update(deviceCommands).set({ deliverBy: deadlineB }).where(eq(deviceCommands.id, b.commandId));

    const byId = async () => new Map((await list(seeded.device.id)).map((r) => [r.id, r.deliverBy]));

    let rows = await byId();
    expect(rows.get(a.executionId)).toBe(deadlineA.toISOString());
    expect(rows.get(b.executionId)).toBe(deadlineB.toISOString());

    // Delivered: the command is no longer pending.
    await db.update(deviceCommands).set({ status: 'sent' }).where(eq(deviceCommands.id, a.commandId));
    // Finished: the execution is terminal while its command row still reads pending.
    await db.update(scriptExecutions).set({ status: 'failed' }).where(eq(scriptExecutions.id, b.executionId));

    rows = await byId();
    expect(rows.get(a.executionId)).toBeNull();
    expect(rows.get(b.executionId)).toBeNull();
  });

  it('is null for a legacy command with no deadline', async () => {
    const seeded = await seedDevice();
    const run = await queueRun(seeded);
    await getTestDb().update(deviceCommands).set({ deliverBy: null }).where(eq(deviceCommands.id, run.commandId));
    const row = (await list(seeded.device.id)).find((r) => r.id === run.executionId);
    expect(row?.deliverBy).toBeNull();
  });
});
