/**
 * The patch scheduler reads maintenance windows in bulk: the devices it targets
 * are the ones the one-device reader lets through, a failed read targets
 * nothing, and no transaction reads more than one chunk (#1105, #1896).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));
const chunks = vi.hoisted(() => ({ sizes: [] as number[], fail: (_ids: readonly string[]): boolean => false }));

// Records what the request pool (breeze_app) sends; fixtures use the superuser test client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

// The real reader; a chunk chosen to fail does so in SQL, inside its own transaction.
vi.mock('../../services/maintenanceWindowBatch', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/maintenanceWindowBatch')>();
  return {
    ...original,
    resolveMaintenanceSettingsForDevices: async (ids: readonly string[]) => {
      chunks.sizes.push(ids.length);
      if (chunks.fail(ids)) await db.execute(sql`select 1/0`);
      return original.resolveMaintenanceSettingsForDevices(ids);
    },
  };
});

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configPolicyPatchSettings, configurationPolicies, devices, patchJobs, patchPolicies } from '../../db/schema';
import { __testOnly } from '../../jobs/patchSchedulerWorker';
import { checkDeviceMaintenanceWindow } from '../../services/featureConfigResolver';
import { closeRedis } from '../../services/redis';
import { alertDevice, alertPolicy, alertTenant, orgOwned, partnerOwned, staticGroup, type AlertTenant, type PolicyOwner } from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { getTestDb } from './setup';

const { scanAndCreateJobs } = __testOnly;
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const SLOT = new Date('2031-06-17T04:41:00.000Z');
const minutesAfterSlot = (n: number) => new Date(SLOT.getTime() + n * 60_000 + 20_000);
/** A daily one-hour window that holds patching back. */
const held = (windowStart: string) => ({ recurrence: 'daily', durationHours: 1, timezone: 'UTC', windowStart, suppressPatching: true });

async function patchPolicy(t: AlertTenant, owner: PolicyOwner): Promise<string> {
  const pg = getTestDb();
  const [ring] = await pg.insert(patchPolicies).values({ partnerId: t.partnerId, kind: 'ring', name: `ring-${randomUUID()}` }).returning();
  const [policy] = await pg.insert(configurationPolicies).values({ ...owner, name: `patch-${randomUUID()}`, status: 'active' }).returning();
  const [link] = await pg.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ring!.id, inlineSettings: {} }).returning();
  await pg.insert(configPolicyPatchSettings).values({ featureLinkId: link!.id, sources: ['os'], scheduleFrequency: 'daily', scheduleTime: '04:41' });
  await pg.insert(configPolicyAssignments).values({
    configPolicyId: policy!.id, ...(owner.orgId ? { level: 'organization', targetId: owner.orgId } : { level: 'partner', targetId: t.partnerId }),
  });
  return policy!.id;
}

async function manyDevices(t: AlertTenant, count: number): Promise<string[]> {
  const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, (_, i) => ({
    orgId: t.orgId, siteId: t.siteId, agentId: `patch-batch-${randomUUID()}`, hostname: `patch-batch-${i}`,
    osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', status: 'online' as const,
  }))).returning({ id: devices.id });
  return rows.map((row) => row.id);
}

/** Every device the policy's jobs target, sorted. */
async function targetsOf(policyId: string): Promise<string[]> {
  const jobs = await getTestDb().select({ targets: patchJobs.targets }).from(patchJobs).where(eq(patchJobs.configPolicyId, policyId));
  return jobs.flatMap((job) => (job.targets as { deviceIds: string[] }).deviceIds).sort();
}

async function scanAt(at: Date): Promise<string[]> {
  vi.setSystemTime(at);
  chunks.sizes = [];
  recorder.statements = [];
  recorder.recording = true;
  try {
    await scanAndCreateJobs();
  } finally {
    recorder.recording = false;
  }
  return [...recorder.statements];
}

