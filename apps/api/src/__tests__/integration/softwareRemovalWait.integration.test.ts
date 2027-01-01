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
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/softwarePolicyService', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/softwarePolicyService')>();
  return { ...original, markInactivePoliciesOutOfForce: vi.fn(original.markInactivePoliciesOutOfForce) };
});
// Every running server knows `approved` and `denied`; softwareSideBySide has the other answers.
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: vi.fn(async () => ({ ok: true })),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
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
  softwareRemediationRequests,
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
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { handleSoftwareRemediationCommandResult } from '../../routes/agents/helpers';
import { registerComplianceTools } from '../../services/aiToolsCompliance';
import { registerPolicyPrereqTools } from '../../services/aiToolsPolicyPrereqs';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import '../../services/deviceActionCommandRevalidation';
import { closeRedis } from '../../services/redis';
import { stampDenialsSince } from '../../services/softwarePolicyRuleLists';
import { markInactivePoliciesOutOfForce, upsertSoftwareComplianceStatuses } from '../../services/softwarePolicyService';
import { lastUninstallSentBeforeStamp } from '../../services/softwareUninstallRecovery';
import { createDevice, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';
import { besideRowsLockedById } from './helpers/complianceRowOrder';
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
/** A row action of the inventory. */
async function inventory(path: '/deny' | '/clear' | '/approve' | '/stop-removing' | '/keep-removing', name: string) {
  const app = new Hono();
  app.route('/software-inventory', softwareInventoryRemovalRoutes);
  app.route('/software-inventory', softwareInventoryRoutes);
  const body = path.endsWith('-removing') ? { orgId, titles: [{ name, vendor: 'Example' }] } : { softwareName: name, vendor: 'Example' };
  const res = await app.request(`/software-inventory${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${world.a.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  await getSoftwareComplianceQueue().obliterate({ force: true });
}
const pause = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));
/** What the device gets when it reports, in the context that its heartbeat builds. */
async function deliver(device = deviceId) {
  const agentId = await deviceAgentId(device);
  const claimed = await runOutsideDbContext(() => withDbAccessContext(
    { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: world.a.partner.id },
    () => claimPendingCommandsForDevice({ deviceId: device, agentId, installIncarnation: 1 }, 10, 'agent', undefined,
      { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as never),
  ));
  return claimed.map((command) => (command.payload as { name: string }).name).sort();
}
const commandsNow = async () => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'software_uninstall')))
  .map((command) => ({ status: command.status, ...(command.result as { reason?: string; error?: string } | null) }));
const waitOf = (gracePeriod: number) => ({ remediationOptions: { autoUninstall: true, gracePeriod, cooldownMinutes: 1 } });
type Tool = { handler: (input: Record<string, unknown>, auth: ReturnType<typeof toolAuth>) => Promise<string> };
async function viaTool(name: string, input: Record<string, unknown>) {
  const tools = new Map<string, Tool>();
  const map = { set: (key: string, tool: unknown) => tools.set(key, tool as Tool) } as never;
  registerComplianceTools(map);
  registerPolicyPrereqTools(map);
  return JSON.parse(await inToolContext(world.a, () => tools.get(name)!.handler(input, toolAuth(world.a)))) as Record<string, unknown>;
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
    await getTestDb().execute(sql.raw(readFileSync(new URL('../../../migrations/2027-03-05-171000-software-compliance-in-force.sql', import.meta.url), 'utf8')));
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

describe('a command that waited for its device', () => {
  /** A due title whose uninstall is queued. */
  async function queuedTitle() {
    const policyId = await dueTitle();
    expect((await job(policyId)).commandsQueued).toBe(1);
    return policyId;
  }
  const WAITS = [expect.objectContaining({ status: 'cancelled', reason: 'removal_no_longer_applies', error: expect.stringMatching(/waiting time/) })];

  it('is delivered when the wait is over', async () => {
    await queuedTitle();
    expect(await deliver()).toEqual(['Toolbar']);
  });

  it('is cancelled when the waiting time was made longer, and the next pass decides again', async () => {
    const policyId = await queuedTitle();
    await save(policyId, waitOf(GRACE * 3));
    expect(await deliver()).toEqual([]);
    expect(await commandsNow()).toEqual(WAITS);
    expect((await rowOf(policyId))!.remediationStatus).not.toBe('pending');
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await age(policyId, GRACE * 2);
    await getTestDb().update(softwareComplianceStatus).set({ lastRemediationAttempt: hoursAgo(5) });
    expect((await pass(policyId)).remediationQueued).toBe(1);
    expect((await job(policyId)).commandsQueued).toBe(1);
    expect(await deliver()).toEqual(['Toolbar']);
  });

  it('is cancelled when the title was denied again since, before and after a pass', async () => {
    for (const between of [async () => {}, (policyId: string) => pass(policyId)]) {
      await getTestDb().delete(softwareInventory).where(eq(softwareInventory.deviceId, deviceId));
      await getTestDb().delete(deviceCommands);
      const policyId = await queuedTitle();
      const { rules } = (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId)))[0]!;
      await getTestDb().update(softwarePolicies).set({ rules: { software: rules.software.map((entry) => ({ ...entry, since: hoursAgo(1).toISOString() })) } })
        .where(eq(softwarePolicies.id, policyId));
      await between(policyId);
      expect(await deliver()).toEqual([]);
      expect(await commandsNow()).toEqual(WAITS);
      await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, configId));
    }
  });

  it('is cancelled when the policy was out of force on the device since, also while the mark stands', async () => {
    const policyId = await queuedTitle();
    await unassign();
    await pass(policyId);
    await assign();
    expect((await rowOf(policyId))!.outOfForceAt).toEqual(expect.any(Date));
    expect(await deliver(), 'marked').toEqual([]);
    expect(await commandsNow()).toEqual(WAITS);

    await getTestDb().update(deviceCommands).set({ status: 'pending', result: null, completedAt: null });
    await pass(policyId);
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
    expect(await deliver(), 'in force again since a moment').toEqual([]);
    expect(await commandsNow()).toEqual(WAITS);
  });

  it('is judged on the newer denial that was taken away', async () => {
    const policyId = await queuedTitle();
    const row = (await rowOf(policyId))!;
    await getTestDb().update(softwareComplianceStatus).set({ violations: row.violations!.map((finding) => ({ ...finding, waitsSince: hoursAgo(1).toISOString() })) })
      .where(eq(softwareComplianceStatus.id, row.id));
    expect(await deliver()).toEqual([]);
  });

  it('is judged on the finding of its own copy, not on that of another vendor', async () => {
    const policyId = await queuedTitle();
    const row = (await rowOf(policyId))!;
    const [finding] = row.violations!;
    const other = { ...finding!, detectedAt: new Date().toISOString(), software: { ...finding!.software!, vendor: 'Other' } };
    await getTestDb().update(softwareComplianceStatus).set({ violations: [other, finding!] }).where(eq(softwareComplianceStatus.id, row.id));
    expect(await deliver()).toEqual(['Toolbar']);
  });

  it('is judged on the finding of the version that is there now, when the title updated itself', async () => {
    const policyId = await queuedTitle();
    await getTestDb().update(softwareInventory).set({ version: '2.0' }).where(eq(softwareInventory.deviceId, deviceId));
    expect((await pass(policyId)).remediationQueued).toBe(0);
    const row = (await rowOf(policyId))!;
    expect(row.violations).toHaveLength(1);
    expect(row.violations![0]!.software!.version).toBe('2.0');
    // The pass counts a new version as a new finding, and so does the delivery.
    expect(await deliver()).toEqual([]);
  });

  /** What the device reports: the title in these versions. */
  const report = async (...versions: string[]) => {
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.deviceId, deviceId));
    for (const version of versions) {
      await install('Toolbar');
      await getTestDb().update(softwareInventory).set({ version }).where(and(eq(softwareInventory.deviceId, deviceId), eq(softwareInventory.version, '1.0')));
    }
  };

  it.each([
    ['updated itself and no pass has run since', '2.0', async () => { await report('2.0'); }],
    ['was gone at a pass and came back', '1.0', async (policyId: string) => { await report(); await pass(policyId); await report('1.0'); }],
  ])('waits again when the title %s, and is removed after that wait', async (_what, version, change) => {
    const policyId = await queuedTitle();
    await change(policyId);
    expect(await deliver()).toEqual([]);
    expect(await commandsNow()).toEqual(WAITS);

    expect((await pass(policyId)).remediationQueued, 'the wait starts').toBe(0);
    expect((await rowOf(policyId))!.violations).toMatchObject([{ software: { version } }]);
    await age(policyId, GRACE + 1);
    await getTestDb().update(softwareComplianceStatus).set({ lastRemediationAttempt: hoursAgo(5) });
    expect((await pass(policyId)).remediationQueued).toBe(1);
    expect((await job(policyId)).commandsQueued).toBe(1);
    expect(await deliver()).toEqual(['Toolbar']);
    expect((await commandsNow()).map(({ status }) => status).sort()).toEqual(['cancelled', 'sent']);
  });

  it('is judged on the version it names when a newer one is installed beside it', async () => {
    await queuedTitle();
    await report('2.0', '1.0');
    expect(await deliver(), 'the found version, which the command names').toEqual(['Toolbar']);
  });

  it('without a stored finding or a row it waits, and with a waiting time of 0 it does not', async () => {
    const policyId = await queuedTitle();
    const again = () => getTestDb().update(deviceCommands).set({ status: 'pending', result: null, executedAt: null, completedAt: null });
    const noFinding = () => getTestDb().update(softwareComplianceStatus).set({ violations: [] }).where(eq(softwareComplianceStatus.policyId, policyId));
    const noRow = () => getTestDb().delete(softwareComplianceStatus).where(eq(softwareComplianceStatus.policyId, policyId));
    await noFinding();
    expect(await deliver()).toEqual([]);
    expect(await commandsNow()).toEqual(WAITS);
    await again();
    await noRow();
    expect(await deliver()).toEqual([]);
    expect(await commandsNow()).toEqual(WAITS);

    await pass(policyId);
    await save(policyId, waitOf(0));
    for (const gone of [noFinding, noRow]) {
      await again();
      await gone();
      expect(await deliver()).toEqual(['Toolbar']);
    }
  });

  it('that a person ordered does not wait', async () => {
    const policyId = await queuedTitle();
    await getTestDb().update(deviceCommands).set({ createdBy: world.a.user.id });
    await save(policyId, waitOf(GRACE * 3));
    await getTestDb().update(softwareComplianceStatus).set({ outOfForceAt: new Date() });
    expect(await deliver()).toEqual(['Toolbar']);
  });
});

describe('a title that comes due while the last attempt at another is on its way', () => {
  /** That many hours go by: for the policy and its row, and for the commands and the stamp of the last attempt. */
  async function goBy(policyId: string, hours: number) {
    await age(policyId, hours);
    const interval = sql.raw(`interval '${hours} hours'`);
    await getTestDb().update(deviceCommands).set({
      createdAt: sql`${deviceCommands.createdAt} - ${interval}`, completedAt: sql`${deviceCommands.completedAt} - ${interval}`,
    });
    await getTestDb().update(softwareComplianceStatus).set({ lastRemediationAttempt: sql`${softwareComplianceStatus.lastRemediationAttempt} - ${interval}` });
  }
  /** The device reports that its uninstalls failed, as both transports store it. */
  async function fail() {
    const open = await getTestDb().select().from(deviceCommands).where(inArray(deviceCommands.status, ['pending', 'sent']));
    expect(open.length).toBeGreaterThan(0);
    for (const command of open) {
      await asSystem(async () => {
        await db.update(deviceCommands).set({ status: 'failed', completedAt: new Date() }).where(eq(deviceCommands.id, command.id));
        await handleSoftwareRemediationCommandResult(command, { status: 'failed', error: 'no' } as never);
      });
    }
  }
  /** Toolbar's fifth uninstall is sent; Game comes due two hours later. */
  async function fifthOnItsWay() {
    await install('Game');
    await install('Toolbar');
    const policyId = await policyFor({ software: [rule('Toolbar', 0), rule('Game', 0)] });
    await pass(policyId);
    await age(policyId, GRACE + 1);
    const [policy] = await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
    await getTestDb().update(softwarePolicies).set({
      rules: { software: policy!.rules.software.map((entry) => (entry.name === 'Game' ? { ...entry, since: hoursAgo(GRACE - 2).toISOString() } : entry)) },
    }).where(eq(softwarePolicies.id, policyId));
    await getTestDb().update(softwareComplianceStatus).set({ uninstallRemediationAttempts: 4 }).where(eq(softwareComplianceStatus.policyId, policyId));
    expect((await job(policyId)).commandsQueued).toBe(1);
    expect(await removed()).toEqual(['Toolbar']);
    expect((await rowOf(policyId))!.uninstallRemediationAttempts).toBe(5);
    return policyId;
  }

  it.each([
    ['a pass runs before the result comes', 3, true],
    ['no pass runs before the result comes', 3, false],
    ['the result comes days later', 80, true],
  ])('has its own five attempts, and no more, when %s', async (_order, hours, passBetween) => {
    const policyId = await fifthOnItsWay();
    await goBy(policyId, hours);
    if (passBetween) {
      expect((await pass(policyId)).remediationQueued).toBe(0);
      expect(await rowOf(policyId)).toMatchObject({ remediationStatus: 'pending', uninstallRemediationAttempts: 5 });
    }
    await fail();
    expect((await pass(policyId)).remediationQueued, 'the cooldown stays').toBe(0);
    expect((await rowOf(policyId))!.remediationStatus).not.toBe('gave_up');
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await goBy(policyId, 1);
      expect((await pass(policyId)).remediationQueued, `attempt ${attempt}`).toBe(1);
      expect((await job(policyId)).commandsQueued).toBe(2);
      expect((await rowOf(policyId))!.uninstallRemediationAttempts).toBe(attempt);
      await fail();
    }
    for (let n = 0; n < 2; n += 1) {
      await goBy(policyId, 1);
      expect((await pass(policyId)).remediationQueued).toBe(0);
      expect((await rowOf(policyId))!.remediationStatus).toBe('gave_up');
    }
  });

  it.each([
    ['the result of a removal that a person ordered came in last', async (policyId: string) => {
      const [ordered] = await getTestDb().insert(deviceCommands).values({
        deviceId, type: 'software_uninstall', status: 'sent', createdBy: world.a.user.id, payload: { name: 'Other', source: 'software_inventory', policyId },
      }).returning();
      expect(ordered).toBeDefined();
      await fail();
    }],
    ['a person clicked "remediate now" and its job was lost', async (policyId: string) => { await remediateNow(policyId); }],
    ['a person clicked "remediate now" and its job came too late', async (policyId: string) => {
      await remediateNow(policyId);
      expect((await job(policyId)).commandsQueued).toBe(0);
      expect((await rowOf(policyId))!.remediationStatus).toBe('none');
    }],
  ])('has its own attempts when %s', async (_what, last) => {
    const policyId = await fifthOnItsWay();
    await goBy(policyId, 3);
    await fail();
    await goBy(policyId, 0.1);
    await last(policyId);
    await pass(policyId);
    const row = (await rowOf(policyId))!;
    expect(row.remediationStatus).not.toBe('gave_up');
    expect(row.uninstallRemediationAttempts).toBe(0);
  });

  async function remediateNow(policyId: string) {
    const app = new Hono();
    app.route('/software-policies', softwarePoliciesRoutes);
    const res = await app.request(`/software-policies/${policyId}/remediate`, {
      method: 'POST', headers: { Authorization: `Bearer ${world.a.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ deviceIds: [deviceId] }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    await getSoftwareRemediationQueue().obliterate({ force: true });
    await getTestDb().update(softwareRemediationRequests).set({ expiresAt: hoursAgo(0.01) });
  }
});

