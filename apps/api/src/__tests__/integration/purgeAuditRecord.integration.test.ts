// A purged device leaves one row in the audit log and nothing else. The row is
// written in the transaction of the deletion: no deletion without its record.
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';

import { withSystemDbAccessContext, db } from '../../db';
import {
  auditLogs, configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, devices,
} from '../../db/schema';
import { processDeviceBulkPurgeJob, type DeviceBulkPurgeJobPayload } from '../../jobs/deviceBulkPurge';
import { runRemovedDevicePurgeOnce } from '../../jobs/removedDevicePurge';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const DAY_MS = 24 * 60 * 60 * 1000;
const FAULT = 'purge_audit_record_test_fault';

async function seedRemovedDevice() {
  const testDb = getTestDb();
  const partner = await createPartner({ status: 'active' });
  const org = await createOrganization({ partnerId: partner.id, status: 'active' });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const suffix = randomUUID().slice(0, 8);
  const [device] = await testDb.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `purge-record-${suffix}`, hostname: `purge-record-${suffix}`, osType: 'windows',
    osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'decommissioned',
    decommissionedAt: new Date(Date.now() - 10 * DAY_MS), agentTokenHash: createHash('sha256').update(suffix).digest('hex'), enrolledAt: new Date(),
  }).returning();
  await testDb.insert(deviceCommands).values({
    deviceId: device!.id, type: 'self_uninstall', payload: { removeConfig: true }, status: 'completed', targetRole: 'agent',
    uninstallReasons: ['device_remove'], completedAt: new Date(),
  });
  return { partner, org, user, device: device! };
}

const deviceExists = async (id: string) => (await getTestDb().select({ id: devices.id }).from(devices).where(eq(devices.id, id))).length > 0;
const records = (id: string) => getTestDb().select().from(auditLogs)
  .where(and(eq(auditLogs.resourceId, id), eq(auditLogs.action, 'device.permanent_delete')));
/** The database refuses the audit row of this one device. */
const refuseRecordOf = (id: string) => getTestDb().execute(sql.raw(
  `ALTER TABLE audit_logs ADD CONSTRAINT ${FAULT} CHECK (resource_id IS DISTINCT FROM '${id}') NOT VALID`));

afterEach(async () => {
  if (process.env.DATABASE_URL) await getTestDb().execute(sql.raw(`ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS ${FAULT}`));
});

describe('a purged device and its audit row', () => {
  type World = Awaited<ReturnType<typeof seedRemovedDevice>>;
  const bulk = (world: World) => processDeviceBulkPurgeJob({
    name: 'device-bulk-purge-v2', id: `device-bulk-purge-v2-${randomUUID()}`,
    data: {
      jobId: randomUUID(), targets: [{ deviceId: world.device.id, orgId: world.org.id, hostname: world.device.hostname }],
      authorization: { version: 1, siteAccess: { mode: 'unrestricted' } },
      actorUserId: world.user.id, actorEmail: world.user.email, partnerId: world.partner.id,
    } satisfies DeviceBulkPurgeJobPayload,
    updateProgress: async () => {},
  } as never);
  const retention = async (world: World) => {
    await withSystemDbAccessContext(async () => {
      const [policy] = await db.insert(configurationPolicies).values({
        orgId: null, partnerId: world.partner.id, name: `device_lifecycle ${randomUUID()}`, status: 'active',
      }).returning();
      await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy!.id, featureType: 'device_lifecycle', inlineSettings: { purgeRemovedAfterDays: 7 },
      });
      await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'partner', targetId: world.partner.id, priority: 0 });
    });
    return runRemovedDevicePurgeOnce();
  };

  dbCase('bulk purge: no deletion when its record cannot be written', async () => {
    const world = await seedRemovedDevice();
    await refuseRecordOf(world.device.id);
    expect(await bulk(world)).toEqual({ purged: [], skipped: [{ deviceId: world.device.id, code: 'ERROR' }] });
    expect(await deviceExists(world.device.id)).toBe(true);
  });

  dbCase('bulk purge: one record per deleted device', async () => {
    const world = await seedRemovedDevice();
    expect(await bulk(world)).toMatchObject({ purged: [world.device.id] });
    expect(await deviceExists(world.device.id)).toBe(false);
    const rows = await records(world.device.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'user', actorId: world.user.id, resourceName: world.device.hostname, orgId: world.org.id,
      details: { bulk: true, force: false, uninstallState: 'completed' },
    });
  });

  dbCase('retention: no deletion when its record cannot be written, and the next run does both', async () => {
    const world = await seedRemovedDevice();
    await refuseRecordOf(world.device.id);
    expect((await retention(world)).failed).toBeGreaterThanOrEqual(1);
    expect(await deviceExists(world.device.id)).toBe(true);

    await getTestDb().execute(sql.raw(`ALTER TABLE audit_logs DROP CONSTRAINT ${FAULT}`));
    await runRemovedDevicePurgeOnce();
    expect(await deviceExists(world.device.id)).toBe(false);
    expect(await records(world.device.id)).toHaveLength(1);
  });
});
