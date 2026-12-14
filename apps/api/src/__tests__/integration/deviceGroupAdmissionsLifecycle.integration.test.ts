/**
 * Server-controlled events end a device's group admissions without review,
 * against real Postgres: decommission (service path, Quick Support end and a
 * raw status UPDATE), a site move out of a site-bound group's site, a group's
 * site change, an organization leaving its partner, and the device org-move
 * route. The service paths delete the rows themselves and write
 * `device_group.admission.ended` with a system actor and the cause; the
 * database triggers end them for every other writer.
 */
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroups, supportSessions } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { moveOrgRoutes } from '../../routes/devices/moveOrg';
import { decommissionDeviceInTransaction, type DeviceDecommissionTx } from '../../services/deviceDecommission';
import { endSupportSession } from '../../services/quickSupportEnd';
import { moveDeviceToSite } from '../../services/deviceSiteMove';
import { updateOrgDeviceGroup, type OrgDeviceGroupRow } from '../../services/deviceGroupSave';
import { generateSupportCode, hashSupportCode, SUPPORT_CODE_TTL_MINUTES, SUPPORT_SESSION_HARD_CAP_HOURS } from '../../services/quickSupportCode';
import { ADMISSION_ENDED_ACTION } from '../../services/deviceGroupAdmissionEnd';
import { createPartner } from './db-utils';
import { withMoveOrgStepUpGrant } from './moveOrgStepUpFixture';
import { getTestDb } from './setup';
import {
  admit,
  insertOrgGroup,
  readAdmissions,
  seedAdmissionsFixture,
  type AdmissionsFixture,
} from './deviceGroupAdmissionsFixtures';

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

type EndedAudit = { actor_type: string; org_id: string; resource_id: string; details: Record<string, unknown> };

