/**
 * Event logs are forwarded from a stored position: what is stored reaches the
 * destination once, whatever happens to jobs, workers and the destination
 * (services/logForwardingCursor.ts).
 *
 * Real Postgres, Redis and queue. The destination is synthetic: it keeps documents
 * by index and id like the real ones, so a repeat replaces the first copy.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

const sink = vi.hoisted(() => ({
  documents: new Map<string, { message: string; org: string }>(),
  requests: [] as number[],
  /** Status by request; null: the connection fails. */
  answer: null as null | ((messages: string[]) => number | null),
  /** Status of each document in a reply that is a 200 itself. */
  itemStatus: null as null | ((message: string) => number),
  /** What happens elsewhere while a request is under way. */
  during: null as null | (() => Promise<unknown>),
}));
vi.mock('../../services/urlSafety', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/urlSafety')>()),
  safeFetch: vi.fn(async (_url: string, init: { body: string }) => {
    const lines = init.body.trimEnd().split('\n').map((line) => JSON.parse(line));
    const documents = lines.filter((_, i) => i % 2 === 1);
    sink.requests.push(documents.length);
    const status = sink.answer ? sink.answer(documents.map((doc) => doc.message)) : 200;
    const during = sink.during;
    sink.during = null;
    await during?.();
    if (status === null) throw new Error('connect ECONNREFUSED');
    if (status !== 200) return new Response('no', { status });
    const items = documents.map((doc) => {
      const itemStatus = sink.itemStatus?.(doc.message) ?? 201;
      return { index: { status: itemStatus, ...(itemStatus >= 300 ? { error: { type: 'refused' } } : {}) } };
    });
    for (let i = 0; i < lines.length; i += 2) {
      if (items[i / 2]!.index.status < 300) sink.documents.set(`${lines[i].index._index}/${lines[i].index._id}`, { message: lines[i + 1].message, org: lines[i + 1].orgId });
    }
    return new Response(JSON.stringify({ errors: items.some((item) => item.index.status >= 300), items }), { status: 200, headers: { 'content-type': 'application/json' } });
  }),
}));

import { Hono } from 'hono';
import { closeDb, db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceEventLogs, devices, logForwardingCursors, organizations } from '../../db/schema';
import { getLogForwardingQueue, initializeLogForwardingWorker, queueForwarding, shutdownLogForwardingWorker } from '../../jobs/logForwardingWorker';
import { forwardOrganization, organizationsToForward, measureForwarding, forgetSwitchedOff, includeInForwarding } from '../../services/logForwardingCursor';
import { closeRedis } from '../../services/redis';
import { eventLogsRoutes } from '../../routes/agents/eventlogs';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { executeOrgMerge } from '../../services/orgMerge';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const MINUTE = 60_000;
interface Fixture { partnerId: string; orgId: string; siteId: string; deviceId: string }
let f: Fixture;

async function seed(partnerId?: string): Promise<Fixture> {
  const partner = partnerId ? { id: partnerId } : await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  await setForwarding(org.id, true);
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site!.id });
  return { partnerId: partner.id, orgId: org.id, siteId: site!.id, deviceId: device.id };
}
const setForwarding = (orgId: string, enabled: boolean) => getTestDb().update(organizations)
  .set({ settings: { logForwarding: { enabled, elasticsearchUrl: 'https://logs.example', indexPrefix: 'logs' } } as never })
  .where(eq(organizations.id, orgId));
/** Events as one upload stores them while forwarding is on: one `created_at` for all of them. */
async function store(messages: string[], minutesAgo = 5, on: Fixture = f): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_event_logs (org_id, device_id, timestamp, level, category, source, event_id, message, details, to_forward, created_at)
    SELECT ${on.orgId}, ${on.deviceId}, now() - interval '1 hour', 'error', 'system', 'test', gen_random_uuid()::text, m, '{"b":1,"a":2}'::jsonb, true,
           (now() - ${minutesAgo} * interval '1 minute')::timestamp
      FROM unnest(${sql.param(messages)}::text[]) AS m`);
}
const start = (minutesAgo: number, on: Fixture = f) => getTestDb().insert(logForwardingCursors).values({
  orgId: on.orgId, positionAt: sql`(now() - ${minutesAgo} * interval '1 minute')::timestamp`, positionId: '00000000-0000-0000-0000-000000000000',
});
const cursor = async (on: Fixture = f) => (await getTestDb().select().from(logForwardingCursors).where(eq(logForwardingCursors.orgId, on.orgId)))[0];
const delivered = (on: Fixture = f) => [...sink.documents.values()].filter((doc) => doc.org === on.orgId).map((doc) => doc.message).sort();
const retryNow = () => getTestDb().update(logForwardingCursors).set({ nextAttemptAt: new Date(Date.now() - 1000) });
const names = (n: number, prefix = 'e') => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, '0')}`);

