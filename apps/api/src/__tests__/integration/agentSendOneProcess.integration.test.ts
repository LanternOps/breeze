/**
 * Real Redis and Postgres coverage for #13656 W2b, one API process: the
 * monitor test and Wake-on-LAN sends are main's, whatever happens to the
 * socket around them and whatever an old presence lease says.
 *
 * The socket map, routing, relay, presence and registry modules are the real
 * ones; the socket is a fake one registered on the real map. A hook on the map
 * closes it on the microtask right after a chosen online check, which is the
 * earliest anything else can run. Each case leaves a lease naming this very
 * process and a live shard in Redis, so a send that consulted them would
 * relay, wait and answer something main never did.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentSendOneProcess.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routeAuth = vi.hoisted(() => ({ orgId: '', userId: '' }));
// The request's identity only. The route manages its own DB contexts, through
// the real withAuthDbAccessContext.
vi.mock('../../middleware/auth', async (importOriginal) => {
  const pass = () => (_c: any, next: any) => next();
  return {
    ...(await importOriginal<typeof import('../../middleware/auth')>()),
    authMiddleware: (c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: routeAuth.orgId,
        partnerId: null,
        accessibleOrgIds: [routeAuth.orgId],
        user: { id: routeAuth.userId, email: 'org-admin@send.test' },
        token: { mfa: true },
        canAccessOrg: (orgId: string) => orgId === routeAuth.orgId,
        orgCondition: () => undefined,
      });
      return next();
    },
    requireScope: pass,
    requirePermission: pass,
    requireMfa: pass,
  };
});

import { withSystemDbAccessContext } from '../../db';
import { auditLogs, deviceCommands, deviceIpHistory, deviceNetwork, devices, networkMonitors } from '../../db/schema';
import { deviceWakeAttempts } from '../../db/schema/deviceWake';
import { claimAgentCommandRelayShard, releaseAgentCommandRelayClaim } from '../../jobs/agentCommandRelayWorker';
import * as agentWs from '../../routes/agentWs';
import { monitorRoutes } from '../../routes/monitors';
import { shutdownAgentCommandRelayQueue } from '../../services/agentCommandRelay';
import { queueCommandForExecution } from '../../services/commandQueue';
import { setAgentPresence } from '../../services/agentPresence';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import * as registry from '../../services/instanceRegistry';
import { localAgentSockets, registerLocalAgentSockets } from '../../services/localAgentSockets';
import { getRedis } from '../../services/redis';
import { dispatchWake } from '../../services/wakeOnLan';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb, getTestRedis } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

const realSockets = localAgentSockets()!;
let frames: string[];
let agentId: string;
let socketGone: boolean;
/** The socket's own connection token: only its presence release carries it. */
const SOCKET_TOKEN = 'the-socket-of-this-test';

/**
 * Take the agent's socket off the real map. A write that throws evicts it
 * synchronously, as the socket's own close handler does; nothing is sent.
 */
function removeSocket(): void {
  socketGone = true;
  agentWs.sendCommandToAgent(agentId, { id: 'evict', type: 'network_ping', payload: {} });
  expect(agentWs.isAgentConnected(agentId)).toBe(false);
}

/** Remove the agent's socket on the microtask after online check number `check` answered. */
function closeAfterCheck(check: number): void {
  let seen = 0;
  registerLocalAgentSockets({
    ...realSockets,
    isAgentConnected: (id) => {
      const connected = realSockets.isAgentConnected(id);
      seen += 1;
      if (seen === check) queueMicrotask(removeSocket);
      return connected;
    },
  });
}

function openSocket(): void {
  agentWs.registerConnection(agentId, {
    readyState: 1,
    send: (data: string) => {
      if (socketGone) throw new Error('socket gone');
      frames.push(data);
    },
  }, { partnerId: 'partner-send', trustState: 'trusted', connectionToken: SOCKET_TOKEN });
}

/**
 * Every command `act` sends on this process's Redis client, but for the
 * release of the closed socket's own presence (the close's, not the send's).
 */
