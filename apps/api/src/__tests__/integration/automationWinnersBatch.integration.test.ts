/**
 * The batch automation resolver (`resolveAutomationsForDevicesWithPolicy`,
 * which a scheduled automation runs over its whole device set at trigger and
 * again at execute) ranks each device's candidates in memory. It decides which
 * devices run a script, so it must answer exactly as
 * `resolveAutomationsForDeviceWithPolicy` (which the event fan-out uses), write
 * the same refused-group audits, and send a number of statements that does not
 * grow with the number of devices.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const recorder = vi.hoisted(() => ({ recording: false, statements: 0 }));
const queued = vi.hoisted(() => [] as Array<{ name: string; data: Record<string, unknown>; jobId?: string }>);
const reads = vi.hoisted(() => ({ fail: false }));

vi.mock('bullmq', () => ({
  Queue: class {
    async add(name: string, data: Record<string, unknown>, opts: { jobId?: string } = {}) {
      queued.push({ name, data, jobId: opts.jobId });
      return { id: opts.jobId };
    }
    async addBulk(jobs: unknown[]) { return jobs; }
    async getJob() { return null; }
  },
  Worker: class {},
  Job: class {},
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  getBullMQConnection: () => ({}),
}));
// Counts what the request pool (breeze_app) sends; fixtures use the superuser test client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => (
    options?.connection?.application_name === 'breeze-api'
      ? original(url, { ...options, debug: () => { if (recorder.recording) recorder.statements += 1; } })
      : original(url, options)
  );
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});
// The real read the batch starts with; one chosen to fail does so in SQL, in the transaction it runs in.
vi.mock('../../services/devicePolicySetBatch', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/devicePolicySetBatch')>();
  return {
    ...original,
    loadDevicePolicySets: async (...args: Parameters<typeof original.loadDevicePolicySets>) => {
      if (reads.fail && args[1].includes('automation')) await db.execute(sql`select 1/0`);
      return original.loadDevicePolicySets(...args);
    },
  };
});

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  automationRuns,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
  monitorConversions,
} from '../../db/schema';
import { __testOnly } from '../../jobs/automationWorker';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createExecutionTargetScan, resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import {
  resolveAutomationsForDevicesWithPolicy,
  resolveAutomationsForDeviceWithPolicy,
  type ResolvedDeviceAutomations,
} from '../../services/featureConfigResolver';
import { closeRedis } from '../../services/redis';
import { alertTenant, orgOwned, partnerOwned, reviewedGroup, staticGroup, type AlertTenant, type PolicyOwner } from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { atSlotTime } from './scheduleClock';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const T0 = new Date('2026-03-01T10:00:00.000Z');
const T1 = new Date('2026-03-01T10:00:01.000Z');
const SLOT = new Date('2031-06-17T04:41:00.000Z');
const REFUSED = 'automation_schedule.execution_target_refused_agent_reported_fields';

type Level = 'partner' | 'organization' | 'site' | 'device_group' | 'device';
interface Target { level: Level; targetId: string; priority?: number; createdAt?: Date; roleFilter?: string[]; osFilter?: string[] }
/** `converted`: retired by a monitor conversion that carries its workflow. `reverted`: that conversion was undone. */
type Row = 'live' | 'retired' | 'converted' | 'reverted';
interface PolicyInput { rows?: Row[] | 'no link'; status?: 'active' | 'inactive'; parentPolicyId?: string }

