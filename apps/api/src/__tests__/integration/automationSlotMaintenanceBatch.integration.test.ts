/**
 * A scheduled automation slot reads maintenance windows in bulk: the devices it
 * runs on are the ones the one-device reader lets through, a failed read never
 * counts as no window, and the chunks are read in the job's own transaction.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as Array<{ connection: number; query: string }> }));
const reads = vi.hoisted(() => ({
  chunks: [] as number[],
  failBulk: (_ids: readonly string[]): boolean => false,
  failOne: (_id: string): boolean => false,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    async add(_name: string, _data: unknown, opts: { jobId?: string } = {}) { return { id: opts.jobId }; }
    async getJob() { return null; }
  },
  Worker: class {},
  Job: class {},
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  getBullMQConnection: () => ({}),
}));

// Records what the request pool (breeze_app) sends; fixtures use the superuser test client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push({ connection, query });
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

// The real readers; one chosen to fail does so in SQL, in the transaction it runs in.
vi.mock('../../services/maintenanceWindowBatch', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/maintenanceWindowBatch')>();
  return {
    ...original,
    resolveMaintenanceSettingsForDevices: async (ids: readonly string[]) => {
      reads.chunks.push(ids.length);
      if (reads.failBulk(ids)) await db.execute(sql`select 1/0`);
      return original.resolveMaintenanceSettingsForDevices(ids);
    },
  };
});
vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...original,
    resolveMaintenanceConfigForDevice: async (...args: Parameters<typeof original.resolveMaintenanceConfigForDevice>) => {
      if (reads.failOne(args[0])) await db.execute(sql`select 1/0`);
      return original.resolveMaintenanceConfigForDevice(...args);
    },
  };
});

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { automationRuns, configPolicyAssignments, configPolicyAutomations, configPolicyFeatureLinks, configurationPolicies, devices } from '../../db/schema';
import { __testOnly } from '../../jobs/automationWorker';
import { checkDeviceMaintenanceWindow } from '../../services/featureConfigResolver';
import { closeRedis } from '../../services/redis';
import { alertDevice, alertPolicy, alertTenant, orgOwned, partnerOwned, staticGroup, type AlertTenant, type PolicyOwner } from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { atSlotTime } from './scheduleClock';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const SLOT = new Date('2031-06-17T04:41:00.000Z');
const minutesAfterSlot = (n: number) => new Date(SLOT.getTime() + n * 60_000 + 20_000);
/** A daily one-hour window that holds automations back. */
const held = (windowStart: string) => ({ recurrence: 'daily', durationHours: 1, timezone: 'UTC', windowStart, suppressAutomations: true });

interface Scheduled { policyId: string; automationId: string; target: { level: 'organization' | 'partner'; targetId: string } }

async function scheduledAutomation(t: AlertTenant, owner: PolicyOwner): Promise<Scheduled> {
  const pg = getTestDb();
  const target = owner.orgId ? { level: 'organization' as const, targetId: owner.orgId } : { level: 'partner' as const, targetId: t.partnerId };
  const [policy] = await pg.insert(configurationPolicies).values({ ...owner, name: `slot-${randomUUID()}`, status: 'active' }).returning();
  const [link] = await pg.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'automation' }).returning();
  const [automation] = await pg.insert(configPolicyAutomations).values({
    featureLinkId: link!.id, name: 'slot', enabled: true, triggerType: 'schedule', cronExpression: '41 4 * * *', timezone: 'UTC',
    actions: [{ type: 'execute_command', command: 'true' }], sortOrder: 0,
  }).returning();
  await pg.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, ...target });
  return { policyId: policy!.id, automationId: automation!.id, target };
}

async function manyDevices(t: AlertTenant, count: number): Promise<string[]> {
  const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, (_, i) => ({
    orgId: t.orgId, siteId: t.siteId, agentId: `slot-batch-${randomUUID()}`, hostname: `slot-batch-${i}`,
    osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', status: 'online' as const,
  }))).returning({ id: devices.id });
  return rows.map((row) => row.id);
}

/** Runs the slot's job at `at`, in the context the worker gives it. */
async function runSlot(s: Scheduled, at: Date): Promise<void> {
  reads.chunks = [];
  recorder.statements = [];
  recorder.recording = true;
  try {
    await atSlotTime(at, () => asSystem(() => __testOnly.processTriggerConfigPolicySchedule({
      type: 'trigger-config-policy-schedule',
      configPolicyAutomationId: s.automationId,
      configPolicyAutomationName: 'slot',
      assignmentTargets: [s.target],
      policyId: s.policyId,
      policyName: 'slot',
      configPolicyId: s.policyId,
      slotKey: '203106170441',
      scanAt: SLOT.toISOString(),
    } as never)));
  } finally {
    recorder.recording = false;
  }
}

const runsOf = (s: Scheduled) => getTestDb().select().from(automationRuns).where(eq(automationRuns.configPolicyId, s.policyId));
/** Every device the slot's runs target, sorted. */
const targetsOf = async (s: Scheduled) => (await runsOf(s)).flatMap((run) => run.targetDeviceIds ?? []).sort();

