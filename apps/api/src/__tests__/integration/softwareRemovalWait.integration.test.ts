/**
 * Each title waits for itself before an automatic uninstall (#15435), on real
 * Postgres: when a policy comes into force on a device and goes out of force,
 * and that no order of saves, passes and jobs removes a title sooner.
 *
 * Time is moved by writing the stored times back (`age`), never by a fake
 * clock: the pass, the saves and the job each read the real one.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  softwarePolicyAudit,
  type SoftwarePolicyRulesDefinition,
  type SoftwarePolicyViolation,
} from '../../db/schema';
import {
  getSoftwareComplianceQueue,
  processCheckPolicy,
  processScanPolicies,
  shutdownSoftwareComplianceWorker,
} from '../../jobs/softwareComplianceWorker';
import {
  getSoftwareRemediationQueue,
  processRemediateDevice,
  shutdownSoftwareRemediationWorker,
} from '../../jobs/softwareRemediationWorker';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { registerComplianceTools } from '../../services/aiToolsCompliance';
import { registerPolicyPrereqTools } from '../../services/aiToolsPolicyPrereqs';
import { closeRedis } from '../../services/redis';
import { stampDenialsSince } from '../../services/softwarePolicyRuleLists';
import { upsertSoftwareComplianceStatuses } from '../../services/softwarePolicyService';
import { createDevice } from './db-utils';
import { getTestDb } from './setup';
import {
  inToolContext, LIST_EDITOR, seedListAnswersWorld, toolAuth, type ListAnswersWorld,
} from './softwareListAnswers.fixtures';

const HOUR = 3_600_000;
const GRACE = 24;
const hoursAgo = (n: number) => new Date(Date.now() - n * HOUR);
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const EXECUTE = { resource: 'devices', action: 'execute' };

let world: ListAnswersWorld;
let orgId: string;
let deviceId: string;
let configId: string;

beforeEach(async () => {
  for (const method of ['warn', 'log', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  world = await seedListAnswersWorld([...LIST_EDITOR, EXECUTE]);
  orgId = world.a.organization.id;
  deviceId = (await createDevice({ orgId, siteId: world.siteA1.id })).id;
  await getSoftwareRemediationQueue().obliterate({ force: true });
  await getSoftwareComplianceQueue().obliterate({ force: true });
});

afterAll(async () => {
  await shutdownSoftwareRemediationWorker();
  await shutdownSoftwareComplianceWorker();
  await closeRedis();
});

type Rules = SoftwarePolicyRulesDefinition;
const rule = (name: string, sinceHoursAgo?: number, over: Record<string, unknown> = {}) =>
  ({ name, ...(sinceHoursAgo === undefined ? {} : { since: hoursAgo(sinceHoursAgo).toISOString() }), ...over });

async function policyFor(rules: Rules, over: Partial<typeof softwarePolicies.$inferInsert> = {}, target: { level: 'organization' | 'device' | 'site'; id: string } | null = { level: 'organization', id: orgId }) {
  const testDb = getTestDb();
  const [policy] = await testDb.insert(softwarePolicies).values({
    orgId, name: `policy-${randomUUID().slice(0, 8)}`, mode: 'blocklist', rules, enforceMode: true,
    remediationOptions: { autoUninstall: true, gracePeriod: GRACE, cooldownMinutes: 1 },
    ...over,
  }).returning({ id: softwarePolicies.id });
  if (target) {
    const [config] = await testDb.insert(configurationPolicies)
      .values(over.partnerId
        ? { partnerId: over.partnerId, name: `cp-${randomUUID().slice(0, 8)}`, status: 'active' }
        : { orgId, name: `cp-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    configId = config!.id;
    await testDb.insert(configPolicyFeatureLinks).values({ configPolicyId: configId, featureType: 'software_policy', featurePolicyId: policy!.id });
    await testDb.insert(configPolicyAssignments).values({ configPolicyId: configId, level: target.level, targetId: target.id });
  }
  return policy!.id;
}

const install = (name: string, device = deviceId, org = orgId) => getTestDb().insert(softwareInventory)
  .values({ deviceId: device, orgId: org, name, version: '1.0', vendor: 'Example', lastSeen: new Date() });

async function pass(policyId: string, deviceIds?: string[]) {
  const [policy] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  return asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: policy!.generation, deviceIds }));
}
/** Runs the policy's job for the device, as the worker does: it leaves the queue, which holds one for each pair. */
async function job(policyId: string, device = deviceId) {
  await getSoftwareRemediationQueue().remove(`software-remediation-${policyId}-${device}`);
  return asSystem(() => processRemediateDevice({ type: 'remediate-device', policyId, deviceId: device, trigger: 'auto' }));
}
const rowOf = async (policyId: string, device = deviceId) => (await getTestDb().select().from(softwareComplianceStatus)
  .where(and(eq(softwareComplianceStatus.policyId, policyId), eq(softwareComplianceStatus.deviceId, device))))[0];