/** One policy with its automation list (`rows`, a live one unless given) and its assignments. */
async function policy(owner: PolicyOwner, targets: Target[], { rows = ['live'], status = 'active', parentPolicyId }: PolicyInput = {}) {
  const pg = getTestDb();
  const [config] = await pg.insert(configurationPolicies)
    .values({ ...owner, name: `aw-${randomUUID()}`, status, ...(parentPolicyId ? { parentPolicyId } : {}) }).returning();
  const automationIds: string[] = [];
  if (rows !== 'no link') {
    const [link] = await pg.insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'automation' }).returning();
    for (const [i, row] of rows.entries()) {
      const [automation] = await pg.insert(configPolicyAutomations).values({
        featureLinkId: link!.id, name: `${row}-${i}`, enabled: true, triggerType: 'schedule', cronExpression: '41 4 * * *', timezone: 'UTC',
        actions: [{ type: 'execute_command', command: 'true' }], sortOrder: rows.length - i, retiredAt: row === 'live' ? null : T0,
      }).returning();
      automationIds.push(automation!.id);
      if (row === 'converted' || row === 'reverted') {
        await pg.insert(monitorConversions).values({
          orgId: owner.orgId, partnerId: owner.partnerId, sourceTable: 'config_policy_automations', sourceId: automation!.id,
          policyId: config!.id, previewHash: randomUUID(), sourceState: { workflowId: randomUUID() }, revertedAt: row === 'reverted' ? T1 : null,
        });
      }
    }
  }
  const assignmentIds = targets.length === 0 ? [] : (await pg.insert(configPolicyAssignments)
    .values(targets.map((target) => ({ createdAt: T0, ...target, configPolicyId: config!.id })))
    .returning({ id: configPolicyAssignments.id })).map(({ id }) => id);
  return { policyId: config!.id, automationIds, assignmentIds, target: targets[0] };
}