describe('scheduled automation slot maintenance reads (real Postgres + real Redis)', () => {
  afterEach(() => {
    reads.failBulk = () => false;
    reads.failOne = () => false;
    vi.restoreAllMocks();
  });
  afterAll(async () => { await closeRedis(); });

  it('runs on the devices the one-device reader lets through, with windows of a partner, an organization and a group', async () => {
    const a = await alertTenant();
    const orgB = (await createOrganization({ partnerId: a.partnerId })).id;
    const b: AlertTenant = { partnerId: a.partnerId, orgId: orgB, siteId: (await createSite({ orgId: orgB })).id };
    const [plainA, groupA, plainB, groupB] = [await alertDevice(a), await alertDevice(a), await alertDevice(b), await alertDevice(b)];
    const slot = await scheduledAutomation(a, partnerOwned(a));
    // The partner's window is open; organization A's own is closed, its group's is open; B's group has one that lets automations run.
    await alertPolicy(partnerOwned(a), { maintenance: held('04:30'), assignments: [{ level: 'partner', targetId: a.partnerId }] });
    await alertPolicy(orgOwned(a), { maintenance: held('12:00'), assignments: [{ level: 'organization', targetId: a.orgId }] });
    await alertPolicy(orgOwned(a), { maintenance: held('04:30'), assignments: [{ level: 'device_group', targetId: await staticGroup(a, [groupA]) }] });
    await alertPolicy(orgOwned(b), {
      maintenance: { ...held('04:30'), suppressAutomations: false }, assignments: [{ level: 'device_group', targetId: await staticGroup(b, [groupB]) }],
    });

    await runSlot(slot, minutesAfterSlot(0));

    const oneByOne: string[] = [];
    for (const id of [plainA, groupA, plainB, groupB]) {
      const window = await asSystem(() => checkDeviceMaintenanceWindow(id, minutesAfterSlot(0)));
      if (!(window.active && window.suppressAutomations)) oneByOne.push(id);
    }
    expect(oneByOne).toEqual([plainA, groupB]);
    expect(await targetsOf(slot)).toEqual(oneByOne.sort());
  });

  it('leaves out of a late slot a device held at the slot by a window closed since, and one held now', async () => {
    const t = await alertTenant();
    const [free, heldThen, heldNow] = [await alertDevice(t), await alertDevice(t), await alertDevice(t)];
    const slot = await scheduledAutomation(t, orgOwned(t));
    for (const [id, start] of [[heldThen, '03:45'], [heldNow, '04:45']] as const) {
      await alertPolicy(orgOwned(t), { maintenance: held(start), assignments: [{ level: 'device', targetId: id }] });
    }
    await runSlot(slot, minutesAfterSlot(7));
    expect(await targetsOf(slot)).toEqual([free]);
  });

  it('reads a chunk one by one when its bulk read fails, and still leaves out its devices in a window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = await alertTenant();
    const [free, inWindow] = [await alertDevice(t), await alertDevice(t)];
    const slot = await scheduledAutomation(t, orgOwned(t));
    await alertPolicy(orgOwned(t), { maintenance: held('04:30'), assignments: [{ level: 'device', targetId: inWindow }] });
    reads.failBulk = () => true;
    await runSlot(slot, minutesAfterSlot(0));
    expect(reads.chunks).toEqual([2]);
    expect(await targetsOf(slot)).toEqual([free]);
  });

  it('fails the job and runs nothing when the windows cannot be read at all', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = await alertTenant();
    await alertDevice(t);
    const slot = await scheduledAutomation(t, orgOwned(t));
    reads.failBulk = () => true;
    reads.failOne = () => true;
    await expect(runSlot(slot, minutesAfterSlot(0))).rejects.toThrow();
    expect((await runsOf(slot)).map((run) => run.status)).toEqual(['failed']);
    expect(await targetsOf(slot)).toEqual([]);
  });

  it('reads 501 devices in two chunks, in the transaction of the job', async () => {
    const t = await alertTenant();
    const ids = await manyDevices(t, 501);
    const slot = await scheduledAutomation(t, orgOwned(t));
    await alertPolicy(orgOwned(t), { maintenance: held('12:00'), assignments: [{ level: 'organization', targetId: t.orgId }] });

    await runSlot(slot, minutesAfterSlot(0));

    expect(await targetsOf(slot)).toEqual(ids.sort());
    expect(reads.chunks).toEqual([500, 1]);
    const { statements } = recorder;
    const isRead = ({ query }: { query: string }) => query.includes('"config_policy_maintenance_settings"');
    const untilLastRead = statements.slice(0, statements.map(isRead).lastIndexOf(true) + 1);
    expect(untilLastRead.filter(isRead)).toHaveLength(2);
    // One device at a time, this took over 2,500.
    expect(untilLastRead.length).toBeLessThan(100);
    expect(untilLastRead.filter(({ query }) => /^\s*begin/i.test(query))).toHaveLength(1);
    expect(new Set(untilLastRead.map(({ connection }) => connection)).size).toBe(1);
  });
});
