/**
 * The backup health summary judges all its failed and low-readiness devices at once.
 * Each device must get the answer `isCriticalBackupDevice` gives it alone, and the
 * number of statements must not grow with the number of low-readiness devices.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: 0 }));
const assignedLookup = vi.hoisted(() => ({ fails: false }));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = args[1] as { connection?: { application_name?: string } } | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    return original(args[0], {
      ...options,
      debug: () => {
        if (recorder.recording) recorder.statements += 1;
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...actual,
    resolveAllBackupAssignedDevices: async (orgId: string) => {
      if (assignedLookup.fails) throw new Error('forced assigned-device lookup failure');
      return actual.resolveAllBackupAssignedDevices(orgId);
    },
  };
});

import { withDbAccessContext, type DbAccessContext } from '../../db';
import {
  backupConfigs,
  backupJobs,
  backupVerifications,
  configPolicyAssignments,
  configPolicyBackupSettings,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  recoveryReadiness,
} from '../../db/schema';
import { findCriticalBackupDevices, isCriticalBackupDevice } from '../../routes/backup/criticality';
import { getBackupHealthSummary } from '../../routes/backup/readinessCalculator';
import { verificationHealthStatus } from '../../routes/backup/verification';
import { resolveAllBackupAssignedDevices } from '../../services/featureConfigResolver';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function tenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [site1, site2] = [await createSite({ orgId: org.id }), await createSite({ orgId: org.id })];
  const orgCaller: DbAccessContext = {
    scope: 'organization',
    orgId: org.id,
    accessibleOrgIds: [org.id],
    accessiblePartnerIds: [],
    currentPartnerId: partner.id,
  };
  const partnerCaller: DbAccessContext = {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: [org.id],
    accessiblePartnerIds: [partner.id],
    currentPartnerId: partner.id,
  };
  return { partnerId: partner.id, orgId: org.id, site1: site1.id, site2: site2.id, orgCaller, partnerCaller };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

async function addDevice(t: Tenant, siteId: string, opts: { tags?: string[]; decommissioned?: boolean; score?: number } = {}) {
  const [device] = await getTestDb().insert(devices).values({
    orgId: t.orgId, siteId, agentId: randomUUID(), hostname: randomUUID(), osType: 'windows', osVersion: '11',
    architecture: 'amd64', agentVersion: '1.0.0-test', tags: opts.tags ?? [],
    status: opts.decommissioned ? 'decommissioned' : 'online',
  }).returning({ id: devices.id });
  await getTestDb().insert(recoveryReadiness).values({
    orgId: t.orgId, deviceId: device!.id, readinessScore: opts.score ?? 10, riskFactors: [], calculatedAt: new Date(),
  });
  return device!.id;
}

async function addPolicy(t: Tenant, opts: {
  level?: 'organization' | 'site' | 'device_group' | 'device';
  targetId?: string;
  partnerWide?: boolean;
  parentPolicyId?: string;
  inlineSettings?: Record<string, unknown>;
  targets?: Record<string, unknown>;
  osFilter?: string[];
}) {
  const owner = opts.partnerWide ? { partnerId: t.partnerId } : { orgId: t.orgId };
  const [policy] = await getTestDb().insert(configurationPolicies)
    .values({ ...owner, name: randomUUID(), parentPolicyId: opts.parentPolicyId })
    .returning({ id: configurationPolicies.id });
  if (!opts.parentPolicyId) {
    const [link] = await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'backup', inlineSettings: opts.inlineSettings })
      .returning({ id: configPolicyFeatureLinks.id });
    await getTestDb().insert(configPolicyBackupSettings)
      .values({ ...owner, featureLinkId: link!.id, targets: opts.targets ?? {} });
  }
  if (opts.level) {
    await getTestDb().insert(configPolicyAssignments).values({
      configPolicyId: policy!.id, level: opts.level, targetId: opts.targetId!, osFilter: opts.osFilter,
    });
  }
  return policy!.id;
}

async function addFailedVerifications(t: Tenant, deviceIds: string[]) {
  const [config] = await getTestDb().insert(backupConfigs)
    .values({ orgId: t.orgId, name: 'c', type: 'file', provider: 'local', providerConfig: {} })
    .returning({ id: backupConfigs.id });
  for (const deviceId of deviceIds) {
    const [job] = await getTestDb().insert(backupJobs)
      .values({ orgId: t.orgId, configId: config!.id, deviceId, status: 'completed' })
      .returning({ id: backupJobs.id });
    await getTestDb().insert(backupVerifications).values({
      orgId: t.orgId, deviceId, backupJobId: job!.id, verificationType: 'integrity', status: 'failed',
      startedAt: new Date(), completedAt: new Date(),
    });
  }
}

/** One device per way a device is, or is not, critical. The org's own policy is critical. */
async function mixedFleet() {
  const t = await tenant();
  const [group] = await getTestDb().insert(deviceGroups)
    .values({ orgId: t.orgId, name: 'group', type: 'static' }).returning({ id: deviceGroups.id });
  const ids = {
    byTag: await addDevice(t, t.site1, { tags: [' Tier0 '] }),
    bySiteTargets: await addDevice(t, t.site1),
    plainByGroup: await addDevice(t, t.site1),
    byDeviceInline: await addDevice(t, t.site1),
    byInheritedTargets: await addDevice(t, t.site1),
    byOrgInline: await addDevice(t, t.site2),
    byOrgPastOsFilter: await addDevice(t, t.site2),
    plainByDevice: await addDevice(t, t.site2),
    retiredByTag: await addDevice(t, t.site2, { tags: ['critical'], decommissioned: true }),
    retiredByOrg: await addDevice(t, t.site2, { decommissioned: true }),
    retiredPlain: await addDevice(t, t.site2, { decommissioned: true }),
  };
  await getTestDb().insert(deviceGroupMemberships).values(
    [ids.plainByGroup, ids.byDeviceInline, ids.byInheritedTargets]
      .map((deviceId) => ({ deviceId, groupId: group!.id, orgId: t.orgId })),
  );
  await addPolicy(t, { level: 'organization', targetId: t.orgId, inlineSettings: { critical: true } });
  await addPolicy(t, { level: 'site', targetId: t.site1, targets: { tier: 'tier1' } });
  await addPolicy(t, { level: 'device_group', targetId: group!.id });
  await addPolicy(t, { level: 'device', targetId: ids.byDeviceInline, inlineSettings: { priority: 'tier0' } });
  await addPolicy(t, { level: 'device', targetId: ids.byOrgPastOsFilter, osFilter: ['linux'] });
  for (const targetId of [ids.byTag, ids.plainByDevice, ids.retiredByTag, ids.retiredPlain]) {
    await addPolicy(t, { level: 'device', targetId });
  }
  const parentPolicyId = await addPolicy(t, { partnerWide: true, targets: { criticality: 'critical' } });
  await addPolicy(t, { level: 'device', targetId: ids.byInheritedTargets, parentPolicyId });
  await addFailedVerifications(t, [
    ids.bySiteTargets, ids.plainByGroup,
    ids.byOrgInline, ids.byOrgInline, ids.plainByDevice, ids.retiredByTag, ids.retiredByOrg, ids.retiredPlain,
  ]);
  return { t, ids };
}

