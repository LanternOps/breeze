/**
 * A "Remediate" order covers the titles that the person saw (#15436), on real
 * Postgres: from the preview, through the stored order, to the commands that
 * the job writes. The routes, the job and the resolver are the real ones.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  softwareRemediationRequests,
  type SoftwarePolicyRulesDefinition,
} from '../../db/schema';
import { getSoftwareComplianceQueue, processCheckPolicy, shutdownSoftwareComplianceWorker } from '../../jobs/softwareComplianceWorker';
import {
  getSoftwareRemediationQueue,
  processRemediateDevice,
  scheduleSoftwareRemediation,
  shutdownSoftwareRemediationWorker,
} from '../../jobs/softwareRemediationWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { closeRedis } from '../../services/redis';
import type { RemediationPreviewResult } from '../../services/softwarePolicyRemediationPreview';
import { createDevice } from './db-utils';
import { getTestDb } from './setup';
import { LIST_EDITOR, seedListAnswersWorld, type ListAnswersWorld } from './softwareListAnswers.fixtures';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

let world: ListAnswersWorld;
let orgId: string;
let deviceId: string;

beforeEach(async () => {
  for (const method of ['warn', 'log', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  world = await seedListAnswersWorld([...LIST_EDITOR, { resource: 'devices', action: 'execute' }]);
  orgId = world.a.organization.id;
  deviceId = await device(world.siteA1.id);
  await getSoftwareRemediationQueue().obliterate({ force: true });
  await getSoftwareComplianceQueue().obliterate({ force: true });
});
afterAll(async () => {
  await shutdownSoftwareRemediationWorker();
  await shutdownSoftwareComplianceWorker();
  await closeRedis();
});

const device = async (siteId: string, org = orgId) => (await createDevice({ orgId: org, siteId })).id;
const install = (name: string, over: Partial<typeof softwareInventory.$inferInsert> = {}) => getTestDb().insert(softwareInventory)
  .values({ deviceId, orgId, name, version: '1.0', vendor: 'Example', lastSeen: new Date(), ...over });
const title = (name: string, over: { vendor?: string | null; version?: string | null } = {}) => ({ name, vendor: 'Example', version: '1.0', ...over });
const denied = (...names: string[]) => ({ software: names.map((name) => ({ name, since: minutesAgo(60) })) });

type Target = { level: 'partner' | 'organization' | 'site'; id: string };
/** A blocklist that removes nothing by itself, so that whatever goes was ordered by a person. */
async function policyFor(rules: SoftwarePolicyRulesDefinition, target: Target = { level: 'organization', id: orgId }, over: Partial<typeof softwarePolicies.$inferInsert> = {}) {
  const owner = over.partnerId ? { partnerId: over.partnerId } : { orgId };
  const [policy] = await getTestDb().insert(softwarePolicies).values({
    ...owner, name: `policy-${randomUUID().slice(0, 8)}`, mode: 'blocklist', rules, enforceMode: false, ...over,
  }).returning({ id: softwarePolicies.id });
  const [config] = await getTestDb().insert(configurationPolicies).values({ ...owner, name: `cp-${randomUUID().slice(0, 8)}`, status: 'active' }).returning();
  await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: config!.id, level: target.level, targetId: target.id });
  return policy!.id;
}
async function pass(policyId: string) {
  const [policy] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  await asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: policy!.generation }));
}
async function call(path: string, token = world.a.token, body?: unknown) {
  const app = new Hono();
  app.route('/software-policies', softwarePoliciesRoutes);
  app.route('/software-inventory', softwareInventoryRoutes);
  const res = await app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const remediate = (policyId: string, body: unknown, token?: string) => call(`/software-policies/${policyId}/remediate`, token, body);
const orders = () => getTestDb().select().from(softwareRemediationRequests).orderBy(asc(softwareRemediationRequests.createdAt));
const work = (order: { id: string; policyId: string; deviceId: string }) => asSystem(() => processRemediateDevice({
  type: 'remediate-device', policyId: order.policyId, deviceId: order.deviceId, trigger: 'manual', manualRequestId: order.id,
}));
const workAll = async () => { for (const order of await orders()) await work(order); };
const removed = async (of = deviceId) => (await getTestDb().select({ payload: deviceCommands.payload }).from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, of), eq(deviceCommands.type, 'software_uninstall'))))
  .map(({ payload }) => (payload as { name: string }).name).sort();
