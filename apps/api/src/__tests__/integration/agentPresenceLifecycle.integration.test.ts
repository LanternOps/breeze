/**
 * The agent WebSocket presence lifecycle on real PostgreSQL (as `breeze_app`)
 * and real Redis (#13656 W2a): the statements and scripts that unit tests mock.
 *
 * An earlier version of the online write bound a raw Date in a SQL template.
 * It threw on every call, the caller's catch logged it, and CI stayed green:
 * unit tests read the statement's shape, and no integration test opened a
 * socket for a device that was not online already. So every write here starts
 * from a row it must change, and the row is read back.
 *
 * Two API processes run in this one: instance A is the module graph this file
 * imports statically; a fresh module graph (vi.resetModules) is instance B,
 * with its own socket map, INSTANCE_ID, Postgres pool and Redis client.
 */
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureException: vi.fn(),
}));

import * as agentWsA from '../../routes/agentWs';
import * as presenceA from '../../services/agentPresence';
import * as redisA from '../../services/redis';
import { createAgentCommandRelayWorker } from '../../jobs/agentCommandRelayWorker';
import * as offlineA from '../../jobs/offlineDetector';
import { dispatchCommandToAgent, dispatchDisposition, getAgentCommandRelayQueue, pollRelayAck, shutdownAgentCommandRelayQueue } from '../../services/agentCommandRelay';
import { RELAY_EVICT_JOB_NAME, type RelayEvictJobData } from '../../services/agentCommandRelayEvict';
import { acquireRelayShard } from '../../services/agentCommandRelayShard';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { devices, offlineTransitionEffects } from '../../db/schema';
import { simReleaseLease, simWriteLease, type SimLease, type SimRedis } from '../helpers/agentPresenceExplorer';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Instance {
  id: string;
  agentWs: typeof import('../../routes/agentWs');
  presence: typeof import('../../services/agentPresence');
  redis: typeof import('../../services/redis');
  closeDb?: () => Promise<void>;
}
const A: Instance = { id: INSTANCE_ID, agentWs: agentWsA, presence: presenceA, redis: redisA };
let B: Instance;

/** A second API process. Imports run one at a time (#11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const db = await import('../../db');
  const agentWs = await import('../../routes/agentWs');
  return { id: identity.INSTANCE_ID, agentWs, presence, redis, closeDb: db.closeDb };
}

const HASH = createHash('sha256').update('presence-lifecycle').digest('hex');
const OTHER_HASH = createHash('sha256').update('another credential').digest('hex');

type Device = Awaited<ReturnType<typeof deviceFixture>>;
async function deviceFixture(overrides: Partial<typeof devices.$inferInsert> = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const agentId = `presence-${randomUUID()}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId, agentTokenHash: HASH, hostname: agentId,
    osType: 'windows', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0-test',
    status: 'offline', lastSeenAt: new Date(Date.now() - 60_000), enrolledAt: new Date(),
    ...overrides,
  }).returning();
  return { deviceId: device!.id, agentId, orgId: org.id, siteId: site.id, partnerId: partner.id };
}

const row = (device: Device) =>
  getTestDb().select().from(devices).where(eq(devices.id, device.deviceId)).then((rows) => rows[0]!);
const setRow = (device: Device, values: Partial<typeof devices.$inferInsert>) =>
  getTestDb().update(devices).set(values).where(eq(devices.id, device.deviceId));
const leaseKey = (device: Device) => `agent-presence:${device.agentId}`;
async function lease(device: Device): Promise<{ instanceId: string; connectionToken: string; epoch: number; since: number } | null> {
  const raw = await redisA.getRedis()!.get(leaseKey(device));
  return raw ? JSON.parse(raw) : null;
}

const openSockets: Array<() => Promise<void>> = [];

/** A socket accepted now on `instance`, as the upgrade route does it. */
async function accept(instance: Instance, device: Device, opts: { epochFails?: boolean } = {}) {
  const socket = instance.presence.acceptAgentSocket();
  if (!opts.epochFails) await instance.presence.fixAgentPresenceEpoch(socket);
  const sent: Array<Record<string, unknown>> = [];
  const closes: Array<[number, string]> = [];
  // `readyState` as the ws library reports it: 1 OPEN, 2 CLOSING, 3 CLOSED.
  const raw = {
    readyState: 1,
    send: (frame: string) => { if (raw.readyState === 1) sent.push(JSON.parse(frame) as Record<string, unknown>); },
    // ws moves to CLOSING on close() and discards later writes without an error.
    close: (code: number, reason: string) => { closes.push([code, reason]); raw.readyState = 2; },
  };
  const ws = raw as never;
  const handlers = instance.agentWs.createAgentWsHandlers(device.agentId, {
    agentId: device.agentId, siteId: device.siteId, installIncarnation: 1, deviceId: device.deviceId,
    orgId: device.orgId, partnerId: device.partnerId, credentialTokenHash: HASH,
  }, undefined, socket);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await handlers.onClose({}, ws);
  };
  openSockets.push(close);
  return {
    socket, sent, closes, close,
    setReadyState: (state: 1 | 2 | 3) => { raw.readyState = state; },
    open: () => handlers.onOpen({}, ws),
    error: () => handlers.onError({}, ws),
    pong: async () => {
      await handlers.onMessage({ data: JSON.stringify({ type: 'pong', timestamp: Date.now() }) } as MessageEvent, ws);
    },
  };
}
async function connect(instance: Instance, device: Device, opts: { epochFails?: boolean } = {}) {
  const s = await accept(instance, device, opts);
  await s.open();
  return s;
}

