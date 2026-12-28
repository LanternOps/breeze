/**
 * Fixtures for a title whose automatic uninstall a maintenance window holds
 * (#14841): real routes with bearer auth, and the heartbeat's own claim.
 */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { expect } from 'vitest';
import type { SoftwareRemovalPreview } from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies,
  deviceCommands, devices, organizationUsers, softwareComplianceStatus, softwareInventory, softwarePolicies,
} from '../../db/schema';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { clearPermissionCache } from '../../services/permissions';
import '../../services/softwareUninstallClaimHold';
import { createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { afterPushes } from './softwareRemovalPushes.fixtures';

export const permissions = [
  { resource: 'devices', action: 'execute' },
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
];

export function call(env: TestEnvironment, path: string, body: unknown) {
  return afterPushes(new Hono().route('/software-inventory', softwareInventoryRemovalRoutes).request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

export async function ok<T>(res: Response): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as T;
}

/** A window that opened an hour ago and suppresses automations, assigned to `target`. */
export async function openWindow(
  orgId: string, level: 'organization' | 'site' | 'device' | 'device_group' | 'partner', targetId: string, suppressAutomations = true,
  /** A partner-wide policy: owned by this partner instead of the organization. */
  opts: { partnerId?: string; durationHours?: number } = {},
): Promise<string> {
  const pg = getTestDb();
  const [policy] = await pg.insert(configurationPolicies).values({
    ...(opts.partnerId ? { partnerId: opts.partnerId } : { orgId }), name: `Window ${randomUUID().slice(0, 8)}`, status: 'active',
  }).returning({ id: configurationPolicies.id });
  const [link] = await pg.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'maintenance' })
    .returning({ id: configPolicyFeatureLinks.id });
  const [settings] = await pg.insert(configPolicyMaintenanceSettings).values({
    featureLinkId: link!.id, recurrence: 'once', durationHours: opts.durationHours ?? 4, timezone: 'UTC', suppressAutomations,
    windowStart: new Date(Date.now() - 3600_000).toISOString().slice(0, 19),
  }).returning({ id: configPolicyMaintenanceSettings.id });
  await pg.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  return settings!.id;
}

export async function seed() {
  const sfx = randomUUID().slice(0, 8);
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: permissions, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const siteB = (await createSite({ orgId, name: `Held site B ${sfx}` })).id;
  const title = `Held App ${sfx}`;
  const [policy] = await getTestDb().insert(softwarePolicies).values({
    orgId, name: `Blocklist ${sfx}`, mode: 'blocklist', isActive: true, enforceMode: true,
    rules: { software: [{ name: title, autoRemove: true }] },
  }).returning({ id: softwarePolicies.id });
  // It reaches the organization's devices: the claim asks whether it still does.
  const [config] = await getTestDb().insert(configurationPolicies).values({ orgId, name: `Software ${sfx}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: config!.id, level: 'organization', targetId: orgId, priority: 0 });
  const device = async (siteId: string, label: string): Promise<{ id: string; agentId: string }> => {
    const agentId = `held-${randomUUID()}`;
    const [row] = await getTestDb().insert(devices).values({
      orgId, siteId, agentId, hostname: `${label}-${sfx}`,
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online',
    }).returning({ id: devices.id });
    await getTestDb().insert(softwareInventory).values({ orgId, deviceId: row!.id, name: title, vendor: 'Example', version: '1.0' });
    return { id: row!.id, agentId };
  };
  /** What the remediation worker leaves: the command and its compliance row, with one attempt counted. */
  const automatic = async (deviceId: string, status: 'pending' | 'sent' = 'pending', ids: { complianceId?: string; commandId?: string } = {}) => {
    const [row] = await getTestDb().insert(softwareComplianceStatus).values({
      ...(ids.complianceId ? { id: ids.complianceId } : {}),
      deviceId, policyId: policy!.id, status: 'violation', lastChecked: new Date(),
      remediationStatus: 'pending', uninstallRemediationAttempts: 1,
      violations: [{ type: 'unauthorized', software: { name: title, version: '1.0' } }] as never,
    }).returning({ id: softwareComplianceStatus.id });
    const [command] = await getTestDb().insert(deviceCommands).values({
      ...(ids.commandId ? { id: ids.commandId } : {}),
      deviceId, type: 'software_uninstall', status, submittedOrgId: orgId,
      payload: { name: title, version: '1.0', policyId: policy!.id, complianceStatusId: row!.id, source: 'software_policy' },
    }).returning({ id: deviceCommands.id });
    return { commandId: command!.id, complianceId: row!.id };
  };
  return { env, orgId, siteA: env.site.id, siteB, title, device, automatic, policyId: policy!.id, configId: config!.id };
}

export type Seed = Awaited<ReturnType<typeof seed>>;
export const names = (f: Seed) => ({ name: f.title, vendor: 'Example', orgId: f.orgId });
export const remove = (f: Seed, deviceIds: string[]) => call(f.env, '/remove', { ...names(f), deviceIds });
export const preview = async (f: Seed) => ok<SoftwareRemovalPreview>(await call(f.env, '/remove/preview', names(f)));
export const commandsOf = (deviceId: string) => getTestDb().select().from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'software_uninstall')));
export const compliance = async (id: string) =>
  (await getTestDb().select().from(softwareComplianceStatus).where(eq(softwareComplianceStatus.id, id)))[0]!;
export const sources = (rows: Array<{ payload: unknown }>) => rows.map((r) => (r.payload as { source?: string } | null)?.source);

export async function setSites(env: TestEnvironment, siteIds: string[]): Promise<void> {
  await getTestDb().update(organizationUsers).set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

/** The heartbeat's claim, as the device's current install. */
export const claim = (d: { id: string; agentId: string }) => withSystemDbAccessContext(async () => {
  const [row] = await db.select({ installIncarnation: devices.installIncarnation }).from(devices).where(eq(devices.id, d.id));
  return claimPendingCommandsForDevice({ deviceId: d.id, agentId: d.agentId, installIncarnation: row!.installIncarnation } as never);
});
