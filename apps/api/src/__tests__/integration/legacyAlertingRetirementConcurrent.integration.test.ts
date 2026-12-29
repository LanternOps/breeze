/**
 * #13656 W4f — several API processes running the legacy alerting retirement
 * sweep at once. Real Postgres. "Another process" is a raw connection holding
 * the partner's conversion lock, as every conversion transaction does.
 */
import './setup';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const captured = vi.hoisted(() => ({ exceptions: [] as unknown[] }));
vi.mock('../../services/sentry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/sentry')>(),
  captureException: (err: unknown) => { captured.exceptions.push(err); },
}));

import { db, withSystemDbAccessContext } from '../../db';
import { configPolicyAlertRules, configPolicyFeatureLinks, configurationPolicies, monitorConversions } from '../../db/schema';
import { runLegacyAlertingRetirement } from '../../services/monitors/conversion/retirementSweep';
import { createOrganization, createPartner } from './db-utils';
import { admin, lockCount, otherProcessHolding, until } from './bootSeedHarness';

const policyIds: string[] = [];
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv('BREEZE_LEGACY_ALERTING_SWEEP', 'true');
  captured.exceptions.length = 0;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // One transaction each: the export lock hierarchy refuses a second partner in one.
  for (const id of policyIds.splice(0)) {
    await withSystemDbAccessContext(() => db.delete(configurationPolicies).where(eq(configurationPolicies.id, id)));
  }
});
afterAll(async () => { await admin.end({ timeout: 5 }); });

/** One partner with one convertible rule on an active policy and one on an inactive policy. */
async function partnerWithLegacyRules() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const ruleIds = await withSystemDbAccessContext(async () => {
    const ids: string[] = [];
    for (const status of ['active', 'inactive'] as const) {
      const [policy] = await db.insert(configurationPolicies).values({ orgId: org.id, name: `W4f ${status}`, status }).returning();
      policyIds.push(policy!.id);
      const [link] = await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy!.id, featureType: 'alert_rule', inlineSettings: { items: [] },
      }).returning();
      const [rule] = await db.insert(configPolicyAlertRules).values({
        featureLinkId: link!.id, name: 'CPU high', severity: 'high', cooldownMinutes: 5, autoResolve: true,
        conditions: [{ type: 'metric', metric: 'cpu', operator: 'gt', value: 80, durationMinutes: 5 }],
        titleTemplate: 'CPU high', messageTemplate: 'CPU high', sortOrder: 0,
      }).returning();
      ids.push(rule!.id);
    }
    return ids;
  });
  return { partnerId: partner.id, ruleIds };
}

async function expectRetiredOnce(ruleIds: string[]) {
  await withSystemDbAccessContext(async () => {
    for (const id of ruleIds) {
      const [rule] = await db.select().from(configPolicyAlertRules).where(eq(configPolicyAlertRules.id, id));
      expect(rule!.retiredAt).toBeInstanceOf(Date);
      expect(await db.select().from(monitorConversions).where(eq(monitorConversions.sourceId, id))).toHaveLength(1);
    }
  });
}

const NONE_LEFT = { configPolicyAlertRules: 0, configPolicyMonitoringWatches: 0 };

describe('legacy alerting retirement with several processes', () => {
  it('leaves a partner another process is converting, and takes it over on the next pass when that process dies', async () => {
    const busy = await partnerWithLegacyRules();
    const free = await partnerWithLegacyRules();
    const other = await otherProcessHolding(`monitor-conversion:${busy.partnerId}`);
    const run = runLegacyAlertingRetirement({ retryDelaysMs: [1_500] });
    await until('the first pass to leave the busy partner', async () =>
      warn.mock.calls.some(([m]: unknown[]) => String(m).includes('1 partner(s) left to another process')));
    await expectRetiredOnce(free.ruleIds);
    await withSystemDbAccessContext(async () => {
      const [rule] = await db.select().from(configPolicyAlertRules).where(eq(configPolicyAlertRules.id, busy.ruleIds[0]!));
      expect(rule!.retiredAt).toBeNull();
    });
    await other.die();

    expect(await run).toMatchObject({ partners: 2, converted: 2, retired: 2, failed: 0, skipped: 0, attempts: 2, remaining: NONE_LEFT });
    await expectRetiredOnce(busy.ruleIds);
    expect(captured.exceptions).toEqual([]);
  }, 60_000);

  it.each(['rollback', 'commit'] as const)(
    'the last attempt waits for an operator transaction on the partner (%s), then sweeps it', async (end) => {
      const busy = await partnerWithLegacyRules();
      const key = `monitor-conversion:${busy.partnerId}`;
      const operator = await otherProcessHolding(key);
      let settled = false;
      const run = runLegacyAlertingRetirement().finally(() => { settled = true; });
      try {
        await until('the sweep to wait for the partner', async () => settled || (await lockCount(key, false)) === 1);
        expect(settled).toBe(false);
      } finally { await operator[end](); }

      expect(await run).toMatchObject({ partners: 1, converted: 1, retired: 1, failed: 0, skipped: 0, attempts: 1, remaining: NONE_LEFT });
      await expectRetiredOnce(busy.ruleIds);
      expect(captured.exceptions).toEqual([]);
    }, 60_000);

  it('a partner still held after the last attempt\'s bound is reported, and the unretired rows are counted', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const busy = await partnerWithLegacyRules();
    const free = await partnerWithLegacyRules();
    const other = await otherProcessHolding(`monitor-conversion:${busy.partnerId}`);
    try {
      expect(await runLegacyAlertingRetirement({ retryDelaysMs: [10], finalLockWaitMs: 300 })).toMatchObject({
        partners: 1, failed: 0, skipped: 1, attempts: 2,
        remaining: { configPolicyAlertRules: 2, configPolicyMonitoringWatches: 0 } });
    } finally { await other.rollback(); }
    await expectRetiredOnce(free.ruleIds);
    const lines = error.mock.calls.map(([m]: unknown[]) => String(m));
    expect(lines.filter((m: string) => m.includes(`partner ${busy.partnerId} was not processed`) && m.includes('0.3s'))).toHaveLength(1);
    expect(captured.exceptions).toHaveLength(2);
    // The same process's next boot finds the lock free.
    expect(await runLegacyAlertingRetirement()).toMatchObject({ partners: 1, skipped: 0, remaining: NONE_LEFT });
  }, 60_000);

  it('three concurrent sweeps retire every source once and end with a clean count', async () => {
    const all = [await partnerWithLegacyRules(), await partnerWithLegacyRules(), await partnerWithLegacyRules()];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const runs = await Promise.all([1, 2, 3].map(() => runLegacyAlertingRetirement({ retryDelaysMs: [300, 600, 1_200] })));
    for (const run of runs) expect(run).toMatchObject({ failed: 0, skipped: 0, remaining: NONE_LEFT });
    for (const { ruleIds } of all) await expectRetiredOnce(ruleIds);
  }, 60_000);
});