beforeEach(async () => {
  sink.documents.clear();
  sink.requests.length = 0;
  sink.answer = null;
  sink.itemStatus = null;
  sink.during = null;
  await getLogForwardingQueue().obliterate({ force: true });
  f = await seed();
});
afterAll(async () => {
  await getLogForwardingQueue().obliterate({ force: true });
  await shutdownLogForwardingWorker();
  await closeRedis();
  await closeDb();
});

describe('forwarding from the position', () => {
  it('sends everything once, batch by batch, also within one upload', async () => {
    await start(10);
    await store(names(1_200));
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 1_200, refused: 0 });
    expect(sink.requests).toEqual([500, 500, 200]);
    expect(delivered()).toEqual(names(1_200));
    expect(await organizationsToForward()).toEqual([]);
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 0 });
    expect(sink.requests).toHaveLength(3);
  });

  it('the job is gone: the next tick finds the events in Postgres, and one small job per organization is enough', async () => {
    await start(10);
    await store(names(3));
    expect(await queueForwarding()).toBe(1);
    await getLogForwardingQueue().obliterate({ force: true }); // lost
    expect(await queueForwarding()).toBe(1);
    expect(await queueForwarding()).toBe(1); // still waiting: not queued again
    const jobs = await getLogForwardingQueue().getJobs(['waiting', 'prioritized']);
    expect(jobs.map((job) => job.data)).toEqual([{ orgId: f.orgId, fromPosition: true }]);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(names(3));
  });

  it('a worker that stopped before it noted the batch: the repeat replaces the first copy', async () => {
    await start(10);
    await store(names(3));
    const before = await cursor();
    await forwardOrganization(f.orgId);
    await getTestDb().update(logForwardingCursors)
      .set({ positionAt: sql`(now() - interval '10 minutes')::timestamp`, positionId: before!.positionId, nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(logForwardingCursors.orgId, f.orgId));
    await forwardOrganization(f.orgId);
    expect(sink.requests).toEqual([3, 3]);
    expect(sink.documents.size).toBe(3);
  });

  it('two workers at the same time: one of them has the turn', async () => {
    await start(10);
    await store(names(20));
    const results = await Promise.all([forwardOrganization(f.orgId), forwardOrganization(f.orgId)]);
    expect(results.map((result) => result.outcome).sort()).toEqual(['done', 'not_due']);
    expect(sink.requests).toEqual([20]);
  });

  it('waits until the events are two minutes old', async () => {
    await start(10);
    await store(['young'], 1);
    expect(await organizationsToForward()).toEqual([]);
    await store(['old'], 3);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['old']);
  });

  it('sends only the events of the organization, and only of devices that are in it', async () => {
    const other = await seed();
    await start(10);
    await start(10, other);
    await store(['mine']);
    await store(['theirs'], 5, other);
    // A device that moved away: its events went with it; this row is a leftover.
    await getTestDb().execute(sql`
      INSERT INTO device_event_logs (org_id, device_id, timestamp, level, category, source, message, to_forward, created_at)
      VALUES (${f.orgId}, ${other.deviceId}, now(), 'error', 'system', 'test', 'leftover', true, (now() - interval '4 minutes')::timestamp)`);
    await forwardOrganization(f.orgId);
    expect([...sink.documents.values()]).toEqual([{ message: 'mine', org: f.orgId }]);
    expect(await organizationsToForward()).toEqual([other.orgId]);
  });
});