/** Run `act` just before (`send`) or just after (`answer`) the matching EVAL of `instance`, then let it go on. */
function atEval(instance: Instance, match: (script: string, nth: number) => boolean, when: 'send' | 'answer', act: () => Promise<void>) {
  const client = instance.redis.getRedis()!;
  const original = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let nth = 0;
  let done = false;
  return vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
    const release = String(args[0]).includes("redis.call('DEL'");
    if (release) nth += 1;
    if (done || !match(String(args[0]), nth)) return original(...args);
    done = true;
    if (when === 'send') {
      await act();
      return original(...args);
    }
    const answer = await original(...args);
    await act();
    return answer;
  }) as never);
}
/** The release a close sends after its status read (its second). */
const confirmingRelease = (script: string, nth: number) => script.includes("redis.call('DEL'") && nth === 2;

beforeAll(async () => {
  B = await loadInstance();
  expect(B.id).not.toBe(A.id);
  expect(B.agentWs).not.toBe(A.agentWs);
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await clearStatementFaults();
  // An open socket keeps a ping timer that could report into a later case.
  while (openSockets.length > 0) await openSockets.pop()!();
});

afterAll(async () => {
  await B?.closeDb?.();
  await B?.redis.closeRedis();
  await shutdownAgentCommandRelayQueue();
  await offlineA.shutdownOfflineDetector();
  await redisA.closeRedis();
});

