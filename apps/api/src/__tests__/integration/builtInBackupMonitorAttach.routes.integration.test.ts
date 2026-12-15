/**
 * #13261 through the REAL routes (authMiddleware -> handler) on real Postgres,
 * as `breeze_app` under forced RLS, with minted tokens.
 *
 * The service-level suite (builtInBackupMonitorAttach.integration.test.ts)
 * runs in system scope. What only this suite proves:
 *  - an ORGANIZATION-scoped caller adding Backup to its org policy still gets
 *    the partner-wide built-ins attached (they are read through the
 *    partner-wide SELECT branch; a silent empty read would attach nothing);
 *  - a partner-scoped caller adding Backup to a partner-wide policy does too;
 *  - copying a policy reproduces its monitors as they are: a built-in the MSP
 *    detached from the source is not re-attached to the copy.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { configPolicyFeatureLinks, configPolicyMonitors, monitorDefinitions } from '../../db/schema';
import { withDbAccessContext } from '../../db';
import { createAccessToken } from '../../services/jwt';
import { ensureBuiltInMonitorsForPartner } from '../../services/monitors/builtInMonitors';
import { BACKUP_CONTINUITY_BUILTIN_KEYS } from '../../services/monitors/builtInBackupMonitorAttach';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { closeRedis } from '../../services/redis';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

afterAll(async () => {
  await shutdownPeripheralJobs();
  await shutdownPolicyEvaluationWorker();
  await closeRedis();
});

const ALL = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];

const BACKUP_LINK = {
  featureType: 'backup',
  inlineSettings: {
    schedule: { frequency: 'daily', time: '02:00' },
    retention: { preset: 'standard' },
    backupMode: 'file',
    paths: ['C:\\Data'],
    targets: { paths: ['C:\\Data'] },
  },
};

function buildApp(): Hono {
  const app = new Hono();
  app.route('/configuration-policies', configPolicyRoutes);
  return app;
}

function call(app: Hono, token: string, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function partnerToken(partnerId: string) {
  const user = await createUser({ partnerId, orgId: null, email: `bkm-p-${randomUUID().slice(0, 8)}@example.test` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, ALL);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, scope: 'partner',
    orgId: null, partnerId, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function orgToken(partnerId: string, orgId: string) {
  const user = await createUser({ partnerId, orgId, email: `bkm-o-${randomUUID().slice(0, 8)}@example.test` });
  const role = await createRole({ scope: 'organization', orgId, partnerId });
  await grantRolePermissions(role.id, ALL);
  await assignUserToOrganization(user.id, orgId, role.id);
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, scope: 'organization',
    orgId, partnerId, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function provisionedTenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  await withDbAccessContext(
    { scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null },
    () => ensureBuiltInMonitorsForPartner(partner.id),
  );
  const rows = await (getTestDb() as any)
    .select({ id: monitorDefinitions.id, key: monitorDefinitions.builtinKey })
    .from(monitorDefinitions)
    .where(and(
      eq(monitorDefinitions.partnerId, partner.id),
      inArray(monitorDefinitions.builtinKey, [...BACKUP_CONTINUITY_BUILTIN_KEYS]),
    )) as Array<{ id: string; key: string }>;
  const backupIds = BACKUP_CONTINUITY_BUILTIN_KEYS.map((key) => rows.find((r) => r.key === key)!.id);
  return { partner, org, backupIds };
}

async function createPolicy(app: Hono, token: string, body: Record<string, unknown>): Promise<string> {
  const res = await call(app, token, 'POST', '/configuration-policies', { status: 'active', ...body });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function addBackup(app: Hono, token: string, policyId: string) {
  const res = await call(app, token, 'POST', `/configuration-policies/${policyId}/features`, BACKUP_LINK);
  expect(res.status, await res.clone().text()).toBe(201);
}

async function attached(policyId: string): Promise<string[]> {
  const rows = await (getTestDb() as any)
    .select({ monitorId: configPolicyMonitors.monitorId })
    .from(configPolicyMonitors)
    .innerJoin(configPolicyFeatureLinks, eq(configPolicyMonitors.featureLinkId, configPolicyFeatureLinks.id))
    .where(eq(configPolicyFeatureLinks.configPolicyId, policyId))
    .orderBy(configPolicyMonitors.sortOrder) as Array<{ monitorId: string }>;
  return rows.map((r) => r.monitorId);
}

describe('built-in backup monitors attach through the routes (#13261)', () => {
  runDb('an organization-scoped caller adding Backup to its org policy gets both built-ins', async () => {
    const app = buildApp();
    const { partner, org, backupIds } = await provisionedTenant();
    const token = await orgToken(partner.id, org.id);
    const policyId = await createPolicy(app, token, { name: 'Org backup', orgId: org.id });
    await addBackup(app, token, policyId);
    expect(await attached(policyId)).toEqual(backupIds);
  });

  runDb('a partner-scoped caller adding Backup to a partner-wide policy gets both built-ins', async () => {
    const app = buildApp();
    const { partner, backupIds } = await provisionedTenant();
    const token = await partnerToken(partner.id);
    const policyId = await createPolicy(app, token, { name: 'MSP backup', ownerScope: 'partner' });
    await addBackup(app, token, policyId);
    expect(await attached(policyId)).toEqual(backupIds);
  });

  runDb('a copy keeps the source\'s monitors as they are and does not re-attach a detached built-in', async () => {
    const app = buildApp();
    const { partner, org, backupIds } = await provisionedTenant();
    const token = await partnerToken(partner.id);
    const sourceId = await createPolicy(app, token, { name: 'Source', orgId: org.id });
    await addBackup(app, token, sourceId);
    expect(await attached(sourceId)).toEqual(backupIds);

    // The MSP detaches "Backups failing repeatedly" from the source.
    await (getTestDb() as any).delete(configPolicyMonitors).where(eq(configPolicyMonitors.monitorId, backupIds[1]!));
    expect(await attached(sourceId)).toEqual([backupIds[0]]);

    const res = await call(app, token, 'POST', `/configuration-policies/${sourceId}/copy`, {
      name: 'Source (copy)', ownerScope: 'organization', orgId: org.id,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await res.json()) as { policyId: string };
    expect(await attached(copy.policyId)).toEqual([backupIds[0]]);
  });
});