const removed = async (device = deviceId) => (await getTestDb().select({ payload: deviceCommands.payload }).from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, device), eq(deviceCommands.type, 'software_uninstall'))).orderBy(asc(deviceCommands.createdAt)))
  .map((command) => (command.payload as { name: string }).name).sort();

/** Moves the finding, the row's force times and the rules' `since` that many hours into the past. */
async function age(policyId: string, hours: number, device = deviceId) {
  const back = (value: string) => new Date(Date.parse(value) - hours * HOUR).toISOString();
  const row = (await rowOf(policyId, device))!;
  await getTestDb().update(softwareComplianceStatus).set({
    violations: (row.violations ?? []).map((violation: SoftwarePolicyViolation) => ({
      ...violation,
      detectedAt: back(violation.detectedAt),
      ...(violation.rule?.since ? { rule: { ...violation.rule, since: back(violation.rule.since) } } : {}),
      ...(violation.waitsSince ? { waitsSince: back(violation.waitsSince) } : {}),
    })),
    inForceSince: row.inForceSince && new Date(row.inForceSince.getTime() - hours * HOUR),
    outOfForceAt: row.outOfForceAt && new Date(row.outOfForceAt.getTime() - hours * HOUR),
  }).where(eq(softwareComplianceStatus.id, row.id));
  const [policy] = await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  const older = <R extends { since?: string }>(list?: R[]) => list?.map((entry) => (entry.since ? { ...entry, since: back(entry.since) } : entry));
  const rules = policy!.rules;
  await getTestDb().update(softwarePolicies).set({
    rules: { ...rules, software: older(rules.software)!, ...(rules.denied ? { denied: older(rules.denied) } : {}) },
  }).where(eq(softwarePolicies.id, policyId));
}

async function save(policyId: string, body: Record<string, unknown>, method = 'PATCH') {
  const app = new Hono();
  app.route('/software-policies', softwarePoliciesRoutes);
  const res = await app.request(`/software-policies/${policyId}`, {
    method, headers: { Authorization: `Bearer ${world.a.token}`, 'content-type': 'application/json' },
    ...(method === 'PATCH' ? { body: JSON.stringify(body) } : {}),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  await getSoftwareComplianceQueue().obliterate({ force: true });
}

/** One title, found and denied long ago: its wait is over. */
async function dueTitle(over: Partial<typeof softwarePolicies.$inferInsert> = {}) {
  await install('Toolbar');
  const policyId = await policyFor({ software: [rule('Toolbar', 0)] }, over);
  await pass(policyId);
  expect((await rowOf(policyId))!.violations).toHaveLength(1);
  await age(policyId, GRACE + 1);
  return policyId;
}
const assign = () => getTestDb().insert(configPolicyAssignments).values({ configPolicyId: configId, level: 'organization', targetId: orgId });
const unassign = () => getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, configId));