describe('device status statements on real PostgreSQL', () => {
  runDb('finding 1: an offline device whose agent connects is online, and lastSeenAt moved', async () => {
    const device = await deviceFixture({ status: 'offline' });
    const before = (await row(device)).lastSeenAt!;
    await connect(A, device);
    const after = await row(device);
    expect(after.status).toBe('online');
    expect(after.lastSeenAt!.getTime()).toBeGreaterThan(before.getTime());
  });

  // An agent can announce `update_status` before its open's online write runs
  // (that write waits for the lease answer): the open must not undo it.
  // Only a recent one (#14284): while heartbeats fail, nothing else ends it.
  runDb('the open keeps a recent updating; every other status an open can change ends online', async () => {
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    for (const [status, expected, updateAttemptLastAt] of [
      ['updating', 'updating', minutesAgo(0)], ['updating', 'updating', minutesAgo(14)], ['updating', 'online', minutesAgo(16)],
      ['updating', 'online', null],
      ['offline', 'online', minutesAgo(0)], ['online', 'online', null], ['maintenance', 'online', null], ['pending', 'online', null],
    ] as const) {
      const device = await deviceFixture({ status, updateAttemptLastAt });
      const before = (await row(device)).lastSeenAt!;
      await connect(A, device);
      const after = await row(device);
      expect(after.status, `from ${status}`).toBe(expected);
      expect(after.lastSeenAt!.getTime(), `from ${status}`).toBeGreaterThan(before.getTime());
    }
  });

  runDb('the open never touches a decommissioned device', async () => {
    const device = await deviceFixture({ status: 'decommissioned' });
    const before = (await row(device)).lastSeenAt!;
    await connect(A, device);
    const after = await row(device);
    expect(after.status).toBe('decommissioned');
    expect(after.lastSeenAt!.getTime()).toBe(before.getTime());
  });

  runDb('a device with no lastSeenAt yet goes online', async () => {
    const device = await deviceFixture({ status: 'offline', lastSeenAt: null });
    await connect(A, device);
    const after = await row(device);
    expect(after.status).toBe('online');
    expect(after.lastSeenAt).not.toBeNull();
  });

  runDb('finding 1: a repair turns offline into online, keeps updating, and never touches a decommissioned device', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    for (const [status, expected] of [['offline', 'online'], ['updating', 'updating'], ['decommissioned', 'decommissioned']] as const) {
      const seen = new Date(Date.now() - 30_000);
      await setRow(device, { status, lastSeenAt: seen });
      await redisA.getRedis()!.del(leaseKey(device)); // the lease lapsed: the next pong creates another
      await s.pong();
      if (status === 'decommissioned') await new Promise((resolve) => setTimeout(resolve, 100));
      else await vi.waitFor(async () => expect((await row(device)).lastSeenAt!.getTime()).toBeGreaterThan(seen.getTime()));
      expect((await row(device)).status, `from ${status}`).toBe(expected);
    }
    await setRow(device, { status: 'online' });
  });

  runDb('finding 7: a repair the database refuses is retried by the next pong', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    await setRow(device, { status: 'offline' });
    await redisA.getRedis()!.del(leaseKey(device));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await failWritesOn('devices', { ops: 'UPDATE', when: "NEW.status = 'online'" });
    await s.pong();
    await vi.waitFor(() => expect(errors.mock.calls.some((c) => String(c[0]).includes('(repair)'))).toBe(true));
    expect((await row(device)).status).toBe('offline');
    await clearStatementFaults();

    await s.pong(); // answers `refreshed`: the lease itself is fine
    await vi.waitFor(async () => expect((await row(device)).status).toBe('online'));
  });

  runDb('the last socket\'s close writes offline, with the durable effects of the transition, and gives the lease up', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    expect(await lease(device)).toMatchObject({ instanceId: A.id, connectionToken: s.socket.connectionToken, epoch: s.socket.epoch });
    await s.close();
    expect((await row(device)).status).toBe('offline');
    expect(await lease(device)).toBeNull();
    const effects = await getTestDb().select().from(offlineTransitionEffects).where(eq(offlineTransitionEffects.deviceId, device.deviceId));
    expect(effects.length).toBeGreaterThan(0);
  });

  // Main wrote offline on close whatever Redis said; only a definite "a newer
  // socket holds the agent" answer skips the write now.
  runDb('Redis failing at close: a genuine disconnect still writes offline, with the durable effects', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evals = vi.spyOn(redisA.getRedis()!, 'eval').mockRejectedValue(new Error('Connection is closed.'));
    await s.close();
    expect(evals).toHaveBeenCalled();
    expect((await row(device)).status).toBe('offline');
    const effects = await getTestDb().select().from(offlineTransitionEffects).where(eq(offlineTransitionEffects.deviceId, device.deviceId));
    expect(effects.length).toBeGreaterThan(0);
  });

  // #14284: the wait for Redis must be over before the agent can be back.
  runDb('Redis not answering at close: the offline write does not wait for the command timeout, and a reconnect after it is online again', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    vi.spyOn(redisA.getRedis()!, 'eval').mockImplementation((() => new Promise(() => {})) as never);
    const started = Date.now();
    await s.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await row(device)).status).toBe('offline');
    const effects = await getTestDb().select().from(offlineTransitionEffects).where(eq(offlineTransitionEffects.deviceId, device.deviceId));
    expect(effects.length).toBeGreaterThan(0);

    await connect(A, device);
    expect((await row(device)).status).toBe('online');
  });

  runDb('a close after the lease expired still writes offline (a half-open drop with one process)', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    await redisA.getRedis()!.del(leaseKey(device));
    await s.close();
    expect((await row(device)).status).toBe('offline');
  });

  runDb('finding 4: a close that cannot read the row writes nothing', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The read runs in the agent's org context; without the table privilege it fails.
    await getTestDb().execute('REVOKE SELECT ON devices FROM breeze_app');
    try {
      await s.close();
    } finally {
      await getTestDb().execute('GRANT SELECT ON devices TO breeze_app');
    }
    expect((await row(device)).status).toBe('online');
    expect(await lease(device)).toBeNull();
  });
});

