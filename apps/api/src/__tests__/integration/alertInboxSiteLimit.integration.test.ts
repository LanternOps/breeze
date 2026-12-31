/**
 * Who gets the inbox notice of an alert: the members who can open that alert.
 *
 * Real Postgres. Each expectation is also compared with the answer of the alert page
 * itself (GET /alerts/:id, signed in as that member), so that the two stay equal.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { alerts, deviceGroups, devices, notificationRoutingRules, organizationUsers, roles, userNotifications } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { inSeconds } from '../../services/alertNotices/marks';
import { processUserEscalation } from '../../services/delivery/escalationExecution';
import { getNotificationQueue, processAlertNotifications, shutdownNotificationDispatcher } from '../../services/notificationDispatcher';
import { createAccessToken } from '../../services/jwt';
import { closeRedis } from '../../services/redis';
import {
  assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

type Member = 'unlimited' | 'siteA' | 'siteB' | 'noSites' | 'group' | 'wildcard' | 'inherits' | 'approver' | 'approverSiteB';
let f: { partnerId: string; readerRole: string; approverRole: string; orgId: string; siteA: string; siteB: string; deviceA: string; deviceB: string; members: Record<Member, string>; partnerUser: string };

type Limits = { siteIds?: string[]; deviceGroupIds?: string[] };

async function addMembership(orgId: string, userId: string, roleId: string, limits: Limits = {}): Promise<void> {
  const membership = await assignUserToOrganization(userId, orgId, roleId);
  await getTestDb().update(organizationUsers).set({ siteIds: limits.siteIds ?? null, deviceGroupIds: limits.deviceGroupIds ?? null })
    .where(eq(organizationUsers.id, membership!.id));
}

async function member(partnerId: string, orgId: string, roleId: string, limits: Limits = {}): Promise<string> {
  const user = await createUser({ partnerId, orgId, email: `member-${randomUUID()}@example.com` });
  await addMembership(orgId, user.id, roleId, limits);
  return user.id;
}

async function role(orgId: string, permissions: string[], parentRoleId?: string): Promise<string> {
  const created = await createRole({ scope: 'organization', orgId, name: `Role ${randomUUID()}` });
  await grantRolePermissions(created!.id, permissions.map((key) => ({ resource: key.split(':')[0]!, action: key.split(':')[1]! })));
  if (parentRoleId) await getTestDb().update(roles).set({ parentRoleId }).where(eq(roles.id, created!.id));
  return created!.id;
}

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const siteA = (await createSite({ orgId: org.id }))!.id;
  const siteB = (await createSite({ orgId: org.id }))!.id;
  const deviceA = (await createDevice({ orgId: org.id, siteId: siteA })).id;
  const deviceB = (await createDevice({ orgId: org.id, siteId: siteB })).id;
  const [group] = await getTestDb().insert(deviceGroups).values({ orgId: org.id, name: 'Group', type: 'static' }).returning();
  await getTestDb().delete(notificationRoutingRules).where(eq(notificationRoutingRules.orgId, org.id));
  const partnerUser = await createUser({ partnerId: partner.id, withMembership: true, email: `partner-${randomUUID()}@example.com` });
  const readerRole = await role(org.id, ['alerts:read']);
  // What the built-in Security Approver role holds (db/seed.ts).
  const approverRole = await role(org.id, ['devices:read', 'vulnerabilities:accept_risk']);
  const wildcardRole = await role(org.id, ['*:*']);
  const inheritingRole = await role(org.id, ['devices:read'], readerRole);
  f = {
    partnerId: partner.id, readerRole, approverRole, orgId: org.id, siteA, siteB, deviceA, deviceB, partnerUser: partnerUser.id,
    members: {
      unlimited: await member(partner.id, org.id, readerRole),
      siteA: await member(partner.id, org.id, readerRole, { siteIds: [siteA] }),
      siteB: await member(partner.id, org.id, readerRole, { siteIds: [siteB] }),
      noSites: await member(partner.id, org.id, readerRole, { siteIds: [] }),
      group: await member(partner.id, org.id, readerRole, { deviceGroupIds: [group!.id] }),
      wildcard: await member(partner.id, org.id, wildcardRole),
      inherits: await member(partner.id, org.id, inheritingRole),
      approver: await member(partner.id, org.id, approverRole),
      approverSiteB: await member(partner.id, org.id, approverRole, { siteIds: [siteB] }),
    },
  };
});
afterAll(async () => {
  await getNotificationQueue().obliterate({ force: true });
  await shutdownNotificationDispatcher();
  await closeRedis();
});

async function insertAlert(values: Partial<typeof alerts.$inferInsert>): Promise<string> {
  const [row] = await getTestDb().insert(alerts).values({
    orgId: f.orgId, severity: 'high', title: 'Disk full', message: 'Disk full', noticesDueAt: inSeconds(60), ...values,
  } as never).returning({ id: alerts.id });
  return row!.id;
}

/** The members who hold a notice of the alert, and whether the partner's user does. */
async function told(alertId: string): Promise<{ members: Member[]; partnerUser: boolean }> {
  const rows = await sys(() => db.select({ userId: userNotifications.userId }).from(userNotifications)
    .where(sql`${userNotifications.metadata}->>'alertId' = ${alertId}`));
  const ids = new Set(rows.map((row) => row.userId));
  return {
    members: (Object.keys(f.members) as Member[]).filter((key) => ids.has(f.members[key])),
    partnerUser: ids.has(f.partnerUser),
  };
}