describe('the time a policy is in force on a device', () => {
  it('a new status row starts now', async () => {
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    const before = Date.now();
    await pass(policyId);
    const row = (await rowOf(policyId))!;
    expect(row.inForceSince!.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.inForceSince!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(row.outOfForceAt).toBeNull();
    await pass(policyId);
    expect((await rowOf(policyId))!.inForceSince).toEqual(row.inForceSince);
  });

  it('a full pass marks a device that the policy no longer decides, and the next pass that decides it starts again', async () => {
    const other = (await createDevice({ orgId, siteId: world.siteA1.id })).id;
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    const started = (await rowOf(policyId))!.inForceSince!;
    // A closer policy takes the device away.
    const closer = await policyFor({ software: [rule('Else')] }, {}, { level: 'device', id: deviceId });
    const closerConfig = configId;
    await pass(policyId);
    expect(await rowOf(policyId)).toMatchObject({ inForceSince: started, outOfForceAt: expect.any(Date) });
    expect((await rowOf(policyId, other))!.outOfForceAt).toBeNull();
    const marked = (await rowOf(policyId))!.outOfForceAt;
    await pass(policyId);
    expect((await rowOf(policyId))!.outOfForceAt, 'the first time it was seen stays').toEqual(marked);

    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, closerConfig));
    await pass(policyId);
    const again = (await rowOf(policyId))!;
    expect(again.outOfForceAt).toBeNull();
    expect(again.inForceSince!.getTime()).toBeGreaterThan(marked!.getTime());
    expect(await rowOf(closer)).toBeUndefined();
  });

  it('also when it decides none', async () => {
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    await unassign();
    expect((await pass(policyId)).devicesEvaluated).toBe(0);
    expect((await rowOf(policyId))!.outOfForceAt).toEqual(expect.any(Date));
  });

  it('a pass over some devices marks nobody', async () => {
    const other = (await createDevice({ orgId, siteId: world.siteA1.id })).id;
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    await pass(policyId, [other]);
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
    await unassign();
    await pass(policyId, [other]);
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
    expect((await rowOf(policyId, other))!.outOfForceAt).toBeNull();
  });

  it('a policy that is switched off marks its rows at the save, through the route and both tools', async () => {
    type Handler = (input: Record<string, unknown>, auth: ReturnType<typeof toolAuth>) => Promise<string>;
    const tools = new Map<string, { handler: Handler }>();
    const map = { set: (name: string, tool: unknown) => tools.set(name, tool as { handler: Handler }) } as never;
    registerComplianceTools(map);
    registerPolicyPrereqTools(map);
    const viaTool = (name: string) => async (policyId: string) => {
      const answer = await inToolContext(world.a, () => tools.get(name)!.handler({ action: 'update', policyId, isActive: false }, toolAuth(world.a)));
      expect(JSON.parse(answer)).not.toHaveProperty('error');
    };
    const control = await policyFor({ software: [rule('Else')] }, {}, { level: 'device', id: (await createDevice({ orgId, siteId: world.siteA2.id })).id });
    await pass(control);
    for (const switchOff of [
      (policyId: string) => save(policyId, { isActive: false }),
      viaTool('manage_software_policy'),
      viaTool('manage_software_policies'),
    ]) {
      const policyId = await policyFor({ software: [rule('Toolbar')] }, {}, { level: 'device', id: deviceId });
      await pass(policyId);
      expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
      await switchOff(policyId);
      expect((await rowOf(policyId))!.outOfForceAt).toEqual(expect.any(Date));
      await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, configId));
    }
    const rows = await getTestDb().select({ out: softwareComplianceStatus.outOfForceAt }).from(softwareComplianceStatus).where(eq(softwareComplianceStatus.policyId, control));
    expect(rows).toEqual([{ out: null }]);
  });

  it('a save that leaves the policy on, or that was off already, marks nothing', async () => {
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    await save(policyId, { name: 'Renamed', isActive: true });
    await save(policyId, { enforceMode: false });
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
  });

  it('and at the next scan, whoever switched it off, also when no policy is active', async () => {
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    await asSystem(() => processScanPolicies());
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, policyId));
    await asSystem(() => processScanPolicies());
    const marked = (await rowOf(policyId))!.outOfForceAt;
    expect(marked).toEqual(expect.any(Date));
    await asSystem(() => processScanPolicies());
    expect((await rowOf(policyId))!.outOfForceAt).toEqual(marked);
  });

  it('a row from before the migration stays null, and its wait is counted from the finding', async () => {
    await install('Toolbar');
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    await getTestDb().update(softwareComplianceStatus).set({ inForceSince: null }).where(eq(softwareComplianceStatus.policyId, policyId));
    // The migration again, on a database that has it.
    await getTestDb().execute(sql.raw(readFileSync(new URL('../../../migrations/2027-03-05-160000-software-compliance-in-force.sql', import.meta.url), 'utf8')));
    await pass(policyId);
    expect(await rowOf(policyId)).toMatchObject({ inForceSince: null, outOfForceAt: null });
    await age(policyId, GRACE + 1);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a pass over a partner-wide policy writes rows for its own devices only', async () => {
    const partnerId = world.a.partner.id;
    const inB = (await createDevice({ orgId: world.orgB.id, siteId: world.siteB.id })).id;
    const outside = (await createDevice({ orgId: world.other.organization.id, siteId: world.other.site.id })).id;
    const own = await policyFor({ software: [rule('Else')] });
    await pass(own);
    const ownBefore = await rowOf(own);
    const wide = await policyFor({ software: [rule('Toolbar')] }, { orgId: null, partnerId }, { level: 'partner' as never, id: partnerId });
    await pass(wide);
    expect((await rowOf(wide, inB))!.inForceSince).toEqual(expect.any(Date));
    expect(await rowOf(wide, outside)).toBeUndefined();
    expect(await rowOf(wide), 'the closer policy decides the device').toBeUndefined();
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, configId));
    await pass(wide);
    expect((await rowOf(wide, inB))!.outOfForceAt).toEqual(expect.any(Date));
    expect(await rowOf(own)).toEqual(ownBefore);
  });
});