describe('two API processes', () => {
  runDb('a reconnect on B while A is half-open: B owns the lease at once, A closes itself at its next pong, the device stays online', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    const newer = await connect(B, device);
    expect(await lease(device)).toMatchObject({ instanceId: B.id, connectionToken: newer.socket.connectionToken });
    await older.pong();
    await vi.waitFor(() => expect(older.closes).toEqual([[4042, 'superseded']]));
    await older.close();
    expect((await row(device)).status).toBe('online');
    expect(await lease(device)).toMatchObject({ connectionToken: newer.socket.connectionToken });
    await newer.close();
    expect((await row(device)).status).toBe('offline');
  });

  runDb('B connects after A\'s close read the row, before A asks for its lease again: no offline', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    atEval(A, confirmingRelease, 'send', async () => { await connect(B, device); });
    await older.close();
    expect((await row(device)).status).toBe('online');
    expect((await lease(device))?.instanceId).toBe(B.id);
  });

  runDb('B connects after A\'s lease was given up, before A writes offline: the row version no longer matches', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    atEval(A, confirmingRelease, 'answer', async () => { await connect(B, device); });
    await older.close();
    expect((await row(device)).status).toBe('online');
  });

  runDb('B\'s online write is in flight when A writes offline: A\'s statement waits for the row, then misses', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    // B's write, uncommitted, with the very values the row already has.
    let commit!: () => void;
    const held = new Promise<void>((resolve) => { commit = resolve; });
    let written!: () => void;
    const pending = new Promise<void>((resolve) => { written = resolve; });
    let newerWrite!: Promise<void>;
    atEval(A, confirmingRelease, 'answer', async () => {
      const { lastSeenAt, updatedAt } = await row(device);
      newerWrite = getTestDb().transaction(async (tx) => {
        await tx.update(devices).set({ status: 'online', lastSeenAt, updatedAt }).where(eq(devices.id, device.deviceId));
        written();
        await held;
      });
      await pending;
    });
    let settled = false;
    const closing = older.close().then(() => { settled = true; });
    await vi.waitFor(() => expect(newerWrite).toBeDefined());
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false); // waiting for the row
    commit();
    await Promise.all([newerWrite, closing]);
    expect((await row(device)).status).toBe('online');
    expect(await getTestDb().select().from(offlineTransitionEffects).where(eq(offlineTransitionEffects.deviceId, device.deviceId))).toEqual([]);
  });

  runDb('B\'s lease write is slow: its online write waits, so A\'s close never sees it without B\'s lease', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    let act!: () => void;
    const gate = new Promise<void>((resolve) => { act = resolve; });
    const newer = await accept(B, device);
    atEval(B, (script) => script.includes('PEXPIRE'), 'send', () => gate);
    const opening = newer.open();
    const before = (await row(device)).lastSeenAt!.getTime();
    setTimeout(act, 100);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await row(device)).lastSeenAt!.getTime()).toBe(before);
    await Promise.all([opening, older.close()]);
    await vi.waitFor(async () => expect((await row(device)).status).toBe('online'));
    expect((await lease(device))?.instanceId).toBe(B.id);
  });

  runDb('a socket that fails before it is installed on B takes nothing from the live socket on A', async () => {
    const device = await deviceFixture();
    const live = await connect(A, device);
    const failed = await accept(B, device);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    failed.error();
    await failed.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    spy.mockRestore();
    expect((await row(device)).status).toBe('online');
    expect((await lease(device))?.connectionToken).toBe(live.socket.connectionToken);
  });

  runDb('the newer socket closes first: offline at once; the older one, if it is alive, is online again at its next pong', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    const newer = await connect(B, device);
    await newer.close();
    expect((await row(device)).status).toBe('offline');
    await older.pong();
    await vi.waitFor(async () => expect((await row(device)).status).toBe('online'));
    expect(older.closes).toEqual([]);
  });

  runDb('keys lost (a Redis flush) while A closes: B is marked offline, and its next pong repairs it, also when that pong\'s answer is lost', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    const newer = await connect(B, device);
    // The pong schedules renewal without awaiting it. Delete on B's connection
    // so the simulated key loss follows that renewal before A closes.
    await newer.pong();
    const client = B.redis.getRedis()!;
    expect(await client.del(leaseKey(device), presenceA.AGENT_PRESENCE_EPOCH_KEY)).toBe(2);
    await older.close();
    expect((await row(device)).status).toBe('offline'); // the fault: nothing in Redis names B

    // The write lands, its answer does not: the socket only sees an error.
    const original = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(client, 'eval').mockImplementationOnce((async (...args: unknown[]) => {
      await original(...args);
      throw new Error('Command timed out');
    }) as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await newer.pong();
    await vi.waitFor(async () => expect((await lease(device))?.instanceId).toBe(B.id));
    expect((await row(device)).status).toBe('offline');
    await newer.pong(); // `refreshed`, but a lease it has not seen before
    await vi.waitFor(async () => expect((await row(device)).status).toBe('online'));
  });

  describe('finding 5: acceptance order does not depend on any process\'s clock', () => {
    for (const [name, skewMs] of [['an hour ahead', 3_600_000], ['an hour behind', -3_600_000]] as const) {
      runDb(`the older socket's process is ${name}`, async () => {
        const device = await deviceFixture();
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + skewMs });
        const older = await connect(A, device);
        vi.useRealTimers();
        const newer = await connect(B, device);
        expect(newer.socket.epoch!).toBeGreaterThan(older.socket.epoch!);
        expect((await lease(device))?.instanceId).toBe(B.id);
        await older.pong();
        await vi.waitFor(() => expect(older.closes).toEqual([[4042, 'superseded']]));
        await older.close();
        expect((await row(device)).status).toBe('online');
      });
    }

    for (const failing of ['older', 'newer', 'both'] as const) {
      runDb(`the epoch call fails at accept (${failing} socket): the newer one still owns the lease`, async () => {
        const device = await deviceFixture();
        const older = await connect(A, device, { epochFails: failing !== 'newer' });
        await new Promise((resolve) => setTimeout(resolve, 5));
        const newer = await connect(B, device, { epochFails: failing !== 'older' });
        await vi.waitFor(async () => expect((await lease(device))?.connectionToken).toBe(newer.socket.connectionToken));
        await older.pong();
        await vi.waitFor(() => expect(older.closes).toEqual([[4042, 'superseded']]));
        expect(newer.closes).toEqual([]);
      });
    }
  });
});

