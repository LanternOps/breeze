/**
 * Viewer tickets on two real API processes (#13656 W3a1). The stack mints V3
 * tickets (docker/docker-compose.multi-api.test.yml). Viewers here dial a
 * process directly; a proxy that takes them to the owner is W3a2.
 */
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, isReady, metric, openRedis, ownerOf, SimAgent } from './stack';

interface Ticket { ticket: string; expiresInSeconds: number; slotUrl?: string }

const PROCESSES = [
  { name: 'api-1', owner: API_1, other: API_2 },
  { name: 'api-2', owner: API_2, other: API_1 },
];
/**
 * How long a process must have watched the other one before it refuses a ticket
 * that names no owner: UNSUPPORTED_TOPOLOGY_GRACE_MS, one check and a margin.
 */
const PEER_PROVEN_AFTER_MS = 55_000;
const terminalPath = (sessionId: string, ticket: string) => `/api/v1/remote/sessions/${sessionId}/ws?ticket=${ticket}`;

/** The HTTP status that answers a WebSocket upgrade which must be refused (the body never reaches the wire). */
function refusedUpgrade(base: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, {
      headers: {
        connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from(randomUUID().slice(0, 16)).toString('base64'),
        // Tickets are bound to the minting user agent, here Node's fetch.
        'user-agent': 'node',
      },
      timeout: 15_000,
    });
    req.on('upgrade', (_res, socket) => { socket.destroy(); reject(new Error(`${base} accepted the upgrade`)); });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('timeout', () => req.destroy(new Error('no answer to the upgrade')));
    req.on('error', reject);
    req.end();
  });
}

/** The refusals here answer 401; the process counts why. */
const refusals = (base: string, reason: string) =>
  metric(base, `breeze_remote_ticket_owner_refusals_total{reason="${reason}"}`);

