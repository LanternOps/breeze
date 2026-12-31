/**
 * Real-Redis, real-Postgres coverage for #13656 W2d: waiters across API
 * processes, with ids only on the wire.
 *
 * Three logical API processes run in this one Node process. A is the module
 * graph this file imports statically; B and C are fresh module graphs
 * (vi.resetModules), each with its own INSTANCE_ID, its own waiter sets, its
 * own instance registry view, its own Redis clients and its own waiter
 * subscriber, against the same Redis. The pattern is the one of
 * agentRoutingFanout.integration.test.ts.
 *
 * What crosses: a cancel by id prefix (tunnel Close), and the id of an asset
 * probe whose result the owner wrote to `discovered_assets`. What does not: a
 * command result (sendCommandToAgentAwaitResult stays on the socket owner).
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/clusterWaiters.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { connect as connectTcp, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as redisA from '../../services/redis';
import * as shardA from '../../services/agentCommandRelayShard';
import * as relayA from '../../services/agentCommandRelay';
import * as registryA from '../../services/instanceRegistry';
import * as waitersA from '../../services/clusterWaiters';
import * as awaitA from '../../services/agentCommandAwait';
import * as probeA from '../../services/assetProbe';
import * as wsA from '../../routes/agentWs';
import * as dbA from '../../db';
import * as metricsA from '../../services/metricsRegistry';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { tunnelHttpCommandPrefix } from '../../services/tunnelHttpCommandId';
import { TUNNEL_CLOSED_ERROR } from '../../routes/tunnelHttpCore';
import { eq } from 'drizzle-orm';
import { discoveredAssets } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  shard: typeof import('../../services/agentCommandRelayShard');
  relay: typeof import('../../services/agentCommandRelay');
  registry: typeof import('../../services/instanceRegistry');
  waiters: typeof import('../../services/clusterWaiters');
  await: typeof import('../../services/agentCommandAwait');
  probe: typeof import('../../services/assetProbe');
  ws: typeof import('../../routes/agentWs');
  db: typeof import('../../db');
  metrics: typeof import('../../services/metricsRegistry');
}

const A: Instance = {
  id: INSTANCE_ID, redis: redisA, shard: shardA, relay: relayA, registry: registryA, waiters: waitersA,
  await: awaitA, probe: probeA, ws: wsA, db: dbA, metrics: metricsA,
};

/** One import at a time, never in a Promise.all (#11483; see the shards suite). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const shard = await import('../../services/agentCommandRelayShard');
  const relay = await import('../../services/agentCommandRelay');
  const registry = await import('../../services/instanceRegistry');
  const waiters = await import('../../services/clusterWaiters');
  const awaitModule = await import('../../services/agentCommandAwait');
  const probe = await import('../../services/assetProbe');
  const ws = await import('../../routes/agentWs');
  const db = await import('../../db');
  const metrics = await import('../../services/metricsRegistry');
  return { id: identity.INSTANCE_ID, redis, shard, relay, registry, waiters, await: awaitModule, probe, ws, db, metrics };
}

let B: Instance;
let C: Instance;

/** Register `instance` in the live-instance registry, as its relay shard claim does at boot. */
async function register(instance: Instance): Promise<void> {
  const token = instance.registry.encodeInstanceRecord(randomUUID());
  expect(await instance.shard.acquireRelayShard(instance.id, token)).toBe('acquired');
}
/** Run the registry's own 10 s checks over the grace that ends now, as a process up that long has. */
async function watchRegistry(instance: Instance): Promise<void> {
  const now = Date.now();
  const { UNSUPPORTED_TOPOLOGY_GRACE_MS: grace, INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS: step } = instance.registry;
  for (let ago = grace; ago >= 0; ago -= step) await instance.registry.checkInstanceTopology(now - ago);
}
async function subscribed(instance: Instance): Promise<void> {
  await vi.waitFor(() => expect(instance.waiters.isClusterWaiterSubscriberUp()).toBe(true), { timeout: 15_000 });
}
/** The Redis commands `act` sends through the shared client of `instance`. */
async function commandsOf<T>(instance: Instance, act: () => T | Promise<T>): Promise<{ result: T; commands: string[] }> {
  const spy = vi.spyOn(instance.redis.getRedis()!, 'sendCommand');
  try {
    const result = await act();
    // Anything scheduled after commit or on the next turn.
    await new Promise((done) => { setTimeout(done, 50); });
    return { result, commands: spy.mock.calls.map(([command]) => command.name) };
  } finally {
    spy.mockRestore();
  }
}
async function received(instance: Instance, labels: Record<string, string>): Promise<number> {
  const metric = await instance.metrics.metricsRegistry.getSingleMetric('breeze_cluster_waiter_signals_received_total')?.get();
  return metric?.values.find((v) => Object.entries(labels).every(([k, value]) => v.labels[k] === value))?.value ?? 0;
}