async function endedAudits(deviceId: string): Promise<EndedAudit[]> {
  return getTestDb().execute<EndedAudit>(sql`
    SELECT actor_type, org_id, resource_id, details FROM audit_logs
     WHERE action = ${ADMISSION_ENDED_ACTION} AND details->>'deviceId' = ${deviceId}
     ORDER BY resource_id
  `) as unknown as Promise<EndedAudit[]>;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

/** Audits are written after commit; wait for exactly `count`, then check no more arrive. */
async function waitForEndedAudits(deviceId: string, count: number): Promise<EndedAudit[]> {
  if (count > 0) {
    await vi.waitFor(async () => {
      expect((await endedAudits(deviceId)).length).toBeGreaterThanOrEqual(count);
    }, { timeout: 5_000, interval: 50 });
  }
  await settle();
  const rows = await endedAudits(deviceId);
  expect(rows).toHaveLength(count);
  return rows;
}

/** The moving device holds an org-group and a partner-group admission; a stayer holds one. */
async function admitDeviceAndStayer(f: AdmissionsFixture) {
  await admit(f.sourceGroupId, f.deviceId, f.sourceOrgId, f.userId);
  await admit(f.partnerGroupId, f.deviceId, f.sourceOrgId, f.userId);
  await admit(f.sourceGroupId, f.stayerId, f.sourceOrgId, f.userId);
}

describe('decommission ends admissions', () => {
  it('decommissioning a device (service path and a raw status UPDATE) deletes its admissions; the service path writes device_group.admission.ended', async () => {
    const f = await seedAdmissionsFixture();
    await admitDeviceAndStayer(f);

    await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      await decommissionDeviceInTransaction(tx as unknown as DeviceDecommissionTx, { deviceId: f.deviceId, queueUninstall: false, actorUserId: f.userId });
    }));
    expect(await readAdmissions(f.deviceId)).toEqual([]);
    const audits = await waitForEndedAudits(f.deviceId, 2);
    for (const audit of audits) {
      expect(audit).toMatchObject({ actor_type: 'system', org_id: f.sourceOrgId, details: { deviceId: f.deviceId, cause: 'device_decommissioned', state: 'admitted' } });
    }
    expect(new Set(audits.map((a) => a.resource_id))).toEqual(new Set([f.sourceGroupId, f.partnerGroupId]));
    expect(await readAdmissions(f.stayerId), 'another device keeps its admission').toHaveLength(1);

    // Any other writer of devices.status: the trigger ends them, with no audit of its own.
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${f.stayerId}::uuid`));
    expect(await readAdmissions(f.stayerId)).toEqual([]);
    await waitForEndedAudits(f.stayerId, 0);
  });

  it('a decommission that rolls back keeps the admissions and writes no audit row', async () => {
    const f = await seedAdmissionsFixture();
    await admitDeviceAndStayer(f);
    await expect(withSystemDbAccessContext(() => db.transaction(async (tx) => {
      await decommissionDeviceInTransaction(tx as unknown as DeviceDecommissionTx, { deviceId: f.deviceId, queueUninstall: false, actorUserId: f.userId });
      throw new Error('rolled back on purpose');
    }))).rejects.toThrow('rolled back on purpose');
    expect(await readAdmissions(f.deviceId)).toHaveLength(2);
    await waitForEndedAudits(f.deviceId, 0);
  });

  it('a status change other than decommission keeps admissions', async () => {
    const f = await seedAdmissionsFixture();
    await admitDeviceAndStayer(f);
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE devices SET status = 'online' WHERE id = ${f.deviceId}::uuid`));
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE devices SET status = 'maintenance' WHERE id = ${f.deviceId}::uuid`));
    expect(await readAdmissions(f.deviceId)).toHaveLength(2);
  });

  it('ending a support session that decommissions the device deletes its admissions', async () => {
    const f = await seedAdmissionsFixture();
    await admitDeviceAndStayer(f);
    const now = Date.now();
    const [session] = await getTestDb().insert(supportSessions).values({
      orgId: f.sourceOrgId,
      createdByUserId: f.userId,
      codeHash: hashSupportCode(generateSupportCode()),
      codeExpiresAt: new Date(now + SUPPORT_CODE_TTL_MINUTES * 60_000),
      hardExpiresAt: new Date(now + SUPPORT_SESSION_HARD_CAP_HOURS * 3_600_000),
      deviceId: f.deviceId,
    }).returning({ id: supportSessions.id });

    expect((await endSupportSession(session!.id, 'tech')).ended).toBe(true);
    expect(await readAdmissions(f.deviceId)).toEqual([]);
    const audits = await waitForEndedAudits(f.deviceId, 2);
    expect(audits.every((a) => a.details.cause === 'device_decommissioned')).toBe(true);
    expect(await readAdmissions(f.stayerId)).toHaveLength(1);
  });
});

describe('site changes end admissions in site-bound groups only', () => {
  it('moving a device to another site deletes its admissions in site-bound groups of the old site only', async () => {
    const f = await seedAdmissionsFixture();
    const siteBound = await insertOrgGroup(f.sourceOrgId, f.sourceSiteId);
    const otherSiteBound = await insertOrgGroup(f.sourceOrgId, f.otherSourceSiteId);
    await admitDeviceAndStayer(f);
    await admit(siteBound, f.deviceId, f.sourceOrgId, f.userId);
    await admit(siteBound, f.stayerId, f.sourceOrgId, f.userId);
    // A leftover row in a group bound to the destination site stays: the device now belongs there.
    await admit(otherSiteBound, f.deviceId, f.sourceOrgId, f.userId);

    const result = await withDbAccessContext(orgContext(f.sourceOrgId), () => moveDeviceToSite({
      device: { id: f.deviceId, orgId: f.sourceOrgId, siteId: f.sourceSiteId, hostname: 'adm', displayName: null },
      permissions: undefined,
      toSiteId: f.otherSourceSiteId,
      expectedSiteId: f.sourceSiteId,
      trigger: 'manual',
      reevaluationReason: 'device_site_changed',
      audit: () => {},
      peripheralReconciliation: 'caller',
    }));
    expect(result.outcome).toBe('moved');

    expect(await readAdmissions(f.deviceId)).toEqual(
      [f.sourceGroupId, f.partnerGroupId, otherSiteBound].sort().map((groupId) => ({ groupId, deviceId: f.deviceId, orgId: f.sourceOrgId })),
    );
    expect(await readAdmissions(f.stayerId)).toHaveLength(2);
    const [audit] = await waitForEndedAudits(f.deviceId, 1);
    expect(audit).toMatchObject({ actor_type: 'system', resource_id: siteBound, details: { cause: 'device_site_move' } });
  });

  it('changing a group\'s site deletes admissions of devices outside the new site', async () => {
    const f = await seedAdmissionsFixture();
    const inOtherSite = (await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
      VALUES (${f.sourceOrgId}::uuid, ${f.otherSourceSiteId}::uuid, ${`adm-o-${f.deviceId.slice(0, 8)}`}, 'adm-other-site', 'linux', '22.04', 'x86_64', '0.0.0-test', 'offline')
      RETURNING id
    `))[0]!.id;
    await admit(f.sourceGroupId, f.deviceId, f.sourceOrgId, f.userId);
    await admit(f.sourceGroupId, inOtherSite, f.sourceOrgId, f.userId);

    const [group] = await getTestDb().select().from(deviceGroups).where(eq(deviceGroups.id, f.sourceGroupId));
    const saved = await withDbAccessContext(orgContext(f.sourceOrgId), () =>
      updateOrgDeviceGroup(group as OrgDeviceGroupRow, { siteId: f.otherSourceSiteId }));
    expect(saved.ok, JSON.stringify(saved)).toBe(true);

    expect(await readAdmissions(f.deviceId)).toEqual([]);
    expect(await readAdmissions(inOtherSite)).toHaveLength(1);
    const [audit] = await waitForEndedAudits(f.deviceId, 1);
    expect(audit).toMatchObject({ actor_type: 'system', resource_id: f.sourceGroupId, details: { cause: 'group_site_change' } });
  });
});

