/**
 * Generation-bound viewer tickets on real Redis and real PostgreSQL (#13656
 * W3a1): which process may redeem a ticket, with the registry, the presence
 * lease, the agent sockets and the ticket store all real.
 *
 * Two API processes run in this one, as in agentPresenceLifecycle: instance B
 * is the module graph imported statically, instance A a fresh one with its own
 * socket map, INSTANCE_ID, Postgres pool and Redis client. A is loaded last and
 * redeems every V3 ticket that gets as far as the socket check: that check is a
 * dynamic import, which vitest resolves in the newest graph whoever asks. B
 * redeems only tickets that stop before it.
 */
// The atomic GET+DEL that makes a ticket one-time exists only in Redis.
process.env.WS_TICKETS_REQUIRE_REDIS = 'true';

import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as agentWsB from '../../routes/agentWs';
import * as authB from '../../services/remoteSessionAuth';
import * as presenceB from '../../services/agentPresence';
import * as registryB from '../../services/instanceRegistry';
import * as shardB from '../../services/agentCommandRelayShard';
import * as redisB from '../../services/redis';
import * as intakeB from '../../services/remoteWsAuthorization';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { devices } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Instance {
  id: string;
  slot: string;
  agentWs: typeof agentWsB;
  auth: typeof authB;
  presence: typeof presenceB;
  registry: typeof registryB;
  shard: typeof shardB;
  intake: typeof intakeB;
  redis: typeof redisB;
  closeDb?: () => Promise<void>;
}
const B: Instance = {
  id: INSTANCE_ID, slot: 'api-2', agentWs: agentWsB, auth: authB, presence: presenceB,
  registry: registryB, shard: shardB, intake: intakeB, redis: redisB,
};
let A: Instance;

/** A second API process. Imports run one at a time (#11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const registry = await import('../../services/instanceRegistry');
  const shard = await import('../../services/agentCommandRelayShard');
  const db = await import('../../db');
  const agentWs = await import('../../routes/agentWs');
  const auth = await import('../../services/remoteSessionAuth');
  const intake = await import('../../services/remoteWsAuthorization');
  return { id: identity.INSTANCE_ID, slot: 'api-1', agentWs, auth, presence, registry, shard, intake, redis, closeDb: db.closeDb };
}

const HASH = createHash('sha256').update('remote-ticket-generation').digest('hex');
const CALLER = { ip: '203.0.113.7', userAgent: 'viewer/1.0' };
const ticketKey = (ticket: string) => `remote:ws_ticket:${ticket}`;
const SESSION_TYPES = ['terminal', 'desktop', 'tunnel', 'tunnel-http'] as const;

/** Run `act` with the environment of one process: the two differ only in their slot. */
async function as<T>(instance: Instance, act: () => Promise<T>): Promise<T> {
  const previous = process.env.BREEZE_INSTANCE_SLOT;
  process.env.BREEZE_INSTANCE_SLOT = instance.slot;
  try {
    return await act();
  } finally {
    if (previous === undefined) delete process.env.BREEZE_INSTANCE_SLOT;
    else process.env.BREEZE_INSTANCE_SLOT = previous;
  }
}

/** Register the process the way its relay consumer does at boot. */
const boot = (instance: Instance) => as(instance, async () => {
  expect(await instance.shard.acquireRelayShard(instance.id, instance.registry.encodeInstanceRecord(randomUUID()))).toBe('acquired');
});