describe('an attempt that left no command', () => {
  it('counts from its own time, although an older command has a result', async () => {
    const policyId = await dueTitle();
    await job(policyId);
    const { id } = (await rowOf(policyId))!;
    await getTestDb().update(deviceCommands).set({ status: 'failed', createdAt: hoursAgo(9), completedAt: hoursAgo(8) });
    const lastSent = () => asSystem(() => lastUninstallSentBeforeStamp(policyId, [deviceId]));
    const stamp = (at: Date) => getTestDb().update(softwareComplianceStatus).set({ lastRemediationAttempt: at }).where(eq(softwareComplianceStatus.id, id));
    await stamp(new Date(hoursAgo(8).getTime() + 1_000));
    expect((await lastSent()).get(deviceId)!.getTime()).toBeCloseTo(hoursAgo(9).getTime(), -4);
    for (const at of [hoursAgo(9), new Date(hoursAgo(8).getTime() + 62_000), new Date()]) {
      await stamp(at);
      expect(await lastSent()).toEqual(new Map());
    }
  });
});

describe('a job beside a save', () => {
  /** Runs the job while another transaction has written `change` and not committed yet. */
  async function jobBeside(policyId: string, change: () => Promise<unknown>) {
    let running: ReturnType<typeof job> | undefined;
    let done = false;
    await asSystem(async () => {
      await change();
      running = runOutsideDbContext(() => job(policyId));
      void running.then(() => { done = true; }, () => { done = true; });
      await pause();
      expect(done, 'the job waits for the save').toBe(false);
    });
    return running!;
  }

  it('sees a longer wait that lands while it starts', async () => {
    const policyId = await dueTitle();
    const answer = await jobBeside(policyId, () => db.update(softwarePolicies).set(waitOf(GRACE * 3)).where(eq(softwarePolicies.id, policyId)));
    expect(answer.commandsQueued).toBe(0);
    expect(await removed()).toEqual([]);
  });

  it('sees a mark "out of force" that lands while it starts', async () => {
    const policyId = await dueTitle();
    const answer = await jobBeside(policyId, () => db.update(softwareComplianceStatus).set({ outOfForceAt: new Date() }).where(eq(softwareComplianceStatus.policyId, policyId)));
    expect(answer.commandsQueued).toBe(0);
    expect(await removed()).toEqual([]);
    expect((await rowOf(policyId))!.remediationStatus).toBe('none');
  });

  it('holds the policy and the row until its commands are written', async () => {
    const policyId = await dueTitle();
    const landed: string[] = [];
    let others: Promise<unknown> | undefined;
    await asSystem(async () => {
      expect((await processRemediateDevice({ type: 'remediate-device', policyId, deviceId, trigger: 'auto' })).commandsQueued).toBe(1);
      others = runOutsideDbContext(() => save(policyId, { isActive: false })).then(() => { landed.push('save'); });
      await pause();
      expect(landed).toEqual([]);
    });
    await others;
    // The save came after the job, so it met the command and cancelled it.
    expect(await commandsNow()).toMatchObject([{ status: 'cancelled' }]);
  });

  it('jobs, passes, a cancel and a switch-off at the same time all finish', async () => {
    const extra: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      const id = (await createDevice({ orgId, siteId: world.siteA1.id })).id;
      await install('Toolbar', id);
      extra.push(id);
    }
    const policyId = await dueTitle();
    for (const id of extra) await age(policyId, GRACE + 1, id);
    const [first] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
    const check = () => asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: first!.generation }));
    await Promise.all([
      ...[deviceId, ...extra.slice(0, 3)].map((id) => job(policyId, id)),
      check(),
      save(policyId, { rules: { software: [{ name: 'Else' }] } }),
      ...extra.slice(3).map((id) => job(policyId, id)),
      check(),
      save(policyId, { isActive: false }),
    ]);
    // Whatever a job queued before the save, the save cancelled; nothing was queued after it.
    expect((await commandsNow()).filter((command) => command.status === 'pending')).toEqual([]);
  });
});