async function manyDevices(t: AlertTenant, count: number, at: (i: number) => Partial<typeof devices.$inferInsert> = () => ({})) {
  return getTestDb().transaction(async (tx) => {
    // A holding organization takes a device only from enrollment.
    await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
    const rows = await tx.insert(devices).values(Array.from({ length: count }, (_, i) => ({
      orgId: t.orgId, siteId: t.siteId, agentId: `aw-${randomUUID()}`, hostname: `aw-${i}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', status: 'online' as const, ...at(i),
    }))).returning({ id: devices.id });
    return rows.map((row) => row.id);
  });
}

/** A dynamic group on a field the server controls: an ordinary execution target. */
async function dynamicGroup(t: AlertTenant, members: string[]): Promise<string> {
  const filter = { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: t.siteId }] };
  return groupWith(t, 'dynamic', filter, members, 'dynamic_rule');
}

/** A static group holding a member its definition does not explain: refused for every member. */
const taintedGroup = (t: AlertTenant, members: string[]) => groupWith(t, 'static', null, members, 'dynamic_rule');

async function groupWith(t: AlertTenant, type: string, filter: unknown, members: string[], addedBy: string): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${t.orgId}::uuid, ${`aw-${randomUUID()}`}, ${type}, ${filter ? JSON.stringify(filter) : null}::jsonb, ${filter ? '{siteId}' : '{}'}::text[])
    RETURNING id
  `);
  for (const deviceId of members) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${deviceId}::uuid, ${group!.id}::uuid, ${t.orgId}::uuid, ${addedBy})
    `);
  }
  return group!.id;
}

/** As the worker asked before the batch: one resolution per device, one scan. */
async function oneByOne(ids: readonly string[]): Promise<Map<string, ResolvedDeviceAutomations | null>> {
  const scan = createExecutionTargetScan();
  const out = new Map<string, ResolvedDeviceAutomations | null>();
  for (const id of ids) out.set(id, await resolveAutomationsForDeviceWithPolicy(id, db, { scan }));
  return out;
}

const refusalRows = async () => (await getTestDb().execute<{ owner: string }>(sql`
  SELECT concat_ws('|', resource_id, org_id, partner_id, details::text) AS owner FROM audit_logs WHERE action = ${REFUSED} ORDER BY 1
`)).map((row) => row.owner);

/** The refusal audits `run` writes, from an open window; the writes are not awaited by the resolver. */
async function auditsOf(run: () => Promise<unknown>, expected: number): Promise<string[]> {
  resetRefusedExecutionGroupAuditThrottle();
  const before = await refusalRows();
  await run();
  await vi.waitFor(async () => expect((await refusalRows()).length).toBeGreaterThanOrEqual(before.length + expected), { timeout: 5_000, interval: 50 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const after = await refusalRows();
  for (const row of before) after.splice(after.indexOf(row), 1);
  return after;
}

async function countStatements<T>(run: () => Promise<T>): Promise<{ result: T; statements: number }> {
  recorder.statements = 0;
  recorder.recording = true;
  try {
    return { result: await run(), statements: recorder.statements };
  } finally {
    recorder.recording = false;
  }
}

/** Repeatable pseudo-random choices (mulberry32). */
function choices(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, chance: (p: number) => next() < p };
}

beforeEach(() => {
  queued.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  reads.fail = false;
  __setReviewedGroupsExecuteForTest(null);
  vi.restoreAllMocks();
});
afterAll(async () => { await closeRedis(); });

describe('resolveAutomationsForDevicesWithPolicy', () => {
  it('names the winner of each device, the same one as the per-device resolver', async () => {
    const t = await alertTenant();
    const otherOrg = (await createOrganization({ partnerId: t.partnerId })).id;
    const sibling: AlertTenant = { partnerId: t.partnerId, orgId: otherOrg, siteId: (await createSite({ orgId: otherOrg })).id };
    const foreign = await alertTenant();
    const parked = await alertTenant({ type: 'unassigned_pool' });
    const names = ['site', 'group', 'dynamic', 'device', 'osFiltered', 'roleFiltered', 'priority', 'created', 'tie', 'inactive',
      'empty', 'retired', 'converted', 'reverted', 'inherits', 'overrides'] as const;
    const [inOrg, [partnerOnly], [none], [pool]] = [
      await manyDevices(t, names.length, () => ({ deviceRole: 'workstation' })), await manyDevices(sibling, 1), await manyDevices(foreign, 1), await manyDevices(parked, 1),
    ];
    const d = Object.fromEntries(names.map((name, i) => [name, inOrg[i]!])) as Record<(typeof names)[number], string>;
    const to = (name: (typeof names)[number], rest: Partial<Target> = {}): Target => ({ level: 'device', targetId: d[name], ...rest });

    const partnerWide = await policy(partnerOwned(t), [{ level: 'partner', targetId: t.partnerId }]);
    await policy(partnerOwned(parked), [{ level: 'partner', targetId: parked.partnerId }, { level: 'organization', targetId: parked.orgId }]);
    await policy(orgOwned(t), [{ level: 'organization', targetId: t.orgId }]);
    const site = await policy(orgOwned(t), [{ level: 'site', targetId: t.siteId }]);
    const group = await policy(orgOwned(t), [{ level: 'device_group', targetId: await staticGroup(t, [d.group, d.device]) }]);
    const dynamic = await policy(orgOwned(t), [{ level: 'device_group', targetId: await dynamicGroup(t, [d.dynamic]) }]);
    const direct = await policy(orgOwned(t), [
      to('tie'), to('device'), to('osFiltered', { osFilter: ['linux'] }), to('roleFiltered', { roleFilter: ['server'] }),
      to('priority', { priority: 5 }), to('created', { createdAt: T1 }),
    ]);
    const rival = await policy(orgOwned(t), [to('tie'), to('priority', { priority: 1, createdAt: T1 }), to('created')]);
    await policy(orgOwned(t), [to('inactive')], { status: 'inactive' });
    const empty = await policy(orgOwned(t), [to('empty')], { rows: [] });
    await policy(orgOwned(t), [to('retired')], { rows: ['retired', 'retired'] });
    const converted = await policy(orgOwned(t), [to('converted')], { rows: ['converted'] });
    await policy(orgOwned(t), [to('reverted')], { rows: ['reverted'] });
    const parent = await policy(partnerOwned(t), []);
    const inherits = await policy(orgOwned(t), [to('inherits')], { rows: 'no link', parentPolicyId: parent.policyId });
    const overrides = await policy(orgOwned(t), [to('overrides')], { rows: ['live', 'retired', 'live'], parentPolicyId: parent.policyId });

    const missing = randomUUID();
    const ids = [...inOrg, partnerOnly!, none!, pool!, missing];
    await asSystem(async () => {
      const batch = await resolveAutomationsForDevicesWithPolicy([...ids, ids[0]!]);
      const wins = (id: string) => { const won = batch.get(id); return won && [won.configPolicyId, won.automations.map((a) => a.id)]; };
      const tie = direct.assignmentIds[0]! < rival.assignmentIds[0]! ? direct : rival;
      const all = (p: { policyId: string; automationIds: string[] }) => [p.policyId, p.automationIds];
      expect(Object.fromEntries(names.map((name) => [name, wins(d[name])]))).toEqual({
        site: all(site), group: all(group), dynamic: all(dynamic), device: all(direct),
        osFiltered: all(site), roleFiltered: all(site), priority: all(rival), created: all(rival), tie: all(tie), inactive: all(site),
        // An empty list wins with nothing to run; a list retired altogether is passed over, unless a live conversion carries it.
        empty: [empty.policyId, []], retired: all(site), converted: [converted.policyId, []], reverted: all(site),
        inherits: [inherits.policyId, parent.automationIds],
        // By sort order, which the fixture counts down.
        overrides: [overrides.policyId, [overrides.automationIds[2], overrides.automationIds[0]]],
      });
      expect(wins(partnerOnly!)).toEqual(all(partnerWide));
      for (const id of [none!, pool!, missing]) expect(batch.get(id)).toBeNull();
      expect(batch.size).toBe(ids.length);
      expect(batch).toEqual(await oneByOne(ids));
    });
  });

  it.each([[true, 11], [false, 12], [true, 13], [false, 14]])(
    'agrees with the per-device resolver over generated policies (reviewed groups run: %s, seed %i), past one chunk, audits included',
    async (reviewed, seed) => {
      __setReviewedGroupsExecuteForTest(reviewed);
      const { pick, chance } = choices(seed);
      const t = await alertTenant();
      const secondSite: AlertTenant = { ...t, siteId: (await createSite({ orgId: t.orgId })).id };
      const look = () => ({ deviceRole: pick(['workstation', 'server']), osType: pick(['windows', 'linux', 'macos'] as const) });
      // The first device and the last ones fall in different chunks and share groups.
      const many = seed === 11;
      const ids = [...await manyDevices(t, 30, look), ...await manyDevices(secondSite, many ? 500 : 30, look)];
      const some = () => [...ids.slice(0, 30), ...ids.slice(-30)].filter(() => chance(0.3));
      const groups: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        groups.push(await staticGroup(t, some()), await dynamicGroup(t, some()), await taintedGroup(t, some()));
        groups.push(await reviewedGroup(t, { members: some(), admitted: some() }));
      }
      const parents = [await policy(partnerOwned(t), []), await policy(partnerOwned(t), [], { rows: ['retired'] })];
      for (let i = 0; i < 60; i += 1) {
        const partnerWide = chance(0.3);
        const target = (): Target => {
          const level = pick(['organization', 'site', 'device_group', 'device_group', 'device', 'device', ...(partnerWide ? ['partner' as const] : [])] as const);
          const targetId = { partner: t.partnerId, organization: t.orgId, site: pick([t.siteId, secondSite.siteId]), device_group: pick(groups), device: pick(ids.slice(0, 30)) }[level];
          return {
            level, targetId, priority: pick([0, 0, 1]), createdAt: pick([T0, T0, T1]),
            ...(chance(0.3) ? { roleFilter: pick([[], ['server'], ['server', 'workstation']]) } : {}),
            ...(chance(0.3) ? { osFilter: pick([['windows'], ['linux', 'macos']]) } : {}),
          };
        };
        const targets = new Map(Array.from({ length: 3 }, target).map((one) => [`${one.level}:${one.targetId}`, one]));
        await policy(partnerWide ? partnerOwned(t) : orgOwned(t), [...targets.values()], {
          rows: pick([['live'], ['live'], ['live', 'retired'], [], ['retired'], ['converted'], ['reverted', 'retired'], 'no link']),
          status: chance(0.15) ? 'inactive' : 'active',
          ...(!partnerWide && chance(0.3) ? { parentPolicyId: pick(parents).policyId } : {}),
        });
      }

      let single!: Awaited<ReturnType<typeof oneByOne>>;
      let batch!: typeof single;
      const singleAudits = await auditsOf(() => asSystem(async () => { single = await oneByOne(ids); }), 1);
      const batchAudits = await auditsOf(() => asSystem(async () => { batch = await resolveAutomationsForDevicesWithPolicy(ids); }), singleAudits.length);
      expect(batch).toEqual(single);
      expect(new Set([...batch.values()].map((won) => won?.configPolicyId)).size).toBeGreaterThan(10);
      expect(singleAudits.length).toBeGreaterThan(0);
      expect(batchAudits).toEqual(singleAudits);
    },
    120_000,
  );

  it('audits a refused group once for the devices it holds back, against the organization or the partner', async () => {
    const t = await alertTenant();
    const ids = await manyDevices(t, 3);
    const refused = await taintedGroup(t, ids);
    const unassigned = await taintedGroup(t, ids);
    await policy(orgOwned(t), [{ level: 'device_group', targetId: refused }]);
    await policy(partnerOwned(t), [{ level: 'device_group', targetId: refused, priority: 1 }]);
    const org = await policy(orgOwned(t), [{ level: 'organization', targetId: t.orgId }]);

    let winners!: Map<string, ResolvedDeviceAutomations | null>;
    const audits = await auditsOf(() => asSystem(async () => { winners = await resolveAutomationsForDevicesWithPolicy(ids); }), 2);
    expect([...winners.values()].map((won) => won?.configPolicyId)).toEqual(ids.map(() => org.policyId));
    expect(audits).toHaveLength(2);
    expect(audits.filter((row) => row.startsWith(`${refused}|${t.orgId}|`))).toHaveLength(1);
    expect(audits.filter((row) => row.startsWith(`${refused}|${t.partnerId}|`))).toHaveLength(1);
    expect(audits.join()).not.toContain(unassigned);

    // The window is still open for both: a second resolution writes nothing.
    await asSystem(() => resolveAutomationsForDevicesWithPolicy(ids));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect((await refusalRows()).filter((row) => row.startsWith(refused))).toHaveLength(2);
  });
});

describe('a scheduled config-policy automation', () => {
  type Scheduled = Awaited<ReturnType<typeof policy>>;
  const at = new Date(SLOT.getTime() + 20_000);
  const trigger = (s: Scheduled) => atSlotTime(at, () => asSystem(() => __testOnly.processTriggerConfigPolicySchedule({
    type: 'trigger-config-policy-schedule', configPolicyAutomationId: s.automationIds[0], configPolicyAutomationName: 'aw',
    assignmentTargets: [s.target], policyId: s.policyId, policyName: 'aw', configPolicyId: s.policyId,
    slotKey: '203106170441', scanAt: SLOT.toISOString(),
  } as never)));
  const execute = () => {
    const job = queued.find(({ name }) => name === 'execute-config-policy-run')!;
    return atSlotTime(at, () => runOutsideDbContext(() => __testOnly.processExecuteConfigPolicyRun(job.data as never, job.jobId!)));
  };
  const commandDevices = async () => (await getTestDb().select().from(deviceCommands)).map((command) => command.deviceId).sort();
  const runsOf = (s: Scheduled) => getTestDb().select().from(automationRuns).where(eq(automationRuns.configPolicyId, s.policyId));
  const orgWide = (t: AlertTenant) => policy(orgOwned(t), [{ level: 'organization', targetId: t.orgId }]);

  it('sends its command to the devices its policy wins, and not to one another policy took between trigger and execute', async () => {
    const t = await alertTenant();
    const [closer, moved, ...kept] = await manyDevices(t, 5);
    const slot = await orgWide(t);
    await policy(orgOwned(t), [{ level: 'device', targetId: closer! }]);

    expect(await trigger(slot)).toEqual({ devicesQueued: 4 });
    expect((await runsOf(slot))[0]!.targetDeviceIds).toEqual([moved!, ...kept].sort());
    await policy(orgOwned(t), [{ level: 'device', targetId: moved! }]);

    await execute();
    expect(await commandDevices()).toEqual([...kept].sort());
  });

  it('fails the trigger when the winners cannot be read, and runs nothing', async () => {
    const t = await alertTenant();
    await manyDevices(t, 2);
    const slot = await orgWide(t);
    reads.fail = true;
    await expect(trigger(slot)).rejects.toThrow();
    expect(await runsOf(slot)).toEqual([]);
    expect(queued).toEqual([]);
  });

  it('fails the execute job when the winners cannot be read, and sends no command', async () => {
    const t = await alertTenant();
    await manyDevices(t, 2);
    const slot = await orgWide(t);
    await trigger(slot);
    reads.fail = true;
    await expect(execute()).rejects.toThrow();
    expect(await commandDevices()).toEqual([]);
  });

  it('finds the winners of 30 devices with as many statements as of 3', async () => {
    const counts: number[] = [];
    for (const size of [3, 30]) {
      const t = await alertTenant();
      const ids = await manyDevices(t, size);
      const slot = await orgWide(t);
      await policy(orgOwned(t), [{ level: 'device_group', targetId: await staticGroup(t, ids.slice(0, 1)) }]);
      const { result, statements } = await countStatements(() => trigger(slot));
      expect(result).toEqual({ devicesQueued: size - 1 });
      counts.push(statements);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBe(counts[0]);
  });
});