describe('patch scheduler maintenance reads (real Postgres + real Redis)', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: minutesAfterSlot(-60) }); });
  afterEach(() => {
    chunks.fail = () => false;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  afterAll(async () => { await closeRedis(); });

  it('targets the devices the one-device reader lets through, with windows of a partner, an organization and a group', async () => {
    const a = await alertTenant();
    const orgB = (await createOrganization({ partnerId: a.partnerId })).id;
    const b: AlertTenant = { partnerId: a.partnerId, orgId: orgB, siteId: (await createSite({ orgId: orgB })).id };
    const [plainA, groupA, plainB, groupB] = [await alertDevice(a), await alertDevice(a), await alertDevice(b), await alertDevice(b)];
    const policyId = await patchPolicy(a, partnerOwned(a));
    // The partner's window is open; organization A's own is closed, its group's is open; B's group has one that lets patches run.
    await alertPolicy(partnerOwned(a), { maintenance: held('04:30'), assignments: [{ level: 'partner', targetId: a.partnerId }] });
    await alertPolicy(orgOwned(a), { maintenance: held('12:00'), assignments: [{ level: 'organization', targetId: a.orgId }] });
    await alertPolicy(orgOwned(a), { maintenance: held('04:30'), assignments: [{ level: 'device_group', targetId: await staticGroup(a, [groupA]) }] });
    await alertPolicy(orgOwned(b), {
      maintenance: { ...held('04:30'), suppressPatching: false }, assignments: [{ level: 'device_group', targetId: await staticGroup(b, [groupB]) }],
    });

    await scanAt(minutesAfterSlot(0));

    const oneByOne: string[] = [];
    for (const id of [plainA, groupA, plainB, groupB]) {
      const window = await asSystem(() => checkDeviceMaintenanceWindow(id, minutesAfterSlot(0)));
      if (!(window.active && window.suppressPatching)) oneByOne.push(id);
    }
    expect(oneByOne).toEqual([plainA, groupB]);
    expect(await targetsOf(policyId)).toEqual(oneByOne.sort());
  });

  it('leaves out of a late run a device held at the slot by a window closed since, and one held now', async () => {
    const t = await alertTenant();
    const [free, heldThen, heldNow] = [await alertDevice(t), await alertDevice(t), await alertDevice(t)];
    const policyId = await patchPolicy(t, orgOwned(t));
    for (const [id, start] of [[heldThen, '03:45'], [heldNow, '04:45']] as const) {
      await alertPolicy(orgOwned(t), { maintenance: held(start), assignments: [{ level: 'device', targetId: id }] });
    }
    await scanAt(minutesAfterSlot(7));
    expect(await targetsOf(policyId)).toEqual([free]);
  });

  it('targets nothing for a policy when one of its chunks cannot be read, runs the others, and asks again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const [t, other] = [await alertTenant(), await alertTenant()];
    const ids = await manyDevices(t, 501);
    const otherDevice = await alertDevice(other);
    const policyId = await patchPolicy(t, orgOwned(t));
    const otherPolicyId = await patchPolicy(other, orgOwned(other));

    // The second chunk only: the first one was read and judged by then.
    chunks.fail = (chunk) => chunk.length === 1 && ids.includes(chunk[0]!);
    await scanAt(minutesAfterSlot(0));
    expect([...chunks.sizes].sort((x, y) => x - y)).toEqual([1, 1, 500]);
    expect(await targetsOf(policyId)).toEqual([]);
    expect(await targetsOf(otherPolicyId)).toEqual([otherDevice]);

    chunks.fail = () => false;
    await scanAt(minutesAfterSlot(1));
    expect(await targetsOf(policyId)).toEqual(ids.sort());
  });

  it('reads 501 devices in two chunks, each in a transaction of its own, late slot included', async () => {
    const t = await alertTenant();
    const ids = await manyDevices(t, 501);
    const policyId = await patchPolicy(t, orgOwned(t));
    await alertPolicy(orgOwned(t), { maintenance: held('12:00'), assignments: [{ level: 'organization', targetId: t.orgId }] });

    const statements = await scanAt(minutesAfterSlot(7));

    expect(await targetsOf(policyId)).toEqual(ids.sort());
    // One device at a time, this scan sent over 8,000.
    expect(statements.length).toBeLessThan(100);
    expect(chunks.sizes).toEqual([500, 1]);
    const readsPerTransaction: number[] = [];
    for (const statement of statements) {
      if (/^\s*begin/i.test(statement)) readsPerTransaction.push(0);
      else if (statement.includes('"config_policy_maintenance_settings"')) readsPerTransaction[readsPerTransaction.length - 1]! += 1;
    }
    expect(readsPerTransaction.filter((reads) => reads > 0)).toEqual([1, 1]);
  });
});
