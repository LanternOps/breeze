/**
 * A software policy on a reviewed group applies to the devices a person
 * admitted (#13824 A3a). A software policy installs and removes software, so
 * its device set (`resolveSoftwarePolicyCoverage`, which the compliance worker
 * evaluates) and its per-device winner (`resolveSoftwarePolicyWinnerForDevice`,
 * which PAM elevation also reads) take a `device_group` assignment only from
 * the groups the device executes in: admitted devices for a reviewed group,
 * nobody for a refused group, stored members for an ordinary group. A
 * config-policy maintenance window (it suppresses alerting, so it is
 * execution-gated too) follows the same rule. Protective fan-outs keep
 * covering stored members.
 *
 * Fixture: one org, one site. A reviewed group (rule on `hostname`, a field the
 * device reports itself) holds three stored members:
 *   admitted  admitted by a person
 *   waiting   a stored member nobody decided on (a proposal)
 *   dismissed a stored member a person dismissed
 * Its software policy is an enforced allowlist with one install rule (Chrome,
 * missing everywhere) and one uninstall verdict (Steam, installed everywhere,
 * not on the list). Controls: an ordinary group (rule on the site) covering
 * the same three devices, and a refused group (its rule names a group that
 * does not exist).
 *
 * Real Postgres as `breeze_app`; only the remediation enqueue is replaced, so
 * the test sees which devices the compliance worker would install on and
 * remove from.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { uninstallTargets, installTargets } = vi.hoisted(() => ({
  uninstallTargets: [] as string[],
  installTargets: [] as string[],
}));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => {
    uninstallTargets.push(...deviceIds);
    return deviceIds.length;
  }),
  scheduleSoftwareInstallRemediation: vi.fn(async (_policyId: string, targets: Array<{ deviceId: string }>) => {
    installTargets.push(...targets.map((target) => target.deviceId));
    return targets.map((target) => target.deviceId);
  }),
}));

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
  softwareInventory,
  softwarePolicies,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { __setReviewedGroupsExecuteForTest, groupExecutionKinds } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import {
  resolveAssignmentDeviceIdsForProtection,
  resolveMaintenanceConfigForDevice,
  resolveSoftwarePolicyCoverage,
  resolveSoftwarePolicyForDevice,
  resolveSoftwarePolicyWinnerForDevice,
} from '../../services/featureConfigResolver';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

type Sym = 'admitted' | 'waiting' | 'dismissed';
type GroupKind = 'reviewed' | 'ordinary' | 'refused';

async function seed() {
  const testDb = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const siteId = (await createSite({ orgId }))!.id;
  const d: Record<Sym, string> = {
    admitted: (await createDevice({ orgId, siteId, hostname: `pos-admitted-${randomUUID().slice(0, 6)}` })).id,
    waiting: (await createDevice({ orgId, siteId, hostname: `pos-waiting-${randomUUID().slice(0, 6)}` })).id,
    dismissed: (await createDevice({ orgId, siteId, hostname: `pos-dismissed-${randomUUID().slice(0, 6)}` })).id,
  };

  const group = async (label: string, filter: unknown, fields: string[]) => {
    const [row] = await testDb.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}::uuid, ${siteId}::uuid, ${`sw-${label}-${randomUUID().slice(0, 8)}`}, 'dynamic',
              ${JSON.stringify(filter)}::jsonb, ${`{${fields.join(',')}}`}::text[])
      RETURNING id
    `);
    for (const deviceId of Object.values(d)) {
      await testDb.execute(sql`
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
        VALUES (${deviceId}::uuid, ${row!.id}::uuid, ${orgId}::uuid, 'dynamic_rule')
      `);
    }
    return row!.id;
  };
  const groups: Record<GroupKind, string> = {
    reviewed: await group('reviewed', all(cond('hostname', 'contains', 'pos')), ['hostname']),
    ordinary: await group('ordinary', all(cond('siteId', 'equals', siteId)), ['siteId']),
    refused: await group('refused', all(cond('groupId', 'equals', randomUUID())), ['groupId']),
  };
  const decide = (deviceId: string, state: 'admitted' | 'dismissed') => testDb.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groups.reviewed}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1)
  `);
  await decide(d.admitted, 'admitted');
  await decide(d.dismissed, 'dismissed');

  // Steam is installed on every device; Chrome is on none.
  for (const deviceId of Object.values(d)) {
    await testDb.insert(softwareInventory).values({ deviceId, orgId, name: 'Steam', version: '1.0', vendor: 'Valve', lastSeen: new Date() });
  }

  // One software policy and one maintenance window per group, each on its own config policy.
  const software = {} as Record<GroupKind, string>;
  const configPolicy = {} as Record<GroupKind, string>;
  for (const kind of Object.keys(groups) as GroupKind[]) {
    const [softwarePolicy] = await testDb.insert(softwarePolicies).values({
      orgId,
      name: `sw-${kind}-${randomUUID().slice(0, 8)}`,
      mode: 'allowlist',
      rules: { software: [{ name: 'Chrome', catalogId: randomUUID() }], allowUnknown: false },
      enforceMode: true,
      remediationOptions: { autoInstall: true, autoUninstall: true },
    }).returning({ id: softwarePolicies.id });
    software[kind] = softwarePolicy!.id;
    const [policy] = await testDb.insert(configurationPolicies)
      .values({ orgId, name: `cp-${kind}-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    configPolicy[kind] = policy!.id;
    await testDb.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'software_policy', featurePolicyId: softwarePolicy!.id });
    const [maintenance] = await testDb.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'maintenance' })
      .returning({ id: configPolicyFeatureLinks.id });
    await testDb.insert(configPolicyMaintenanceSettings).values({ featureLinkId: maintenance!.id, recurrence: 'daily', durationHours: 2 });
    await testDb.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device_group', targetId: groups[kind] });
  }

  return { orgId, d, groups, software, configPolicy };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

function symbols(f: Fixture, ids: Iterable<string>): string[] {
  const byId = new Map(Object.entries(f.d).map(([symbol, id]) => [id.toLowerCase(), symbol]));
  return [...new Set([...ids].map((id) => byId.get(id.toLowerCase()) ?? '?'))].sort();
}

async function deviceScope(f: Fixture, check: (deviceId: string) => Promise<boolean>): Promise<string[]> {
  const out: string[] = [];
  for (const [symbol, id] of Object.entries(f.d)) if (await check(id)) out.push(symbol);
  return out.sort();
}

async function checkPolicy(policyId: string) {
  const [row] = await asSystem(() => db.select({ generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.id, policyId)).limit(1));
  return asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: row?.generation }));
}

let f: Fixture;

beforeEach(async () => {
  uninstallTargets.length = 0;
  installTargets.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(true);
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('a software policy on a reviewed group applies to admitted devices', () => {
  it('the fixture has one group of each kind', async () => {
    const kinds = await asSystem(() => groupExecutionKinds(Object.values(f.groups)));
    expect(kinds.get(f.groups.reviewed.toLowerCase())).toBe('admissions');
    expect(kinds.get(f.groups.ordinary.toLowerCase())).toBe('members');
    expect(kinds.get(f.groups.refused.toLowerCase())).toBe('refused');
  });

  it('coverage holds only the admitted device', async () => {
    const coverage = await asSystem(() => resolveSoftwarePolicyCoverage(f.software.reviewed));
    expect(symbols(f, coverage.candidateDeviceIds)).toEqual(['admitted']);
    expect(symbols(f, coverage.appliesToDeviceIds)).toEqual(['admitted']);
  });

  it('the per-device winner is the reviewed group\'s policy for the admitted device only', async () => {
    expect(await deviceScope(f, async (id) =>
      (await asSystem(() => resolveSoftwarePolicyForDevice(id))) === f.software.reviewed)).toEqual(['admitted']);
  });

  it('the compliance worker queues the install and the removal for the admitted device only', async () => {
    const result = await checkPolicy(f.software.reviewed);
    expect(result.devicesEvaluated).toBe(1);
    expect(symbols(f, installTargets)).toEqual(['admitted']);
    expect(symbols(f, uninstallTargets)).toEqual(['admitted']);
  });

  it('admitting the waiting device brings it under the policy', async () => {
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${f.groups.reviewed}::uuid, ${f.d.waiting}::uuid, ${f.orgId}::uuid, 'admitted', 1)
    `);
    const coverage = await asSystem(() => resolveSoftwarePolicyCoverage(f.software.reviewed));
    expect(symbols(f, coverage.appliesToDeviceIds)).toEqual(['admitted', 'waiting']);
    expect(await deviceScope(f, async (id) =>
      (await asSystem(() => resolveSoftwarePolicyWinnerForDevice(id)))?.featurePolicyId === f.software.reviewed)).toEqual(['admitted', 'waiting']);
    await checkPolicy(f.software.reviewed);
    expect(symbols(f, installTargets)).toEqual(['admitted', 'waiting']);
    expect(symbols(f, uninstallTargets)).toEqual(['admitted', 'waiting']);
  });

  it('a config-policy maintenance window on the reviewed group applies to the admitted device only', async () => {
    const reviewedWinner = async (id: string) => {
      const settings = await asSystem(() => resolveMaintenanceConfigForDevice(id));
      return settings !== null;
    };
    // Only the reviewed group's window: the controls' windows are taken off for this case.
    await getTestDb().execute(sql`
      DELETE FROM config_policy_assignments WHERE config_policy_id IN (${f.configPolicy.ordinary}::uuid, ${f.configPolicy.refused}::uuid)
    `);
    expect(await deviceScope(f, reviewedWinner)).toEqual(['admitted']);
  });
});

describe('controls', () => {
  it('a software policy on an ordinary group covers every stored member, and the worker acts on all of them', async () => {
    // Alone: the reviewed group's assignment (created first) would win the admitted device.
    await getTestDb().execute(sql`DELETE FROM config_policy_assignments WHERE config_policy_id = ${f.configPolicy.reviewed}::uuid`);
    const coverage = await asSystem(() => resolveSoftwarePolicyCoverage(f.software.ordinary));
    expect(symbols(f, coverage.appliesToDeviceIds)).toEqual(['admitted', 'dismissed', 'waiting']);
    await checkPolicy(f.software.ordinary);
    expect(symbols(f, installTargets)).toEqual(['admitted', 'dismissed', 'waiting']);
    expect(symbols(f, uninstallTargets)).toEqual(['admitted', 'dismissed', 'waiting']);
  });

  it('a software policy on a refused group covers nobody, and the worker acts on nobody', async () => {
    const coverage = await asSystem(() => resolveSoftwarePolicyCoverage(f.software.refused));
    expect(coverage.candidateDeviceIds).toEqual([]);
    expect(coverage.appliesToDeviceIds).toEqual([]);
    expect(await deviceScope(f, async (id) =>
      (await asSystem(() => resolveSoftwarePolicyForDevice(id))) === f.software.refused)).toEqual([]);
    await checkPolicy(f.software.refused);
    expect(installTargets).toEqual([]);
    expect(uninstallTargets).toEqual([]);
  });

  it('a waiting or dismissed device of the reviewed group falls to the ordinary group\'s policy', async () => {
    const winners = new Map<string, string | null>();
    for (const [symbol, id] of Object.entries(f.d)) winners.set(symbol, await asSystem(() => resolveSoftwarePolicyForDevice(id)));
    // The two group assignments rank equally (level, priority 0); the earlier one wins for the admitted device.
    expect(winners.get('waiting')).toBe(f.software.ordinary);
    expect(winners.get('dismissed')).toBe(f.software.ordinary);
  });

  it('the protective fan-out still covers every stored member of the reviewed group', async () => {
    const ids = await asSystem(() => resolveAssignmentDeviceIdsForProtection('device_group', f.groups.reviewed));
    expect(symbols(f, ids)).toEqual(['admitted', 'dismissed', 'waiting']);
  });
});
