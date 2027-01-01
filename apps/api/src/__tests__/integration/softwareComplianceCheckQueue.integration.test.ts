/**
 * The compliance check a software policy write queues (#14839), on real
 * Postgres as `breeze_app` and a real BullMQ queue, through the production
 * auth middleware, whose transaction stays open for the whole request.
 *
 * The worker skips a job whose generation is not the committed one, so each
 * job is handed to the worker's own code at the moment it is queued, on its
 * own connection, as an idle worker would take it.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => deviceIds.length),
}));

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { softwareInventory, softwarePolicies } from '../../db/schema';
import { processCheckPolicy, scheduleSoftwareComplianceCheck, shutdownSoftwareComplianceWorker } from '../../jobs/softwareComplianceWorker';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { getBullMQConnection } from '../../services/redis';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const PERMS = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];

type CheckJob = { type: 'check-policy'; policyId: string; deviceIds?: string[]; generation?: number };
type Taken = { job: CheckJob; skipped: string | null; devicesEvaluated: number };

/** Jobs in the order they were queued, each with why the worker skipped it (null: it did not). */
let taken: Taken[];
let add: MockInstance<Queue['add']>;
let env: TestEnvironment;
let deviceId: string;

const TITLE = 'Example Toolbar';

function request(method: 'POST' | 'PATCH', path: string, body: unknown): Promise<Response> {
  const app = new Hono();
  app.route('/software-inventory', softwareInventoryRemovalRoutes);
  app.route('/software-policies', softwarePoliciesRoutes);
  return Promise.resolve(app.request(path, {
    method,
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

async function takenJobs(count: number): Promise<Taken[]> {
  await vi.waitFor(() => expect(taken.length).toBeGreaterThanOrEqual(count), { timeout: 5000 });
  return taken;
}

async function generationOf(policyId: string): Promise<number> {
  const [row] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  return row!.generation;
}

async function insertPolicy(): Promise<string> {
  const [row] = await getTestDb().insert(softwarePolicies).values({
    orgId: env.organization.id, name: `List ${randomUUID().slice(0, 6)}`, mode: 'blocklist',
    rules: { software: [{ name: TITLE }] }, enforceMode: false,
  }).returning({ id: softwarePolicies.id });
  return row!.id;
}

/** The generations waiting in the real queue for one policy. */
async function queuedGenerations(policyId: string): Promise<Array<number | undefined>> {
  const queue = new Queue('software-compliance', { connection: getBullMQConnection() });
  try {
    const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized', 'active']);
    return jobs.map((job) => job.data as CheckJob).filter((data) => data.policyId === policyId)
      .map((data) => data.generation).sort();
  } finally {
    await queue.close();
  }
}

beforeEach(async () => {
  taken = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const realAdd = Queue.prototype.add;
  add = vi.spyOn(Queue.prototype, 'add').mockImplementation(async function (this: Queue, name, data, opts) {
    if (name === 'check-policy') {
      const before = warn.mock.calls.length;
      const { devicesEvaluated } = await runOutsideDbContext(() => withSystemDbAccessContext(() => processCheckPolicy(data as CheckJob)));
      const line = warn.mock.calls.slice(before).map(([first]) => String(first))
        .find((text) => /generation mismatch|not found or inactive/.test(text));
      taken.push({ job: data as CheckJob, skipped: line ?? null, devicesEvaluated });
    }
    return realAdd.call(this, name, data, opts);
  });

  env = await setupTestEnvironment({ scope: 'organization', rolePermissions: PERMS, sessionWithSecondFactor: true });
  deviceId = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
  await getTestDb().insert(softwareInventory).values({
    deviceId, orgId: env.organization.id, name: TITLE, vendor: 'Example', version: '1.0', lastSeen: new Date(),
  });
});

afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await shutdownSoftwareComplianceWorker(); });

describe('the check a write queues is one the worker accepts', () => {
  const removeAndKeepRemoving = (confirm?: { takeover: string }) => request('POST', '/software-inventory/remove', {
    orgId: env.organization.id, name: TITLE, vendor: 'Example', deviceIds: [deviceId], keepRemoving: true, ...(confirm ? { confirm } : {}),
  });

  it('Remove with keep removing, on a Default Blocklist that exists', async () => {
    const [list] = await getTestDb().insert(softwarePolicies).values({
      orgId: env.organization.id, name: 'Default Blocklist', mode: 'blocklist',
      rules: { software: [{ name: 'Another App' }] }, enforceMode: false,
    }).returning({ id: softwarePolicies.id });

    // The list applies to no device yet, so its stored rule would reach the device: that is asked first.
    const asked = await removeAndKeepRemoving();
    expect(asked.status, await asked.clone().text()).toBe(409);
    const question = await asked.json() as { code: string; confirmCode: string };
    expect(question.code).toBe('SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED');
    const res = await removeAndKeepRemoving({ takeover: question.confirmCode });
    expect(res.status, await res.clone().text()).toBe(200);

    const [check] = await takenJobs(1);
    expect(check).toMatchObject({ skipped: null, job: { policyId: list!.id, generation: await generationOf(list!.id) } });
    expect(taken).toHaveLength(1);
  });

  it('Remove with keep removing, on a Default Blocklist it creates', async () => {
    const res = await removeAndKeepRemoving();
    expect(res.status, await res.clone().text()).toBe(200);

    const [check] = await takenJobs(1);
    // The new list governs the organization's device, so the check judged it.
    expect(check).toMatchObject({ skipped: null, devicesEvaluated: 1 });
    expect(check!.job.generation).toBe(await generationOf(check!.job.policyId));
  });

  it('a policy save', async () => {
    const policyId = await insertPolicy();

    const res = await request('PATCH', `/software-policies/${policyId}`, { enforceMode: true });
    expect(res.status, await res.clone().text()).toBe(200);

    const [check] = await takenJobs(1);
    expect(check).toMatchObject({ skipped: null, job: { policyId, generation: await generationOf(policyId) } });
  });

  it('a new policy', async () => {
    const res = await request('POST', '/software-policies', {
      orgId: env.organization.id, name: 'New list', mode: 'blocklist', rules: { software: [{ name: TITLE }] },
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);

    const [check] = await takenJobs(1);
    expect(check!.skipped).toBeNull();
  });

  it('a write that rolls back queues no check', async () => {
    const policyId = await insertPolicy();
    await expect(runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      await scheduleSoftwareComplianceCheck(policyId, undefined, 2);
      throw new Error('rolled back by test');
    }))).rejects.toThrow('rolled back by test');

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(add).not.toHaveBeenCalled();
  });
});

describe('two checks of one policy within the dedupe window', () => {
  /** Every request of the test falls inside one window. */
  const pinWindow = () => vi.spyOn(Date, 'now').mockReturnValue(Math.floor(Date.now() / 30_000) * 30_000 + 1);

  it('a save after another check is checked with its own generation', async () => {
    const policyId = await insertPolicy();
    const before = await generationOf(policyId);
    pinWindow();

    expect((await request('POST', `/software-policies/${policyId}/check`, {})).status).toBe(200);
    expect((await request('PATCH', `/software-policies/${policyId}`, { enforceMode: true })).status).toBe(200);
    await takenJobs(2);

    expect(await queuedGenerations(policyId)).toEqual([before, before + 1]);
  });

  it('the same check asked for twice is still queued once', async () => {
    const policyId = await insertPolicy();
    pinWindow();

    expect((await request('POST', `/software-policies/${policyId}/check`, {})).status).toBe(200);
    expect((await request('POST', `/software-policies/${policyId}/check`, {})).status).toBe(200);
    await takenJobs(2);

    expect(await queuedGenerations(policyId)).toHaveLength(1);
  });
});
