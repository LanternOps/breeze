/**
 * One due check of a policy is one evaluation: a second delivery of its job, at
 * the same time or later, starts no second remediation run per device. A job
 * that failed does not hold the policy's next check back.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { automationPolicies, automationRuns, automations, devices } from '../../db/schema';
import {
  __processEvaluatePolicy,
  __processScanDuePolicies,
  shutdownPolicyEvaluationWorker,
} from '../../jobs/policyEvaluationWorker';
import { closeRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { endedMinutesAgo, jobState, leaveFailedJob } from './helpers/failedJob';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

async function seed(lastEvaluatedAt: Date | null, deviceCount = 2) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  return withSystemDbAccessContext(async () => {
    const rows = await db.insert(devices).values(Array.from({ length: deviceCount }, (_, n) => ({
      orgId: org.id,
      siteId: site.id,
      agentId: `once-${randomUUID()}`,
      hostname: `once-${n}-${randomUUID().slice(0, 6)}`,
      osType: 'windows' as const,
      osVersion: '10.0.19045',
      architecture: 'amd64',
      agentVersion: '1.0.0',
      status: 'online' as const,
    }))).returning({ id: devices.id });
    const [automation] = await db.insert(automations).values({
      orgId: org.id,
      name: `remediation ${randomUUID()}`,
      enabled: true,
      trigger: { type: 'manual' },
      actions: [{ type: 'run_script', scriptId: randomUUID() }],
      onFailure: 'stop',
    }).returning({ id: automations.id });
    const [policy] = await db.insert(automationPolicies).values({
      orgId: org.id,
      name: `once ${randomUUID()}`,
      enabled: true,
      targets: { deviceIds: rows.map((row) => row.id) },
      // No device here satisfies it.
      rules: [{ type: 'os_version', minOsVersion: '99.0.0', remediationAutomationId: automation!.id }],
      enforcement: 'enforce',
      checkIntervalMinutes: 60,
      lastEvaluatedAt,
    }).returning({ id: automationPolicies.id });
    return { policyId: policy!.id, automationId: automation!.id };
  });
}

const runsOf = (automationId: string) => withSystemDbAccessContext(() =>
  db.select({ id: automationRuns.id }).from(automationRuns).where(eq(automationRuns.automationId, automationId)));

describe('a due policy check (real Postgres + real Redis)', () => {
  afterAll(async () => {
    await shutdownPolicyEvaluationWorker();
    await closeRedis();
  });

  it('delivered twice, one after the other, starts one remediation run per device', async () => {
    const { policyId, automationId } = await seed(minutesAgo(61));
    expect(await __processEvaluatePolicy(policyId)).toMatchObject({ devicesEvaluated: 2, nonCompliant: 2 });
    expect(await __processEvaluatePolicy(policyId)).toMatchObject({ devicesEvaluated: 0, nonCompliant: 0 });
    expect(await runsOf(automationId)).toHaveLength(2);
  });

  it('delivered to two workers at the same time starts one remediation run per device', async () => {
    const { policyId, automationId } = await seed(null);
    await Promise.all([__processEvaluatePolicy(policyId), __processEvaluatePolicy(policyId)]);
    expect(await runsOf(automationId)).toHaveLength(2);
  });

  it('is queued again a quarter of an hour after an evaluation that failed, although its job is still kept', async () => {
    const { policyId } = await seed(minutesAgo(61));
    const jobId = `policy-evaluate-${policyId}`;
    await leaveFailedJob('policy-evaluation', 'evaluate-policy', jobId, { type: 'evaluate-policy', policyId });
    await __processScanDuePolicies();
    expect(await jobState('policy-evaluation', jobId)).toBe('failed');
    await endedMinutesAgo('policy-evaluation', jobId, 16);
    await __processScanDuePolicies();
    expect(await jobState('policy-evaluation', jobId)).toBe('waiting');
  });
});