const rowOf = async (policyId: string, of = deviceId) => (await getTestDb().select().from(softwareComplianceStatus)
  .where(and(eq(softwareComplianceStatus.policyId, policyId), eq(softwareComplianceStatus.deviceId, of))))[0]!;
const setRules = (policyId: string, rules: SoftwarePolicyRulesDefinition) => getTestDb().update(softwarePolicies).set({ rules }).where(eq(softwarePolicies.id, policyId));
async function deny(name: string) {
  const res = await call('/software-inventory/deny', world.a.token, { softwareName: name, vendor: 'Example' });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}

describe('from the preview to the commands', () => {
  it('the preview, the stored order and the commands name the same titles', async () => {
    const policyId = await policyFor(denied('Toolbar', '*miner*', 'Torrent'));
    const second = await device(world.siteA2.id);
    await install('Toolbar');
    await install(' MINER ', { vendor: null });
    await install('Editor');
    await install('Torrent', { deviceId: second, version: null });
    await pass(policyId);

    const preview = (await call(`/software-policies/${policyId}/remediate/preview`)).body as RemediationPreviewResult;
    expect(preview).toMatchObject({ targetsCapped: false, titleCount: 3, uninstallCount: 3 });
    const answer = await remediate(policyId, { targets: preview.targets, deviceIds: preview.deviceIds });
    expect(answer).toMatchObject({ status: 200, body: { queued: 2, titleCount: 3, droppedTitles: 0, withoutTitles: 0 } });

    const stored = Object.fromEntries((await orders()).map((order) => [order.deviceId, order.titles]));
    expect(stored).toEqual(Object.fromEntries(preview.targets.map((target) => [target.deviceId, target.titles])));
    await workAll();
    expect(await removed()).toEqual(['MINER', 'Toolbar']);
    expect(await removed(second)).toEqual(['Torrent']);
  });

  it('what was found or denied after the order stays', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Late'));
    await install('Toolbar');
    await install('Editor');
    await pass(policyId);
    await remediate(policyId, { deviceIds: [deviceId] });
    await install('Late');
    await setRules(policyId, { software: [...denied('Toolbar', 'Late').software, { name: 'Editor', since: new Date().toISOString() }] });
    await pass(policyId);
    expect((await rowOf(policyId)).violations).toHaveLength(3);
    await workAll();
    expect(await removed()).toEqual(['Toolbar']);
  });

  it('two orders for one device with different titles each remove their own', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Miner', 'Torrent'));
    for (const name of ['Toolbar', 'Miner', 'Torrent']) await install(name);
    await pass(policyId);
    for (const name of ['Toolbar', 'Miner']) expect((await remediate(policyId, { targets: [{ deviceId, titles: [title(name)] }] })).body.queued).toBe(1);
    const [first, second] = await orders();
    await work(second!);
    expect(await removed()).toEqual(['Miner']);
    await work(first!);
    expect(await removed()).toEqual(['Miner', 'Toolbar']);
    expect((await rowOf(policyId)).remediationStatus).toBe('pending');
  });

  it('the same title in two orders is sent once', async () => {
    const policyId = await policyFor(denied('Toolbar'));
    await install('Toolbar');
    await pass(policyId);
    for (let n = 0; n < 2; n += 1) await remediate(policyId, { targets: [{ deviceId, titles: [title('Toolbar')] }] });
    await workAll();
    expect(await removed()).toEqual(['Toolbar']);
  });

  it('two workers that take the same order: it is used once', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Miner'));
    await install('Toolbar');
    await install('Miner');
    await pass(policyId);
    await remediate(policyId, { targets: [{ deviceId, titles: [title('Toolbar')] }] });
    const [order] = await orders();
    const results = await Promise.all([work(order!), work(order!)]);
    expect(results.map((result) => result.commandsQueued).sort()).toEqual([0, 1]);
    expect(await removed()).toEqual(['Toolbar']);
  });
});

