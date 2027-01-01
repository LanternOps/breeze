/**
 * A signed webhook delivery starts one run, whatever became of the Redis key
 * that remembers it, and a delivery that failed on the server can be sent
 * again. The real router against real Postgres (as `breeze_app`) and Redis;
 * only the enqueue is stubbed.
 */
import './setup';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueueAutomationRun = vi.hoisted(() => vi.fn());
vi.mock('../../jobs/automationWorker', async (orig) => ({
  ...(await orig<typeof import('../../jobs/automationWorker')>()),
  enqueueAutomationRun,
}));

import { automationRuns, automations, devices } from '../../db/schema';
import { automationRoutes, automationWebhookRoutes } from '../../routes/automations';
import { encryptSecret } from '../../services/secretCrypto';
import { createIntegrationTestClient, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const SECRET = 'webhook-repeat-secret';

async function webhookAutomation(orgId?: string): Promise<string> {
  const owner = orgId ?? (await createOrganization({ partnerId: (await createPartner()).id })).id;
  const [row] = await getTestDb().insert(automations).values({
    orgId: owner,
    name: `webhook-repeat-${randomUUID()}`,
    enabled: true,
    trigger: { type: 'webhook', secret: encryptSecret(SECRET) },
    actions: [{ type: 'execute_command', command: 'echo ok' }],
  }).returning();
  return row!.id;
}

/** Without a device the run is over before it is queued. */
async function orgWithDevice(): Promise<string> {
  const org = await createOrganization({ partnerId: (await createPartner()).id });
  const site = await createSite({ orgId: org.id });
  await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: `host-${randomUUID().slice(0, 8)}`,
    osType: 'linux', osVersion: '22.04', architecture: 'x86_64', agentVersion: '1.0.0', status: 'online',
  });
  return org.id;
}

/** One delivery, signed once; `send` is the sender's (re)try of it. */
function delivery(automationId: string, over: { eventId?: string | null; secondsAgo?: number } = {}) {
  const body = JSON.stringify({ ping: randomUUID() });
  const timestamp = String(Math.floor(Date.now() / 1000) - (over.secondsAgo ?? 0));
  const signature = `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${body}`).digest('hex')}`;
  const eventId = over.eventId === undefined ? randomUUID() : over.eventId;
  const app = new Hono().route('/webhooks', automationWebhookRoutes);
  return async () => app.request(`/webhooks/${automationId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-breeze-timestamp': timestamp,
      'x-breeze-signature': signature,
      ...(eventId ? { 'x-breeze-event-id': eventId } : {}),
    },
    body,
  });
}

const runsOf = (automationId: string) => getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, automationId));
async function forgetNonces() {
  const redis = getTestRedis();
  const keys = await redis.keys('automation-webhook-replay:*');
  if (keys.length > 0) await redis.del(...keys);
}

beforeEach(() => {
  enqueueAutomationRun.mockReset().mockResolvedValue({ enqueued: true });
});

