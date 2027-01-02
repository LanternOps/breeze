/**
 * `software_policy_audit` records when a violation starts, changes and ends, not
 * every pass that still finds it, on real Postgres as `breeze_app`.
 */
import './setup';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, softwareComplianceStatus,
  softwareInventory, softwarePolicies, softwarePolicyAudit,
} from '../../db/schema';
import { processCheckPolicy, shutdownSoftwareComplianceWorker } from '../../jobs/softwareComplianceWorker';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createDevice, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

let orgId: string;
let deviceId: string;
let policyId: string;

beforeEach(async () => {
  const env = await setupTestEnvironment({ scope: 'organization' });
  orgId = env.organization.id;
  deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
  const [policy] = await getTestDb().insert(softwarePolicies).values({
    orgId, name: 'Blocked', mode: 'blocklist', rules: { software: [{ name: 'Alpha' }, { name: 'Beta' }] },
  }).returning({ id: softwarePolicies.id });
  policyId = policy!.id;
  const [config] = await getTestDb().insert(configurationPolicies).values({ orgId, name: 'Config', status: 'active' }).returning({ id: configurationPolicies.id });
  await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policyId });
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: config!.id, level: 'organization', targetId: orgId });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await clearStatementFaults();
});
afterAll(shutdownSoftwareComplianceWorker);

const thisRow = () => and(eq(softwareComplianceStatus.policyId, policyId), eq(softwareComplianceStatus.deviceId, deviceId));
const row = async () => (await getTestDb().select().from(softwareComplianceStatus).where(thisRow()))[0];
const setRow = (set: Partial<typeof softwareComplianceStatus.$inferInsert>) => getTestDb().update(softwareComplianceStatus).set(set).where(thisRow());

/** What the device has from now on, as `name@version`. */
async function has(...titles: string[]) {
  await getTestDb().delete(softwareInventory).where(eq(softwareInventory.deviceId, deviceId));
  if (titles.length === 0) return;
  await getTestDb().insert(softwareInventory).values(titles.map((title) => {
    const [name, version] = title.split('@') as [string, string];
    return { deviceId, orgId, name, version, vendor: 'Example', lastSeen: new Date() };
  }));
}

async function pass() {
  const [policy] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  return runOutsideDbContext(() => withSystemDbAccessContext(() => processCheckPolicy({ type: 'check-policy', policyId, generation: policy!.generation })));
}

const audits = async () => (await getTestDb().select({ action: softwarePolicyAudit.action }).from(softwarePolicyAudit)
  .where(eq(softwarePolicyAudit.deviceId, deviceId)).orderBy(asc(softwarePolicyAudit.timestamp))).map((entry) => entry.action);
/** The actions one pass writes. */
async function passWrites() {
  const before = (await audits()).length;
  await pass();
  return (await audits()).slice(before);
}

describe('a compliance pass audits what changed', () => {
  it('the first detection once, then nothing while the findings stay, also in another order', async () => {
    await has('Alpha@1', 'Beta@1');
    expect(await passWrites()).toEqual(['violation_detected']);
    expect(await passWrites()).toEqual([]);
    const stored = (await row())!.violations!;
    expect(stored).toHaveLength(2);
    await setRow({ violations: [...stored].reverse() });
    expect(await passWrites()).toEqual([]);
  });

  it.each([
    ['another title', ['Beta@1']],
    ['another version', ['Alpha@2']],
    ['one more title', ['Alpha@1', 'Beta@1']],
  ])('%s: one row, then none', async (_what, next) => {
    await has('Alpha@1');
    await pass();
    await has(...next);
    expect(await passWrites()).toEqual(['violation_detected']);
    expect(await passWrites()).toEqual([]);
  });

  it('a recovery is one violation_cleared, and the return is detected again', async () => {
    await has('Alpha@1');
    await pass();
    await has();
    expect(await passWrites()).toEqual(['violation_cleared']);
    expect(await row()).toMatchObject({ status: 'compliant' });
    expect(await passWrites()).toEqual([]);
    await has('Alpha@1');
    expect(await passWrites()).toEqual(['violation_detected']);
  });

  it('a device that was always clean has no row', async () => {
    expect(await passWrites()).toEqual([]);
    expect(await passWrites()).toEqual([]);
  });

  it('after a failed check: a violation is detected again, a clean device is not "cleared"', async () => {
    await has('Alpha@1');
    await pass();
    await setRow({ status: 'unknown', violations: [] });
    expect(await passWrites()).toEqual(['violation_detected']);
    await setRow({ status: 'unknown', violations: [] });
    await has();
    expect(await passWrites()).toEqual([]);
  });

  it('back in force: the same findings are detected again, a clean device is cleared', async () => {
    await has('Alpha@1');
    await pass();
    await setRow({ outOfForceAt: new Date(Date.now() - 3_600_000) });
    expect(await passWrites()).toEqual(['violation_detected']);
    expect(await passWrites()).toEqual([]);
    await setRow({ outOfForceAt: new Date(Date.now() - 3_600_000) });
    await has();
    expect(await passWrites()).toEqual(['violation_cleared']);
  });

  it.each([
    ['violation_detected', [], ['Alpha@1'], 'compliant'],
    ['violation_cleared', ['Alpha@1'], [], 'violation'],
  ])('a failed %s insert rolls the status back, and the next pass writes both', async (action, before, after, kept) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await has(...before);
    await pass();
    await has(...after);
    await failWritesOn('software_policy_audit');
    await expect(pass()).rejects.toThrow();
    expect(await row()).toMatchObject({ status: kept });
    await clearStatementFaults();
    expect(await passWrites()).toEqual([action]);
    expect((await row())!.status).not.toBe(kept);
  });

  it('with nothing to audit it still waits for the policy before it locks a status row', async () => {
    await has('Alpha@1');
    await pass();
    let checked: ReturnType<typeof pass> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM software_policies WHERE id = ${policyId}::uuid FOR UPDATE`);
      checked = pass();
      checked.catch(() => {});
      await expect.poll(async () => ((await getTestDb().execute(sql`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%software_policies%'`)) as unknown as unknown[]).length, { timeout: 8000 }).toBe(1);
      expect(await tx.execute(sql`SELECT id FROM software_compliance_status WHERE policy_id = ${policyId}::uuid FOR UPDATE SKIP LOCKED`)).toHaveLength(1);
    });
    expect(await checked!).toMatchObject({ violations: 1 });
    expect(await audits()).toEqual(['violation_detected']);
  });
});