describe('a job that is delivered twice', () => {
  const ARMED = { enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 0, cooldownMinutes: 1 } };
  /** Toolbar and Miner are denied and found; the order names Toolbar. */
  async function ordered(over: Parameters<typeof policyFor>[2] = {}) {
    const policyId = await policyFor(denied('Toolbar', 'Miner'), undefined, over);
    await install('Toolbar');
    await install('Miner');
    await pass(policyId);
    expect((await remediate(policyId, { targets: [{ deviceId, titles: [title('Toolbar')] }] })).body.queued).toBe(1);
    return { policyId, order: (await orders())[0]! };
  }
  const cooldownIsOver = (policyId: string) => getTestDb().update(softwareComplianceStatus)
    .set({ lastRemediationAttempt: new Date(Date.now() - 3_600_000) }).where(eq(softwareComplianceStatus.policyId, policyId));

  it.each([['without automatic uninstall', {}], ['armed, its cooldown over', ARMED]])('one after the other (policy %s): the second changes nothing', async (_case, over) => {
    const { policyId, order } = await ordered(over);
    expect((await work(order)).commandsQueued).toBe(1);
    await cooldownIsOver(policyId);
    const first = await rowOf(policyId);
    expect(first).toMatchObject({ remediationStatus: 'pending', remediationErrors: null });
    expect(await work(order)).toMatchObject({ commandsQueued: 0, errors: 0 });
    expect(await rowOf(policyId)).toEqual(first);
    expect(await removed()).toEqual(['Toolbar']);
  });

  it.each([['without automatic uninstall', {}], ['armed, its cooldown over', ARMED]])('at the same time (policy %s): the row keeps the result of the one that used it', async (_case, over) => {
    const { policyId, order } = await ordered(over);
    await cooldownIsOver(policyId);
    const results = await Promise.all([work(order), work(order)]);
    expect(results.map((result) => result.commandsQueued).sort()).toEqual([0, 1]);
    expect(await rowOf(policyId)).toMatchObject({ remediationStatus: 'pending', remediationErrors: null });
    expect(await removed()).toEqual(['Toolbar']);
  });

  it('a retry after an error uses the order: the failed attempt gave it back', async () => {
    const { policyId, order } = await ordered();
    const { violations } = await rowOf(policyId);
    const store = (value: unknown) => getTestDb().update(softwareComplianceStatus).set({ violations: value as never }).where(eq(softwareComplianceStatus.policyId, policyId));
    await store([{ type: 'unauthorized', software: { name: 5 } }]);
    await expect(work(order)).rejects.toThrow(/trim/);
    expect((await orders())[0]!.consumedAt).toBeNull();
    await store(violations);
    expect((await work(order)).commandsQueued).toBe(1);
    expect(await removed()).toEqual(['Toolbar']);
  });
});

describe('a job that ends before the route has marked the devices', () => {
  /** The queue hands each job to a worker at once. */
  const workAtOnce = () => vi.spyOn(getSoftwareRemediationQueue(), 'add').mockImplementation((async (_name: string, data: any) => {
    await asSystem(() => processRemediateDevice(data));
    return { id: 'at-once' };
  }) as never);

  it('keeps the result of an order that removed nothing, and marks the others', async () => {
    const policyId = await policyFor(denied('Toolbar'));
    const second = await device(world.siteA1.id);
    await install('Toolbar');
    await install('Toolbar', { deviceId: second });
    await pass(policyId);
    await getTestDb().update(softwareInventory).set({ version: '2.0' }).where(eq(softwareInventory.deviceId, deviceId));
    const add = workAtOnce();
    try {
      expect((await remediate(policyId, { deviceIds: [deviceId, second] })).body.queued).toBe(2);
    } finally { add.mockRestore(); }
    expect(await rowOf(policyId)).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ softwareName: 'Toolbar' }] });
    expect(await rowOf(policyId, second)).toMatchObject({ remediationStatus: 'pending' });
    expect(await removed(second)).toEqual(['Toolbar']);
  });
});