/** Open the viewer socket and wait for the frame that says the session is up. */
async function openViewer(base: string, path: string): Promise<WebSocket> {
  const socket = new WebSocket(`${base.replace(/^http/, 'ws')}${path}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no connected frame')), 15_000);
    const fail = (why: string) => { clearTimeout(timer); reject(new Error(`viewer socket on ${base}: ${why}`)); };
    socket.addEventListener('error', () => fail('failed'));
    socket.addEventListener('close', (event) => fail(`closed with ${event.code} ${event.reason}`));
    socket.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data)) as { type?: string };
      if (frame.type === 'connected') { clearTimeout(timer); resolve(); }
    });
  });
  return socket;
}

describe('viewer tickets on two real API processes', () => {
  let redis: Redis;
  let admin: Admin;
  let key: string;
  let bothReadyAt = 0;
  const agents: SimAgent[] = [];
  const viewers: WebSocket[] = [];
  const sessions: string[] = [];

  async function slotOf(instanceId: string): Promise<string | null | undefined> {
    const raw = await redis.get(`agent-relay-shard:${instanceId}`);
    return raw ? (JSON.parse(raw) as { slot?: string | null }).slot : undefined;
  }

  /** An agent on `owner`, and a terminal session on its device. */
  async function terminalOn(owner: string) {
    const agent = await SimAgent.enroll(owner, key);
    agents.push(agent);
    await agent.connect(owner);
    const instanceId = await eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
    const session = await eventually('a session on the online device', 10_000, () =>
      admin.call<{ id: string }>(owner, 'POST', '/remote/sessions', { deviceId: agent.deviceId, type: 'terminal' }, [200, 201]));
    sessions.push(session.id);
    const mint = (base: string) => admin.call<Ticket>(base, 'POST', `/remote/sessions/${session.id}/ws-ticket`);
    return { agent, instanceId, sessionId: session.id, mint };
  }

  beforeAll(async () => {
    redis = openRedis();
    for (const base of [API_1, API_2]) {
      // The smoke file may just have restarted api-2.
      await eventually(`${base}/ready`, 120_000, async () => (await isReady(base)) || undefined);
    }
    bothReadyAt = Date.now();
    admin = await Admin.login(API_1);
    key = await admin.enrollmentKey(API_1);
  });

  // One user may hold five sessions, so no test leaves one open.
  afterEach(async () => {
    for (const viewer of viewers.splice(0)) viewer.close();
    // 400: closing the viewer has ended it already.
    for (const id of sessions.splice(0)) await admin.call(API_1, 'POST', `/remote/sessions/${id}/end`, {}, [200, 400]);
    for (const agent of agents.splice(0)) agent.close();
  });

  afterAll(async () => { await redis?.quit(); });

  it('the registry lists both processes with their slots', async () => {
    const ids = await redis.smembers('api-instances');
    const slots = (await Promise.all(ids.map(slotOf))).filter((slot) => slot !== undefined);
    expect(new Set(slots)).toEqual(new Set(['api-1', 'api-2']));
  });

  it.each(PROCESSES)('a ticket for an agent on $name is refused by the other process and accepted by the owner', async ({ name, owner, other }) => {
    const { agent, instanceId, sessionId, mint } = await terminalOn(owner);
    expect(await slotOf(instanceId)).toBe(name);
    expect(await redis.smembers('api-instances')).toContain(instanceId);

    // Minted where the agent is not: the answer still says where to go.
    const issued = await mint(other);
    expect(issued.slotUrl).toBe(`/i/${name}`);
    expect(JSON.parse((await redis.get(`remote:ws_ticket:${issued.ticket}`))!)).toMatchObject({
      version: 3, ownerInstanceId: instanceId, slot: name,
    });

    const path = terminalPath(sessionId, issued.ticket);
    const before = await refusals(other, 'owner_mismatch');
    expect(await refusedUpgrade(other, path)).toBe(401);
    expect(await refusals(other, 'owner_mismatch')).toBe(before + 1);
    expect(await redis.exists(`remote:ws_ticket:${issued.ticket}`), 'the refusal consumed the ticket').toBe(0);
    expect(await refusedUpgrade(owner, path)).toBe(401);

    viewers.push(await openViewer(owner, terminalPath(sessionId, (await mint(other)).ticket)));
    await eventually('terminal_start on the agent', 5_000, async () => agent.received.some((c) => c.type === 'terminal_start') || undefined);
  });

  it('a ticket minted before the agent reconnects is refused by the same process', async () => {
    const { agent, sessionId, mint } = await terminalOn(API_1);
    const { ticket } = await mint(API_1);
    const before = await redis.get(`agent-presence:${agent.agentId}`);
    await agent.connect(API_1);
    await eventually('the lease to name the new socket', 5_000, async () =>
      (await redis.get(`agent-presence:${agent.agentId}`)) !== before || undefined);
    const refused = await refusals(API_1, 'generation_mismatch');
    expect(await refusedUpgrade(API_1, terminalPath(sessionId, ticket))).toBe(401);
    expect(await refusals(API_1, 'generation_mismatch')).toBe(refused + 1);
    viewers.push(await openViewer(API_1, terminalPath(sessionId, (await mint(API_1)).ticket)));
  });

  it('a V2 ticket from a process of an older release is refused while two processes are live, even by the owner, and not spent', async () => {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, bothReadyAt + PEER_PROVEN_AFTER_MS - Date.now())));
    const { sessionId, mint } = await terminalOn(API_2);
    const { ticket } = await mint(API_2);
    const ticketKey = `remote:ws_ticket:${ticket}`;
    const { ownerInstanceId: _i, ownerConnectionToken: _t, ownerEpoch: _e, slot: _s, ...rest } =
      JSON.parse((await redis.get(ticketKey))!) as Record<string, unknown>;
    await redis.setex(ticketKey, 60, JSON.stringify({ ...rest, version: 2 }));
    const before = await refusals(API_2, 'not_sole_instance');
    expect(await refusedUpgrade(API_2, terminalPath(sessionId, ticket))).toBe(401);
    expect(await refusals(API_2, 'not_sole_instance')).toBe(before + 1);
    expect(await redis.exists(ticketKey), 'nothing is wrong with the ticket itself').toBe(1);
    viewers.push(await openViewer(API_2, terminalPath(sessionId, (await mint(API_2)).ticket)));
  }, 120_000);
});