describe('passes at the same time', () => {
  const write = (policyId: string, decidedAt: Date) => asSystem(() => upsertSoftwareComplianceStatuses([
    { deviceId, policyId, status: 'compliant', violations: [], checkedAt: new Date(), decidedAt },
  ]));

  it('a pass that read its devices before the policy went out of force does not bring it back', async () => {
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    const { inForceSince } = (await rowOf(policyId))!;
    const readBefore = new Date();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await save(policyId, { isActive: false });
    const { outOfForceAt } = (await rowOf(policyId))!;
    await write(policyId, readBefore);
    expect(await rowOf(policyId)).toMatchObject({ inForceSince, outOfForceAt });
    await write(policyId, new Date());
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
    expect((await rowOf(policyId))!.inForceSince!.getTime()).toBeGreaterThan(outOfForceAt!.getTime());
  });

  it('two that both bring it back start it once', async () => {
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    await unassign();
    await pass(policyId);
    await assign();
    await Promise.all([pass(policyId), pass(policyId)]);
    const { inForceSince, outOfForceAt } = (await rowOf(policyId))!;
    expect(outOfForceAt).toBeNull();
    await pass(policyId);
    expect((await rowOf(policyId))!.inForceSince).toEqual(inForceSince);
  });

  it('passes, a scan and a switch-off of a policy with many devices do not lock each other out', async () => {
    for (let n = 0; n < 12; n += 1) await createDevice({ orgId, siteId: world.siteA1.id });
    const policyId = await policyFor({ software: [rule('Toolbar')] });
    await pass(policyId);
    const [first] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
    const check = () => asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: first!.generation }));
    await Promise.all([check(), check(), save(policyId, { isActive: false }), check(), asSystem(() => processScanPolicies())]);
    const rows = await getTestDb().select({ out: softwareComplianceStatus.outOfForceAt }).from(softwareComplianceStatus).where(eq(softwareComplianceStatus.policyId, policyId));
    expect(rows).toHaveLength(13);
    expect(rows.every((row) => row.out !== null)).toBe(true);
  });

  it('a switch-off waits for a job that holds a status row, and the job writes its audit meanwhile', async () => {
    const policyId = await dueTitle();
    let saved: Promise<void> | undefined;
    await asSystem(async () => {
      await db.update(softwareComplianceStatus).set({ remediationStatus: 'in_progress' }).where(eq(softwareComplianceStatus.policyId, policyId));
      saved = runOutsideDbContext(() => save(policyId, { isActive: false }));
      // Long enough for the save to hold the policy and wait for the row.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await db.insert(softwarePolicyAudit).values({ orgId, policyId, deviceId, action: 'test', actor: 'system' });
    });
    await saved;
    expect((await rowOf(policyId))!.outOfForceAt).toEqual(expect.any(Date));
  });
});

