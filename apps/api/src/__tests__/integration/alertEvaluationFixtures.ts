/**
 * Real-Postgres fixtures for the alert evaluation's policy reads (#14571).
 * Not a test file. Rows are written by the superuser test client, so the
 * suites' statement recorder (request pool only) never counts them.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configPolicyMonitors,
  configurationPolicies,
  monitorDefinitions,
} from '../../db/schema';
import { db } from '../../db';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import type { Level } from './policySetFixtures';
import { sys } from './policySetFixtures';
import { getTestDb } from './setup';

export interface AlertTenant { partnerId: string; orgId: string; siteId: string }

export async function alertTenant(org: Partial<Parameters<typeof createOrganization>[0]> = {}): Promise<AlertTenant> {
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ ...org, partnerId })).id;
  return { partnerId, orgId, siteId: (await createSite({ orgId })).id };
}

export const alertDevice = async (t: AlertTenant, hostname?: string) =>
  (await createDevice({ orgId: t.orgId, siteId: t.siteId, ...(hostname ? { hostname } : {}) })).id;

export type PolicyOwner = { orgId: string; partnerId: null } | { orgId: null; partnerId: string };
export const orgOwned = (t: AlertTenant): PolicyOwner => ({ orgId: t.orgId, partnerId: null });
export const partnerOwned = (t: AlertTenant): PolicyOwner => ({ orgId: null, partnerId: t.partnerId });

/** `detects` only raises an alert; `runsScript` probes on the device; `responds` runs a script when its alert fires. */
export type MonitorShape = 'detects' | 'runsScript' | 'responds';

/**
 * A monitor definition with its compiled rule, as the monitor routes write it.
 * The acting shapes are written after the compile, which would otherwise ask
 * for a stored script: the resolver reads only the definition's columns.
 */
export async function alertMonitor(owner: PolicyOwner, shape: MonitorShape = 'detects'): Promise<string> {
  return sys(async () => {
    const [monitor] = await db.insert(monitorDefinitions).values({
      ...owner,
      name: `alert-eval-${shape}-${randomUUID().slice(0, 8)}`,
      kind: 'cpu',
      severity: 'high',
      condition: { operator: 'gt', value: 90 },
    }).returning();
    await db.transaction((tx) => compileMonitorInTx(tx, monitor!));
    if (shape === 'runsScript') {
      await db.update(monitorDefinitions).set({
        kind: 'script',
        condition: { scriptId: randomUUID(), intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true },
      }).where(eq(monitorDefinitions.id, monitor!.id));
    }
    if (shape === 'responds') {
      await db.update(monitorDefinitions).set({
        responses: [{ type: 'run_script', scriptId: randomUUID(), whenOffline: 'queue' }] as never,
      }).where(eq(monitorDefinitions.id, monitor!.id));
    }
    return monitor!.id;
  });
}

export interface AlertPolicyInput {
  assignments?: Array<{
    id?: string; level: Level; targetId: string; priority?: number; createdAt?: Date; roleFilter?: string[]; osFilter?: string[];
  }>;
  monitors?: { attach?: Array<{ monitorId: string; enabled?: boolean; overrides?: Record<string, unknown> }>; inheritance?: 'cumulative' | 'replace' };
  /** `'no settings'` = a maintenance link with no settings row, which no resolver may treat as a window. */
  maintenance?: Partial<typeof configPolicyMaintenanceSettings.$inferInsert> | 'no settings';
  /** The `security` link's inline settings (`scheduledScans`, `scanType`). */
  security?: Record<string, unknown>;
  /** The `vulnerability` link's inline settings (`enabled`). */
  vulnerability?: Record<string, unknown>;
  parentPolicyId?: string;
  status?: 'active' | 'inactive';
  /** Write the assignments past the integrity trigger, as a cross-tenant row would have to be. */
  forgeAssignments?: boolean;
}

/** A maintenance window that is always open. */
export const ALWAYS_OPEN = { recurrence: 'daily', durationHours: 24, timezone: 'UTC', suppressAlerts: true } as const;
/** One that is never open: a one-time window without a start. `durationHours` tells two apart. */
export const NEVER_OPEN = { recurrence: 'once', durationHours: 1, timezone: 'UTC', suppressAlerts: true } as const;

export async function alertPolicy(owner: PolicyOwner, input: AlertPolicyInput): Promise<string> {
  return getTestDb().transaction(async (tx) => {
    const [policy] = await tx.insert(configurationPolicies).values({
      ...owner, name: `alert-eval-${randomUUID().slice(0, 8)}`, status: input.status ?? 'active',
      ...(input.parentPolicyId ? { parentPolicyId: input.parentPolicyId } : {}),
    }).returning({ id: configurationPolicies.id });
    const configPolicyId = policy!.id;
    const link = async (featureType: 'monitors' | 'maintenance' | 'security' | 'vulnerability', inlineSettings: Record<string, unknown> | null = null) => {
      const [row] = await tx.insert(configPolicyFeatureLinks)
        .values({ configPolicyId, featureType, inlineSettings }).returning({ id: configPolicyFeatureLinks.id });
      return row!.id;
    };
    if (input.monitors) {
      const { attach = [], inheritance } = input.monitors;
      const featureLinkId = await link('monitors', inheritance ? { inheritance } : null);
      for (const { monitorId, enabled = true, overrides = null } of attach) {
        await tx.insert(configPolicyMonitors).values({ featureLinkId, monitorId, enabled, overrides });
      }
    }
    if (input.maintenance) {
      const featureLinkId = await link('maintenance');
      if (input.maintenance !== 'no settings') {
        await tx.insert(configPolicyMaintenanceSettings).values({ ...input.maintenance, featureLinkId });
      }
    }
    if (input.security) await link('security', input.security);
    if (input.vulnerability) await link('vulnerability', input.vulnerability);
    if (input.forgeAssignments) await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const { priority = 0, ...assignment } of input.assignments ?? []) {
      await tx.insert(configPolicyAssignments).values({ configPolicyId, priority, ...assignment });
    }
    return configPolicyId;
  });
}

/** An ordinary group: it runs on the devices a person put in it. */
export async function staticGroup(t: AlertTenant, members: string[]): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type) VALUES (${t.orgId}::uuid, ${`alert-eval-${randomUUID().slice(0, 8)}`}, 'static') RETURNING id
  `);
  for (const deviceId of members) await groupMember(t, group!.id, deviceId, 'manual');
  return group!.id;
}

/**
 * A reviewed group: its rule reads a hostname, which the device reports about
 * itself, so it runs only on the devices a person admitted.
 */
export async function reviewedGroup(t: AlertTenant, devices: {
  members: string[]; admitted?: string[]; dismissed?: string[];
}): Promise<string> {
  const filter = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] };
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${t.orgId}::uuid, ${`alert-eval-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb, '{hostname}'::text[])
    RETURNING id
  `);
  for (const deviceId of devices.members) await groupMember(t, group!.id, deviceId, 'dynamic_rule');
  for (const [state, ids] of [['admitted', devices.admitted ?? []], ['dismissed', devices.dismissed ?? []]] as const) {
    for (const deviceId of ids) {
      await getTestDb().execute(sql`
        INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
        VALUES (${group!.id}::uuid, ${deviceId}::uuid, ${t.orgId}::uuid, ${state}, 1)
      `);
    }
  }
  return group!.id;
}

async function groupMember(t: AlertTenant, groupId: string, deviceId: string, addedBy: 'manual' | 'dynamic_rule'): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${t.orgId}::uuid, ${addedBy})
  `);
}