type Device = Awaited<ReturnType<typeof deviceFixture>>;
async function deviceFixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const agentId = `ticket-${randomUUID()}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId, agentTokenHash: HASH, hostname: agentId,
    osType: 'windows', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0-test',
    status: 'offline', lastSeenAt: new Date(), enrolledAt: new Date(),
  }).returning();
  return { deviceId: device!.id, agentId, orgId: org.id, siteId: site.id, partnerId: partner.id };
}

const openSockets: Array<() => Promise<void>> = [];

/** A connected agent socket on `instance`, as the upgrade route makes it. */
async function connect(instance: Instance, device: Device) {
  const socket = instance.presence.acceptAgentSocket();
  await instance.presence.fixAgentPresenceEpoch(socket);
  const raw = { readyState: 1, send: () => {}, close: () => { raw.readyState = 2; } };
  const handlers = instance.agentWs.createAgentWsHandlers(device.agentId, {
    agentId: device.agentId, siteId: device.siteId, installIncarnation: 1, deviceId: device.deviceId,
    orgId: device.orgId, partnerId: device.partnerId, credentialTokenHash: HASH,
  }, undefined, socket);
  openSockets.push(async () => { await handlers.onClose({}, raw as never); });
  await handlers.onOpen({}, raw as never);
  return socket;
}

const mint = (
  instance: Instance, agentId: string, sessionType: typeof SESSION_TYPES[number] = 'terminal', sessionId: string = randomUUID(),
) => as(instance, () => instance.auth.createWsTicket({
  sessionId, sessionType, userId: 'user-1', mfaSatisfied: true, agentId, ...CALLER,
}));
const consume = (instance: Instance, ticket: string) => as(instance, () => instance.auth.consumeWsTicket(ticket, CALLER));
const stored = async (ticket: string) => JSON.parse((await getTestRedis().get(ticketKey(ticket)))!) as Record<string, unknown>;

/** Put a V3 record in the store as another process would have. */
async function storeV3(owner: { ownerInstanceId: string; ownerConnectionToken: string; ownerEpoch: unknown; slot: string | null }) {
  const ticket = `v3-${randomUUID()}`;
  await getTestRedis().setex(ticketKey(ticket), 60, JSON.stringify({
    version: 3, jti: randomUUID(), sessionId: 's', sessionType: 'terminal', userId: 'user-1', mfaSatisfied: true,
    expiresAt: Date.now() + 60_000, ...owner,
  }));
  return ticket;
}

beforeAll(async () => {
  A = await loadInstance();
  expect(B.id).not.toBe(A.id);
  expect(B.agentWs).not.toBe(A.agentWs);
}, 120_000);

beforeEach(async () => {
  delete process.env.BREEZE_REMOTE_TICKET_V3;
  await getTestRedis().del('api-instances', 'agent-relay-queues', `agent-relay-shard:${A.id}`, `agent-relay-shard:${B.id}`);
});

afterEach(async () => {
  while (openSockets.length > 0) await openSockets.pop()!();
});

afterAll(async () => {
  delete process.env.BREEZE_REMOTE_TICKET_V3;
  await A?.closeDb?.();
  await A?.redis.closeRedis();
  await B.redis.closeRedis();
});

describe('one process, switch off: every ticket path is what it was', () => {
  runDb.each(SESSION_TYPES)('a %s ticket is V2, names no owner, and is redeemed once', async (sessionType) => {
    await boot(A);
    const device = await deviceFixture();
    await connect(A, device);

    const issued = await mint(A, device.agentId, sessionType, 'session-1');
    expect(Object.keys(issued).sort()).toEqual(['expiresInSeconds', 'ticket']);
    const record = await stored(issued.ticket);
    expect(Object.keys(record).sort()).toEqual(
      ['expiresAt', 'ip', 'jti', 'mfaSatisfied', 'sessionId', 'sessionType', 'uaHash', 'userId', 'version'],
    );
    expect(record.version).toBe(2);

    expect(await consume(A, issued.ticket)).toEqual({
      ok: true, version: 2, ticketJti: record.jti, mfaSatisfied: true,
      sessionId: 'session-1', sessionType, userId: 'user-1', expiresAt: record.expiresAt,
    });
    expect(await consume(A, issued.ticket)).toEqual({ ok: false, reason: 'not_found' });
  });

  runDb('a legacy viewer compatibility ticket (V1) is redeemed', async () => {
    await boot(A);
    const { ticket } = await A.auth.createLegacyViewerCompatibilityWsTicket({
      mode: 'post_upgrade', sessionId: 'session-1', sessionType: 'desktop', userId: 'user-1', ...CALLER,
    });
    expect(await consume(A, ticket)).toMatchObject({ ok: true, version: 1, sessionId: 'session-1' });
  });

  runDb('a ticket is redeemed before this process has registered itself, and whether or not the agent has a socket', async () => {
    const { ticket } = await mint(A, 'agent-without-a-socket');
    expect(await consume(A, ticket)).toMatchObject({ ok: true, version: 2 });
  });
});

describe('unbound tickets and the live-instance registry', () => {
  runDb('a V2 ticket is accepted only while this process is the only live API instance in the registry', async () => {
    await boot(A);
    const device = await deviceFixture();
    await connect(A, device);
    const alone = await mint(A, device.agentId);
    expect(await consume(A, alone.ticket)).toMatchObject({ ok: true, version: 2 });

    const minted = await mint(A, device.agentId);
    await boot(B);
    // Even on the process that holds the agent's socket.
    expect(await consume(A, minted.ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
    expect(await consume(A, minted.ticket), 'burned by the refusal').toEqual({ ok: false, reason: 'not_found' });

    // B's key lapses (30 s after it dies): A is alone again.
    const again = await mint(A, device.agentId);
    await getTestRedis().del(`agent-relay-shard:${B.id}`);
    expect(await consume(A, again.ticket)).toMatchObject({ ok: true, version: 2 });
  });

  runDb('a process of the previous release, known only by its relay queue, also counts as live', async () => {
    await boot(A);
    const old = randomUUID();
    await getTestRedis().sadd('agent-relay-queues', `agent-command-relay-${old}`);
    await getTestRedis().set(`agent-relay-shard:${old}`, 'bare-token', 'PX', 30_000);
    const { ticket } = await mint(A, 'agent-1');
    expect(await consume(A, ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
    await getTestRedis().del(`agent-relay-shard:${old}`);
  });

  runDb('a V1 compatibility ticket names no owner either, so it is refused as a V2 one is', async () => {
    await boot(A);
    await boot(B);
    const { ticket } = await A.auth.createLegacyViewerCompatibilityWsTicket({
      mode: 'post_upgrade', sessionId: 'session-1', sessionType: 'desktop', userId: 'user-1', ...CALLER,
    });
    expect(await consume(A, ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
  });
});

describe('V3 tickets', () => {
  beforeEach(() => { process.env.BREEZE_REMOTE_TICKET_V3 = 'true'; });

  runDb.each(SESSION_TYPES)('a %s ticket minted on either process is redeemed by the owner', async (sessionType) => {
    await boot(A);
    await boot(B);
    const device = await deviceFixture();
    const socket = await connect(A, device);
    for (const minter of [A, B]) {
      const { ticket } = await mint(minter, device.agentId, sessionType);
      expect(await stored(ticket)).toMatchObject({
        version: 3, mfaSatisfied: true,
        ownerInstanceId: A.id, ownerConnectionToken: socket.connectionToken, ownerEpoch: socket.epoch, slot: 'api-1',
      });
      expect(await consume(A, ticket)).toMatchObject({
        ok: true, version: 3, sessionType, mfaSatisfied: true,
        owner: { instanceId: A.id, connectionToken: socket.connectionToken, epoch: socket.epoch, slot: 'api-1' },
      });
    }
  });

  runDb('a V3 ticket for another generation is refused', async () => {
    await boot(A);
    await boot(B);
    const device = await deviceFixture();

    // Minted for A's socket, used on B: refused, burned, and useless on A after that.
    await connect(A, device);
    const wrongProcess = await mint(B, device.agentId);
    expect(await consume(B, wrongProcess.ticket)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(await getTestRedis().exists(ticketKey(wrongProcess.ticket))).toBe(0);
    expect(await consume(A, wrongProcess.ticket), 'a refused ticket cannot be replayed on the owner').toEqual({ ok: false, reason: 'not_found' });

    // Minted for A's socket; the agent then reconnects to A: another generation on the same process.
    const before = await mint(B, device.agentId);
    const second = await connect(A, device);
    expect(await consume(A, before.ticket)).toEqual({ ok: false, reason: 'generation_mismatch' });
    expect(await getTestRedis().exists(ticketKey(before.ticket))).toBe(0);

    // Minted for that socket; the agent then moves to B, while A's socket is still half-open.
    const beforeMove = await mint(B, device.agentId);
    expect(await stored(beforeMove.ticket)).toMatchObject({ ownerConnectionToken: second.connectionToken });
    await connect(B, device);
    expect(await consume(B, beforeMove.ticket)).toEqual({ ok: false, reason: 'owner_mismatch' });

    // And back to A: the viewer re-mints and is bound to the new owner.
    const onB = await mint(B, device.agentId);
    await connect(A, device);
    expect(await consume(A, onB.ticket)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(await consume(A, (await mint(B, device.agentId)).ticket)).toMatchObject({ ok: true, version: 3 });
  });

  runDb.each([
    ['ip_mismatch', { ...CALLER, ip: '203.0.113.8' }],
    ['ua_mismatch', { ...CALLER, userAgent: 'other/1.0' }],
  ])('a V3 ticket keeps the caller binding: %s, on the right owner', async (reason, caller) => {
    await boot(A);
    const device = await deviceFixture();
    await connect(A, device);
    const { ticket } = await mint(A, device.agentId);
    expect(await as(A, () => A.auth.consumeWsTicket(ticket, caller))).toEqual({ ok: false, reason });
    expect(await consume(A, ticket)).toEqual({ ok: false, reason: 'not_found' });
  });

  runDb('the epoch is part of the generation: the right socket under another epoch is refused', async () => {
    await boot(A);
    const device = await deviceFixture();
    const socket = await connect(A, device);
    const named = { ownerInstanceId: A.id, ownerConnectionToken: socket.connectionToken, slot: null };
    expect(await consume(A, await storeV3({ ...named, ownerEpoch: socket.epoch! - 1 }))).toEqual({ ok: false, reason: 'generation_mismatch' });
    expect(await consume(A, await storeV3({ ...named, ownerEpoch: socket.epoch }))).toMatchObject({ ok: true, version: 3 });
    // The socket here has no epoch yet (its first lease write has not answered).
    const epoch = socket.epoch;
    socket.epoch = null;
    expect(await consume(A, await storeV3({ ...named, ownerEpoch: epoch }))).toEqual({ ok: false, reason: 'generation_mismatch' });
    expect(await consume(A, await storeV3({ ...named, ownerEpoch: null })), 'not a V3 record').toEqual({ ok: false, reason: 'not_found' });
  });

  runDb('a slot never authorizes on its own', async () => {
    await boot(A);
    const device = await deviceFixture();
    const socket = await connect(A, device);
    // The process that had slot api-1 before this one: same slot, another boot.
    const predecessor = { ownerInstanceId: randomUUID(), ownerEpoch: socket.epoch, slot: 'api-1' };
    expect(await consume(A, await storeV3({ ...predecessor, ownerConnectionToken: randomUUID() }))).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(await consume(A, await storeV3({ ...predecessor, ownerConnectionToken: socket.connectionToken }))).toEqual({ ok: false, reason: 'owner_mismatch' });
    // The right process and slot, no such socket.
    expect(await consume(A, await storeV3({ ownerInstanceId: A.id, ownerConnectionToken: randomUUID(), ownerEpoch: socket.epoch, slot: 'api-1' })))
      .toEqual({ ok: false, reason: 'generation_mismatch' });
    // And a slot is never needed: the right generation under another slot name is admitted.
    expect(await consume(A, await storeV3({ ownerInstanceId: A.id, ownerConnectionToken: socket.connectionToken, ownerEpoch: socket.epoch, slot: 'api-9' })))
      .toMatchObject({ ok: true, version: 3 });
  });

  runDb("the mint returns the owner's slot URL", async () => {
    await boot(A);
    await boot(B);
    const onA = await deviceFixture();
    const onB = await deviceFixture();
    await connect(A, onA);
    await connect(B, onB);
    expect(await mint(A, onA.agentId)).toMatchObject({ slotUrl: '/i/api-1' });
    expect(await mint(A, onB.agentId), "read from the owner's registry record").toMatchObject({ slotUrl: '/i/api-2' });
    expect(await mint(B, onA.agentId)).toMatchObject({ slotUrl: '/i/api-1' });

    // An owner with no slot: the ticket is still bound, the answer just carries no URL.
    await getTestRedis().set(`agent-relay-shard:${B.id}`, JSON.stringify({ v: 1, token: 't', instanceId: B.id, role: 'api', slot: null }), 'PX', 30_000);
    const issued = await mint(A, onB.agentId);
    expect(issued).not.toHaveProperty('slotUrl');
    expect(await stored(issued.ticket)).toMatchObject({ version: 3, ownerInstanceId: B.id, slot: null });
  });

  runDb('a lease without an epoch, or no lease, cannot bind: the ticket is V2 and follows the V2 rule', async () => {
    await boot(A);
    const device = await deviceFixture();
    await getTestRedis().set(`agent-presence:${device.agentId}`, JSON.stringify({ instanceId: A.id, connectionToken: randomUUID() }), 'PX', 90_000);
    for (const agentId of [device.agentId, 'agent-without-a-lease']) {
      const alone = await mint(A, agentId);
      expect(alone).not.toHaveProperty('slotUrl');
      expect(await stored(alone.ticket)).toMatchObject({ version: 2 });
      expect(await consume(A, alone.ticket), 'one process: as before').toMatchObject({ ok: true, version: 2 });
    }
    await boot(B);
    expect(await consume(A, (await mint(A, device.agentId)).ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
  });

  runDb('the upgrade intake passes the owner on, and answers every refusal 401', async () => {
    await boot(A);
    await boot(B);
    const device = await deviceFixture();
    const socket = await connect(A, device);
    const intake = async (instance: Instance) => {
      const sessionId = randomUUID();
      const { ticket } = await mint(A, device.agentId, 'terminal', sessionId);
      return as(instance, () => instance.intake.consumeRemoteWsUpgradeTicket({
        sessionId, expectedType: 'terminal', ticket, mode: 'pre_upgrade', caller: CALLER,
      }));
    };
    expect(await intake(A)).toMatchObject({
      ok: true, ticket: {
        ticketAssurance: { kind: 'mfa_v2', mfaSatisfied: true },
        owner: { instanceId: A.id, connectionToken: socket.connectionToken, epoch: socket.epoch },
      },
    });
    expect(await intake(B)).toEqual({ ok: false, status: 401, reason: 'ticket_invalid' });
  });
});

describe('a rolling deploy', () => {
  /** The previous release's consumer: GET+DEL first, then versions 0 to 2 only. */
  async function oldProcessConsume(ticket: string): Promise<{ ok: boolean }> {
    const raw = await getTestRedis().getdel(ticketKey(ticket));
    const record = raw ? JSON.parse(raw) as { version?: number } : null;
    return { ok: record !== null && [undefined, 1, 2].includes(record.version) };
  }

  runDb('a mixed old/new pair re-mints and connects within one retry', async () => {
    await boot(A);
    await boot(B);
    const device = await deviceFixture();
    await connect(A, device);
    /** The viewer: mint, redeem, and on a refusal do both once more. */
    async function viewer(steps: Array<{ mintV3: boolean; redeem: (ticket: string) => Promise<{ ok: boolean }> }>) {
      const outcomes: boolean[] = [];
      for (const { mintV3, redeem } of steps) {
        process.env.BREEZE_REMOTE_TICKET_V3 = String(mintV3);
        outcomes.push((await redeem((await mint(B, device.agentId)).ticket)).ok);
        if (outcomes.at(-1)) break;
      }
      return outcomes;
    }
    const onOwner = (ticket: string) => consume(A, ticket);

    // The old process mints V2; the new owner refuses it; the second mint is served by a new process.
    expect(await viewer([{ mintV3: false, redeem: onOwner }, { mintV3: true, redeem: onOwner }])).toEqual([false, true]);
    // A new process mints V3; an old one consumes and refuses it; the second try reaches the new owner.
    expect(await viewer([{ mintV3: true, redeem: oldProcessConsume }, { mintV3: true, redeem: onOwner }])).toEqual([false, true]);
  });

  runDb('a V3 ticket presented to an old process is consumed, so it cannot be replayed on the owner', async () => {
    process.env.BREEZE_REMOTE_TICKET_V3 = 'true';
    await boot(A);
    const device = await deviceFixture();
    await connect(A, device);
    const { ticket } = await mint(A, device.agentId);
    expect((await stored(ticket)).version).toBe(3);
    expect(await oldProcessConsume(ticket)).toEqual({ ok: false });
    expect(await consume(A, ticket)).toEqual({ ok: false, reason: 'not_found' });
  });
});