/** The members for whom the alert page answers with the alert. */
async function canOpen(alertId: string): Promise<Member[]> {
  const open: Member[] = [];
  for (const [key, userId] of Object.entries(f.members) as Array<[Member, string]>) {
    const token = await createAccessToken({
      sub: userId, email: 'member@example.com', roleId: f.readerRole, orgId: f.orgId, partnerId: f.partnerId,
      scope: 'organization', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
    const response = await alertRoutes.request(`/${alertId}`, { headers: { Authorization: `Bearer ${token}` } });
    expect([200, 403, 404]).toContain(response.status);
    if (response.status === 200) open.push(key);
  }
  return open;
}

async function expectTold(alertId: string, members: Member[]) {
  expect(await told(alertId)).toEqual({ members, partnerUser: true });
  expect(await canOpen(alertId)).toEqual(members);
}

describe.each(['process-alert', 'recover-alert'] as const)('the inbox notice of an alert (%s)', (type) => {
  const send = (alertId: string) => processAlertNotifications({ type, alertId });

  it('goes to the members of the site of the device, and to those without a site limit', async () => {
    const id = await insertAlert({ deviceId: f.deviceB });
    expect(await send(id)).toMatchObject({ inAppSent: true });
    await expectTold(id, ['unlimited', 'siteB', 'group', 'wildcard', 'inherits']);
  });

  it('goes to nobody with a site limit when the alert has no device', async () => {
    const id = await insertAlert({ deviceId: null, ownerKind: 'backup_workload', ownerRef: randomUUID() });
    expect(await send(id)).toMatchObject({ inAppSent: true });
    await expectTold(id, ['unlimited', 'group', 'wildcard', 'inherits']);
  });

  it('follows the site that owns a topology alert, not the site of its origin device', async () => {
    const id = await insertAlert({ deviceId: f.deviceA, ownerKind: 'topology_site', topologySiteId: f.siteB, topologySourceKey: `topology:${'a'.repeat(64)}` });
    await send(id);
    await expectTold(id, ['unlimited', 'siteB', 'group', 'wildcard', 'inherits']);
  });

  it.each(['site', 'permission'] as const)('needs every membership of a member who has two: the other one lacks the %s', async (lacks) => {
    const userId = f.members.siteB;
    await addMembership(f.orgId, userId, lacks === 'site' ? f.readerRole : f.approverRole, { siteIds: [lacks === 'site' ? f.siteA : f.siteB] });
    const id = await insertAlert({ deviceId: f.deviceB });
    await send(id);
    expect((await told(id)).members).toEqual(['unlimited', 'group', 'wildcard', 'inherits']);
  });

  it('goes to a member whose two memberships both allow it, once', async () => {
    await addMembership(f.orgId, f.members.siteB, f.readerRole);
    const id = await insertAlert({ deviceId: f.deviceB });
    await send(id);
    expect((await told(id)).members).toEqual(['unlimited', 'siteB', 'group', 'wildcard', 'inherits']);
  });

  it('follows the device to another site', async () => {
    const id = await insertAlert({ deviceId: f.deviceB });
    await getTestDb().update(devices).set({ siteId: f.siteA }).where(eq(devices.id, f.deviceB));
    await send(id);
    await expectTold(id, ['unlimited', 'siteA', 'group', 'wildcard', 'inherits']);
  });
});

it('an escalation step tells no member with a limit', async () => {
  const id = await insertAlert({ deviceId: f.deviceB });
  for (const userId of Object.values(f.members)) {
    await sys(() => processUserEscalation({ type: 'escalation-user', alertId: id, userId, escalationStep: 1 }));
  }
  const { members, partnerUser } = await told(id);
  for (const limited of ['siteA', 'siteB', 'noSites', 'group', 'approverSiteB']) expect(members).not.toContain(limited);
  expect(members).toContain('unlimited');
  expect(partnerUser).toBe(false);
});