describe('the inventory writes the start of a denial', () => {
  const list = async () => (await getTestDb().select().from(softwarePolicies)
    .where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, 'Default Blocklist'))))[0]!;

  it('a title that is cleared and denied again before the next pass waits its full time', async () => {
    await install('Toolbar');
    await inventory('/deny', 'Toolbar');
    const { id } = await list();
    expect((await list()).rules.software, 'a list that the Deny creates').toEqual([expect.objectContaining({ name: 'Toolbar', since: expect.any(String) })]);
    await getTestDb().update(softwarePolicies).set({ enforceMode: true, ...waitOf(GRACE) }).where(eq(softwarePolicies.id, id));
    await pass(id);
    await age(id, GRACE + 1);
    const { since } = (await list()).rules.software[0]!;
    await inventory('/deny', 'Game');
    expect((await list()).rules.software.find((entry) => entry.name === 'Toolbar')!.since, 'another title leaves it').toBe(since);
    await inventory('/clear', 'Toolbar');
    await inventory('/deny', 'Toolbar');
    expect((await job(id)).commandsQueued).toBe(0);
    expect((await pass(id)).remediationQueued).toBe(0);
    await age(id, GRACE);
    expect((await pass(id)).remediationQueued).toBe(1);
  });

  it('"keep removing" stamps a title that it denies, and keeps the start of one that was denied', async () => {
    await install('Toolbar');
    await inventory('/deny', 'Toolbar');
    const [first] = (await list()).rules.software;
    await pause(5);
    await inventory('/keep-removing', 'Toolbar');
    await inventory('/keep-removing', 'Game');
    expect((await list()).rules.software).toEqual([
      expect.objectContaining({ name: 'Toolbar', since: first!.since, autoRemove: true }),
      expect.objectContaining({ name: 'Game', since: expect.any(String), autoRemove: true }),
    ]);
  });
});