describe('only the titles whose wait is over are removed', () => {
  it('one title is due and one waits: the job removes the first, later the second', async () => {
    await install('Toolbar');
    await install('Game');
    const policyId = await policyFor({ software: [rule('Toolbar', 0)] });
    await pass(policyId);
    await age(policyId, GRACE + 1);
    const { rules } = (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId)))[0]!;
    await save(policyId, { rules: { software: [...rules.software, { name: 'Game' }] } });
    expect((await pass(policyId)).remediationQueued).toBe(1);
    expect((await job(policyId)).commandsQueued).toBe(1);
    expect(await removed()).toEqual(['Toolbar']);
    expect((await rowOf(policyId))!.uninstallRemediationAttempts).toBe(1);

    // The device reports: Toolbar is gone, and it took attempts. Nothing is due yet.
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.name, 'Toolbar'));
    await getTestDb().update(deviceCommands).set({ status: 'completed' });
    await getTestDb().update(softwareComplianceStatus).set({ remediationStatus: 'completed', lastRemediationAttempt: hoursAgo(5), uninstallRemediationAttempts: 5 });
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await rowOf(policyId))!.remediationStatus, 'its attempts are used up').toBe('gave_up');
    await age(policyId, GRACE + 1);
    expect((await pass(policyId)).remediationQueued, 'Game came due after them').toBe(1);
    await job(policyId);
    expect((await rowOf(policyId))!.uninstallRemediationAttempts).toBe(1);
    expect(await removed()).toEqual(['Game', 'Toolbar']);
  });

  it('a denial of a title with an old finding waits its full time', async () => {
    // An allowlist that names nothing finds the title; the denial comes later.
    await install('Toolbar');
    const strict: Rules = { software: [rule('Other', undefined, { permittedOnly: true })] };
    const policyId = await policyFor(strict, { mode: 'allowlist' });
    await pass(policyId);
    await age(policyId, GRACE * 3);
    await getTestDb().update(softwarePolicies).set({ rules: { ...strict, denied: [rule('Toolbar', 1)] } }).where(eq(softwarePolicies.id, policyId));
    // The job of an earlier pass runs before the next one: the title is denied by now.
    expect((await job(policyId)).commandsQueued).toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await job(policyId)).commandsQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
    expect((await job(policyId)).commandsQueued).toBe(1);
  });

  it('with a grace period of 0 a new finding is removed as today', async () => {
    await install('Toolbar');
    const policyId = await policyFor({ software: [] }, { remediationOptions: { autoUninstall: true, gracePeriod: 0 } });
    await getTestDb().update(softwarePolicies).set({ rules: { software: [rule('Toolbar', 0)] } }).where(eq(softwarePolicies.id, policyId));
    expect((await pass(policyId)).remediationQueued).toBe(1);
    expect((await job(policyId)).commandsQueued).toBe(1);
  });

  it('a job that is judged while the policy is out of force on the device removes nothing, and settles the row', async () => {
    const policyId = await dueTitle();
    expect((await pass(policyId)).remediationQueued).toBe(1);
    await getTestDb().update(softwareComplianceStatus).set({ outOfForceAt: new Date() });
    expect((await job(policyId)).commandsQueued).toBe(0);
    expect(await rowOf(policyId)).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0, lastRemediationAttempt: null });
  });
});

