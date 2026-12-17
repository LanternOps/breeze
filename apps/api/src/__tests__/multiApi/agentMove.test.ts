/**
 * An agent that moves to another process during a remote session (#13656 W3b):
 * the session ends at once with a typed reason, and the client starts a new one
 * on the process that holds the agent now. The contract is in
 * services/remoteSessionMove.ts.
 *
 * The client here is the web console: a signed-in administrator, who sends a
 * request where it always did, follows a typed refusal once, and after a typed
 * end starts over with the waits of apps/web/src/lib/agentMoved.ts. Nothing of
 * the old session is used again.
 */
import { spawn } from 'node:child_process';
import { request, type IncomingHttpHeaders } from 'node:http';
import type Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Admin, API_1, API_2, docker, eventually, openRedis, ownerOf, PROXY, SimAgent, sleep, sql, stackSettled, type CommandFrame,
} from './stack';

const VIA_1 = `${PROXY}/i/api-1`;
const VIA_2 = `${PROXY}/i/api-2`;
const MOVES = [
  { from: 'api-1', to: 'api-2', old: API_1, next: API_2, viaOld: VIA_1 },
  { from: 'api-2', to: 'api-1', old: API_2, next: API_1, viaOld: VIA_2 },
];
const AGENT_MOVED_CLOSE_CODE = 4043;
/** The web console's waits before each attempt of a restart, in ms. */
const RESTART_WAITS_MS = [1_000, 2_000, 4_000, 8_000];
const TARGET = '10.77.0.10';

interface Ticket { ticket: string; slotUrl?: string }
interface Refusal { code?: string; slotUrl?: string; error?: string }
interface Raw { status: number; headers: IncomingHttpHeaders; body: string }

function get(url: string, headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    // Tickets are bound to the minting user agent, here Node's fetch.
    const req = request(url, { headers: { 'user-agent': 'node', ...headers }, timeout: 15_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`no answer from ${url}`)));
    req.on('error', reject);
    req.end();
  });
}

/** The single value of a query, as the database owner. */
const value = (query: string) => docker('exec', 'breeze-multi-api-postgres', 'psql', '-U', 'breeze', '-d', 'breeze', '-tAc', query);

/** An open viewer socket that remembers what the server said and how it ended. */
class Viewer {
  readonly frames: Array<{ type?: string; code?: string }> = [];
  closed: { code: number; reason: string; at: number } | null = null;
  private constructor(readonly socket: WebSocket) {}

  static async open(url: string, until: 'open' | 'connected'): Promise<Viewer> {
    const viewer = new Viewer(new WebSocket(url.replace(/^http/, 'ws')));
    const { socket } = viewer;
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('close', ({ code, reason }) => { viewer.closed = { code, reason, at: Date.now() }; });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the viewer socket was not up in time')), 15_000);
      const settle = (done: () => void) => { clearTimeout(timer); done(); };
      socket.addEventListener('error', () => settle(() => reject(new Error('the viewer socket failed'))));
      socket.addEventListener('close', ({ code }) => settle(() => reject(new Error(`the viewer socket closed with ${code}`))));
      socket.addEventListener('open', () => { if (until === 'open') settle(resolve); });
      socket.addEventListener('message', ({ data }) => {
        if (typeof data !== 'string') return;
        const frame = JSON.parse(data) as { type?: string; code?: string };
        viewer.frames.push(frame);
        if (frame.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
        if (frame.type === 'connected') settle(resolve);
      });
    });
    return viewer;
  }

  /** The typed end of a move, within `ms`. */
  async movedWithin(ms: number): Promise<void> {
    await eventually('the typed close', ms, async () => this.closed ?? undefined);
    expect(this.closed).toMatchObject({ code: AGENT_MOVED_CLOSE_CODE, reason: 'agent_moved' });
    expect(this.frames).toContainEqual(expect.objectContaining({ type: 'error', code: 'AGENT_MOVED' }));
  }
}

