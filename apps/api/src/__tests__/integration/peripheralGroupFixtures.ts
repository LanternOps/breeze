/**
 * The tenant and policy builders of the peripheral reviewed-group suites
 * (#13824 A3d `executionPeripheralRestrictOnly`, A3e
 * `executionPeripheralViews`). Same tenant shape as `executionRemainingReaders`:
 * a reviewed group bound to site 1 whose rule keys on `hostname`, and its
 * devices
 *
 *   P  stored member (the rule matches), no admission row: waiting for admission
 *   A  stored member, admitted
 *   N  admitted, no membership row: the rule no longer matches it
 *   X  stored member, dismissed
 *   S  admitted, in site 2, not a member
 *
 * plus an ordinary static group (P, X, S) and a refused group (a reference
 * cycle under a hostname rule: P, A and C, a device in no other group).
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  peripheralPolicies,
  type PeripheralExceptionRule,
  type PeripheralPolicyAction,
  type PeripheralDeviceClass,
} from '../../db/schema';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

export type Sym = 'P' | 'A' | 'N' | 'X' | 'S';
export type GroupKey = 'reviewed' | 'ordinary' | 'refused';

export async function seedTenant() {
  const db = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const site1 = (await createSite({ orgId, name: 'Site 1' }))!.id;
  const site2 = (await createSite({ orgId, name: 'Site 2' }))!.id;
  const device = async (hostname: string, siteId: string) => (await createDevice({ orgId, siteId, hostname })).id;
  const d: Record<Sym, string> = {
    P: await device('pos-p', site1),
    A: await device('pos-a', site1),
    N: await device('office-n', site1),
    X: await device('pos-x', site1),
    S: await device('pos-s', site2),
  };
  const member = (groupId: string, deviceId: string, addedBy: 'manual' | 'dynamic_rule') => db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${addedBy})
  `);
  const decide = (groupId: string, deviceId: string, state: 'admitted' | 'dismissed', kept = false) => db.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1, ${kept ? sql`now()` : sql`NULL`})
  `);
  const group = async (label: string, opts: { siteId?: string; type: 'static' | 'dynamic'; filter?: unknown; fields: string[] }) => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}::uuid, ${opts.siteId ?? null}, ${`periph-${label}-${randomUUID().slice(0, 8)}`}, ${opts.type},
              ${opts.filter === undefined ? null : JSON.stringify(opts.filter)}::jsonb, ${`{${opts.fields.join(',')}}`}::text[])
      RETURNING id
    `);
    return row!.id;
  };

  const reviewed = await group('reviewed', { siteId: site1, type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  for (const deviceId of [d.P, d.A, d.X]) await member(reviewed, deviceId, 'dynamic_rule');
  await decide(reviewed, d.A, 'admitted');
  await decide(reviewed, d.N, 'admitted', true);
  await decide(reviewed, d.X, 'dismissed');
  await decide(reviewed, d.S, 'admitted');

  const ordinary = await group('static', { type: 'static', fields: [] });
  for (const deviceId of [d.P, d.X, d.S]) await member(ordinary, deviceId, 'manual');
  await decide(ordinary, d.A, 'admitted');

  const refused = await group('cycle', { type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  const refusedRef = await group('cycle-ref', { type: 'dynamic', filter: all(cond('groupId', 'equals', refused)), fields: ['groupId'] });
  await db.execute(sql`
    UPDATE device_groups SET filter_conditions = ${JSON.stringify(all(cond('hostname', 'contains', 'pos'), cond('groupId', 'equals', refusedRef)))}::jsonb,
      filter_fields_used = '{hostname,groupId}' WHERE id = ${refused}::uuid
  `);
  for (const deviceId of [d.P, d.A]) await member(refused, deviceId, 'dynamic_rule');
  const C = await device('pos-c', site1);
  await member(refused, C, 'dynamic_rule');

  const groups: Record<GroupKey, string> = { reviewed, ordinary, refused };
  return { partnerId, orgId, site1, site2, d, C, groups, everyDevice: { ...d, C } as Record<Sym | 'C', string> };
}

export type Tenant = Awaited<ReturnType<typeof seedTenant>>;

export interface PolicySpec {
  deviceClass?: PeripheralDeviceClass;
  action: PeripheralPolicyAction;
  target: { type: 'organization' } | { type: 'site'; siteId: string } | { type: 'group'; groupId: string };
  exceptions?: PeripheralExceptionRule[];
  priority?: number;
}

export async function peripheral(t: Tenant, label: string, spec: PolicySpec): Promise<string> {
  const targetIds = spec.target.type === 'site' ? { siteIds: [spec.target.siteId] }
    : spec.target.type === 'group' ? { groupIds: [spec.target.groupId] } : {};
  const [row] = await getTestDb().insert(peripheralPolicies).values({
    orgId: t.orgId, name: `periph-${label}`, deviceClass: spec.deviceClass ?? 'storage', action: spec.action,
    targetType: spec.target.type, targetIds, exceptions: spec.exceptions ?? [], priority: spec.priority ?? 100,
  }).returning({ id: peripheralPolicies.id });
  return row!.id;
}

/** A config policy assigned at `level` whose `peripheral_control` link points at a peripheral policy. */
export async function linkFrom(t: Tenant, level: 'organization' | 'site' | 'device_group' | 'device', targetId: string, peripheralPolicyId: string): Promise<string> {
  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies)
    .values({ orgId: t.orgId, name: `periph-cp-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'peripheral_control', featurePolicyId: peripheralPolicyId });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  return policy!.id;
}