/** Every message on the waiter channel while the suite runs, as Redis carried it. */
const wire: string[] = [];
let tap: Redis;

beforeAll(async () => {
  // A subscriber waits on Redis indefinitely by design.
  tap = getTestRedis().duplicate({ commandTimeout: undefined });
  tap.on('message', (_channel: string, message: string) => { wire.push(message); });
  await tap.subscribe('breeze:cluster-waiters');

  B = await loadInstance();
  C = await loadInstance();
  for (const instance of [A, B, C]) {
    await register(instance);
    instance.waiters.startClusterWaiterSubscriber();
  }
  for (const instance of [A, B, C]) await subscribed(instance);
  // B and C have watched the registry for the grace: each knows the others run.
  // A has not: it is the one-process case until a test says otherwise.
  await watchRegistry(B);
  await watchRegistry(C);
  expect(new Set([A.id, B.id, C.id]).size).toBe(3);
  expect(A.registry.provenPeerInstances()).toEqual([]);
  expect(C.registry.provenPeerInstances()).toEqual(expect.arrayContaining([A.id, B.id]));
}, 60_000);

afterAll(async () => {
  await tap?.quit();
  for (const instance of [C, B, A]) {
    instance.waiters.stopClusterWaiterSubscriber();
    await instance.relay.shutdownAgentCommandRelayQueue();
    await instance.redis.closeRedis();
  }
});

