/**
 * An install job of a software policy that is delivered again after the device
 * installed and reported, but before the next compliance check.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deploymentResults,
  softwareCatalog,
  softwareComplianceStatus,
  softwareDeployments,
  softwareInstallMethods,
  softwarePolicies,
} from '../../db/schema';
import { processRemediateDeviceInstall, shutdownSoftwareRemediationWorker } from '../../jobs/softwareRemediationWorker';
import { closeRedis } from '../../services/redis';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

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

describe('an install job that comes back', () => {
  it('creates no second deployment before the device was checked again', async () => {
    const [item] = await getTestDb().insert(softwareCatalog).values({ orgId, name: 'Required Tool' }).returning({ id: softwareCatalog.id });
    await getTestDb().insert(softwareInstallMethods)
      .values({ catalogId: item!.id, platform: 'windows', kind: 'winget', packageId: 'Example.RequiredTool' });
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId,
      name: `policy-${randomUUID().slice(0, 8)}`,
      mode: 'allowlist',
      rules: { software: [{ name: 'Required Tool', catalogId: item!.id }] },
      enforceMode: true,
      remediationOptions: { autoInstall: true, cooldownMinutes: 120 },
    }).returning({ id: softwarePolicies.id, generation: softwarePolicies.approvalGeneration });
    await getTestDb().insert(softwareComplianceStatus).values({
      policyId: policy!.id,
      deviceId,
      status: 'violation',
      lastChecked: new Date(Date.now() - 5_000),
      violations: [{
        type: 'missing', severity: 'high', detectedAt: new Date(Date.now() - 3_600_000).toISOString(),
        rule: { name: 'Required Tool', catalogId: item!.id },
      }],
      installRemediationStatus: 'pending',
    } as typeof softwareComplianceStatus.$inferInsert);
    const job = {
      type: 'install-remediate-device' as const, policyId: policy!.id, deviceId, catalogIds: [item!.id], generation: policy!.generation, attempt: 1,
    };
    const deployments = () => getTestDb().select().from(softwareDeployments).where(eq(softwareDeployments.softwarePolicyId, policy!.id));

    expect(await processRemediateDeviceInstall(job)).toMatchObject({ deploymentsCreated: 1 });
    // The device installed it and reported, before the next compliance check.
    await getTestDb().update(deploymentResults).set({ status: 'completed', completedAt: new Date() })
      .where(eq(deploymentResults.deviceId, deviceId));
    expect(await processRemediateDeviceInstall(job)).toMatchObject({ deploymentsCreated: 0 });
    expect(await deployments()).toHaveLength(1);

    // A check since then that still misses the title is a new reason to install,
    // also when its job runs before the check has committed.
    const later = { ...job, checkedAt: new Date(Date.now() + 1_000).toISOString() };
    expect(await processRemediateDeviceInstall(later)).toMatchObject({ deploymentsCreated: 1 });
    await getTestDb().update(deploymentResults).set({ status: 'completed', completedAt: new Date() })
      .where(eq(deploymentResults.deviceId, deviceId));
    await getTestDb().execute(sql`
      UPDATE software_compliance_status SET last_checked = now() + interval '2 seconds' WHERE policy_id = ${policy!.id}::uuid`);
    expect(await processRemediateDeviceInstall(job)).toMatchObject({ deploymentsCreated: 1 });
    expect(await deployments()).toHaveLength(3);
  });
});