describe('organization and device org changes end admissions', () => {
  it('an organization detached from its partner loses admissions in that partner\'s groups', async () => {
    const f = await seedAdmissionsFixture();
    await admitDeviceAndStayer(f);
    const other = await createPartner();
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE organizations SET partner_id = ${other.id}::uuid WHERE id = ${f.sourceOrgId}::uuid`));
    expect(await readAdmissions(f.deviceId), 'the org-group admission stays').toEqual([{ groupId: f.sourceGroupId, deviceId: f.deviceId, orgId: f.sourceOrgId }]);
    expect(await readAdmissions(f.stayerId)).toHaveLength(1);
  });

  it('a dismissed row ends like an admitted one, and the audit says which', async () => {
    const f = await seedAdmissionsFixture();
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${f.sourceGroupId}::uuid, ${f.deviceId}::uuid, ${f.sourceOrgId}::uuid, 'dismissed', 1)
    `);
    await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      await decommissionDeviceInTransaction(tx as unknown as DeviceDecommissionTx, { deviceId: f.deviceId, queueUninstall: false, actorUserId: f.userId });
    }));
    expect(await readAdmissions(f.deviceId)).toEqual([]);
    const [audit] = await waitForEndedAudits(f.deviceId, 1);
    expect(audit).toMatchObject({ details: { state: 'dismissed', cause: 'device_decommissioned' } });
  });

  it('the org-move route deletes admissions itself and the trigger finds nothing left', async () => {
    const f = await seedAdmissionsFixture();
    await admitDeviceAndStayer(f);
    const token = await createAccessToken({
      sub: f.env.user.id, email: f.env.user.email, roleId: f.env.role.id, orgId: null, partnerId: f.partnerId,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: 'it-session',
    });
    const app = new Hono();
    app.route('/devices', moveOrgRoutes);
    const res = await app.request(`/devices/${f.deviceId}/move-org`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(await withMoveOrgStepUpGrant(token, f.deviceId, { orgId: f.targetOrgId, siteId: f.targetSiteId })),
    });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await readAdmissions(f.deviceId)).toEqual([]);
    // Only the route audits: the rows it ended are the device's two admissions, in the SOURCE org.
    const audits = await waitForEndedAudits(f.deviceId, 2);
    for (const audit of audits) expect(audit).toMatchObject({ actor_type: 'system', org_id: f.sourceOrgId, details: { cause: 'device_org_move' } });
    expect(await readAdmissions(f.stayerId)).toHaveLength(1);
  });
});