describe('an agent that moves during a remote session, on two real API processes', () => {
  let redis: Redis;
  let admin: Admin;
  let key: string;
  const agents: SimAgent[] = [];
  const viewers: Viewer[] = [];
  const sessions: string[] = [];
  const tunnels: string[] = [];

  const commands = (agent: SimAgent, type: string) => agent.received.filter((frame) => frame.type === type).map((frame) => frame.id);

  async function agentOn(owner: string): Promise<SimAgent> {
    const agent = await SimAgent.enroll(owner, key);
    agents.push(agent);
    await agent.connect(owner);
    await online(agent);
    sql(`UPDATE devices SET revocation_lease_protocol_version = 1, desktop_fence_protocol_version = 1, consent_prompt_protocol_version = 2 WHERE id = '${agent.deviceId}'`);
    return agent;
  }

  async function online(agent: SimAgent): Promise<void> {
    await eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
    await eventually('the device to be online', 10_000, async () =>
      (await admin.call<{ status: string }>(API_1, 'GET', `/devices/${agent.deviceId}`)).status === 'online' || undefined);
  }

  /** The agent's socket drops and it connects to `next`, as after a restart of its process. Answers when that began. */
  async function move(agent: SimAgent, next: string): Promise<number> {
    const at = Date.now();
    agent.close();
    await agent.connect(next);
    return at;
  }

  /** One request of the web console, followed once. */
  async function follow(first: string, method: 'POST', route: string, body?: unknown): Promise<Response> {
    const res = await admin.request(first, method, route, body);
    if (res.status !== 409) return res;
    const { code, slotUrl } = await res.clone().json() as Refusal;
    return code === 'AGENT_ON_OTHER_SLOT' && slotUrl ? admin.request(`${PROXY}${slotUrl}`, method, route, body) : res;
  }

  /** Start over until it works, with the web console's waits. */
  async function restart<T>(attempt: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (const wait of RESTART_WAITS_MS) {
      await sleep(wait);
      try { return await attempt(); } catch (err) { last = err; }
    }
    throw last;
  }

  async function openSession(entry: string, agent: SimAgent, type: 'terminal' | 'desktop'): Promise<{ id: string; viewer: Viewer }> {
    const created = await admin.call<{ id: string }>(entry, 'POST', '/remote/sessions', { deviceId: agent.deviceId, type }, [201]);
    sessions.push(created.id);
    const { ticket, slotUrl } = await admin.call<Ticket>(entry, 'POST', `/remote/sessions/${created.id}/ws-ticket`);
    const route = type === 'terminal' ? 'remote/sessions' : 'desktop-ws';
    const viewer = await Viewer.open(
      `${PROXY}${slotUrl ?? ''}/api/v1/${route}/${created.id}/ws?ticket=${ticket}`, type === 'terminal' ? 'connected' : 'open');
    viewers.push(viewer);
    return { id: created.id, viewer };
  }

  async function createTunnel(entry: string, body: unknown): Promise<string> {
    const res = await follow(entry, 'POST', '/tunnels', body);
    if (res.status !== 201) throw new Error(`tunnel create: HTTP ${res.status} ${await res.text()}`);
    const { id } = await res.json() as { id: string };
    tunnels.push(id);
    return id;
  }

  async function openVnc(entry: string, agent: SimAgent): Promise<{ id: string; viewer: Viewer }> {
    const id = await createTunnel(entry, { deviceId: agent.deviceId, type: 'vnc' });
    const { ticket: { ticket, slotUrl } } = await admin.call<{ ticket: Ticket }>(entry, 'POST', `/tunnels/${id}/ws-ticket`);
    const viewer = await Viewer.open(`${PROXY}${slotUrl ?? ''}/api/v1/tunnel-ws/${id}/ws?ticket=${ticket}`, 'connected');
    viewers.push(viewer);
    return { id, viewer };
  }

  const sessionState = (id: string) => value(`SELECT status || '/' || COALESCE(end_reason, '') FROM remote_sessions WHERE id = '${id}'`);
  const tunnelState = (id: string) => value(`SELECT status || '/' || COALESCE(error_message, '') FROM tunnel_sessions WHERE id = '${id}'`);
  const becomes = (what: string, ms: number, read: () => string, expected: string) =>
    eventually(what, ms, async () => { const now = read(); if (now !== expected) throw new Error(`it is ${now}`); return true; });

  beforeAll(async () => {
    redis = openRedis();
    await stackSettled();
    admin = await Admin.login(API_1);
    key = await admin.enrollmentKey(API_1);
    const { data: [site] } = await admin.call<{ data: Array<{ orgId: string }> }>(API_1, 'GET', '/orgs/sites');
    await admin.call(API_1, 'POST', `/tunnels/allowlist?orgId=${site!.orgId}`, { direction: 'destination', pattern: `${TARGET}/32:80` }, [201, 409]);
    sql(`UPDATE partners SET settings = COALESCE(settings, '{}'::jsonb) || '{"networkProxy":{"dedicatedTunnelOrigin":false}}'::jsonb`);
  });

  // One user may hold five sessions and open ten viewer sockets of a kind a minute.
  afterEach(async () => {
    for (const viewer of viewers.splice(0)) viewer.socket.close();
    for (const id of sessions.splice(0)) await admin.call(API_1, 'POST', `/remote/sessions/${id}/end`, {}, [200, 400]);
    for (const id of tunnels.splice(0)) await admin.call(API_1, 'DELETE', `/tunnels/${id}`);
    for (const agent of agents.splice(0)) agent.close();
    const limits = await redis.keys('*ws:conn:*');
    if (limits.length > 0) await redis.del(limits);
  });

  afterAll(async () => { await redis?.quit(); });

  describe.each(MOVES)('from $from to $to', ({ old, next, viaOld }) => {
    it('forced agent reconnect mid-terminal: the viewer is back on a new session within 5 s', async () => {
      const agent = await agentOn(old);
      const first = await openSession(PROXY, agent, 'terminal');
      const at = await move(agent, next);
      await first.viewer.movedWithin(5_000);
      const second = await restart(() => openSession(PROXY, agent, 'terminal'));
      expect(Date.now() - at).toBeLessThan(5_000);
      expect(second.id).not.toBe(first.id);

      // The agent keeps its shells when its socket drops, so the old one must be stopped through the new owner.
      await eventually('the old shell to be stopped', 5_000, async () => commands(agent, 'terminal_stop').includes(`term-stop-${first.id}`) || undefined);
      expect(commands(agent, 'terminal_stop'), 'the new shell keeps running').toEqual([`term-stop-${first.id}`]);
      await becomes('the old session row', 5_000, () => sessionState(first.id), 'disconnected/connection_lost');
      expect(sessionState(second.id)).toBe('active/');
      expect(second.viewer.closed).toBeNull();
    });

    it('forced agent reconnect mid-desktop: back on a new session within 5 s', async () => {
      const agent = await agentOn(old);
      let stopping = '';
      agent.respond = ({ id, type }: CommandFrame) => (type === 'desktop_stream_stop'
        ? JSON.stringify({ sessionId: stopping, finalizationId: id, outcome: 'already_absent' }) : undefined);
      const first = await openSession(PROXY, agent, 'desktop');
      await eventually('the stream start', 5_000, async () => commands(agent, 'desktop_stream_start')[0]);
      stopping = first.id;
      const at = await move(agent, next);
      await first.viewer.movedWithin(5_000);
      const second = await restart(() => openSession(PROXY, agent, 'desktop'));
      expect(Date.now() - at).toBeLessThan(5_000);
      expect(second.id).not.toBe(first.id);
      await eventually('the new stream start', 5_000, async () => commands(agent, 'desktop_stream_start')[1]);
      await eventually('the old stream stop', 10_000, async () => commands(agent, 'desktop_stream_stop')[0]);
      await becomes('the old session row', 40_000, () => sessionState(first.id), 'disconnected/connection_lost');
      expect(second.viewer.closed).toBeNull();
    }, 90_000);

    it('forced agent reconnect mid-tunnel: back on a new tunnel within 5 s', async () => {
      const agent = await agentOn(old);
      const first = await openVnc(PROXY, agent);
      const at = await move(agent, next);
      await first.viewer.movedWithin(5_000);
      const second = await restart(() => openVnc(PROXY, agent));
      expect(Date.now() - at).toBeLessThan(5_000);
      expect(second.id).not.toBe(first.id);
      await becomes('the old tunnel row', 5_000, () => tunnelState(first.id), 'disconnected/Agent disconnected');
      await eventually('the old tunnel to be closed on the agent', 5_000, async () => commands(agent, 'tunnel_close')[0]);
      expect(second.viewer.closed).toBeNull();
    });

    const proxied = (agent: SimAgent) => {
      agent.respond = ({ type }) => (type === 'http_request' ? JSON.stringify({
        status: 200, headers: { 'Content-Type': ['text/plain'] }, bodyB64: Buffer.from('device page').toString('base64'),
      }) : undefined);
      const create = () => createTunnel(PROXY, { deviceId: agent.deviceId, type: 'proxy', targetHost: TARGET, targetPort: 80 });
      const openPage = async (existing?: string) => {
        const id = existing ?? await create();
        const { url } = await admin.call<{ url: string }>(PROXY, 'POST', `/tunnels/${id}/http-ticket`);
        const entered = await get(`${PROXY}${url}`);
        expect(entered.status, entered.body).toBe(302);
        const cookie = (entered.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
        const load = () => get(`${PROXY}${entered.headers.location}`, { cookie });
        const page = await load();
        if (page.status !== 200) throw new Error(`the proxied page answered ${page.status} ${page.body}`);
        return { id, load };
      };
      return { create, openPage };
    };

    it('a proxied page that was not open yet when the agent moved opens on its new process', async () => {
      const agent = await agentOn(old);
      const { create, openPage } = proxied(agent);
      const id = await create();
      await move(agent, next);
      await online(agent);
      await openPage(id);
      expect(tunnelState(id)).toBe('active/');
    });

    it('a proxied page is open again through a new tunnel within 10 s', async () => {
      const agent = await agentOn(old);
      const { openPage } = proxied(agent);
      const first = await openPage();
      const at = await move(agent, next);
      // The page's own poll, every 5 s.
      let reason = '';
      while (!reason) {
        await sleep(5_000);
        const row = await admin.call<{ status: string; errorMessage: string | null }>(PROXY, 'GET', `/tunnels/${first.id}`);
        if (row.status === 'disconnected') reason = row.errorMessage ?? 'none';
        else if (Date.now() - at > 20_000) throw new Error(`the tunnel is still ${row.status}`);
      }
      expect(reason).toBe('agent_moved');
      const second = await restart(() => openPage());
      expect(Date.now() - at).toBeLessThan(10_000);
      expect(second.id).not.toBe(first.id);
      const stale = await first.load();
      expect(stale.status, 'nothing of the old tunnel is served again, and it says why').toBe(409);
      expect(stale.body).toContain('open it again from Breeze');
    }, 60_000);

    it('a tunnel nobody has opened yet ends at once and is closed on the agent', async () => {
      const agent = await agentOn(old);
      const id = await createTunnel(PROXY, { deviceId: agent.deviceId, type: 'vnc' });
      await move(agent, next);
      await becomes('the tunnel row', 5_000, () => tunnelState(id), 'disconnected/Agent disconnected');
      await eventually('tunnel_close on the agent', 35_000, async () => commands(agent, 'tunnel_close')[0]);
    }, 60_000);

    it('a move between check and insert leaves no open row, and the one repeat opens on the new owner', async () => {
      const agent = await agentOn(old);
      const waiting = () => value("SELECT count(*) FROM pg_locks WHERE relation = 'tunnel_sessions'::regclass AND NOT granted");
      // Holds back the insert of the tunnel row, after the route has found the agent here.
      const lock = spawn('docker', ['exec', '-i', 'breeze-multi-api-postgres', 'psql', '-U', 'breeze', '-d', 'breeze']);
      try {
        lock.stdin.write('BEGIN; LOCK TABLE tunnel_sessions IN SHARE MODE;\n');
        await eventually('the lock', 5_000, async () =>
          value("SELECT count(*) FROM pg_locks WHERE relation = 'tunnel_sessions'::regclass AND mode = 'ShareLock' AND granted") !== '0' || undefined);
        const creating = admin.request(viaOld, 'POST', '/tunnels', { deviceId: agent.deviceId, type: 'vnc' });
        await eventually('the insert to wait', 10_000, async () => waiting() !== '0' || undefined);
        await move(agent, next);
        await eventually('the new lease', 5_000, () => ownerOf(redis, agent.agentId));
        lock.stdin.end('COMMIT;\n');
        const res = await creating;
        const refusal = await res.json() as Refusal;
        expect({ status: res.status, code: refusal.code }).toEqual({ status: 409, code: 'AGENT_ON_OTHER_SLOT' });
        expect(value(`SELECT string_agg(status::text, ',') FROM tunnel_sessions WHERE device_id = '${agent.deviceId}'`)).toBe('failed');
        const repeated = await admin.request(`${PROXY}${refusal.slotUrl}`, 'POST', '/tunnels', { deviceId: agent.deviceId, type: 'vnc' });
        expect(repeated.status).toBe(201);
        tunnels.push((await repeated.json() as { id: string }).id);
      } finally {
        lock.kill();
      }
    }, 60_000);
  });

  it('a WebRTC session goes on: its media does not pass through the API', async () => {
    const agent = await agentOn(API_1);
    const { id } = await admin.call<{ id: string }>(PROXY, 'POST', '/remote/sessions', { deviceId: agent.deviceId, type: 'desktop' }, [201]);
    sessions.push(id);
    const offered = await follow(PROXY, 'POST', `/remote/sessions/${id}/offer`, { offer: 'v=0\r\n' });
    expect(offered.status, await offered.clone().text()).toBe(200);
    const before = sessionState(id);
    await move(agent, API_2);
    await sleep(6_000);
    expect(sessionState(id)).toBe(before);
    expect(commands(agent, 'stop_desktop')).toEqual([]);
  });

  it('a superseded socket does not pass the setup guard, and its sessions end when it is found superseded', async () => {
    const agent = await agentOn(API_1);
    const { viewer } = await openSession(PROXY, agent, 'terminal');
    // The old socket stays open: its process learns of the move at its next lease check.
    await agent.connect(API_2);
    await viewer.movedWithin(45_000);
    const res = await admin.request(VIA_1, 'POST', '/tunnels', { deviceId: agent.deviceId, type: 'vnc' });
    expect({ status: res.status, ...await res.json() as Refusal }).toMatchObject({ status: 409, code: 'AGENT_ON_OTHER_SLOT', slotUrl: '/i/api-2' });
  }, 90_000);

  it('an agent that reconnects to the same process ends its sessions there too', async () => {
    const agent = await agentOn(API_1);
    const first = await openSession(PROXY, agent, 'terminal');
    await agent.connect(API_1);
    await first.viewer.movedWithin(5_000);
    await eventually('the old shell to be stopped', 5_000, async () => commands(agent, 'terminal_stop').includes(`term-stop-${first.id}`) || undefined);
    const second = await restart(() => openSession(PROXY, agent, 'terminal'));
    expect(second.viewer.closed).toBeNull();
  });

  it('a shell is stopped even when the agent is connected nowhere for a while', async () => {
    const agent = await agentOn(API_1);
    const { id, viewer } = await openSession(PROXY, agent, 'terminal');
    agent.close();
    await viewer.movedWithin(5_000);
    await sleep(6_000);
    expect(commands(agent, 'terminal_stop')).toEqual([]);
    await agent.connect(API_2);
    await eventually('the shell to be stopped', 20_000, async () => commands(agent, 'terminal_stop').includes(`term-stop-${id}`) || undefined);
  }, 60_000);
});