function installSocket(instance: Instance, agentId: string) {
  const socket = { readyState: 1, send: vi.fn<(data: string) => void>(), close: vi.fn() };
  instance.ws.__installAgentSocketForTest(agentId, socket);
  return socket;
}
/** Settles with `pending` if `promise` has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | 'pending'> {
  return Promise.race([promise, new Promise<'pending'>((done) => { setTimeout(() => done('pending'), ms); })]);
}

describe('cancel by prefix across processes (tunnel Close)', () => {
  it('a cancel on C reaches the waiters of that tunnel on A, and no other tunnel\'s', async () => {
    const agent = `agent-waiters-${randomUUID()}`;
    installSocket(A, agent);
    // The production prefix and code (routes/tunnels.ts, routes/tunnelHttpCore.ts): both must pass the wire rules.
    const prefix = tunnelHttpCommandPrefix(randomUUID());
    const closing = A.await.sendCommandToAgentAwaitResult(agent, { id: `${prefix}${randomUUID()}`, type: 'http_request', payload: {} }, 30_000);
    const otherTunnel = A.await.sendCommandToAgentAwaitResult(agent, { id: `${tunnelHttpCommandPrefix(randomUUID())}${randomUUID()}`, type: 'http_request', payload: {} }, 30_000);

    // As routes/tunnels.ts does it: inside the request's transaction, sent after commit.
    const cancelledOnC = await C.db.withSystemDbAccessContext(async () => C.await.cancelPendingAgentCommandsByPrefix(prefix, TUNNEL_CLOSED_ERROR));

    expect(cancelledOnC).toBe(0);
    await expect(within(closing, 5_000)).resolves.toEqual({ status: 'failed', error: TUNNEL_CLOSED_ERROR });
    await expect(within(otherTunnel, 300)).resolves.toBe('pending');
  });

  it('a cancel inside a transaction that rolls back reaches no other process', async () => {
    const agent = `agent-waiters-${randomUUID()}`;
    installSocket(A, agent);
    const prefix = tunnelHttpCommandPrefix(randomUUID());
    const waiting = A.await.sendCommandToAgentAwaitResult(agent, { id: `${prefix}a`, type: 'http_request', payload: {} }, 30_000);

    await expect(C.db.withSystemDbAccessContext(async () => {
      C.await.cancelPendingAgentCommandsByPrefix(prefix, 'tunnel_closed');
      throw new Error('roll back');
    })).rejects.toThrow('roll back');

    // A positive control on the same channel, sent after: once it lands, the rolled-back one would have.
    const controlPrefix = tunnelHttpCommandPrefix(randomUUID());
    const control = A.await.sendCommandToAgentAwaitResult(agent, { id: `${controlPrefix}a`, type: 'http_request', payload: {} }, 30_000);
    C.await.cancelPendingAgentCommandsByPrefix(controlPrefix, 'tunnel_closed');
    await expect(within(control, 5_000)).resolves.toEqual({ status: 'failed', error: 'tunnel_closed' });
    await expect(within(waiting, 300)).resolves.toBe('pending');
  });
});

describe('a remote cancel is validated per namespace', () => {
  /** Published straight on Redis, as a peer (or anything else on the channel) could. */
  const sendCancel = (ns: string, prefix: string, code: string) => getTestRedis().publish(
    'breeze:cluster-waiters', JSON.stringify({ v: 1, op: 'cancel', origin: B.id, ns, prefix, code }),
  );

  it('anything but one tunnel\'s Close shape is rejected and counted on A, and no waiter settles', async () => {
    const agent = `agent-waiters-${randomUUID()}`;
    installSocket(A, agent);
    const tunnel = randomUUID();
    const prefix = tunnelHttpCommandPrefix(tunnel);
    const commandId = `${prefix}${randomUUID()}`;
    const waiting = A.await.sendCommandToAgentAwaitResult(agent, { id: commandId, type: 'http_request', payload: {} }, 30_000);
    const probe = await seedPendingProbe();
    const probeWaiting = (await waitOn(A, probe.orgId, probe.commandId, 8_000)).waiting;

    const cases: Array<[string, string, string, string]> = [
      ['a bare tunnel prefix', 'agent-command', 'http-req-', TUNNEL_CLOSED_ERROR],
      ['another namespace\'s prefix', 'agent-command', `probe-${probe.assetId}-`, TUNNEL_CLOSED_ERROR],
      ['an unknown code', 'agent-command', prefix, 'timeout'],
      ['a prefix longer than one tunnel\'s', 'agent-command', commandId, TUNNEL_CLOSED_ERROR],
      ['a cancel for the probe waiters', 'asset-probe', 'probe-', TUNNEL_CLOSED_ERROR],
    ];
    for (const [label, ns, sentPrefix, code] of cases) {
      const before = await received(A, { ns, op: 'cancel', result: 'rejected' });
      await sendCancel(ns, sentPrefix, code);
      await vi.waitFor(async () => expect(await received(A, { ns, op: 'cancel', result: 'rejected' }), label).toBe(before + 1));
    }
    await expect(within(waiting, 200)).resolves.toBe('pending');
    await expect(within(probeWaiting, 50)).resolves.toBe('pending');

    // The real Close from C still reaches A.
    C.await.cancelPendingAgentCommandsByPrefix(prefix, TUNNEL_CLOSED_ERROR);
    await expect(within(waiting, 5_000)).resolves.toEqual({ status: 'failed', error: TUNNEL_CLOSED_ERROR });
    expect(await applyOn(B, probe, 4)).toBe(true);
    await expect(within(probeWaiting, 5_000)).resolves.toEqual({ status: 'ok', responseMs: 4, error: null });
  });
});

