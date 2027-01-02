/**
 * An uninstall by a software policy whose queue job is gone: the next
 * compliance pass decides it again, or reports it when it is too old.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  softwareRemediationRequests,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import {
  getSoftwareRemediationQueue,
  processRemediateDevice,
  shutdownSoftwareRemediationWorker,
} from '../../jobs/softwareRemediationWorker';
import { closeRedis } from '../../services/redis';
import { findLostUninstalls } from '../../services/softwareUninstallRecovery';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { jobState } from './helpers/failedJob';
import { getTestDb } from './setup';

const TITLE = 'Unwanted Game Launcher';
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

let orgId: string;
let deviceId: string;

beforeEach(async () => {
  for (const method of ['warn', 'log', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  orgId = (await createOrganization({ partnerId: (await createPartner()).id })).id;
  deviceId = (await createDevice({ orgId, siteId: (await createSite({ orgId })).id })).id;
});

afterAll(async () => {
  await shutdownSoftwareRemediationWorker();
  await closeRedis();
});

async function assignPolicy(values: Omit<typeof softwarePolicies.$inferInsert, 'orgId' | 'name'>) {
  const testDb = getTestDb();
  const [policy] = await testDb.insert(softwarePolicies)
    .values({ orgId, name: `policy-${randomUUID().slice(0, 8)}`, ...values })
    .returning({ id: softwarePolicies.id, generation: softwarePolicies.approvalGeneration });
  const [config] = await testDb.insert(configurationPolicies)
    .values({ orgId, name: `cp-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await testDb.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
  await testDb.insert(configPolicyAssignments)
    .values({ configPolicyId: config!.id, level: 'organization', targetId: orgId });
  return policy!;
}

describe('an uninstall a compliance row waits for', () => {
  /** A device with the title, a policy against it, and a row that says `pending`. */
  async function seed(options: { armed: boolean; detectedAt: Date; status?: string; lastAttemptAt?: Date; gracePeriodHours?: number; savedAt?: Date }) {
    await getTestDb().insert(softwareInventory)
      .values({ deviceId, orgId, name: TITLE, version: '4.2.0', vendor: 'Example', lastSeen: new Date() });
    const policy = await assignPolicy({
      mode: 'blocklist',
      rules: { software: [{ name: TITLE }] },
      enforceMode: true,
      remediationOptions: { autoUninstall: options.armed, cooldownMinutes: 120, gracePeriod: options.gracePeriodHours ?? 0 },
      updatedAt: options.savedAt ?? hoursAgo(24 * 90),
    });
    const [row] = await getTestDb().insert(softwareComplianceStatus).values({
      policyId: policy.id,
      deviceId,
      status: 'violation',
      lastChecked: hoursAgo(1),
      violations: [{
        type: 'unauthorized', severity: 'high', detectedAt: options.detectedAt.toISOString(),
        software: { name: TITLE, version: '4.2.0', vendor: 'Example' }, rule: { name: TITLE },
      }],
      remediationStatus: options.status ?? 'pending',
      lastRemediationAttempt: options.lastAttemptAt ?? null,
    } as typeof softwareComplianceStatus.$inferInsert).returning({ id: softwareComplianceStatus.id });
    return { policyId: policy.id, generation: policy.generation, rowId: row!.id, jobId: `software-remediation-${policy.id}-${deviceId}` };
  }
  const check = (s: { policyId: string; generation: number }) =>
    asSystem(() => processCheckPolicy({ type: 'check-policy', policyId: s.policyId, generation: s.generation }));
  const row = async (s: { rowId: string }) => (await getTestDb().select().from(softwareComplianceStatus)
    .where(eq(softwareComplianceStatus.id, s.rowId)))[0]!;
  const commands = () => getTestDb().select().from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'software_uninstall')));

  it.each(['pending', 'in_progress'])('is queued again when it is %s and its job is gone', async (status) => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(1), status });
    await check(s);
    expect(await jobState('software-remediation', s.jobId)).toBe('waiting');
    expect((await row(s)).remediationStatus).toBe('pending');
  });

  it('is sent once when the job runs twice, and the next pass leaves it alone', async () => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(1) });
    await check(s);
    const job = { type: 'remediate-device' as const, policyId: s.policyId, deviceId, trigger: 'auto' as const };
    await asSystem(() => processRemediateDevice(job));
    await asSystem(() => processRemediateDevice(job));
    await getSoftwareRemediationQueue().obliterate({ force: true });
    await check(s);
    expect(await commands()).toHaveLength(1);
    expect(await jobState('software-remediation', s.jobId)).toBeNull();
  });

  it.each([
    ['the last attempt was three hours ago', { lastAttemptAt: hoursAgo(3) }],
    ['a long grace period has just ended', { gracePeriodHours: 24 * 60 - 1 }],
    ['the policy was armed an hour ago', { savedAt: hoursAgo(1) }],
  ])('is queued again for a title found long ago when %s', async (_what, options) => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(24 * 60), ...options });
    await check(s);
    expect(await jobState('software-remediation', s.jobId)).toBe('waiting');
    expect((await row(s)).remediationStatus).toBe('pending');
  });

  it('is left alone while its command waits for a device that is away', async () => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(24 * 60), lastAttemptAt: hoursAgo(30) });
    await getTestDb().insert(deviceCommands)
      .values({ deviceId, type: 'software_uninstall', status: 'pending', payload: { name: TITLE, policyId: s.policyId, complianceStatusId: s.rowId } });
    await check(s);
    expect(await row(s)).toMatchObject({ remediationStatus: 'pending', remediationErrors: null });
    expect(await jobState('software-remediation', s.jobId)).toBeNull();
  });

  it('is queued again while an uninstall of the policy that belongs to another list waits for the device', async () => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(1) });
    await getTestDb().insert(deviceCommands)
      .values({ deviceId, type: 'software_uninstall', status: 'pending', payload: { name: 'Another title', policyId: s.policyId } });
    await check(s);
    expect(await jobState('software-remediation', s.jobId)).toBe('waiting');
  });

  it('is not reported as lost when its result arrives while the pass looks', async () => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(24 * 60) });
    const lost = await asSystem(() => findLostUninstalls(s.policyId, [deviceId], async () => {
      await getTestDb().update(softwareComplianceStatus).set({ remediationStatus: 'completed' }).where(eq(softwareComplianceStatus.id, s.rowId));
      return false;
    }));
    expect([...lost]).toEqual([]);
  });

  it.each([
    ['does not answer', () => new Promise<boolean>(() => {})],
    ['cannot be asked', () => Promise.reject(new Error('Redis was away'))],
  ])('is not lost while the queue %s', async (_what, isQueued) => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(1) });
    expect([...await asSystem(() => findLostUninstalls(s.policyId, [deviceId], isQueued, 200))]).toEqual([]);
  }, 10_000);

  it('is not sent when it may be older than a day; staff see why', async () => {
    const s = await seed({ armed: true, detectedAt: hoursAgo(24 * 60) });
    await check(s);
    await check(s);
    expect(await jobState('software-remediation', s.jobId)).toBeNull();
    const after = await row(s);
    expect(after.remediationStatus).toBe('gave_up');
    expect(after.remediationErrors).toEqual([{ message: expect.stringContaining('never reached the device') }]);
  });

  it('that a person asked for is reported once its time is up, and waited for before that', async () => {
    const s = await seed({ armed: false, detectedAt: hoursAgo(24 * 60) });
    const [request] = await getTestDb().insert(softwareRemediationRequests)
      .values({ orgId, policyId: s.policyId, deviceId, expiresAt: new Date(Date.now() + 60_000) })
      .returning({ id: softwareRemediationRequests.id });
    await check(s);
    expect((await row(s)).remediationStatus).toBe('pending');

    await getTestDb().update(softwareRemediationRequests).set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(softwareRemediationRequests.id, request!.id));
    await check(s);
    const after = await row(s);
    expect(after.remediationStatus).toBe('failed');
    expect(after.remediationErrors).toEqual([{ message: expect.stringContaining('never reached the device') }]);
    expect(await jobState('software-remediation', s.jobId)).toBeNull();
  });
});