describe('what a list covers', () => {
  it('an empty list and one from before the migration', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Miner'));
    const second = await device(world.siteA1.id);
    for (const of of [deviceId, second]) for (const name of ['Toolbar', 'Miner']) await install(name, { deviceId: of });
    await pass(policyId);
    await asSystem(() => scheduleSoftwareRemediation(policyId, [deviceId], { trigger: 'manual', requestedByUserId: world.a.user.id, titles: new Map([[deviceId, []]]) }));
    const [empty] = await orders();
    expect(empty!.titles).toEqual([]);
    expect((await work(empty!)).commandsQueued).toBe(0);
    expect(await removed()).toEqual([]);

    // As the version before this column writes it: the column is not named.
    const { rows } = await getTestDb().execute(sql`INSERT INTO software_remediation_requests (org_id, policy_id, device_id, expires_at)
      VALUES (${orgId}, ${policyId}, ${second}, now() + interval '1 hour') RETURNING id, titles`)
      .then((result) => ({ rows: ('rows' in result ? result.rows : result) as Array<{ id: string; titles: unknown }> }));
    expect(rows[0]!.titles).toBeNull();
    expect((await work({ id: rows[0]!.id, policyId, deviceId: second })).commandsQueued).toBe(2);
  });

  it('a version that changed between the order and the job stays, before a pass and after it, and the row says so', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Miner'));
    await install('Toolbar');
    await install('Miner');
    await pass(policyId);
    for (let n = 0; n < 2; n += 1) await remediate(policyId, { targets: [{ deviceId, titles: [title('Toolbar')] }] });
    await getTestDb().update(softwareInventory).set({ version: '2.0' }).where(eq(softwareInventory.name, 'Toolbar'));
    const [first, second] = await orders();
    await work(first!);
    expect(await rowOf(policyId)).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ softwareName: 'Toolbar', message: expect.stringContaining('another version') }] });
    await pass(policyId);
    await work(second!);
    expect(await removed()).toEqual([]);
  });

  it('a title that was approved and then denied again stays; a new order removes it', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Miner'));
    await install('Toolbar');
    await install('Miner');
    await pass(policyId);
    await remediate(policyId, { deviceIds: [deviceId] });
    await setRules(policyId, denied('Miner'));
    await setRules(policyId, { software: [...denied('Miner').software, { name: 'Toolbar', since: new Date().toISOString() }] });
    await pass(policyId);
    await workAll();
    expect(await removed()).toEqual(['Miner']);
    await remediate(policyId, { targets: [{ deviceId, titles: [title('Toolbar')] }] });
    await work((await orders()).at(-1)!);
    expect(await removed()).toEqual(['Miner', 'Toolbar']);
  });

  it('a denial in the inventory after the order carries a start that is later than the order', async () => {
    await deny('Toolbar');
    const [policy] = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.orgId, orgId));
    await install('Toolbar');
    await install('Miner');
    await pass(policy!.id);
    expect((await remediate(policy!.id, { deviceIds: [deviceId] })).body.queued).toBe(1);
    const cleared = await call('/software-inventory/clear', world.a.token, { softwareName: 'Toolbar', vendor: 'Example' });
    expect(cleared.status).toBeLessThan(300);
    await deny('Toolbar');
    await workAll();
    expect(await removed()).toEqual([]);
    expect(await rowOf(policy!.id)).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ softwareName: 'Toolbar', message: expect.stringContaining('denied again') }] });
  });
});

describe('a device that moved between the order and the job', () => {
  const move = (siteId: string, org = orgId) => getTestDb().update(devices).set({ orgId: org, siteId }).where(eq(devices.id, deviceId));
  async function ordered(policyId: string) {
    await install('Toolbar');
    await pass(policyId);
    await asSystem(() => scheduleSoftwareRemediation(policyId, [deviceId], {
      trigger: 'manual', requestedByUserId: world.a.user.id, titles: new Map([[deviceId, [title('Toolbar')]]]),
    }));
    return (await orders())[0]!;
  }

  it('to a site where the policy still decides: the order runs', async () => {
    const order = await ordered(await policyFor(denied('Toolbar')));
    await move(world.siteA2.id);
    expect((await work(order)).commandsQueued).toBe(1);
  });

  it('to a site that the policy does not cover: the order ends and removes nothing', async () => {
    const policyId = await policyFor(denied('Toolbar'), { level: 'site', id: world.siteA1.id });
    const order = await ordered(policyId);
    await move(world.siteA2.id);
    expect((await work(order)).commandsQueued).toBe(0);
    expect((await orders())[0]!.consumedAt).not.toBeNull();
    expect(await rowOf(policyId)).toMatchObject({ remediationStatus: 'none', remediationErrors: [{ message: expect.stringContaining('no longer applies') }] });
    // Used up: a move back does not start it again.
    await move(world.siteA1.id);
    expect((await work(order)).commandsQueued).toBe(0);
    expect(await removed()).toEqual([]);
  });

  it('to another organization: neither an organization\'s policy nor a partner-wide one assigned to the old organization removes anything', async () => {
    const own = await ordered(await policyFor(denied('Toolbar')));
    const partnerWide = await policyFor(denied('Toolbar'), { level: 'organization', id: orgId }, { partnerId: world.a.partner.id });
    await getTestDb().insert(softwareComplianceStatus).values({
      policyId: partnerWide, deviceId, status: 'violation', lastChecked: new Date(), violations: (await rowOf(own.policyId)).violations,
    });
    await asSystem(() => scheduleSoftwareRemediation(partnerWide, [deviceId], {
      trigger: 'manual', requestedByUserId: world.a.user.id, titles: new Map([[deviceId, [title('Toolbar')]]]),
    }));
    await move(world.siteB.id, world.orgB.id);
    for (const order of await orders()) expect((await work(order)).commandsQueued).toBe(0);
    expect(await removed()).toEqual([]);
  });
});

