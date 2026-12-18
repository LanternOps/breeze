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
import * as ticketOwnerB from '../../services/remoteTicketOwner';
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
  ticketOwner: typeof ticketOwnerB;
  redis: typeof redisB;
  closeDb?: () => Promise<void>;
}
const B: Instance = {
  id: INSTANCE_ID, slot: 'api-2', agentWs: agentWsB, auth: authB, presence: presenceB,
  registry: registryB, shard: shardB, intake: intakeB, ticketOwner: ticketOwnerB, redis: redisB,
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
  const ticketOwner = await import('../../services/remoteTicketOwner');
  return { id: identity.INSTANCE_ID, slot: 'api-1', agentWs, auth, presence, registry, shard, intake, ticketOwner, redis, closeDb: db.closeDb };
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
  delete process.env.BREEZE_API_SLOTS;
  await getTestRedis().del('api-instances', 'agent-relay-queues', `agent-relay-shard:${A.id}`, `agent-relay-shard:${B.id}`);
});

afterEach(async () => {
  while (openSockets.length > 0) await openSockets.pop()!();
});

afterAll(async () => {
  delete process.env.BREEZE_REMOTE_TICKET_V3;
  delete process.env.BREEZE_API_SLOTS;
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

/** A process of the previous release, live in Redis: a bare-token owner key, found only through its relay queue. */
async function oldProcess() {
  const id = randomUUID();
  await getTestRedis().sadd('agent-relay-queues', `agent-command-relay-${id}`);
  await getTestRedis().set(`agent-relay-shard:${id}`, 'bare-token', 'PX', 30_000);
  return id;
}
/** A V1 compatibility ticket: what a viewer without MFA assurance still gets. */
const mintV1 = (instance: Instance) => as(instance, () => instance.auth.createLegacyViewerCompatibilityWsTicket({
  mode: 'post_upgrade', sessionId: 'session-1', sessionType: 'desktop', userId: 'user-1', ...CALLER,
}));
const UNBOUND: Array<[string, (instance: Instance) => Promise<{ ticket: string }>]> = [
  ['V2 terminal', (instance) => mint(instance, 'agent-1', 'terminal')],
  ['V2 tunnel-http', (instance) => mint(instance, 'agent-1', 'tunnel-http')],
  ['V1 desktop', mintV1],
];
/** The Redis commands `act` sends through the client of `instance`. */
async function commandsOf<T>(instance: Instance, act: () => Promise<T>): Promise<{ result: T; commands: string[] }> {
  const spy = vi.spyOn(instance.redis.getRedis()!, 'sendCommand');
  try {
    const result = await act();
    return { result, commands: spy.mock.calls.map(([command]) => command.name) };
  } finally {
    spy.mockRestore();
  }
}
/** Run the registry's own 10 s checks over the grace that ends now, as a process up that long has. */
async function watchRegistry(instance: Instance, forMs = instance.registry.UNSUPPORTED_TOPOLOGY_GRACE_MS) {
  const now = Date.now();
  for (let ago = forMs; ago >= 0; ago -= instance.registry.INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS) {
    await instance.registry.checkInstanceTopology(now - ago);
  }
}

describe('switch off: redemption does not depend on the instance registry', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  describe.each(UNBOUND)('%s', (_name, mintUnbound) => {
    runDb('a registry that answers with an error', async () => {
      await boot(A);
      const { ticket } = await mintUnbound(A);
      await getTestRedis().del('api-instances');
      await getTestRedis().set('api-instances', 'not a set'); // WRONGTYPE for every listing
      await expect(A.registry.listLiveInstances()).rejects.toThrow(/WRONGTYPE/);
      expect(await consume(A, ticket)).toMatchObject({ ok: true });
    });

    runDb('a registry that never answers', async () => {
      await boot(A);
      const { ticket } = await mintUnbound(A);
      vi.spyOn(A.redis.getRedis()!, 'smembers').mockReturnValue(new Promise(() => {}) as never);
      expect(await consume(A, ticket)).toMatchObject({ ok: true });
    });

    runDb('the entry a dead process left behind', async () => {
      const dead = await oldProcess();
      await getTestRedis().sadd('api-instances', dead);
      await boot(A);
      await A.registry.checkInstanceTopology();
      const { ticket } = await mintUnbound(A);
      expect(await consume(A, ticket)).toMatchObject({ ok: true });
      expect(await getTestRedis().exists(`agent-relay-shard:${dead}`), 'still listed at that moment').toBe(1);
    });

    runDb('an old process that drains, and refreshes its entry for longer than the grace, while the new one serves', async () => {
      const token = B.registry.encodeInstanceRecord(randomUUID());
      expect(await B.shard.acquireRelayShard(B.id, token)).toBe('acquired');
      await boot(A);
      await watchRegistry(A);
      expect(await B.shard.refreshRelayShard(B.id, token)).toBe('refreshed');
      const { ticket } = await mintUnbound(A);
      expect(await consume(A, ticket)).toMatchObject({ ok: true });
    });
  });

  runDb('costs the one command it always did, to mint and to redeem, alone or beside another process', async () => {
    await boot(A);
    for (const beside of [false, true]) {
      if (beside) {
        await boot(B);
        await watchRegistry(A);
      }
      for (const [, mintUnbound] of UNBOUND) {
        const minted = await commandsOf(A, () => mintUnbound(A));
        expect(minted.commands).toEqual(['setex']);
        const redeemed = await commandsOf(A, () => consume(A, minted.result.ticket));
        expect(redeemed.result).toMatchObject({ ok: true });
        expect(redeemed.commands).toEqual(['eval']);
      }
    }
  });
});

describe('switch on: a ticket that names no owner', () => {
  beforeEach(() => { process.env.BREEZE_REMOTE_TICKET_V3 = 'true'; });
  afterEach(() => { vi.restoreAllMocks(); });

  runDb.each(UNBOUND)('%s: redeemed on the one live process, with the one command it always cost', async (_name, mintUnbound) => {
    await boot(A);
    await watchRegistry(A);
    const { ticket } = await mintUnbound(A);
    const { result, commands } = await commandsOf(A, () => consume(A, ticket));
    expect(result).toMatchObject({ ok: true });
    expect(commands).toEqual(['eval']);
  });

  runDb.each(UNBOUND)('%s: refused while another process is proven live, and not spent by that', async (_name, mintUnbound) => {
    await boot(A);
    await boot(B);
    await watchRegistry(A);
    const { ticket } = await mintUnbound(A);
    expect(await consume(A, ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
    expect(await getTestRedis().exists(ticketKey(ticket))).toBe(1);

    // B goes: its record is gone before A's next registry check.
    await getTestRedis().del(`agent-relay-shard:${B.id}`);
    expect(await consume(A, ticket)).toMatchObject({ ok: true });
    expect(await consume(A, ticket)).toEqual({ ok: false, reason: 'not_found' });
  });

  runDb('another process counts only once its record has outlived what a dead one leaves behind', async () => {
    await oldProcess();
    await boot(A);
    const { registry } = A;
    await watchRegistry(A, registry.UNSUPPORTED_TOPOLOGY_GRACE_MS - registry.INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS);
    expect(await consume(A, (await mint(A, 'agent-1')).ticket)).toMatchObject({ ok: true, version: 2 });
    await registry.checkInstanceTopology(Date.now() + registry.INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS); // the next check
    expect(await consume(A, (await mint(A, 'agent-1')).ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
  });

  runDb('a registry error or silence is no evidence of another process: redeemed', async () => {
    await boot(A);
    await boot(B);
    await watchRegistry(A);
    const client = A.redis.getRedis()!;

    // The read that would confirm the other process fails, or never answers.
    vi.spyOn(client, 'exists').mockRejectedValueOnce(new Error('redis down'));
    expect(await consume(A, (await mint(A, 'agent-1')).ticket)).toMatchObject({ ok: true });
    vi.spyOn(client, 'exists').mockReturnValueOnce(new Promise(() => {}) as never);
    expect(await consume(A, (await mint(A, 'agent-1')).ticket)).toMatchObject({ ok: true });
    expect(await consume(A, (await mint(A, 'agent-1')).ticket), 'answers again').toEqual({ ok: false, reason: 'not_sole_instance' });

    // The registry itself can no longer be listed.
    await getTestRedis().del('api-instances');
    await getTestRedis().set('api-instances', 'not a set');
    expect(await A.registry.checkInstanceTopology()).toBe('unknown');
    expect(await consume(A, (await mint(A, 'agent-1')).ticket)).toMatchObject({ ok: true });
  });

  runDb.each([
    ['ip_mismatch', { ...CALLER, ip: '203.0.113.8' }],
    ['ua_mismatch', { ...CALLER, userAgent: 'other/1.0' }],
  ])('a caller that does not match still spends it, beside another process too: %s', async (reason, caller) => {
    await boot(A);
    await boot(B);
    await watchRegistry(A);
    const { ticket } = await mint(A, 'agent-1');
    expect(await as(A, () => A.auth.consumeWsTicket(ticket, caller))).toEqual({ ok: false, reason });
    expect(await getTestRedis().exists(ticketKey(ticket))).toBe(0);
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
    expect(await consume(A, await storeV3({ ...named, ownerEpoch: epoch })), 'this is the owner, but it cannot prove that yet')
      .toEqual({ ok: false, reason: 'owner_unavailable' });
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
    process.env.BREEZE_API_SLOTS = 'api-1,api-2';
    await boot(A);
    await boot(B);
    const onA = await deviceFixture();
    const onB = await deviceFixture();
    await connect(A, onA);
    await connect(B, onB);
    expect(await mint(A, onA.agentId)).toMatchObject({ slotUrl: '/i/api-1' });
    expect(await mint(A, onB.agentId), "read from the owner's registry record").toMatchObject({ slotUrl: '/i/api-2' });
    expect(await mint(B, onA.agentId)).toMatchObject({ slotUrl: '/i/api-1' });
    // What a refused setup request is told (W3a2): the same owner, from either process.
    for (const instance of [A, B]) {
      expect(await as(instance, () => instance.ticketOwner.readOwnerSlotUrl(onB.agentId))).toBe('/i/api-2');
      expect(await as(instance, () => instance.ticketOwner.readOwnerSlotUrl('agent-without-a-lease'))).toBeNull();
    }

    // An owner with no slot: the ticket is still bound, the answer just carries no URL.
    await getTestRedis().set(`agent-relay-shard:${B.id}`, JSON.stringify({ v: 1, token: 't', instanceId: B.id, role: 'api', slot: null }), 'PX', 30_000);
    const issued = await mint(A, onB.agentId);
    expect(issued).not.toHaveProperty('slotUrl');
    expect(await stored(issued.ticket)).toMatchObject({ version: 3, ownerInstanceId: B.id, slot: null });

    // The proxy routes no slot: no URL, whatever the owner calls itself.
    delete process.env.BREEZE_API_SLOTS;
    expect(await mint(A, onA.agentId)).not.toHaveProperty('slotUrl');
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
    await watchRegistry(A);
    expect(await consume(A, (await mint(A, device.agentId)).ticket)).toEqual({ ok: false, reason: 'not_sole_instance' });
  });

  runDb('the upgrade intake passes the owner on, answers a wrong owner 401 and an owner that cannot prove itself 503', async () => {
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
    socket.epoch = null;
    expect(await intake(A)).toEqual({ ok: false, status: 503, reason: 'authorization_unavailable' });
  });
});

/**
 * Two processes at once, one of them of the previous release: what each ticket
 * gets, and whether it was spent. The previous release is imitated: it stores
 * V2 records, and consumes with GET+DEL first, then accepts versions 0 to 2
 * wherever it runs. `new` is A, which holds the agent's socket.
 */
describe('a rolling deploy', () => {
  async function oldMint(): Promise<string> {
    const ticket = `old-${randomUUID()}`;
    await getTestRedis().setex(ticketKey(ticket), 60, JSON.stringify({
      version: 2, jti: randomUUID(), sessionId: 's', sessionType: 'terminal', userId: 'user-1', mfaSatisfied: true,
      expiresAt: Date.now() + 60_000, ip: CALLER.ip, uaHash: createHash('sha256').update(CALLER.userAgent).digest('hex').slice(0, 16),
    }));
    return ticket;
  }
  async function oldConsume(ticket: string): Promise<{ ok: boolean; reason?: string }> {
    const raw = await getTestRedis().getdel(ticketKey(ticket));
    const record = raw ? JSON.parse(raw) as { version?: number } : null;
    return record !== null && [undefined, 1, 2].includes(record.version) ? { ok: true } : { ok: false, reason: 'not_found' };
  }
  const redeemed = { ok: true, spent: true };

  // `seen`: how long the redeeming process has seen the other one live.
  runDb.each([
    { v3: false, seen: 'long', mintedBy: 'old', redeemedBy: 'new', expected: redeemed },
    { v3: false, seen: 'long', mintedBy: 'new', redeemedBy: 'old', expected: redeemed },
    { v3: false, seen: 'long', mintedBy: 'new', redeemedBy: 'new', expected: redeemed },
    { v3: false, seen: 'long', mintedBy: 'new', redeemedBy: 'the other new', expected: redeemed },
    { v3: true, seen: 'just now', mintedBy: 'old', redeemedBy: 'new', expected: redeemed },
    { v3: true, seen: 'long', mintedBy: 'old', redeemedBy: 'new', expected: { ok: false, reason: 'not_sole_instance', spent: false } },
    { v3: true, seen: 'long', mintedBy: 'new', redeemedBy: 'old', expected: { ok: false, reason: 'not_found', spent: true } },
    { v3: true, seen: 'long', mintedBy: 'new', redeemedBy: 'new', expected: redeemed },
    { v3: true, seen: 'long', mintedBy: 'new', redeemedBy: 'the other new', expected: { ok: false, reason: 'owner_mismatch', spent: true } },
  ])('switch $v3, other process seen $seen: minted by $mintedBy, redeemed by $redeemedBy', async ({ v3, seen, mintedBy, redeemedBy, expected }) => {
    process.env.BREEZE_REMOTE_TICKET_V3 = String(v3);
    await boot(A);
    if (redeemedBy === 'the other new') await boot(B);
    else await oldProcess();
    const redeemer = redeemedBy === 'the other new' ? B : A;
    await watchRegistry(redeemer, seen === 'long' ? undefined : 0);
    const device = await deviceFixture();
    await connect(A, device);

    const ticket = mintedBy === 'old' ? await oldMint() : (await mint(A, device.agentId)).ticket;
    const outcome = redeemedBy === 'old' ? await oldConsume(ticket) : await consume(redeemer, ticket);
    expect({
      ok: outcome.ok,
      ...('reason' in outcome ? { reason: outcome.reason } : {}),
      spent: await getTestRedis().exists(ticketKey(ticket)) === 0,
    }).toEqual(expected);
  });
});