describe('a device that changes its organization', () => {
  /** The old and the new organization forward, and both have events that wait. */
  async function seedMove() {
    const user = await createUser({ partnerId: f.partnerId, orgId: null, withMembership: true, email: `mover-${randomUUID()}@example.com` });
    const target = await seed(f.partnerId);
    for (const org of [f, target]) await start(60, org);
    await store(['old: thirty minutes ago'], 30);
    await store(['old: ten seconds ago'], 1 / 6);
    await store(['new: its own backlog'], 40, target);
    return { user, target };
  }
  /** What the moved device reports afterwards, and three minutes for everything. */
  async function later(target: Fixture): Promise<void> {
    await store(['new: reported there'], 0, { ...target, deviceId: f.deviceId });
    await getTestDb().execute(sql`UPDATE device_event_logs SET created_at = created_at - interval '3 minutes'`);
    for (const orgId of [f.orgId, target.orgId]) await forwardOrganization(orgId);
  }

  it('by a move: the new log store gets only what it reports there, whatever waits', async () => {
    const { user, target } = await seedMove();
    await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId: f.deviceId, sourceOrgId: f.orgId, targetOrgId: target.orgId, targetSiteId: target.siteId,
      targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));
    expect(await getTestDb().$count(deviceEventLogs, eq(deviceEventLogs.orgId, f.orgId))).toBe(0);
    // Not counted as waiting either.
    expect(await measureForwarding()).toBeLessThan(41 * 60);
    await later(target);
    expect(delivered(target)).toEqual(['new: its own backlog', 'new: reported there']);
    expect(delivered()).toEqual([]);
  });

  it('by a merge: the same', async () => {
    vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
    const { user, target } = await seedMove();
    await executeOrgMerge({ loserOrgId: f.orgId, survivorOrgId: target.orgId, partnerId: f.partnerId, performedBy: user.id, performedByEmail: user.email });
    vi.unstubAllEnvs();
    await later(target);
    expect(delivered(target)).toEqual(['new: its own backlog', 'new: reported there']);
    expect([...sink.documents.values()].map((doc) => doc.org)).toEqual([target.orgId, target.orgId]);
  });
});