describe('finding 2: the socket the lease names is the one that gets the frame, mid-open', () => {
  /** B's online write waits on a row lock another transaction holds. */
  async function midOpen() {
    const device = await deviceFixture();
    const older = await connect(A, device);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const blocker = getTestDb().transaction(async (tx) => {
      await tx.select({ id: devices.id }).from(devices).where(eq(devices.id, device.deviceId)).for('update');
      locked();
      await held;
    });
    await lockTaken;
    const newer = await accept(A, device);
    const opening = newer.open();
    await vi.waitFor(async () => expect((await lease(device))?.connectionToken).toBe(newer.socket.connectionToken));
    expect(newer.sent).toEqual([]); // no welcome frame yet: the online write hangs
    return { device, older, newer, finish: async () => { release(); await blocker; await opening; } };
  }

  const workers: Array<{ close(): Promise<void> }> = [];
  async function startRelayConsumer() {
    expect(await acquireRelayShard(A.id, `lifecycle-${randomUUID()}`)).toBe('acquired');
    workers.push(createAgentCommandRelayWorker());
  }
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.close()));
  });

  runDb('relay send (a real relay job)', async () => {
    const m = await midOpen();
    try {
      await startRelayConsumer();
      const command = { id: randomUUID(), type: 'network_ping', payload: {} };
      expect(await dispatchCommandToAgent(m.device.agentId, command as never, { forceRelay: true })).toEqual({ status: 'sent', via: 'relay' });
      expect(m.newer.sent).toEqual([expect.objectContaining({ id: command.id })]);
      expect(m.older.sent.some((f) => f.id === command.id)).toBe(false);
    } finally {
      await m.finish();
    }
  });

  runDb('tenant sever (a real relay-evict job)', async () => {
    const m = await midOpen();
    try {
      await startRelayConsumer();
      const { connectionToken } = (await lease(m.device))!;
      const relayId = randomUUID();
      await getAgentCommandRelayQueue(A.id).add(RELAY_EVICT_JOB_NAME, {
        relayId, targetInstanceId: A.id, expiresAt: Date.now() + 5_000, awaitAck: true,
        entries: [{ agentId: m.device.agentId, connectionToken, code: 4041, reason: 'quick support session ended' }],
      } as RelayEvictJobData, { jobId: `relay-${relayId}` });
      expect(await pollRelayAck(relayId, 5_000)).toEqual({ kind: 'evict', outcomes: { [m.device.agentId]: { status: 'closed', via: 'relay' } } });
      expect(m.newer.closes).toEqual([[4041, 'quick support session ended']]);
    } finally {
      await m.finish();
    }
  });

  runDb('credential rotation', async () => {
    const m = await midOpen();
    try {
      expect(A.agentWs.disconnectAgentCredentialGeneration(m.device.agentId, [OTHER_HASH], 'x')).toBe('not-connected');
      expect(A.agentWs.disconnectAgentCredentialGeneration(m.device.agentId, [HASH], 'Agent credentials revoked')).toBe('closed');
      expect(m.newer.closes).toEqual([[4001, 'Agent credentials revoked']]);
    } finally {
      await m.finish();
    }
  });
});