describe('a policy that is switched off', () => {
  it('stays out of force when a delayed pass read its devices before, also with a mark from earlier', async () => {
    const policyId = await dueTitle();
    await getTestDb().update(softwareComplianceStatus).set({ outOfForceAt: hoursAgo(5) }).where(eq(softwareComplianceStatus.policyId, policyId));
    const decidedAt = new Date();
    await pause(5);
    await save(policyId, { isActive: false });
    expect((await rowOf(policyId))!.outOfForceAt!.getTime()).toBeGreaterThan(decidedAt.getTime());
    await asSystem(() => upsertSoftwareComplianceStatuses([{ deviceId, policyId, status: 'compliant', violations: [], checkedAt: new Date(), decidedAt }]));
    expect((await rowOf(policyId))!.outOfForceAt).toEqual(expect.any(Date));
  });

  it('starts again when it is switched on, although the mark of the scan failed', async () => {
    const policyId = await dueTitle();
    // Switched off by a writer that marks nothing; the scan would.
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, policyId));
    vi.mocked(markInactivePoliciesOutOfForce).mockImplementationOnce(async () => { await db.execute(sql`SELECT 1 / 0`); });
    await asSystem(() => processScanPolicies());
    expect((await rowOf(policyId))!.outOfForceAt).toBeNull();
    await save(policyId, { isActive: true });
    expect((await job(policyId)).commandsQueued).toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await age(policyId, GRACE);
    expect((await pass(policyId)).remediationQueued).toBe(1);
  });

  it.each(['manage_software_policy', 'manage_software_policies'])('and so does a switch-on through %s', async (tool) => {
    const policyId = await dueTitle();
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, policyId));
    expect(await viaTool(tool, { action: 'update', policyId, isActive: true })).not.toHaveProperty('error');
    expect((await job(policyId)).commandsQueued).toBe(0);
    expect((await pass(policyId)).remediationQueued).toBe(0);
  });
});