describe('a repeated webhook delivery', () => {
  it('starts nothing, also when its Redis key is gone', async () => {
    const id = await webhookAutomation();
    const send = delivery(id);
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(409);
    await forgetNonces();
    const repeated = await send();
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toEqual({ error: 'Duplicate webhook delivery' });
    expect(await runsOf(id)).toHaveLength(1);
    expect(enqueueAutomationRun).toHaveBeenCalledTimes(1);
    const [row] = await getTestDb().select().from(automations).where(eq(automations.id, id));
    expect(row!.runCount).toBe(1);
  });

  it('is recognized by its event id when the sender signed it again', async () => {
    const id = await webhookAutomation();
    const eventId = randomUUID();
    expect((await delivery(id, { eventId, secondsAgo: 5 })()).status).toBe(202);
    await forgetNonces();
    expect((await delivery(id, { eventId })()).status).toBe(409);
    expect(await runsOf(id)).toHaveLength(1);

    // The id is remembered for the window of the signature.
    await forgetNonces();
    await getTestDb().update(automationRuns).set({ createdAt: new Date(Date.now() - 6 * 60_000) }).where(eq(automationRuns.automationId, id));
    expect((await delivery(id, { eventId })()).status).toBe(202);
    expect(await runsOf(id)).toHaveLength(2);
  });

  it('sent five times at once starts one run', async () => {
    const id = await webhookAutomation();
    const eventId = randomUUID();
    const same = delivery(id, { eventId });
    const signedAgain = delivery(id, { eventId, secondsAgo: 3 });
    // Without the keys, only the run row can tell them apart.
    const send = async (one: () => Promise<Response>) => { await forgetNonces(); return one(); };
    const statuses = (await Promise.all([same, same, signedAgain, signedAgain, same].map(send))).map((res) => res.status).sort();
    expect(statuses).toEqual([202, 409, 409, 409, 409]);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it('two different deliveries, with and without an event id, both start', async () => {
    const id = await webhookAutomation();
    expect((await delivery(id, { eventId: null })()).status).toBe(202);
    expect((await delivery(id, { eventId: null, secondsAgo: 1 })()).status).toBe(202);
    expect((await delivery(id)()).status).toBe(202);
    expect(await runsOf(id)).toHaveLength(3);
  });
});

describe('a delivery that failed on the server', () => {
  it('is taken when the sender tries it again', async () => {
    const id = await webhookAutomation();
    const send = delivery(id);
    const fn = `webhook_repeat_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const admin = getTestDb();
    await admin.execute(sql.raw(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced run insert failure'; END $$`));
    await admin.execute(sql.raw(`CREATE TRIGGER ${fn}_trg BEFORE INSERT ON automation_runs FOR EACH ROW
      WHEN (NEW.automation_id = '${id}') EXECUTE FUNCTION ${fn}()`));
    try {
      expect((await send()).status).toBe(500);
    } finally {
      await admin.execute(sql.raw(`DROP TRIGGER IF EXISTS ${fn}_trg ON automation_runs`));
      await admin.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`));
    }
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(409);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it('is still a repeat when a process of the previous version took it, whether or not its run is there yet', async () => {
    const id = await webhookAutomation();
    const eventId = randomUUID();
    const send = delivery(id, { eventId });
    // What that version leaves: its key, and a run (still uncommitted here) that names no delivery.
    const digest = createHash('sha256').update(eventId).digest('hex');
    await getTestRedis().set(`automation-webhook-replay:${id}:${digest}`, '1', 'PX', 60_000);
    expect((await send()).status).toBe(409);
    expect(await runsOf(id)).toHaveLength(0);
  });
});

it('a signed delivery whose job is lost is started again, one with the secret alone is closed', async () => {
  const { getAutomationQueue } = await import('../../jobs/automationWorker');
  const { sweepUnfinishedAutomationRuns } = await import('../../jobs/automationRunSweep');
  const queue = getAutomationQueue();
  await queue.obliterate({ force: true });
  const signed = await webhookAutomation(await orgWithDevice());
  expect((await delivery(signed)()).status).toBe(202);
  const plain = await webhookAutomation(await orgWithDevice());
  vi.stubEnv('AUTOMATION_WEBHOOK_ALLOW_LEGACY_SECRET', 'true');
  const res = await new Hono().route('/webhooks', automationWebhookRoutes).request(`/webhooks/${plain}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-automation-secret': SECRET }, body: '{}',
  });
  vi.unstubAllEnvs();
  expect(res.status).toBe(202);
  // The device lists are written by the route; only the age is set here.
  const age = (minutes: number) => getTestDb().update(automationRuns).set({ createdAt: new Date(Date.now() - minutes * 60_000) });
  await age(3);
  await expect(sweepUnfinishedAutomationRuns(queue)).resolves.toEqual({ requeued: 1, closed: 0 });
  await age(31);
  await expect(sweepUnfinishedAutomationRuns(queue)).resolves.toEqual({ requeued: 0, closed: 1 });
  expect((await runsOf(signed)).map((run) => run.status)).toEqual(['running']);
  expect((await runsOf(plain)).map((run) => run.status)).toEqual(['failed']);
  await queue.obliterate({ force: true });
});

it('the stored digests do not leave the API', async () => {
  const client = await createIntegrationTestClient(new Hono().route('/automations', automationRoutes), { scope: 'organization' });
  const id = await webhookAutomation(client.env.organization.id);
  expect((await delivery(id)()).status).toBe(202);
  const [run] = await runsOf(id);
  expect(run!.webhookSignatureDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(run!.webhookEventDigest).toMatch(/^[0-9a-f]{64}$/);

  for (const path of [`/automations/${id}`, `/automations/${id}/runs`, `/automations/runs/${run!.id}`]) {
    const res = await client.get(path);
    expect(res.status, path).toBe(200);
    const text = await res.text();
    expect(text, path).toContain(run!.id);
    expect(text, path).not.toMatch(/webhook(Signature|Event)Digest/);
  }
});
