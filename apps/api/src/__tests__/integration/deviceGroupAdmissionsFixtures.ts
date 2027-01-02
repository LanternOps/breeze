/**
 * Shared fixture for the `device_group_admissions` suites: a partner with a
 * source and a target organization (same partner), devices in each, an org
 * group per organization, a partner-wide group, and a user to record as the
 * decider. Rows are written as the test superuser; the suites exercise the
 * table through `breeze_app` contexts themselves.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const tag = () => randomUUID().slice(0, 8);

export async function insertDevice(orgId: string, siteId: string, status = 'offline'): Promise<string> {
  const t = tag();
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`adm-${t}`}, ${`adm-${t}`}, 'linux', '22.04', 'x86_64', '0.0.0-test', ${status}::device_status)
    RETURNING id
  `);
  return row!.id;
}

export async function insertOrgGroup(orgId: string, siteId: string | null = null): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`adm-org-${tag()}`}, 'dynamic',
            ${JSON.stringify({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'adm' }] })}::jsonb,
            '{hostname}'::text[])
    RETURNING id
  `);
  return row!.id;
}

export async function insertPartnerGroup(partnerId: string): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (partner_id, name, type) VALUES (${partnerId}::uuid, ${`adm-partner-${tag()}`}, 'dynamic')
    RETURNING id
  `);
  return row!.id;
}

export async function admit(groupId: string, deviceId: string, orgId: string, decidedBy: string | null = null): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, decided_by, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', ${decidedBy}::uuid, 1)
  `);
}

export interface AdmissionRow { groupId: string; deviceId: string; orgId: string }

export async function readAdmissions(deviceId: string): Promise<AdmissionRow[]> {
  const rows = await getTestDb().execute<{ group_id: string; device_id: string; org_id: string }>(sql`
    SELECT group_id, device_id, org_id FROM device_group_admissions WHERE device_id = ${deviceId}::uuid ORDER BY group_id
  `);
  return rows.map((r) => ({ groupId: r.group_id, deviceId: r.device_id, orgId: r.org_id }));
}

export async function seedAdmissionsFixture() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const sourceOrgId = env.organization.id;
  const sourceSiteId = env.site.id;
  const otherSourceSite = await createSite({ orgId: sourceOrgId });
  const targetOrg = await createOrganization({ partnerId: env.partner.id });
  const targetSite = await createSite({ orgId: targetOrg.id });

  const deviceId = await insertDevice(sourceOrgId, sourceSiteId);
  const stayerId = await insertDevice(sourceOrgId, sourceSiteId);
  const targetDeviceId = await insertDevice(targetOrg.id, targetSite.id);

  const sourceGroupId = await insertOrgGroup(sourceOrgId);
  const targetGroupId = await insertOrgGroup(targetOrg.id);
  const partnerGroupId = await insertPartnerGroup(env.partner.id);

  return {
    env,
    partnerId: env.partner.id,
    userId: env.user.id,
    sourceOrgId,
    sourceSiteId,
    otherSourceSiteId: otherSourceSite.id,
    targetOrgId: targetOrg.id,
    targetSiteId: targetSite.id,
    deviceId,
    stayerId,
    targetDeviceId,
    sourceGroupId,
    targetGroupId,
    partnerGroupId,
  };
}

export type AdmissionsFixture = Awaited<ReturnType<typeof seedAdmissionsFixture>>;