describe('a writer of the list that waits for status rows', () => {
  /** Another transaction holds the title's row and then writes an audit that refers to the policy. */
  async function besideAHeldRow(policyId: string, write: () => Promise<unknown>) {
    let writing: Promise<unknown> | undefined;
    await asSystem(async () => {
      await db.update(softwareComplianceStatus).set({ lastChecked: new Date() }).where(eq(softwareComplianceStatus.policyId, policyId));
      writing = runOutsideDbContext(write);
      writing.catch(() => {});
      await pause(600);
      await db.insert(softwarePolicyAudit).values({ orgId, policyId, deviceId, action: 'test', actor: 'system' });
    });
    await writing;
    expect(await commandsNow()).toMatchObject([{ status: 'cancelled' }]);
  }
  const queued = async (over: Partial<typeof softwarePolicies.$inferInsert> = {}) => {
    await install('Toolbar');
    const policyId = await policyFor({ software: [rule('Toolbar', 0, { vendor: 'Example', autoRemove: true })] }, over);
    await pass(policyId);
    await age(policyId, GRACE + 1);
    expect((await job(policyId)).commandsQueued).toBe(1);
    return policyId;
  };

  it("the assistant's delete", async () => {
    const policyId = await queued();
    await besideAHeldRow(policyId, async () => expect(await viaTool('manage_software_policy', { action: 'delete', policyId })).not.toHaveProperty('error'));
  });

  it.each(['/clear', '/approve', '/stop-removing'] as const)('the inventory %s', async (path) => {
    const policyId = await queued({ name: 'Default Blocklist' });
    await besideAHeldRow(policyId, () => inventory(path, 'Toolbar'));
  });
});