describe('nothing is removed sooner, in any order', () => {
  it('a denial taken away and given again starts again, also for a job that was queued before', async () => {
    const policyId = await dueTitle();
    expect((await pass(policyId)).remediationQueued).toBe(1);
    await save(policyId, { rules: { software: [{ name: 'Else' }] } });
    await save(policyId, { rules: { software: [{ name: 'Else' }, { name: 'Toolbar' }] } });
    expect((await job(policyId)).commandsQueued, 'the job of before').toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await job(policyId)).commandsQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a newer denial that is taken away again does not shorten the wait it started', async () => {
    const policyId = await dueTitle();
    // Denied a second time an hour ago, by another rule; a pass sees it.
    const old = (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId)))[0]!.rules;
    const wild = { ...old.software[0]!, name: 'Tool*' };
    await getTestDb().update(softwarePolicies).set({ rules: { software: [wild, rule('Toolbar', 1)] } }).where(eq(softwarePolicies.id, policyId));
    expect((await pass(policyId)).remediationQueued).toBe(0);
    // Clear takes the newer one away. The older one covers the title.
    await getTestDb().update(softwarePolicies).set({ rules: { software: [wild] } }).where(eq(softwarePolicies.id, policyId));
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await pass(policyId)).remediationQueued, 'and stays so').toBe(0);
    expect((await job(policyId)).commandsQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a newer denial on a strict list that is taken away leaves the title unnamed, and the wait as it was', async () => {
    await install('Toolbar');
    const strict: Rules = { software: [rule('Other', undefined, { permittedOnly: true })] };
    const policyId = await policyFor(strict, { mode: 'allowlist' });
    await pass(policyId);
    await age(policyId, GRACE + 1);
    await getTestDb().update(softwarePolicies).set({ rules: { ...strict, denied: [rule('Toolbar', 1)] } }).where(eq(softwarePolicies.id, policyId));
    await pass(policyId);
    await getTestDb().update(softwarePolicies).set({ rules: strict }).where(eq(softwarePolicies.id, policyId));
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await rowOf(policyId))!.violations![0]).not.toHaveProperty('rule');
    expect((await job(policyId)).commandsQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a waiting time made longer holds a job that is queued already, and a shorter one counts from the same start', async () => {
    const policyId = await dueTitle();
    expect((await pass(policyId)).remediationQueued).toBe(1);
    await save(policyId, { remediationOptions: { autoUninstall: true, gracePeriod: GRACE * 3, cooldownMinutes: 1 } });
    expect((await job(policyId)).commandsQueued).toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await save(policyId, { remediationOptions: { autoUninstall: true, gracePeriod: GRACE + 6, cooldownMinutes: 1 } });
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await save(policyId, { remediationOptions: { autoUninstall: true, gracePeriod: GRACE, cooldownMinutes: 1 } });
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('"keep removing" switched off and on keeps the start, and removes nothing in between', async () => {
    await install('Toolbar');
    const options = { gracePeriod: GRACE, cooldownMinutes: 1 };
    const policyId = await policyFor({ software: [rule('Toolbar', 0, { autoRemove: true })] }, { remediationOptions: options });
    await pass(policyId);
    await age(policyId, GRACE - 1);
    await save(policyId, { rules: { software: [{ name: 'Toolbar' }] } });
    await age(policyId, 2);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await job(policyId)).commandsQueued).toBe(0);
    await save(policyId, { rules: { software: [{ name: 'Toolbar', autoRemove: true }] } });
    // The rule matches the same, so its time ran on, as before this change.
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a policy that is switched to audit and back starts again', async () => {
    const policyId = await dueTitle();
    await save(policyId, { mode: 'audit' });
    expect((await job(policyId)).commandsQueued).toBe(0);
    await save(policyId, { mode: 'blocklist' });
    expect((await job(policyId)).commandsQueued, 'without a pass in between').toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a policy that is switched off and on starts again, also for a job that was queued before', async () => {
    const policyId = await dueTitle();
    expect((await pass(policyId)).remediationQueued).toBe(1);
    await save(policyId, { isActive: false });
    await save(policyId, { isActive: true });
    expect((await job(policyId)).commandsQueued).toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('a device that moves out of the policy and back starts again', async () => {
    await install('Toolbar');
    const policyId = await policyFor({ software: [rule('Toolbar', 0)] }, {}, { level: 'site', id: world.siteA1.id });
    await pass(policyId);
    await age(policyId, GRACE + 1);
    const move = (siteId: string) => getTestDb().update(devices).set({ siteId }).where(eq(devices.id, deviceId));
    await move(world.siteA2.id);
    await pass(policyId);
    expect((await job(policyId)).commandsQueued).toBe(0);
    await move(world.siteA1.id);
    expect((await job(policyId)).commandsQueued, 'back, before a pass saw it').toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it('two passes at the same time queue one uninstall, of the due title', async () => {
    const policyId = await dueTitle();
    await install('Game');
    const { rules } = (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId)))[0]!;
    await getTestDb().update(softwarePolicies)
      .set({ rules: stampDenialsSince(rules, { software: [...rules.software, { name: 'Game' }] }, 'blocklist', new Date()) as Rules })
      .where(eq(softwarePolicies.id, policyId));
    await Promise.all([pass(policyId), pass(policyId)]);
    await Promise.all([job(policyId), job(policyId)]);
    expect(await removed()).toEqual(['Toolbar']);
  });

  it('a job with the data that an older server queued is judged on the stored times', async () => {
    const policyId = await dueTitle();
    await age(policyId, -2);
    const old = { type: 'remediate-device' as const, policyId, deviceId };
    expect((await asSystem(() => processRemediateDevice(old))).commandsQueued).toBe(0);
    await age(policyId, 2);
    expect((await asSystem(() => processRemediateDevice(old))).commandsQueued).toBe(1);
  });
});
