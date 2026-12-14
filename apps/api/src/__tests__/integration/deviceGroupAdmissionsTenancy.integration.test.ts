/**
 * `device_group_admissions` tenancy against real Postgres: forced RLS for
 * `breeze_app`, the deferred owner check (an org group's admission carries
 * that org; a partner group's carries an org of that partner), and the paths
 * that move or erase an organization's devices: device delete, device org
 * move (route and raw UPDATE), org merge and org erasure.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { createAccessToken } from '../../services/jwt';
import { moveOrgRoutes } from '../../routes/devices/moveOrg';
import { deleteDeviceCascade, type DeviceDeletionTx } from '../../services/deviceDeletion';
import { executeOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { createPartner, createOrganization } from './db-utils';
import { withMoveOrgStepUpGrant } from './moveOrgStepUpFixture';
import { getTestDb } from './setup';
import {
  admit,
  insertPartnerGroup,
  readAdmissions,
  seedAdmissionsFixture,
  type AdmissionsFixture,
} from './deviceGroupAdmissionsFixtures';

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

const errorText = (err: unknown) => JSON.stringify(err) + String((err as { cause?: unknown })?.cause ?? '');

async function insertInTransaction(groupId: string, deviceId: string, orgId: string): Promise<{ inserted: boolean; err: unknown }> {
  let inserted = false;
  const err = await withSystemDbAccessContext(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
        VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
      `);
      inserted = true;
    });
  }).then(() => null, (e: unknown) => e);
  return { inserted, err };
}

async function moveThroughRoute(f: AdmissionsFixture) {
  const token = await createAccessToken({
    sub: f.env.user.id,
    email: f.env.user.email,
    roleId: f.env.role.id,
    orgId: null,
    partnerId: f.partnerId,
    scope: 'partner',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: 'it-session',
  });
  const app = new Hono();
  app.route('/devices', moveOrgRoutes);
  return app.request(`/devices/${f.deviceId}/move-org`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(await withMoveOrgStepUpGrant(token, f.deviceId, { orgId: f.targetOrgId, siteId: f.targetSiteId })),
  });
}

/** The moving device holds an org-group and a partner-group admission; a stayer and a target-org device hold one each. */
async function admitAll(f: AdmissionsFixture) {
  await admit(f.sourceGroupId, f.deviceId, f.sourceOrgId, f.userId);
  await admit(f.partnerGroupId, f.deviceId, f.sourceOrgId, f.userId);
  await admit(f.sourceGroupId, f.stayerId, f.sourceOrgId, f.userId);
  await admit(f.targetGroupId, f.targetDeviceId, f.targetOrgId, f.userId);
}

async function expectOnlyMovingDeviceLostAdmissions(f: AdmissionsFixture) {
  expect(await readAdmissions(f.deviceId), 'the moved device keeps no admission').toEqual([]);
  expect(await readAdmissions(f.stayerId)).toEqual([{ groupId: f.sourceGroupId, deviceId: f.stayerId, orgId: f.sourceOrgId }]);
  expect(await readAdmissions(f.targetDeviceId)).toEqual([{ groupId: f.targetGroupId, deviceId: f.targetDeviceId, orgId: f.targetOrgId }]);
}