describe('a destination that does not take the events', () => {
  it('is tried again after a growing wait; nothing is lost and nothing piles up', async () => {
    await start(10);
    await store(names(5));
    const rowsBefore = await getTestDb().$count(deviceEventLogs);
    sink.answer = () => null;
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'failed', sent: 0 });
      waits.push(Math.round(((await cursor())!.nextAttemptAt.getTime() - Date.now()) / 1000 / 10) * 10);
      expect(await organizationsToForward()).toEqual([]);
      await retryNow();
      await queueForwarding();
    }
    expect(waits).toEqual([60, 120, 300, 600, 900, 900]);
    expect(await getTestDb().$count(logForwardingCursors)).toBe(1);
    expect(await getTestDb().$count(deviceEventLogs)).toBe(rowsBefore);
    expect(await getLogForwardingQueue().getJobCountByTypes('waiting', 'prioritized', 'delayed', 'failed')).toBe(1);

    sink.answer = null;
    await store(names(5, 'later'), 3);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual([...names(5), ...names(5, 'later')]);
    expect(await cursor()).toMatchObject({ failures: 0, lastError: null, claimToken: null });
  });

  it('a wrong key loses nothing until it is corrected', async () => {
    await start(10);
    await store(names(2));
    sink.answer = () => 401;
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'failed' });
    expect(await cursor()).toMatchObject({ failures: 1, lastError: 'HTTP 401' });
    sink.answer = null;
    await retryNow();
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(names(2));
  });

  it('an error text with line breaks stays one line in the log', async () => {
    await start(10);
    await store(names(2));
    sink.during = () => Promise.reject(new Error('refused\r\n[logForwarding] a second line'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'failed' });
      const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('not forwarded'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('a second line');
      expect(lines[0]).not.toMatch(/[\r\n]/);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([400, 413])('one event it cannot take (%s) does not hold up the others', async (status) => {
    await start(10);
    await store([...names(300), 'poison', ...names(300, 'z')]);
    sink.answer = (messages) => (messages.includes('poison') ? status : 200);
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 600, refused: 1 });
    expect(delivered()).toEqual([...names(300), ...names(300, 'z')].sort());
    expect(sink.requests.length).toBeLessThan(60);
  });

  it.each([400, 413])('a destination that answers %s to everything is treated as away: nothing is skipped', async (status) => {
    await start(10);
    await store(names(100));
    const before = await cursor();
    sink.answer = () => status;
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'failed', sent: 0 });
    expect(await cursor()).toMatchObject({ failures: 1, lastError: `HTTP ${status} for every event`, positionId: before!.positionId });
    expect(sink.requests.length).toBeLessThan(30);
    sink.answer = null;
    await retryNow();
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(names(100));
  });

  it.each([401, 403, 404])('a reply that refuses every document with %s loses nothing', async (status) => {
    await start(10);
    await store(names(3));
    sink.itemStatus = () => status;
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'failed', sent: 0 });
    expect(await cursor()).toMatchObject({ failures: 1, lastError: `HTTP ${status}` });
    sink.itemStatus = null;
    await retryNow();
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(names(3));
  });

  it('so many documents that are all refused, for whatever reason, lose nothing; a few are skipped', async () => {
    await start(10);
    await store(names(6));
    const before = await cursor();
    sink.itemStatus = () => 400;
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'failed', sent: 0 });
    expect(await cursor()).toMatchObject({ failures: 1, lastError: 'HTTP 400', positionId: before!.positionId });
    sink.itemStatus = null;
    await retryNow();
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(names(6));
    await store(['bad 1', 'bad 2'], 3);
    sink.itemStatus = () => 400;
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 0, refused: 2 });
  });

  it('one device whose events are all refused does not hold up the others', async () => {
    const second = await createDevice({ orgId: f.orgId, siteId: f.siteId });
    await start(10);
    await store(names(600, 'bad'));
    await store(['good 1'], 4, { ...f, deviceId: second.id });
    await store(['bad later'], 3);
    await store(['good 2'], 3, { ...f, deviceId: second.id });
    sink.itemStatus = (message) => (message.startsWith('bad') ? 400 : 201);
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 2, refused: 601 });
    expect(delivered()).toEqual(['good 1', 'good 2']);
  });

  it('a document with a field it cannot take is skipped, and the rest of the batch counts', async () => {
    await start(10);
    await store(['a', 'bad field', 'z']);
    sink.itemStatus = (message) => (message === 'bad field' ? 400 : 201);
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 2, refused: 1 });
    expect(delivered()).toEqual(['a', 'z']);
  });

  it('events that waited for more than three days are left out, and only then is it reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reports = () => warn.mock.calls.filter((call) => String(call[0]).includes('waited too long')).length;
    try {
      await start(80 * 60);
      await store(['too old'], 73 * 60);
      await store(['in time'], 71 * 60);
      await forwardOrganization(f.orgId);
      expect(delivered()).toEqual(['in time']);
      expect(reports()).toBe(1);
      // An organization that was quiet for days has skipped nothing.
      const quiet = await seed();
      await start(80 * 60, quiet);
      await store(['new'], 5, quiet);
      await forwardOrganization(quiet.orgId);
      expect(delivered(quiet)).toEqual(['new']);
      expect(reports()).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('says how far behind it is, and reports an organization once before its events are left out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reports = () => warn.mock.calls.filter((call) => String(call[0]).includes('far behind')).length;
    try {
      expect(await measureForwarding()).toBe(0);
      await start(60 * 60);
      await store(['waits'], 47 * 60);
      expect(Math.round(await measureForwarding() / 3_600)).toBe(47);
      expect(reports()).toBe(0);
      await store(['waits longer'], 49 * 60);
      expect(Math.round(await measureForwarding() / 3_600)).toBe(49);
      await measureForwarding();
      expect(reports()).toBe(1);
      await forwardOrganization(f.orgId);
      expect(delivered()).toEqual(['waits', 'waits longer']);
      expect(await measureForwarding()).toBe(0);
      expect(await cursor()).toMatchObject({ behindReportedAt: null });
    } finally {
      warn.mockRestore();
    }
  });

  it('a backlog that is longer than one turn goes on at once', async () => {
    await start(10);
    await store(names(1_200));
    expect(await forwardOrganization(f.orgId, { budgetMs: 0 })).toMatchObject({ outcome: 'budget', sent: 0 });
    // With the real worker: a slow destination, so that each turn ends after its first batch.
    const clock = vi.spyOn(Date, 'now');
    let ahead = 0;
    const realNow = performance.timeOrigin;
    clock.mockImplementation(() => realNow + performance.now() + ahead);
    sink.answer = () => { ahead += 50_000; return 200; };
    try {
      await initializeLogForwardingWorker();
      await vi.waitFor(() => expect(delivered()).toHaveLength(1_200), { timeout: 20_000, interval: 50 });
    } finally {
      clock.mockRestore();
      await shutdownLogForwardingWorker();
    }
    expect(sink.requests).toEqual([500, 500, 200]);
  });

  it('one request stays within its size, and long texts are cut', async () => {
    await start(10);
    await store(Array.from({ length: 300 }, (_, i) => `${String(i).padStart(4, '0')}${'x'.repeat(6_000)}`));
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'done', sent: 300 });
    expect(sink.requests.length).toBeGreaterThan(1);
    expect(Math.max(...sink.requests)).toBeLessThan(256); // 1 MiB of events with 4 KiB each
    expect(new Set(delivered().map((message) => message.length))).toEqual(new Set([4_096]));
  });

  it('a turn that fails for another reason is given back, with its error', async () => {
    await start(10);
    await store(['x']);
    await getTestDb().update(organizations).set({ settings: { logForwarding: {
      enabled: true, elasticsearchUrl: 'https://logs.example', indexPrefix: 'logs', elasticsearchApiKey: 'enc:v3:not-a-key:zz:zz',
    } } as never }).where(eq(organizations.id, f.orgId));
    await expect(forwardOrganization(f.orgId)).rejects.toThrow();
    expect(await cursor()).toMatchObject({ failures: 1, claimToken: null, lastError: expect.any(String) });
    expect(sink.requests).toEqual([]);
  });
});

