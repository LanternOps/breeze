/**
 * #14024: a run of a standalone automation that reaches no device is recorded
 * as `skipped` with its reason, never as a success. Real Postgres.
 */
import './setup';

import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { automationRuns, automations, deviceGroups } from '../../db/schema';
import { createAutomationRunRecord, executeAutomationRun } from '../../services/automationRuntime';
import { admit, insertPartnerGroup, seedAdmissionsFixture } from './deviceGroupAdmissionsFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const addMember = (groupId: string, deviceId: string, orgId: string) => getTestDb().execute(sql`
  INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
  VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, 'dynamic_rule')
  ON CONFLICT DO NOTHING
`);

async function run(owner: { orgId: string } | { partnerId: string }, groupIds: string[]) {
  const [automation] = await getTestDb().insert(automations).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    name: 'No devices',
    trigger: { type: 'manual' },
    conditions: { type: 'groups', groupIds },
    actions: [{ type: 'execute_command', command: 'hostname' }],
    onFailure: 'stop',
  }).returning();
  const created = await withSystemDbAccessContext(() =>
    createAutomationRunRecord({ automation: automation!, triggeredBy: 'manual:test' }));
  // The queued job finds a run that is over.
  const outcome = created.run.status === 'skipped' ? await executeAutomationRun(created.run.id, created.targetDeviceIds) : null;
  const [row] = await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, created.run.id));
  return { row: row!, outcome, log: JSON.stringify(row!.logs) };
}

describe('a run that reaches no device (#14024)', () => {
  runDb('a reviewed group with a member and nobody admitted: skipped, no_admitted_members, with the count', async () => {
    const f = await seedAdmissionsFixture();
    await addMember(f.sourceGroupId, f.deviceId, f.sourceOrgId);

    const { row, outcome, log } = await run({ orgId: f.sourceOrgId }, [f.sourceGroupId]);
    expect(row).toMatchObject({
      status: 'skipped', skipReason: 'no_admitted_members', devicesNotAdmitted: 1, devicesTargeted: 0, completedAt: expect.any(Date),
    });
    expect(outcome?.status).toBe('skipped');
    expect(log).toContain('no device of it is admitted yet');
    // The group has a member, so the log does not deny it.
    expect(log).not.toContain('no members');
  });

  runDb('the same group runs once a device is admitted', async () => {
    const f = await seedAdmissionsFixture();
    await addMember(f.sourceGroupId, f.deviceId, f.sourceOrgId);
    await admit(f.sourceGroupId, f.deviceId, f.sourceOrgId, f.userId);

    const { row } = await run({ orgId: f.sourceOrgId }, [f.sourceGroupId]);
    expect(row).toMatchObject({ status: 'running', skipReason: null, devicesTargeted: 1 });
  });

  runDb('an ordinary empty group: skipped, no_target_devices', async () => {
    const f = await seedAdmissionsFixture();
    const [group] = await getTestDb().insert(deviceGroups)
      .values({ orgId: f.sourceOrgId, name: 'Empty', type: 'static' }).returning();

    const { row, log } = await run({ orgId: f.sourceOrgId }, [group!.id]);
    expect(row).toMatchObject({ status: 'skipped', skipReason: 'no_target_devices', devicesNotAdmitted: null });
    expect(log).toContain('no members');

    // Beside an empty reviewed group the reason stays the general one.
    await addMember(f.sourceGroupId, f.deviceId, f.sourceOrgId);
    expect((await run({ orgId: f.sourceOrgId }, [group!.id, f.sourceGroupId])).row.skipReason).toBe('no_target_devices');
  });

  runDb('a partner-wide automation on an empty partner-wide group is skipped too', async () => {
    const f = await seedAdmissionsFixture();
    const { row } = await run({ partnerId: f.partnerId }, [await insertPartnerGroup(f.partnerId)]);
    expect(row).toMatchObject({ status: 'skipped', skipReason: 'no_target_devices' });
  });
});