describe('a command is never reported sent on a socket that is not open', () => {
  const workers: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.close()));
  });
  const command = () => ({ id: randomUUID(), type: 'network_ping', payload: {} }) as never as Parameters<typeof dispatchCommandToAgent>[1];
  const frames = (s: { sent: Array<Record<string, unknown>> }, id: string) => s.sent.filter((f) => f.id === id);

  // Process A's own socket-local send: in this file dispatchCommandToAgent's
  // dynamic import of routes/agentWs resolves to instance B's module graph.
  // (agentWs.test.ts covers dispatchCommandToAgent answering `offline` for it.)
  runDb('local send to a closing socket: not sent, as for a disconnected agent, and nothing is written', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    const control = command();
    expect(A.agentWs.sendCommandToAgent(device.agentId, control)).toBe(true);
    expect(frames(s, control.id)).toHaveLength(1);
    s.setReadyState(2);
    const cmd = command();
    expect(A.agentWs.sendCommandToAgent(device.agentId, cmd)).toBe(false);
    expect(frames(s, cmd.id)).toEqual([]);
  });

  runDb('the 4042 superseded close: the older socket stays mapped until its onClose, and is not sent to', async () => {
    const device = await deviceFixture();
    const older = await connect(A, device);
    await connect(B, device);
    await older.pong();
    await vi.waitFor(() => expect(older.closes).toEqual([[4042, 'superseded']]));
    expect(A.agentWs.isAgentConnected(device.agentId)).toBe(true);
    const cmd = command();
    expect(A.agentWs.sendCommandToAgent(device.agentId, cmd)).toBe(false);
    expect(frames(older, cmd.id)).toEqual([]);
  });

  runDb('relay send to a closing socket: acks offline, nothing is written, and the send claim is given back', async () => {
    const device = await deviceFixture();
    const s = await connect(A, device);
    expect(await acquireRelayShard(A.id, `lifecycle-${randomUUID()}`)).toBe('acquired');
    workers.push(createAgentCommandRelayWorker());
    s.setReadyState(2);
    const cmd = command();
    const outcome = await dispatchCommandToAgent(device.agentId, cmd, { forceRelay: true });
    expect(outcome).toEqual({ status: 'offline' });
    expect(dispatchDisposition(outcome)).toBe('not_delivered');
    expect(frames(s, cmd.id)).toEqual([]);
    // The claim was released: the same command, retried once the socket is
    // open, is sent (a held claim answers `indeterminate`).
    s.setReadyState(1);
    expect(await dispatchCommandToAgent(device.agentId, cmd, { forceRelay: true })).toEqual({ status: 'sent', via: 'relay' });
    expect(frames(s, cmd.id)).toHaveLength(1);
  });
});