describe('who and what an order may name', () => {
  it('one device of another site or organization refuses the whole order, and nothing is stored', async () => {
    const policyId = await policyFor(denied('Toolbar'));
    await install('Toolbar');
    await pass(policyId);
    const targets = (other: string) => [{ deviceId, titles: [title('Toolbar')] }, { deviceId: other, titles: [title('Toolbar')] }];
    const otherSite = await device(world.siteA2.id);
    expect((await remediate(policyId, { targets: targets(otherSite) }, world.siteLimited.token)).status).toBe(403);
    expect((await remediate(policyId, { targets: targets(await device(world.siteB.id, world.orgB.id)) })).status).toBe(403);
    expect((await remediate(policyId, { targets: targets(deviceId).slice(0, 1) }, world.other.token)).status).toBe(404);
    expect(await orders()).toEqual([]);
  });

  it('an order holds only the findings of its own device', async () => {
    const policyId = await policyFor(denied('Toolbar', 'Miner'));
    const second = await device(world.siteA1.id);
    await install('Toolbar');
    await install('Miner', { deviceId: second });
    await pass(policyId);
    const both = [title('Toolbar'), title('Miner')];
    const answer = await remediate(policyId, { targets: [{ deviceId, titles: both }, { deviceId: second, titles: both }] });
    expect(answer.body).toMatchObject({ queued: 2, titleCount: 2, droppedTitles: 2 });
    expect(Object.fromEntries((await orders()).map((order) => [order.deviceId, order.titles])))
      .toEqual({ [deviceId]: [title('Toolbar')], [second]: [title('Miner')] });
  });

  it('500 devices with 40 titles each go through the preview and back in one order', async () => {
    const names = Array.from({ length: 40 }, (_, n) => `Application with an ordinary name ${n}`);
    const policyId = await policyFor(denied(...names));
    const [template] = await getTestDb().select().from(devices).where(eq(devices.id, deviceId));
    const made = await getTestDb().insert(devices).values(Array.from({ length: 499 }, (_, n) => ({
      orgId, siteId: world.siteA1.id, agentId: randomUUID(), hostname: `many-${n}`, osType: template!.osType,
      osVersion: '1', architecture: 'x64', agentVersion: '1.0.0', status: 'online' as const,
    }))).returning({ id: devices.id });
    const violations = names.map((name) => ({ type: 'unauthorized' as const, severity: 'critical' as const, detectedAt: minutesAgo(30), software: title(name) }));
    await getTestDb().insert(softwareComplianceStatus).values([deviceId, ...made.map((row) => row.id)]
      .map((id) => ({ policyId, deviceId: id, status: 'violation', lastChecked: new Date(), violations })));

    const preview = (await call(`/software-policies/${policyId}/remediate/preview`)).body as RemediationPreviewResult;
    expect(preview).toMatchObject({ deviceCount: 500, targetsCapped: false, titleCount: 20_000 });
    process.stdout.write(`preview of 500 x 40 titles: ${Buffer.byteLength(JSON.stringify(preview))} bytes\n`);
    const answer = await remediate(policyId, { targets: preview.targets, deviceIds: preview.deviceIds });
    expect(answer.body).toMatchObject({ queued: 500, titleCount: 20_000 });
    expect((await orders()).every((order) => order.titles!.length === 40)).toBe(true);
    await getSoftwareRemediationQueue().obliterate({ force: true });

    await getTestDb().update(softwareComplianceStatus).set({ violations: [...violations, { ...violations[0]!, software: title('One more') }] })
      .where(eq(softwareComplianceStatus.deviceId, deviceId));
    expect((await call(`/software-policies/${policyId}/remediate/preview`)).body)
      .toMatchObject({ deviceCount: 500, uninstallCount: 20_001, targets: [], targetsCapped: true, titleCount: 20_001, maxTitles: 20_000 });
  });
});