describe('switching on and off', () => {
  const orgContext = (): DbAccessContext => ({ scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], accessiblePartnerIds: null, userId: null });

  it('starts with the events that are stored then, not with older ones; the agent route may write it', async () => {
    await store(['before'], 30);
    await withDbAccessContext(orgContext(), async () => {
      await db.insert(deviceEventLogs).values({
        orgId: f.orgId, deviceId: f.deviceId, timestamp: new Date(), level: 'error', category: 'system', source: 'test', message: 'first', toForward: true,
      });
      await includeInForwarding(f.orgId);
      await includeInForwarding(f.orgId);
    });
    // Two minutes later.
    await getTestDb().execute(sql`UPDATE device_event_logs SET created_at = created_at - interval '3 minutes' WHERE message = 'first'`);
    await getTestDb().execute(sql`UPDATE log_forwarding_cursors SET position_at = position_at - interval '3 minutes'`);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['first']);
  });

  it('another organization cannot read or write the position', async () => {
    const other = await seed();
    await start(10, other);
    const rows = await withDbAccessContext(orgContext(), () => db.select().from(logForwardingCursors));
    expect(rows).toEqual([]);
    await expect(withDbAccessContext(orgContext(), () => includeInForwarding(other.orgId))).rejects.toThrow();
  });

  it('switched off while the destination was away, or without new events: the tick notices', async () => {
    const other = await seed();
    await start(10);
    await start(10, other);
    await store(['not sent yet']);
    sink.answer = () => null;
    await forwardOrganization(f.orgId); // waits a minute now
    for (const orgId of [f.orgId, other.orgId]) await setForwarding(orgId, false);
    const third = await seed();
    await start(10, third);
    expect(await queueForwarding()).toBe(0);
    expect([await cursor(), await cursor(other)]).toEqual([undefined, undefined]);
    expect(await cursor(third)).toBeDefined();
  });

  it('switched on again while the tick is about to forget the position: it stays, for the events that count on it', async () => {
    await start(10);
    await setForwarding(f.orgId, false);
    let forgetting: Promise<number> | undefined;
    await withSystemDbAccessContext(async () => {
      await includeInForwarding(f.orgId); // an upload at its last step
      forgetting = forgetSwitchedOff();
      await vi.waitFor(async () => {
        const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%log_forwarding_cursors%'`);
        expect(row!.n).toBe(1);
      });
      await setForwarding(f.orgId, true);
    });
    expect(await forgetting).toBe(0);
    expect(await cursor()).toBeDefined();
  });

  it('switched off: the position goes, and what was stored meanwhile is not sent later', async () => {
    await start(10);
    await store(['while off']);
    await setForwarding(f.orgId, false);
    expect(await forwardOrganization(f.orgId)).toMatchObject({ outcome: 'switched_off' });
    expect(await cursor()).toBeUndefined();
    await setForwarding(f.orgId, true);
    expect(await organizationsToForward()).toEqual([]);
    expect(sink.requests).toEqual([]);
  });
});

