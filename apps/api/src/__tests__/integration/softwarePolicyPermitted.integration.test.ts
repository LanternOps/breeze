/**
 * #7947: an approved software title is PERMITTED, not REQUIRED. An allowlist
 * rule with `permittedOnly: true` authorizes its title where it is installed
 * and asks for it nowhere: no `missing` violation, and the install verb never
 * picks it.
 *
 * Driven through the real compliance pass (`processCheckPolicy`) against real
 * Postgres as `breeze_app`, so the rule travels through the jsonb column, the
 * normalizer the worker calls, the evaluator and the install decision exactly
 * as in production. Only the remediation enqueue is replaced, so the test sees
 * which devices and catalog items the worker would install.
 *
 * Fixture: one org, one site, a "Default Allowlist" assigned to the org, armed
 * for install (enforceMode + autoInstall), with two rules, each with a catalog
 * item:
 *   Zoom    permittedOnly: true (permitted, not required)
 *   Chrome  required
 * Two devices, both with Notepad++ (allowUnknown keeps it out of the picture):
 *   withChrome  Chrome installed, Zoom not
 *   neither     neither title
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { installTargets } = vi.hoisted(() => ({
  installTargets: [] as Array<{ deviceId: string; catalogIds: string[] }>,
}));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => deviceIds.length),
  scheduleSoftwareInstallRemediation: vi.fn(async (
    _policyId: string,
    targets: Array<{ deviceId: string; catalogIds: string[] }>,
  ) => {
    installTargets.push(...targets.map((target) => ({ deviceId: target.deviceId, catalogIds: [...target.catalogIds] })));
    return targets.map((target) => target.deviceId);
  }),
}));

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  type SoftwarePolicyViolation,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { normalizeSoftwarePolicyRules } from '../../services/softwarePolicyService';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function seed() {
  const testDb = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const siteId = (await createSite({ orgId }))!.id;
  const withChrome = (await createDevice({ orgId, siteId, hostname: `permitted-chrome-${randomUUID().slice(0, 6)}` })).id;
  const neither = (await createDevice({ orgId, siteId, hostname: `permitted-none-${randomUUID().slice(0, 6)}` })).id;

  const lastSeen = new Date();
  await testDb.insert(softwareInventory).values([
    { deviceId: withChrome, orgId, name: 'Google Chrome', version: '121.0', vendor: 'Google', lastSeen },
    { deviceId: withChrome, orgId, name: 'Notepad++', version: '8.6', vendor: 'Notepad++', lastSeen },
    { deviceId: neither, orgId, name: 'Notepad++', version: '8.6', vendor: 'Notepad++', lastSeen },
  ]);

  const zoomCatalogId = randomUUID();
  const chromeCatalogId = randomUUID();
  // Stored the way the route stores it: through the normalizer.
  const rules = normalizeSoftwarePolicyRules({
    software: [
      { name: 'Zoom', catalogId: zoomCatalogId, permittedOnly: true },
      { name: 'Google Chrome', catalogId: chromeCatalogId },
    ],
    allowUnknown: true,
  });
  const [policy] = await testDb.insert(softwarePolicies).values({
    orgId,
    name: `Default Allowlist ${randomUUID().slice(0, 8)}`,
    mode: 'allowlist',
    rules,
    enforceMode: true,
    remediationOptions: { autoInstall: true },
  }).returning({ id: softwarePolicies.id });
  const policyId = policy!.id;

  const [configPolicy] = await testDb.insert(configurationPolicies)
    .values({ orgId, name: `cp-permitted-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await testDb.insert(configPolicyFeatureLinks).values({
    configPolicyId: configPolicy!.id,
    featureType: 'software_policy',
    featurePolicyId: policyId,
  });
  await testDb.insert(configPolicyAssignments).values({ configPolicyId: configPolicy!.id, level: 'organization', targetId: orgId });

  return { orgId, policyId, withChrome, neither, zoomCatalogId, chromeCatalogId };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function checkPolicy(policyId: string) {
  const [row] = await asSystem(() => db.select({ generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.id, policyId)).limit(1));
  return asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: row?.generation }));
}

async function complianceRows(f: Fixture) {
  const rows = await asSystem(() => db.select({
    deviceId: softwareComplianceStatus.deviceId,
    status: softwareComplianceStatus.status,
    violations: softwareComplianceStatus.violations,
    installRemediationStatus: softwareComplianceStatus.installRemediationStatus,
  }).from(softwareComplianceStatus).where(and(
    eq(softwareComplianceStatus.policyId, f.policyId),
    inArray(softwareComplianceStatus.deviceId, [f.withChrome, f.neither]),
  )));
  return new Map(rows.map((row) => [row.deviceId, row]));
}

let f: Fixture;

beforeEach(async () => {
  installTargets.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  f = await seed();
});

describe('a permittedOnly allowlist rule is permitted, not required (#7947)', () => {
  it('the stored rules keep permittedOnly through the jsonb column', async () => {
    const [row] = await asSystem(() => db.select({ rules: softwarePolicies.rules })
      .from(softwarePolicies).where(eq(softwarePolicies.id, f.policyId)).limit(1));
    expect(normalizeSoftwarePolicyRules(row!.rules).software).toEqual([
      { name: 'Zoom', catalogId: f.zoomCatalogId, permittedOnly: true },
      { name: 'Google Chrome', catalogId: f.chromeCatalogId },
    ]);
  });

  it('the device with neither title has exactly one missing violation, for the required rule', async () => {
    const result = await checkPolicy(f.policyId);
    expect(result.devicesEvaluated).toBe(2);

    const rows = await complianceRows(f);
    const neither = rows.get(f.neither)!;
    const missing = (neither.violations as SoftwarePolicyViolation[]).filter((v) => v.type === 'missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.rule).toMatchObject({ name: 'Google Chrome', catalogId: f.chromeCatalogId });
    expect(neither.violations as SoftwarePolicyViolation[]).toHaveLength(1);
  });

  it('the device with only the required title is compliant: the permitted title is not asked for', async () => {
    await checkPolicy(f.policyId);

    const withChrome = (await complianceRows(f)).get(f.withChrome)!;
    expect(withChrome.status).toBe('compliant');
    expect(withChrome.violations).toEqual([]);
    expect(withChrome.installRemediationStatus).toBe('none');
  });

  it('the install verb never picks the permitted rule', async () => {
    await checkPolicy(f.policyId);

    // Only the device missing the REQUIRED title is queued, and only for its catalog item.
    expect(installTargets).toEqual([{ deviceId: f.neither, catalogIds: [f.chromeCatalogId] }]);
    expect(installTargets.flatMap((target) => target.catalogIds)).not.toContain(f.zoomCatalogId);

    const rows = await complianceRows(f);
    expect(rows.get(f.withChrome)!.installRemediationStatus).toBe('none');
    expect(rows.get(f.neither)!.installRemediationStatus).toBe('pending');
  });
});