describe('finding 3: a stuck close never holds up the agent\'s next connection', () => {
  runDb('its offline effects cannot be enqueued', async () => {
    const device = await deviceFixture();
    const first = await connect(A, device);
    vi.spyOn(offlineA.getOfflineQueue(), 'addBulk').mockImplementation(() => new Promise(() => {}));
    await first.close(); // returns: the enqueue is not waited for
    expect((await row(device)).status).toBe('offline');
    const second = await connect(A, device);
    expect(second.sent).toEqual([expect.objectContaining({ type: 'connected' })]);
    expect((await row(device)).status).toBe('online');
  });

  runDb('its Redis call does not answer: the next socket is installed, leased and welcomed meanwhile', async () => {
    const device = await deviceFixture();
    const first = await connect(A, device);
    let finish!: () => void;
    const hung = new Promise<void>((resolve) => { finish = resolve; });
    atEval(A, confirmingRelease, 'send', () => hung);
    const closing = first.close();
    const second = await connect(A, device);
    expect(second.sent).toEqual([expect.objectContaining({ type: 'connected' })]);
    expect((await lease(device))?.connectionToken).toBe(second.socket.connectionToken);
    finish();
    await closing;
    expect((await row(device)).status).toBe('online');
  });
});

describe('cost on the hot path', () => {
  runDb('a healthy pong is one Redis EVAL on the presence keys; connect and close add none beyond the stated ones', async () => {
    const device = await deviceFixture();
    const client = redisA.getRedis()!;
    const commands: string[] = [];
    const send = client.sendCommand.bind(client);
    vi.spyOn(client, 'sendCommand').mockImplementation(((command: { name: string; args: unknown[] }, ...rest: unknown[]) => {
      if (command.args.some((a) => String(a) === leaseKey(device) || String(a) === presenceA.AGENT_PRESENCE_EPOCH_KEY)) commands.push(command.name);
      return (send as (...a: unknown[]) => unknown)(command, ...rest);
    }) as never);
    const s = await accept(A, device);
    expect(commands).toEqual(['eval']); // the epoch
    await s.open();
    expect(commands).toEqual(['eval', 'eval']); // the lease
    await s.pong();
    await s.pong();
    expect(commands).toHaveLength(4);
    await s.close();
    expect(commands).toHaveLength(6); // released at once, and asked again after the status read
  });
});