describe('device_group_admissions row-level security', () => {
  it('an org user cannot insert an admission for another org\'s device (42501)', async () => {
    const f = await seedAdmissionsFixture();
    const err = await withDbAccessContext(orgContext(f.sourceOrgId), () => db.execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${f.targetGroupId}::uuid, ${f.targetDeviceId}::uuid, ${f.targetOrgId}::uuid, 'admitted', 1)
    `)).then(() => null, (e: unknown) => e);
    expect(err).toBeTruthy();
    expect(errorText(err)).toContain('42501');
    expect(await readAdmissions(f.targetDeviceId)).toEqual([]);
  });

  it('an org user reads its own organization\'s admissions only', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    const seen = await withDbAccessContext(orgContext(f.sourceOrgId), () => db.execute<{ device_id: string }>(sql`
      SELECT device_id FROM device_group_admissions WHERE device_id IN (${f.deviceId}::uuid, ${f.stayerId}::uuid, ${f.targetDeviceId}::uuid)
    `));
    expect(new Set(seen.map((r) => r.device_id))).toEqual(new Set([f.deviceId, f.stayerId]));
  });

  it('a context with no organization sees and changes nothing', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    const none: DbAccessContext = { scope: 'organization', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [], userId: null };
    const deleted = await withDbAccessContext(none, () => db.execute(sql`
      DELETE FROM device_group_admissions WHERE device_id = ${f.deviceId}::uuid RETURNING device_id
    `));
    expect(deleted).toHaveLength(0);
    expect(await readAdmissions(f.deviceId)).toHaveLength(2);
  });
});

describe('device_group_admissions owner integrity', () => {
  it('an admission of a partner group carrying an org of another partner fails at commit', async () => {
    const f = await seedAdmissionsFixture();
    const foreign = await createPartner();
    const foreignGroupId = await insertPartnerGroup(foreign.id);
    const { inserted, err } = await insertInTransaction(foreignGroupId, f.deviceId, f.sourceOrgId);
    expect(inserted, 'the INSERT itself succeeds; the commit rejects the owner').toBe(true);
    expect(errorText(err)).toContain('23503');
    expect(errorText(err)).toContain('device_group_admissions_group_owner_check');
    expect(await readAdmissions(f.deviceId)).toEqual([]);
  });

  it('an admission of a partner group carrying an org of that partner commits', async () => {
    const f = await seedAdmissionsFixture();
    const { err } = await insertInTransaction(f.partnerGroupId, f.deviceId, f.sourceOrgId);
    expect(err).toBeNull();
    expect(await readAdmissions(f.deviceId)).toEqual([{ groupId: f.partnerGroupId, deviceId: f.deviceId, orgId: f.sourceOrgId }]);
  });

  it('an org group\'s admission must carry the group\'s org', async () => {
    const f = await seedAdmissionsFixture();
    // The target org's own device, stamped with its own org, naming the source org's group.
    const { inserted, err } = await insertInTransaction(f.sourceGroupId, f.targetDeviceId, f.targetOrgId);
    expect(inserted).toBe(true);
    expect(errorText(err)).toContain('23503');
    expect(errorText(err)).toContain('device_group_admissions_group_owner_check');
    expect(await readAdmissions(f.targetDeviceId)).toEqual([]);
  });

  it('an admission must carry its device\'s org', async () => {
    const f = await seedAdmissionsFixture();
    const { inserted, err } = await insertInTransaction(f.targetGroupId, f.deviceId, f.targetOrgId);
    expect(inserted).toBe(true);
    expect(errorText(err)).toContain('23503');
    expect(errorText(err)).toContain('device_group_admissions_device_org_fk');
  });

  it('moving an org group to another org while admissions in the old org remain fails at commit', async () => {
    const f = await seedAdmissionsFixture();
    await admit(f.sourceGroupId, f.deviceId, f.sourceOrgId);
    let updated = false;
    const err = await withSystemDbAccessContext(async () => {
      await db.transaction(async (tx) => {
        // Memberships would block too; this group has none, so only the admission is in the way.
        await tx.execute(sql`UPDATE device_groups SET org_id = ${f.targetOrgId}::uuid WHERE id = ${f.sourceGroupId}::uuid`);
        updated = true;
      });
    }).then(() => null, (e: unknown) => e);
    expect(updated).toBe(true);
    expect(errorText(err)).toContain('23503');
    expect(errorText(err)).toContain('device_group_admissions_group_owner_check');
  });

  it('deleting a group deletes its admissions', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    await getTestDb().execute(sql`DELETE FROM device_groups WHERE id = ${f.partnerGroupId}::uuid`);
    expect(await readAdmissions(f.deviceId)).toEqual([{ groupId: f.sourceGroupId, deviceId: f.deviceId, orgId: f.sourceOrgId }]);
  });

  it('the deciding user\'s erasure never blocks: decided_by is ON DELETE SET NULL', async () => {
    const [fk] = await getTestDb().execute<{ confdeltype: string }>(sql`
      SELECT confdeltype FROM pg_constraint WHERE conname = 'device_group_admissions_decided_by_fkey'
    `);
    expect(fk?.confdeltype, 'decided_by is ON DELETE SET NULL').toBe('n');
  });
});

describe('device_group_admissions follow the device and the organization', () => {
  it('device delete cascades the admission', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      await deleteDeviceCascade(tx as unknown as DeviceDeletionTx, f.deviceId);
    }));
    await expectOnlyMovingDeviceLostAdmissions(f);
  });

  it('a device org move through the route deletes the device\'s admissions', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    const res = await moveThroughRoute(f);
    expect(res.status, await res.clone().text()).toBe(200);
    await expectOnlyMovingDeviceLostAdmissions(f);
  });

  it('a raw UPDATE of the device\'s org as breeze_app deletes the device\'s admissions', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE devices SET org_id = ${f.targetOrgId}::uuid, site_id = ${f.targetSiteId}::uuid WHERE id = ${f.deviceId}::uuid
    `));
    await expectOnlyMovingDeviceLostAdmissions(f);
  });

  it('a device org move to another partner deletes its partner-group admission', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    const other = await createPartner();
    const otherOrg = await createOrganization({ partnerId: other.id });
    const [site] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO sites (org_id, name) VALUES (${otherOrg.id}::uuid, 'adm-other') RETURNING id
    `);
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE devices SET org_id = ${otherOrg.id}::uuid, site_id = ${site!.id}::uuid WHERE id = ${f.deviceId}::uuid
    `));
    expect(await readAdmissions(f.deviceId)).toEqual([]);
  });

  it('an org merge repoints admissions and keeps them', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      await executeOrgMerge({
        loserOrgId: f.sourceOrgId,
        survivorOrgId: f.targetOrgId,
        partnerId: f.partnerId,
        performedBy: f.userId,
        performedByEmail: f.env.user.email,
      });
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }
    expect(await readAdmissions(f.deviceId)).toEqual(
      [
        { groupId: f.sourceGroupId, deviceId: f.deviceId, orgId: f.targetOrgId },
        { groupId: f.partnerGroupId, deviceId: f.deviceId, orgId: f.targetOrgId },
      ].sort((a, b) => a.groupId.localeCompare(b.groupId)),
    );
    expect(await readAdmissions(f.stayerId)).toEqual([{ groupId: f.sourceGroupId, deviceId: f.stayerId, orgId: f.targetOrgId }]);
    expect(await readAdmissions(f.targetDeviceId)).toEqual([{ groupId: f.targetGroupId, deviceId: f.targetDeviceId, orgId: f.targetOrgId }]);
  }, 60_000);

  it('org erasure (cascadeDeleteOrg) deletes admissions', async () => {
    const f = await seedAdmissionsFixture();
    await admitAll(f);
    await cascadeDeleteOrg(f.sourceOrgId, f.userId);
    expect(await readAdmissions(f.deviceId)).toEqual([]);
    expect(await readAdmissions(f.stayerId)).toEqual([]);
    expect(await readAdmissions(f.targetDeviceId)).toEqual([{ groupId: f.targetGroupId, deviceId: f.targetDeviceId, orgId: f.targetOrgId }]);
  }, 60_000);
});