describe('command results stay on the socket owner', () => {
  it('an await on A for an agent whose socket is on B answers "agent offline" at once, as with no socket at all', async () => {
    const agent = `agent-waiters-${randomUUID()}`;
    const onB = installSocket(B, agent);
    const started = Date.now();
    await expect(A.await.sendCommandToAgentAwaitResult(agent, { id: `list-sessions-${randomUUID()}`, type: 'list_sessions', payload: {} }, 10_000))
      .resolves.toEqual({ status: 'failed', error: 'agent offline' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(onB.send).not.toHaveBeenCalled();
  });

  it('a "resolved" signal for a command id settles nothing: a command result never crosses', async () => {
    const agent = `agent-waiters-${randomUUID()}`;
    installSocket(A, agent);
    const id = `list-sessions-${randomUUID()}`;
    const waiting = A.await.sendCommandToAgentAwaitResult(agent, { id, type: 'list_sessions', payload: {} }, 30_000);
    const before = await received(A, { ns: 'agent-command', op: 'resolved', result: 'rejected' });
    await getTestRedis().publish('breeze:cluster-waiters', JSON.stringify({ v: 1, op: 'resolved', origin: B.id, ns: 'agent-command', id }));
    await vi.waitFor(async () => expect(await received(A, { ns: 'agent-command', op: 'resolved', result: 'rejected' })).toBe(before + 1));
    await expect(within(waiting, 100)).resolves.toBe('pending');
    expect(A.await.resolvePendingAgentCommand(id, { status: 'completed', stdout: '[]' })).toBe(true);
    await expect(waiting).resolves.toEqual({ status: 'completed', stdout: '[]' });
  });
});

async function seedPendingProbe() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const assetId = randomUUID();
  const commandId = probeA.buildProbeCommandId(assetId);
  await (getTestDb() as any).insert(discoveredAssets).values({
    id: assetId, orgId: org.id, siteId: site.id, ipAddress: '198.51.100.71', hostname: `probe-${assetId}`,
    assetType: 'switch', approvalStatus: 'approved', lastProbeStatus: 'pending', lastProbeRef: commandId,
  });
  return { orgId: org.id, siteId: site.id, assetId, commandId };
}
/** An org-scoped context for `orgId`: what the probe route's request holds. */
function asOrg(instance: Instance, orgId: string) {
  return <T>(fn: () => Promise<T>) => instance.db.withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }, fn);
}
/**
 * Wait on `instance` for the probe under `orgId`'s context. The waiter
 * registers only once that context's transaction is open: this answers
 * when it has, with the wait itself (wrapped, so awaiting this does not
 * await the result).
 */
async function waitOn(instance: Instance, orgId: string, commandId: string, timeoutMs: number) {
  let registered!: () => void;
  const ready = new Promise<void>((done) => { registered = done; });
  const waiting = asOrg(instance, orgId)(() => {
    const result = instance.probe.awaitProbeResult(commandId, timeoutMs);
    registered();
    return result;
  });
  await ready;
  return { waiting };
}
function applyOn(instance: Instance, probe: Awaited<ReturnType<typeof seedPendingProbe>>, responseMs: number) {
  return instance.db.withSystemDbAccessContext(() => instance.probe.applyProbeResult({
    commandId: probe.commandId, assetId: probe.assetId, expectedIp: '198.51.100.71', expectedSiteId: probe.siteId,
    status: 'ok', responseMs, error: null,
  }));
}