describe('which events are forwarded, through the route of the agents', () => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { deviceId: f.deviceId, agentId: await agentIdOf(f), orgId: f.orgId, partnerId: f.partnerId, siteId: f.siteId, role: 'agent' } as never);
    return next();
  });
  app.route('/agents', eventLogsRoutes);
  const agentIdOf = async (on: Fixture) => (await getTestDb().select({ agentId: devices.agentId }).from(devices).where(eq(devices.id, on.deviceId)))[0]!.agentId;
  const upload = async (message: string, event: Record<string, unknown> = {}) => {
    const response = await app.request(`/agents/${await agentIdOf(f)}/eventlogs`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: [{ timestamp: new Date().toISOString(), level: 'error', category: 'system', source: 'test', eventId: message, message, ...event }] }),
    });
    expect(response.status).toBe(200);
  };
  /** Time passes: everything that is stored is this much older. */
  const pass = async (seconds: number) => {
    await getTestDb().execute(sql`UPDATE device_event_logs SET created_at = created_at - ${seconds} * interval '1 second'`);
    await getTestDb().execute(sql`UPDATE log_forwarding_cursors SET position_at = position_at - ${seconds} * interval '1 second', next_attempt_at = now()`);
  };

  it('an event that was stored while forwarding was off is not sent, however soon it is switched on', async () => {
    await setForwarding(f.orgId, false);
    await upload('while off');
    await setForwarding(f.orgId, true);
    await upload('while on');
    await pass(180);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['while on']);
  });

  it('an upload without event ids that comes twice makes one document; other events and devices keep their own', async () => {
    const event = { eventId: undefined, timestamp: new Date(Date.now() - 60_000).toISOString(), details: { b: 1, a: 2 } };
    await upload('twice', event);
    await upload('twice', event);
    await upload('twice', { ...event, details: { b: 2, a: 2 } });
    const other = await createDevice({ orgId: f.orgId, siteId: f.siteId });
    f = { ...f, deviceId: other.id };
    await upload('twice', event);
    const rows = await getTestDb().select().from(deviceEventLogs).where(eq(deviceEventLogs.orgId, f.orgId));
    expect(rows.map((row) => row.eventId)).toEqual([null, null, null, null]);
    await pass(180);
    await forwardOrganization(f.orgId);
    expect(sink.requests).toEqual([4]);
    expect(delivered()).toEqual(['twice', 'twice', 'twice']);
  });

  it('events without an id that differ only in details too large to send stay two documents', async () => {
    const event = { eventId: undefined, timestamp: new Date(Date.now() - 60_000).toISOString() };
    await upload('large', { ...event, details: { text: 'a'.repeat(20_000) } });
    await upload('large', { ...event, details: { text: 'b'.repeat(20_000) } });
    await pass(180);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['large', 'large']);
  });

  it('events without an id keep their place when the device was renamed in between', async () => {
    const event = { eventId: undefined, timestamp: new Date(Date.now() - 60_000).toISOString() };
    await upload('twice', event);
    await pass(180);
    await forwardOrganization(f.orgId);
    await getTestDb().update(devices).set({ hostname: 'renamed' }).where(eq(devices.id, f.deviceId));
    await upload('twice', event);
    await pass(180);
    await forwardOrganization(f.orgId);
    expect(sink.requests).toEqual([1, 1]);
    expect(delivered()).toEqual(['twice']);
  });

  it('off and on again between two ticks: the same', async () => {
    await upload('before');
    await setForwarding(f.orgId, false);
    await upload('while off');
    await setForwarding(f.orgId, true);
    await upload('after');
    await pass(180);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['after', 'before']);
  });

  it('an event of the previous version is not sent from the position, also when its device came from elsewhere just before the upgrade', async () => {
    const event = { deviceId: f.deviceId, timestamp: new Date(), level: 'error', category: 'system', source: 'test' } as const;
    await getTestDb().insert(deviceEventLogs).values({ ...event, orgId: f.orgId, eventId: 'earlier', message: 'earlier' });
    await upload('first after the upgrade');
    await pass(180);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['first after the upgrade']);
  });

  it('an upload that began before the one that set the position, and commits after it, is sent', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let blocked!: () => void;
    const isBlocked = new Promise<void>((resolve) => { blocked = resolve; });
    // The same event in a transaction that is undone: the upload waits for it.
    const blocker = getTestDb().transaction(async (tx) => {
      await tx.insert(deviceEventLogs).values({
        orgId: f.orgId, deviceId: f.deviceId, timestamp: new Date(), level: 'error', category: 'system', source: 'test', eventId: 'slow', message: 'slow',
      });
      blocked();
      await released;
      tx.rollback();
    }).catch(() => undefined);
    await isBlocked;
    const slow = upload('slow');
    await vi.waitFor(async () => {
      const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%device_event_logs%'`);
      expect(row!.n).toBeGreaterThan(0);
    });
    await upload('fast');
    await pass(-100); // the fast one came a hundred seconds later
    release();
    await Promise.all([slow, blocker]);
    await pass(400);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['fast', 'slow']);
  });
});