async function redisCommandsOf<T>(act: () => Promise<T>): Promise<{ result: T; commands: string[] }> {
  const spy = vi.spyOn(getRedis()!, 'sendCommand');
  try {
    const result = await act();
    return { result, commands: spy.mock.calls.map(([c]) => [c.name, ...c.args].join(' ')).filter((c) => !c.includes(SOCKET_TOKEN)) };
  } finally {
    spy.mockRestore();
  }
}

/** Nothing was enqueued on a relay shard, and nothing claimed or acked. */
async function expectNoRelay(): Promise<void> {
  expect(await getTestRedis().keys('bull:agent-command-relay-*:relay-*')).toEqual([]);
  expect(await getTestRedis().keys('agent-relay-claim:*')).toEqual([]);
  expect(await getTestRedis().keys('agent-relay-ack:*')).toEqual([]);
}

describe('one API process: a send is main\'s, with a stale self-lease in Redis (#13656 W2b)', () => {
  let orgId: string;
  let userId: string;
  let target: string;
  let relay: string;

  beforeEach(async () => {
    frames = [];
    socketGone = false;
    vi.spyOn(console, 'error').mockImplementation(() => {}); // the eviction above logs
    const partnerId = (await createPartner()).id;
    orgId = (await createOrganization({ partnerId })).id;
    userId = (await createUser({ partnerId, withMembership: true })).id;
    routeAuth.orgId = orgId;
    routeAuth.userId = userId;
    const site = await createSite({ orgId });
    target = (await insertDevice(orgId, site.id)).id;
    const relayDevice = await insertDevice(orgId, site.id);
    relay = relayDevice.id;
    agentId = relayDevice.agentId!;
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, target));
    await getTestDb().update(devices).set({ status: 'online', lastSeenAt: new Date() }).where(eq(devices.id, relay));
    await getTestDb().insert(deviceNetwork).values({ deviceId: target, orgId, interfaceName: 'eth0', macAddress: '02:00:00:00:00:01' });
    for (const [deviceId, ipAddress] of [[target, '192.0.2.20'], [relay, '192.0.2.9']] as const) {
      await getTestDb().insert(deviceIpHistory).values({
        deviceId, orgId, interfaceName: 'eth0', ipAddress, ipType: 'ipv4', isActive: true, subnetMask: '255.255.255.0',
      });
    }

    // This process is live in the registry, alone, for longer than the grace.
    await claimAgentCommandRelayShard();
    const now = Date.now();
    for (let ago = registry.UNSUPPORTED_TOPOLOGY_GRACE_MS; ago >= 0; ago -= registry.INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS) {
      await registry.checkInstanceTopology(now - ago);
    }
    expect(registry.provenPeerInstances()).toEqual([]);
    await setAgentPresence(agentId, { instanceId: INSTANCE_ID, connectionToken: 'a-socket-long-gone' });
  });

  afterEach(async () => {
    registerLocalAgentSockets(realSockets);
    if (agentWs.isAgentConnected(agentId)) removeSocket();
    await releaseAgentCommandRelayClaim();
  });
  afterAll(async () => { await shutdownAgentCommandRelayQueue(); });

  describe('POST /monitors/:id/test', () => {
    let monitorId: string;
    beforeEach(async () => {
      const [monitor] = await getTestDb().insert(networkMonitors).values({
        orgId, name: 'send test', monitorType: 'icmp_ping', target: '192.0.2.5', isActive: false,
      }).returning({ id: networkMonitors.id });
      monitorId = monitor!.id;
    });
    const test = async () => {
      const res = await new Hono().route('/monitors', monitorRoutes).request(`/monitors/${monitorId}/test`, { method: 'POST' });
      expect(res.status).toBe(200);
      return (await res.json() as { data: { status: string; error?: string } }).data;
    };
    const audits = () => getTestDb().select().from(auditLogs)
      .where(and(eq(auditLogs.action, 'monitor.test'), eq(auditLogs.resourceId, monitorId)));

    it.each([
      ['no socket here', null],
      ['a socket that closes after the executor was chosen', 1],
    ] as const)('%s: the unaudited offline answer, with no Redis command and no relay', async (_label, check) => {
      if (check !== null) {
        openSocket();
        closeAfterCheck(check);
      }
      const { result, commands } = await redisCommandsOf(test);
      expect(result).toMatchObject({ status: 'failed', error: 'No online agent available' });
      expect(commands).toEqual([]);
      expect(frames).toEqual([]);
      await expectNoRelay();
      await new Promise((resolve) => setTimeout(resolve, 100)); // the audit write is not awaited by the route
      expect(await audits()).toEqual([]);
    }, 20_000);

    it('a socket that closes right after the final check has already been written: queued, once', async () => {
      openSocket();
      closeAfterCheck(2);
      expect(await test()).toMatchObject({ status: 'queued' });
      expect(frames).toHaveLength(1);
      await expectNoRelay();
    }, 20_000);
  });

  // #14401: main pushed these inside the result's transaction, where a lease is never read.
  describe('a follow-up command delivered after its result has committed (#14401)', () => {
    const queueFollowUp = async () => {
      const queued = await withSystemDbAccessContext(() =>
        queueCommandForExecution(relay, 'collect_audit_policy', {}, { preferHeartbeat: false, deferDelivery: true }));
      return { id: queued.command!.id, deliver: queued.deliver! };
    };
    const row = async (id: string) =>
      (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;

    it('agent connected here: written to its socket, with no Redis command', async () => {
      openSocket();
      const { id, deliver } = await queueFollowUp();
      const { commands } = await redisCommandsOf(deliver);
      expect(commands).toEqual([]);
      expect(frames.map((frame) => JSON.parse(frame))).toMatchObject([{ id, type: 'collect_audit_policy', payload: {} }]);
      expect(await row(id)).toMatchObject({ status: 'sent' });
      await expectNoRelay();
    }, 20_000);

    it('agent connected nowhere: one lease read, and the command waits for the heartbeat as on main', async () => {
      await getTestRedis().del(`agent-presence:${agentId}`);
      const { id, deliver } = await queueFollowUp();
      const { commands } = await redisCommandsOf(deliver);
      expect(commands).toEqual([`get agent-presence:${agentId}`]);
      expect(frames).toEqual([]);
      expect(await row(id)).toMatchObject({ status: 'pending', executedAt: null });
      await expectNoRelay();
    }, 20_000);
  });

  describe('Wake-on-LAN', () => {
    const prepare = async () => {
      const prepared = await withSystemDbAccessContext(() => dispatchWake(target, userId));
      if (!prepared.ok) throw new Error(`not prepared: ${prepared.code}`);
      return prepared;
    };
    const attempts = () => getTestDb().select().from(deviceWakeAttempts).where(eq(deviceWakeAttempts.deviceId, target));
    const command = async (id: string) =>
      (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;

    it('a relay whose socket closes after it was chosen: main\'s answer and records, with no Redis command and no relay', async () => {
      openSocket();
      closeAfterCheck(1);
      const prepared = await prepare();
      const { result, commands } = await redisCommandsOf(prepared.deliver);
      expect(result).toEqual({
        ok: false, code: 'WS_SEND_FAILED', message: 'Relay agent went offline before the command could be sent. Try again.',
      });
      expect(commands).toEqual([]);
      expect(frames).toEqual([]);
      await expectNoRelay();
      // Main's pair with one process: a closed attempt, the command back for the heartbeat.
      expect(await attempts()).toMatchObject([{ outcome: 'send_failed' }]);
      expect(await command(prepared.commandId)).toMatchObject({ status: 'pending', executedAt: null });
    }, 20_000);

    it('a relay whose socket closes right after the final check has already been written: sent, never unconfirmed', async () => {
      openSocket();
      closeAfterCheck(2);
      const prepared = await prepare();
      const result = await prepared.deliver();
      expect(result).toMatchObject({ ok: true, wakeAttemptId: prepared.wakeAttemptId });
      expect(result).not.toHaveProperty('delivery');
      expect(frames).toHaveLength(1);
      await expectNoRelay();
      expect(await attempts()).toMatchObject([{ outcome: 'pending' }]);
      expect(await command(prepared.commandId)).toMatchObject({ status: 'sent' });
    }, 20_000);
  });
});