describe('the scripts behave as the interleaving explorer assumes', () => {
  // Token order matters only on equal epochs.
  const ME = 'tok-m';
  const scenario = (nowUs: number): Array<{ name: string; lease: SimLease | null | 'malformed' }> => [
    { name: 'no lease', lease: null },
    { name: 'a malformed lease', lease: 'malformed' },
    { name: 'own lease', lease: { token: ME, epoch: nowUs - 5e6, since: nowUs - 4e6 } },
    { name: 'own token without epoch', lease: { token: ME, epoch: null, since: null } },
    { name: 'an older socket', lease: { token: 'tok-a', epoch: nowUs - 3600e6, since: 1 } },
    { name: 'a newer socket', lease: { token: 'tok-a', epoch: nowUs + 3600e6, since: 1 } },
    { name: 'the same epoch, smaller token', lease: { token: 'tok-a', epoch: nowUs - 5e6, since: 1 } },
    { name: 'the same epoch, larger token', lease: { token: 'tok-z', epoch: nowUs - 5e6, since: 1 } },
    { name: 'a process of an older release', lease: { token: 'tok-a', epoch: null, since: null } },
  ];

  const toJson = (l: SimLease) => JSON.stringify({
    instanceId: 'i', connectionToken: l.token, ...(l.epoch === null ? {} : { epoch: l.epoch }), ...(l.since === null ? {} : { since: l.since }),
  });

  it('write and release agree with their simulation in every state', async () => {
    const redis = redisA.getRedis()!;
    const readCounter = async () => Number(await redis.get(presenceA.AGENT_PRESENCE_EPOCH_KEY)) || 0;
    let cases = 0;
    for (const op of ['write', 'release'] as const) {
      for (const epochKnown of [true, false]) {
        for (const counter of [0, 'past', 'future'] as const) {
          const nowUs = Date.now() * 1000;
          for (const { name, lease: held } of scenario(nowUs)) {
            const agent = `script-${randomUUID()}`;
            const key = `agent-presence:${agent}`;
            const start = counter === 0 ? 0 : nowUs + (counter === 'past' ? -7200e6 : 7200e6);
            if (start) await redis.set(presenceA.AGENT_PRESENCE_EPOCH_KEY, String(start));
            else await redis.del(presenceA.AGENT_PRESENCE_EPOCH_KEY);
            if (held === 'malformed') await redis.set(key, '{nope');
            else if (held) await redis.set(key, toJson(held));
            const sim: SimRedis = { lease: held === 'malformed' ? null : held, counter: start };
            const epoch = epochKnown ? nowUs - 5e6 : null;
            const identity = { connectionToken: ME, acceptedAt: performance.now() - 5_000, epoch };
            const label = `${op}, epoch ${epochKnown ? 'known' : 'unknown'}, counter ${counter}, ${name}`;
            if (op === 'release') {
              const expected = simReleaseLease(sim, ME, epoch);
              expect(await presenceA.releaseAgentPresence(agent, identity), label).toBe(expected === 1 ? 'released' : 'superseded');
            } else {
              const answer = await presenceA.writeAgentPresenceFenced(agent, 'i', identity);
              // The derived epoch is Redis TIME minus the socket's age.
              if (!epochKnown && identity.epoch !== null && !(held && held !== 'malformed' && held.token === ME && held.epoch)) {
                expect(Math.abs(identity.epoch - (Date.now() * 1000 - 5e6)), label).toBeLessThan(2e6);
              }
              const derived = identity.epoch!;
              const expected = simWriteLease(sim, ME, epoch, derived, 'since' in answer ? answer.since : 0);
              expect(answer.result, label).toBe(['superseded', 'refreshed', 'created'][expected.code]);
              expect(identity.epoch, label).toBe(expected.epoch);
              if ('since' in answer) expect(answer.since, label).toBe(expected.since);
            }
            const raw = await redis.get(key);
            if (sim.lease) expect(JSON.parse(raw!), label).toEqual(JSON.parse(toJson(sim.lease)));
            else expect(raw, label).toBeNull();
            expect(await readCounter(), label).toBe(sim.counter);
            if (op === 'write' && sim.lease?.token === ME) expect(await redis.pttl(key), label).toBeGreaterThan(80_000);
            cases += 1;
          }
        }
      }
    }
    expect(cases).toBe(108);
  });

  it('the epoch call: strictly increasing, at least Redis TIME, and past a counter that is ahead of the clock', async () => {
    const redis = redisA.getRedis()!;
    const take = async () => {
      const s = presenceA.acceptAgentSocket();
      await presenceA.fixAgentPresenceEpoch(s);
      return s.epoch!;
    };
    const [seconds, micros] = await redis.time();
    const now = Number(seconds) * 1e6 + Number(micros);
    const many = await Promise.all(Array.from({ length: 50 }, take));
    expect(many[0]).toBeGreaterThanOrEqual(now);
    for (let i = 1; i < many.length; i += 1) expect(many[i]).toBeGreaterThan(many[i - 1]!);
    const ahead = now + 3600e6; // the Redis clock stepped back an hour
    await redis.set(presenceA.AGENT_PRESENCE_EPOCH_KEY, String(ahead));
    expect(await take()).toBe(ahead + 1);
    expect(Number.isSafeInteger(ahead + 1)).toBe(true);
  });

  it('no permanent loser: a socket refused because the held epoch is far in the future wins with its next dial', async () => {
    const agent = `script-${randomUUID()}`;
    const redis = redisA.getRedis()!;
    const farAhead = (Date.now() + 86_400_000) * 1000;
    await redis.set(`agent-presence:${agent}`, toJson({ token: 'tok-stuck', epoch: farAhead, since: 1 }));
    for (const expected of ['superseded', 'created']) {
      const s = presenceA.acceptAgentSocket();
      await presenceA.fixAgentPresenceEpoch(s);
      expect((await presenceA.writeAgentPresenceFenced(agent, 'i', s)).result).toBe(expected);
    }
  });
});