describe('events that commit late', () => {
  it('during the request: the position does not pass them', async () => {
    await start(10);
    await store(['in time'], 5);
    sink.during = () => store(['late'], 6);
    await forwardOrganization(f.orgId);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['in time', 'late']);
    expect(sink.documents.size).toBe(2);
  });

  it('with the upload at its last step: the worker waits for its commit', async () => {
    await start(10);
    await store(['in time'], 5);
    let commit!: () => void;
    const mayCommit = new Promise<void>((resolve) => { commit = resolve; });
    let uploading: Promise<void> | undefined;
    sink.during = () => new Promise<void>((atLastStep) => {
      uploading = withSystemDbAccessContext(async () => {
        await db.insert(deviceEventLogs).values({
          orgId: f.orgId, deviceId: f.deviceId, timestamp: new Date(), level: 'error', category: 'system', source: 'test', message: 'late',
          toForward: true, createdAt: sql`(now() - interval '6 minutes')::timestamp`,
        });
        await includeInForwarding(f.orgId);
        atLastStep();
        await mayCommit;
      });
    });
    const turn = forwardOrganization(f.orgId);
    await vi.waitFor(async () => {
      const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%log_forwarding_cursors%'`);
      expect(row!.n).toBe(1);
    });
    commit();
    await Promise.all([turn, uploading]);
    await forwardOrganization(f.orgId);
    expect(delivered()).toEqual(['in time', 'late']);
  });

  it('a position that is past an upload is moved back by it, also while a worker has the turn', async () => {
    await start(0);
    await getTestDb().execute(sql`UPDATE log_forwarding_cursors SET position_at = position_at + interval '2 minutes'`);
    const before = await cursor();
    await withSystemDbAccessContext(() => includeInForwarding(f.orgId));
    const after = await cursor();
    expect(after!.positionAt.getTime()).toBeLessThan(before!.positionAt.getTime() - 60_000);
    // Not past it: nothing is written.
    await withSystemDbAccessContext(() => includeInForwarding(f.orgId));
    expect((await cursor())!.positionAt).toEqual(after!.positionAt);
  });

  it('a renamed device: the repeat still replaces the first copy', async () => {
    await start(10);
    await store(['once']);
    sink.during = async () => {
      await getTestDb().update(devices).set({ hostname: 'renamed' }).where(eq(devices.id, f.deviceId));
      await getTestDb().update(logForwardingCursors).set({ claimToken: randomUUID() }); // the answer is not noted
    };
    await forwardOrganization(f.orgId);
    await getTestDb().update(logForwardingCursors).set({ claimToken: null, claimedUntil: null });
    await forwardOrganization(f.orgId);
    expect(sink.requests).toEqual([1, 1]);
    expect(sink.documents.size).toBe(1);
  });
});