describe('asset probe across processes', () => {
  it('the owner on B writes the result and sends the id; the waiter on A re-reads the asset under its own context', async () => {
    const probe = await seedPendingProbe();
    const waiting = (await waitOn(A, probe.orgId, probe.commandId, 8_000)).waiting;
    expect(await applyOn(B, probe, 7)).toBe(true);
    await expect(within(waiting, 5_000)).resolves.toEqual({ status: 'ok', responseMs: 7, error: null });
  });

  it('a waiter whose context cannot read the asset learns nothing from the signal', async () => {
    const probe = await seedPendingProbe();
    const otherOrg = await createOrganization({ partnerId: (await createPartner()).id });
    const waiting = (await waitOn(A, otherOrg.id, probe.commandId, 8_000)).waiting;
    expect(await applyOn(B, probe, 9)).toBe(true);
    await expect(within(waiting, 5_000)).resolves.toBeNull();
  });

  it('a result that arrives after the wait timed out is dropped and counted', async () => {
    const probe = await seedPendingProbe();
    await expect(asOrg(A, probe.orgId)(() => A.probe.awaitProbeResult(probe.commandId, 100))).resolves.toBeNull();
    const before = await received(A, { ns: 'asset-probe', op: 'resolved', result: 'no_waiter' });
    expect(await applyOn(B, probe, 11)).toBe(true);
    await vi.waitFor(async () => expect(await received(A, { ns: 'asset-probe', op: 'resolved', result: 'no_waiter' })).toBe(before + 1));
  });

  it('an owner write that rolls back announces nothing; the committed retry does', async () => {
    const probe = await seedPendingProbe();
    const waiting = (await waitOn(A, probe.orgId, probe.commandId, 8_000)).waiting;
    await expect(B.db.withSystemDbAccessContext(async () => {
      await B.probe.applyProbeResult({
        commandId: probe.commandId, assetId: probe.assetId, expectedIp: '198.51.100.71', expectedSiteId: probe.siteId,
        status: 'ok', responseMs: 5, error: null,
      });
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    await expect(within(waiting, 500)).resolves.toBe('pending');
    expect(await applyOn(B, probe, 6)).toBe(true);
    await expect(within(waiting, 5_000)).resolves.toEqual({ status: 'ok', responseMs: 6, error: null });
  });

  it('a signal for a probe whose row holds no answer (still pending, or superseded) answers null', async () => {
    const probe = await seedPendingProbe();
    const waiting = (await waitOn(A, probe.orgId, probe.commandId, 8_000)).waiting;
    await getTestRedis().publish('breeze:cluster-waiters', JSON.stringify({ v: 1, op: 'resolved', origin: B.id, ns: 'asset-probe', id: probe.commandId }));
    await expect(within(waiting, 5_000)).resolves.toBeNull();

    const superseded = await seedPendingProbe();
    await (getTestDb() as any).update(discoveredAssets)
      .set({ lastProbeStatus: 'ok', lastProbeResponseMs: 2, lastProbeRef: probeA.buildProbeCommandId(superseded.assetId) + '9' })
      .where(eq(discoveredAssets.id, superseded.assetId));
    const waitingSuperseded = (await waitOn(A, superseded.orgId, superseded.commandId, 8_000)).waiting;
    await getTestRedis().publish('breeze:cluster-waiters', JSON.stringify({ v: 1, op: 'resolved', origin: B.id, ns: 'asset-probe', id: superseded.commandId }));
    await expect(within(waitingSuperseded, 5_000)).resolves.toBeNull();
  });

  it('a message carrying a result beside the id is rejected: the waiter stays pending', async () => {
    const probe = await seedPendingProbe();
    const waiting = (await waitOn(A, probe.orgId, probe.commandId, 3_000)).waiting;
    const before = await received(A, { ns: 'unknown', result: 'rejected' });
    await getTestRedis().publish('breeze:cluster-waiters', JSON.stringify({
      v: 1, op: 'resolved', origin: B.id, ns: 'asset-probe', id: probe.commandId, result: { status: 'ok', responseMs: 1 },
    }));
    await vi.waitFor(async () => expect(await received(A, { ns: 'unknown', result: 'rejected' })).toBe(before + 1));
    await expect(within(waiting, 200)).resolves.toBe('pending');
    await expect(waiting).resolves.toBeNull();
  });
});

describe('one API process: today\'s behaviour, no Redis on the resolve path', () => {
  it('a local command result, and an unawaited one, cost zero Redis commands, even beside peers', async () => {
    // B knows its peers: the hot path (every command_result) still never touches Redis.
    const agent = `agent-waiters-${randomUUID()}`;
    installSocket(B, agent);
    const id = `${tunnelHttpCommandPrefix(randomUUID())}a`;
    let settled: unknown = 'not yet';
    void B.await.sendCommandToAgentAwaitResult(agent, { id, type: 'http_request', payload: {} }, 30_000).then((r) => { settled = r; });
    const { result, commands } = await commandsOf(B, () => [
      B.await.resolvePendingAgentCommand(id, { status: 'completed', stdout: '{}' }),
      B.await.resolvePendingAgentCommand(randomUUID(), { status: 'completed' }),
    ]);
    expect(result).toEqual([true, false]);
    expect(settled).toEqual({ status: 'completed', stdout: '{}' });
    expect(commands).toEqual([]);
  });

  it('a local probe result resolves the local waiter with the agent\'s own outcome and no Redis command, even beside peers', async () => {
    // B knows its peers: a local waiter still costs nothing on Redis.
    const probe = await seedPendingProbe();
    const waiting = (await waitOn(B, probe.orgId, probe.commandId, 8_000)).waiting;
    const { result, commands } = await commandsOf(B, () => B.db.withSystemDbAccessContext(() => B.probe.applyProbeResult({
      commandId: probe.commandId, assetId: probe.assetId, expectedIp: '198.51.100.71', expectedSiteId: probe.siteId,
      status: 'failed', responseMs: null, error: 'host unreachable',
    })));
    expect(result).toBe(true);
    await expect(waiting).resolves.toEqual({ status: 'failed', responseMs: null, error: 'host unreachable' });
    expect(commands).toEqual([]);
  });

  it('with no peer proven, a cancel and a late probe result send nothing', async () => {
    const before = wire.length;
    const probe = await seedPendingProbe();
    const silentPrefix = tunnelHttpCommandPrefix(randomUUID());
    const { commands } = await commandsOf(A, async () => {
      A.await.cancelPendingAgentCommandsByPrefix(silentPrefix, 'tunnel_closed');
      return applyOn(A, probe, 3);
    });
    expect(commands).toEqual([]);
    // A positive control from C, which knows its peers: once it is on the wire, A's would be too.
    const controlPrefix = tunnelHttpCommandPrefix(randomUUID());
    C.await.cancelPendingAgentCommandsByPrefix(controlPrefix, 'tunnel_closed');
    await vi.waitFor(() => expect(wire.slice(before).some((m) => m.includes(controlPrefix))).toBe(true));
    expect(wire.slice(before).filter((m) => m.includes(silentPrefix) || m.includes(probe.commandId))).toEqual([]);
  });
});

describe('the wire', () => {
  it('carried only ids and fixed codes in this suite', () => {
    expect(wire.length).toBeGreaterThan(0);
    for (const raw of wire) {
      const message = JSON.parse(raw) as Record<string, unknown>;
      // The suite publishes one malformed message itself (the rejection test).
      if ('result' in message) continue;
      expect(Object.keys(message).sort()).toEqual(
        message.op === 'resolved' ? ['id', 'ns', 'op', 'origin', 'v'] : ['code', 'ns', 'op', 'origin', 'prefix', 'v'],
      );
    }
  });
});

describe('the waiter subscriber', () => {
  it('started while Redis refuses connections, it subscribes once Redis is there, and then receives', async () => {
    const target = new URL(process.env.REDIS_URL!);
    const open = new Set<Socket>();
    const proxy: Server = createServer((client) => {
      const upstream = connectTcp(Number(target.port), target.hostname);
      for (const socket of [client, upstream]) {
        open.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => { open.delete(socket); client.destroy(); upstream.destroy(); });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    const listen = (port: number) => new Promise<void>((done) => { proxy.listen(port, '127.0.0.1', done); });
    const stopListening = () => new Promise<void>((done) => { proxy.close(() => done()); });
    await listen(0);
    const { port } = proxy.address() as AddressInfo;
    await stopListening();

    const previousUrl = process.env.REDIS_URL;
    const viaProxy = new URL(target);
    viaProxy.hostname = '127.0.0.1';
    viaProxy.port = String(port);
    process.env.REDIS_URL = viaProxy.toString();
    const D = await loadInstance();
    try {
      await expect(D.redis.getRedis()!.ping()).rejects.toThrow();
      expect(D.redis.getRedis()).toBeNull();
      D.waiters.startClusterWaiterSubscriber();
      await new Promise((done) => { setTimeout(done, 1_500); });
      expect(D.waiters.isClusterWaiterSubscriberUp()).toBe(false);

      await listen(port);
      await vi.waitFor(() => expect(D.waiters.isClusterWaiterSubscriberUp()).toBe(true), { timeout: 40_000 });

      // Redis recovered: drop every connection through the proxy, and the loop subscribes again.
      for (const socket of open) socket.destroy();
      await vi.waitFor(() => expect(D.waiters.isClusterWaiterSubscriberUp()).toBe(false), { timeout: 10_000 });
      await vi.waitFor(() => expect(D.waiters.isClusterWaiterSubscriberUp()).toBe(true), { timeout: 40_000 });

      const agent = `agent-waiters-${randomUUID()}`;
      installSocket(D, agent);
      const prefix = tunnelHttpCommandPrefix(randomUUID());
      const waiting = D.await.sendCommandToAgentAwaitResult(agent, { id: `${prefix}a`, type: 'http_request', payload: {} }, 30_000);
      C.await.cancelPendingAgentCommandsByPrefix(prefix, 'tunnel_closed');
      await expect(within(waiting, 5_000)).resolves.toEqual({ status: 'failed', error: 'tunnel_closed' });
    } finally {
      process.env.REDIS_URL = previousUrl;
      D.waiters.stopClusterWaiterSubscriber();
      await D.relay.shutdownAgentCommandRelayQueue();
      await D.redis.closeRedis();
      for (const socket of open) socket.destroy();
      await stopListening();
    }
  }, 120_000);
});