describe('a writer of many status rows beside a pass that locks them by id', () => {
  async function threeDevices() {
    const all = [deviceId, (await createDevice({ orgId, siteId: world.siteA1.id })).id, (await createDevice({ orgId, siteId: world.siteA1.id })).id];
    for (const device of all) await install('Toolbar', device);
    const policyId = await policyFor({ software: [rule('Toolbar', 0)] });
    await pass(policyId);
    return { policyId, all };
  }

  it('the delete of a policy', async () => {
    const { policyId } = await threeDevices();
    await besideRowsLockedById(policyId, () => save(policyId, {}, 'DELETE'));
    expect(await rowOf(policyId)).toBeUndefined();
  });

  it('the delete of a policy that has an uninstall queued', async () => {
    const { policyId } = await threeDevices();
    for (const { id } of await getTestDb().select({ id: devices.id }).from(devices).where(eq(devices.orgId, orgId))) await age(policyId, GRACE + 1, id);
    expect((await job(policyId)).commandsQueued).toBe(1);
    await besideRowsLockedById(policyId, () => save(policyId, {}, 'DELETE'));
    expect(await rowOf(policyId)).toBeUndefined();
    expect(await commandsNow()).toMatchObject([{ status: 'cancelled' }]);
  });

  it("the assistant's delete", async () => {
    const { policyId } = await threeDevices();
    await besideRowsLockedById(policyId, async () => expect(await viaTool('manage_software_policy', { action: 'delete', policyId })).not.toHaveProperty('error'));
    expect(await rowOf(policyId)).toBeUndefined();
  });

  it('"remediate now"', async () => {
    const { policyId, all } = await threeDevices();
    await besideRowsLockedById(policyId, async () => {
      const app = new Hono();
      app.route('/software-policies', softwarePoliciesRoutes);
      const res = await app.request(`/software-policies/${policyId}/remediate`, {
        method: 'POST', headers: { Authorization: `Bearer ${world.a.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ deviceIds: all }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({ queued: 3 });
    });
    for (const device of all) expect((await rowOf(policyId, device))!.remediationStatus).toBe('pending');
  });
});

describe('seven titles of one policy', () => {
  it('each keep their own wait when their denials change together between two passes', async () => {
    const titles = ['Untouched', 'Flagged', 'Again', 'Newer Beside', 'Newer Gone', 'Added', 'Installed Later'];
    for (const name of titles.slice(0, 6)) await install(name);
    const wild = rule('Newer*', 0);
    const policyId = await policyFor({ software: [rule('Untouched', 0), rule('Flagged', 0, { autoRemove: true }), rule('Again', 0), rule('Installed Later', 0), wild] });
    await pass(policyId);
    await age(policyId, GRACE + 1);
    const stored = async () => (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId)))[0]!.rules.software;
    const byName = (list: Rules['software'], name: string) => list.find((entry) => entry.name === name)!;
    const saveList = (software: unknown[]) => save(policyId, { rules: { software } });

    await saveList([...await stored(), { name: 'Newer Gone' }]);
    await pass(policyId);
    // Between two passes: one denial is added, one is taken away, one goes and comes back, a flag goes and comes back.
    const list = await stored();
    const keep = ['Untouched', 'Installed Later', 'Newer*'].map((name) => byName(list, name));
    await saveList([...keep, { name: 'Flagged' }]);
    await saveList([...keep, { name: 'Flagged', autoRemove: true }, { name: 'Again' }, { name: 'Added' }, { name: 'Newer Beside' }]);
    await install('Installed Later');

    expect((await job(policyId)).commandsQueued, 'the job of before').toBe(2);
    expect(await removed()).toEqual(['Flagged', 'Untouched']);
    await getTestDb().delete(softwareInventory).where(inArray(softwareInventory.name, ['Flagged', 'Untouched']));
    await getTestDb().update(deviceCommands).set({ status: 'completed' });
    await getTestDb().update(softwareComplianceStatus).set({ remediationStatus: 'completed', lastRemediationAttempt: hoursAgo(1) });
    expect((await pass(policyId)).remediationQueued).toBe(0);
    await age(policyId, GRACE - 1);
    expect((await pass(policyId)).remediationQueued).toBe(0);
    expect((await job(policyId)).commandsQueued).toBe(0);
    await age(policyId, 1);
    expect((await pass(policyId)).remediationQueued).toBe(1);
    expect((await job(policyId)).commandsQueued).toBe(5);
    expect(await removed()).toEqual([...titles].sort());
  });
});