const hideTags = () => getTestDb().execute(sql`ALTER TABLE devices RENAME COLUMN tags TO tags_hidden`);

afterEach(async () => {
  assignedLookup.fails = false;
  await getTestDb().execute(sql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'devices' AND column_name = 'tags_hidden')
      THEN ALTER TABLE devices RENAME COLUMN tags_hidden TO tags; END IF;
    END $$`);
});

runDb('every device gets the answer the per-device check gives it', async () => {
  const { t, ids } = await mixedFleet();
  const all = Object.values(ids);
  await withDbAccessContext(t.orgCaller, async () => {
    const assigned = await resolveAllBackupAssignedDevices(t.orgId);
    const critical = await findCriticalBackupDevices(t.orgId, all, assigned);
    expect(Object.entries(ids).filter(([, id]) => critical.has(id)).map(([name]) => name)).toEqual([
      'byTag', 'bySiteTargets', 'byDeviceInline', 'byInheritedTargets', 'byOrgInline', 'byOrgPastOsFilter',
      'retiredByTag', 'retiredByOrg',
    ]);
    for (const id of all) expect(critical.has(id)).toBe(await isCriticalBackupDevice(t.orgId, id));
  });
});

runDb('partner, org, one-site and no-site callers count the critical rows they can see', async () => {
  const { t } = await mixedFleet();
  const counts = async (caller: DbAccessContext, siteIds?: string[]) => {
    const summary = await withDbAccessContext(caller, () => getBackupHealthSummary(t.orgId, siteIds));
    expect(summary.readFailed).toBe(false);
    return [
      summary.escalations.verificationFailures, summary.escalations.criticalVerificationFailures,
      summary.readiness.lowReadinessCount, summary.readiness.criticalDevicesAtRisk,
    ];
  };
  expect(await counts(t.partnerCaller)).toEqual([8, 5, 11, 8]);
  expect(await counts(t.orgCaller)).toEqual([8, 5, 11, 8]);
  expect(await counts(t.orgCaller, [t.site1])).toEqual([2, 1, 5, 4]);
  expect(await counts(t.orgCaller, [])).toEqual([0, 0, 0, 0]);
});

runDb('a failed tag read still counts devices that are critical by policy', async () => {
  const { t } = await mixedFleet();
  await hideTags();
  const summary = await withDbAccessContext(t.orgCaller, () => getBackupHealthSummary(t.orgId));
  expect(summary.readFailed).toBe(true);
  expect(summary.escalations.criticalVerificationFailures).toBe(4);
  expect(summary.readiness.criticalDevicesAtRisk).toBe(6);
  expect(verificationHealthStatus(summary)).toBe('critical');
});

runDb('a failed tag read with no failure critical by policy answers unknown', async () => {
  const t = await tenant();
  const deviceId = await addDevice(t, t.site1, { tags: ['critical'] });
  await addPolicy(t, { level: 'organization', targetId: t.orgId });
  await addFailedVerifications(t, [deviceId]);
  await hideTags();
  const summary = await withDbAccessContext(t.orgCaller, () => getBackupHealthSummary(t.orgId));
  expect(summary.escalations).toEqual({ verificationFailures: 1, criticalVerificationFailures: 0 });
  expect(verificationHealthStatus(summary)).toBe('unknown');
});

runDb('a failed assigned-device lookup falls back to the per-device check', async () => {
  const { t } = await mixedFleet();
  assignedLookup.fails = true;
  const summary = await withDbAccessContext(t.orgCaller, () => getBackupHealthSummary(t.orgId));
  expect(summary.readFailed).toBe(true);
  expect(summary.verification.coveragePercent).toBe(0);
  expect(summary.escalations.criticalVerificationFailures).toBe(5);
  expect(summary.readiness.criticalDevicesAtRisk).toBe(8);
});

runDb('the statements do not grow with the number of low-readiness devices', async () => {
  const t = await tenant();
  await addPolicy(t, { level: 'organization', targetId: t.orgId, inlineSettings: { critical: true } });
  await addDevice(t, t.site1);
  for (let i = 0; i < 9; i++) await addDevice(t, t.site1, { score: 95 });
  const measure = async () => {
    recorder.statements = 0;
    recorder.recording = true;
    const summary = await withDbAccessContext(t.orgCaller, () => getBackupHealthSummary(t.orgId));
    recorder.recording = false;
    return { atRisk: summary.readiness.criticalDevicesAtRisk, statements: recorder.statements };
  };

  await measure(); // process-wide caches fill on the first call
  const one = await measure();
  await getTestDb().update(recoveryReadiness).set({ readinessScore: 10 }).where(eq(recoveryReadiness.orgId, t.orgId));
  const ten = await measure();

  expect(one.atRisk).toBe(1);
  expect(ten.atRisk).toBe(10);
  expect(one.statements).toBeGreaterThan(5);
  expect(ten.statements).toBe(one.statements);
});
