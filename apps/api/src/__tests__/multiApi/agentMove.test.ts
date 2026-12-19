/**
 * An agent that moves to another process during a remote session (#13656 W3b):
 * the session ends at once with a typed reason, and the client starts a new one
 * on the process that holds the agent now. The contract is in
 * services/remoteSessionMove.ts.
 *
 * An agent that returns to its own process in time ends nothing: that is how it
 * was with one process, and those cases are here too.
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
  Admin, API_1, API_2, docker, eventually, labelledMetric, openRedis, ownerOf, PROXY, resetRequestBudgets, SimAgent, sleep, sql, stackSettled,
  type CommandFrame,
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
const STOP_ID = /^term-stop-([0-9a-f-]{36})-\d+(?:-r\d+)?$/;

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
  /** When the socket opened: the server's periodic check of it counts from about then. */
  openedAt = 0;
  /** When each `ping` arrived: the server sends one after each periodic check of the socket that passes. */
  readonly pings: number[] = [];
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
      socket.addEventListener('open', () => { viewer.openedAt = Date.now(); if (until === 'open') settle(resolve); });
      socket.addEventListener('message', ({ data }) => {
        if (typeof data !== 'string') return;
        const frame = JSON.parse(data) as { type?: string; code?: string };
        viewer.frames.push(frame);
        if (frame.type === 'ping') {
          viewer.pings.push(Date.now());
          socket.send(JSON.stringify({ type: 'pong' }));
        }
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
  /**
   * The sessions whose shell the agent was told to stop. With slots a stop names
   * the generation that issued it, and a repeat has its own id:
   * `term-stop-<session>-<generation>-r<n>` (#14399 item 2).
   */
  const stopped = (agent: SimAgent) => commands(agent, 'terminal_stop').map((id) => STOP_ID.exec(id)?.[1] ?? id);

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
      await eventually('the old shell to be stopped', 5_000, async () => stopped(agent).includes(first.id) || undefined);
      expect([...new Set(stopped(agent))], 'the new shell keeps running').toEqual([first.id]);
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
      // Which of the two is a race: the new session ends a row whose stop the agent has not confirmed yet.
      await eventually('the old session row', 40_000, async () => /^disconnected\/(connection_lost|superseded)$/.test(sessionState(first.id)) || undefined);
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

  it.each([
    ['its old socket closed first', async (agent: SimAgent) => { agent.close(); await sleep(3_000); await agent.connect(API_1); }],
    ['the new socket replaced the old one', async (agent: SimAgent) => { await agent.connect(API_1); }],
  ])('an agent that returns to the same process within the grace: terminal, desktop WebSocket and tunnel survive, and input flows (%s)', async (_name, reconnect) => {
    const agent = await agentOn(API_1);
    const terminal = await openSession(PROXY, agent, 'terminal');
    const desktop = await openSession(PROXY, agent, 'desktop');
    const start = await eventually('the stream start', 5_000, async () => commands(agent, 'desktop_stream_start')[0]);
    agent.send({ type: 'command_result', commandId: start, status: 'completed', result: { sessionId: desktop.id, screenWidth: 800, screenHeight: 600 } });
    await eventually('the desktop', 5_000, async () => desktop.viewer.frames.some(({ type }) => type === 'connected') || undefined);
    const tunnel = await openVnc(PROXY, agent);
    await reconnect(agent);
    await online(agent);
    terminal.viewer.socket.send(JSON.stringify({ type: 'data', data: 'ls' }));
    desktop.viewer.socket.send(JSON.stringify({ type: 'input', event: { type: 'mouse_move', x: 1, y: 1 } }));
    tunnel.viewer.socket.send(new Uint8Array([1, 2, 3]));
    await eventually('the terminal input', 5_000, async () => commands(agent, 'terminal_data')[0]);
    await eventually('the desktop input', 5_000, async () => commands(agent, 'desktop_input')[0]);
    await eventually('the tunnel data', 5_000, async () => commands(agent, 'tunnel_data')[0]);
    // Past the grace, so that nothing is still waiting to end them.
    await sleep(11_000);
    for (const { viewer } of [terminal, desktop, tunnel]) expect(viewer.closed).toBeNull();
    expect([...commands(agent, 'terminal_stop'), ...commands(agent, 'tunnel_close'), ...commands(agent, 'desktop_stream_stop')]).toEqual([]);
    expect(sessionState(terminal.id)).toBe('active/');
    expect(tunnelState(tunnel.id)).toBe('active/');
  }, 60_000);

  it('a proxied page waits for an agent that returns to the same process: its tunnel goes on', async () => {
    const agent = await agentOn(API_1);
    const { openPage } = proxied(agent);
    const page = await openPage();
    agent.close();
    await sleep(1_000);
    expect((await page.load()).status, 'no answer while it is away, but not the end').toBeGreaterThanOrEqual(500);
    expect(tunnelState(page.id)).toBe('active/');
    await agent.connect(API_1);
    await online(agent);
    expect((await page.load()).status).toBe(200);
    expect(tunnelState(page.id)).toBe('active/');
  }, 60_000);

  it('an agent that does not return ends its sessions after the grace, not before', async () => {
    const agent = await agentOn(API_1);
    const { viewer } = await openSession(PROXY, agent, 'terminal');
    const at = Date.now();
    agent.close();
    await viewer.movedWithin(15_000);
    expect(viewer.closed!.at - at).toBeGreaterThanOrEqual(9_500);
    expect(viewer.closed!.at - at).toBeLessThan(12_000);
  }, 60_000);

  it('a stop the agent refuses on its new process is repeated until it is done', async () => {
    const agent = await agentOn(API_1);
    const { id, viewer } = await openSession(PROXY, agent, 'terminal');
    let refused = 0;
    agent.refuse = ({ type }) => (type === 'terminal_stop' && refused++ === 0 ? 'command rejected, worker pool full' : undefined);
    await move(agent, API_2);
    await viewer.movedWithin(5_000);
    await eventually('the stop to be repeated', 30_000, async () => commands(agent, 'terminal_stop')[1]);
    expect(commands(agent, 'terminal_stop')).toEqual([
      expect.stringMatching(new RegExp(`^term-stop-${id}-\\d+$`)), expect.stringMatching(new RegExp(`^term-stop-${id}-\\d+-r\\d+$`)),
    ]);
    await sleep(15_000);
    expect(commands(agent, 'terminal_stop'), 'and not after the agent said it is done').toHaveLength(2);
  }, 90_000);

  it.each([
    ['a late failure', (id: string) => ({ commandId: `tun-open-${id}`, status: 'failed', error: 'refused' })],
    ['a late close', (id: string) => ({ commandId: `tun-closed-${id}`, status: 'completed' })],
  ])('%s of the agent does not rewrite how a tunnel ended', async (_name, frame) => {
    const agent = await agentOn(API_1);
    const id = await createTunnel(PROXY, { deviceId: agent.deviceId, type: 'vnc' });
    await move(agent, API_2);
    await becomes('the tunnel row', 5_000, () => tunnelState(id), 'disconnected/Agent disconnected');
    const end = () => value(`SELECT status || error_message || ended_at FROM tunnel_sessions WHERE id = '${id}'`);
    const before = end();
    agent.send({ type: 'command_result', ...frame(id) });
    await sleep(2_000);
    expect(end()).toBe(before);
  }, 60_000);

  it('a tunnel closed while the agent was still opening it is closed again once the agent says it is open', async () => {
    const agent = await agentOn(API_1);
    const id = await createTunnel(PROXY, { deviceId: agent.deviceId, type: 'vnc' });
    const open = await eventually('the open', 5_000, async () => commands(agent, 'tunnel_open')[0]);
    await admin.call(API_1, 'DELETE', `/tunnels/${id}`);
    await eventually('the close', 5_000, async () => commands(agent, 'tunnel_close')[0]);
    agent.send({ type: 'command_result', commandId: open, status: 'completed' });
    await eventually('the second close', 5_000, async () => commands(agent, 'tunnel_close').includes(`tun-close-${id}-late`) || undefined);
  }, 60_000);

  it('a shell is stopped even when the agent is connected nowhere for a while', async () => {
    const agent = await agentOn(API_1);
    const { id, viewer } = await openSession(PROXY, agent, 'terminal');
    agent.close();
    await viewer.movedWithin(15_000);
    await sleep(6_000);
    expect(commands(agent, 'terminal_stop')).toEqual([]);
    await agent.connect(API_2);
    await eventually('the shell to be stopped', 20_000, async () => stopped(agent).includes(id) || undefined);
  }, 60_000);

  describe('follow-ups of #14399', () => {
    /** The periodic check of a viewer socket runs every 30 s from its open (PING_INTERVAL_MS of each route). */
    const CHECK_MS = 30_000;
    const deviceStatus = (agent: SimAgent) => value(`SELECT status FROM devices WHERE id = '${agent.deviceId}'`);
    const until = (at: number) => sleep(Math.max(0, at - Date.now()));

    const stops = (base: string, result: string) => labelledMetric(base, 'breeze_agent_session_stops_total', `result="${result}"`);

    it('item 1: a periodic check inside the grace ends no session whose agent comes back to its process: terminal, desktop WebSocket and tunnel', async () => {
      // One session per process at a time: lease renewals of several sessions
      // on one process can fail on their own and end one as "Lease lost",
      // whatever this case does. Two rounds, one session on each process.
      const rounds = [
        [{ name: 'terminal', input: 'terminal_data', on: API_1 }, { name: 'desktop', input: 'desktop_input', on: API_2 }],
        [{ name: 'tunnel', input: 'tunnel_data', on: API_1 }],
      ] as const;
      /** A trial in which the server's periodic check was not seen to run: it proves nothing either way. */
      class Inconclusive extends Error {}
      const nextPing = async (viewer: Viewer, after: number, by: number) => {
        while (Date.now() < by) {
          if (viewer.closed) throw new Error(`ended while its agent was away: ${JSON.stringify(viewer.closed)}`);
          if (viewer.pings.length > after) return viewer.pings[after]!;
          await sleep(100);
        }
        return undefined;
      };
      const trial = async ({ name, input, on }: (typeof rounds)[number][number]) => {
        const agent = await agentOn(on);
        let viewer: Viewer;
        let id: string;
        if (name === 'tunnel') {
          ({ viewer, id } = await openVnc(PROXY, agent));
        } else {
          ({ viewer, id } = await openSession(PROXY, agent, name));
          if (name === 'desktop') {
            const start = await eventually('the stream start', 5_000, async () => commands(agent, 'desktop_stream_start')[0]);
            agent.send({ type: 'command_result', commandId: start, status: 'completed', result: { sessionId: id, screenWidth: 800, screenHeight: 600 } });
            await eventually('the desktop', 5_000, async () => viewer.frames.some(({ type }) => type === 'connected') || undefined);
          }
        }
        try {
          // Timed from the server's own check, not from the open: a ping
          // follows each check that passes, and the second check starts
          // CHECK_MS after the first did, so 6 s after the agent leaves at the latest.
          const first = await nextPing(viewer, 0, Date.now() + CHECK_MS + 15_000);
          if (first === undefined) throw new Inconclusive('no first check');
          await until(first + CHECK_MS - 6_000);
          const pingsBefore = viewer.pings.length;
          agent.close();
          const closedAt = Date.now();
          await eventually(`${name}: the device written offline`, 3_000, async () => deviceStatus(agent) === 'offline' || undefined);
          // The second check runs while the agent is away and the device is
          // offline, and passes: it pings. Seen, not assumed, inside the 10 s grace.
          if (await nextPing(viewer, pingsBefore, closedAt + 9_000) === undefined) throw new Inconclusive('no check while its agent was away');
          await agent.connect(on);
          await online(agent);
          if (name === 'terminal') viewer.socket.send(JSON.stringify({ type: 'data', data: 'ls' }));
          if (name === 'desktop') viewer.socket.send(JSON.stringify({ type: 'input', event: { type: 'mouse_move', x: 1, y: 1 } }));
          if (name === 'tunnel') viewer.socket.send(new Uint8Array([1, 2, 3]));
          await eventually(`${name}: the input`, 5_000, async () => commands(agent, input)[0]);
          await until(closedAt + 11_000);
          expect(viewer.closed, `${name}: ${JSON.stringify(viewer.closed)}`).toBeNull();
          expect(name === 'tunnel' ? tunnelState(id) : sessionState(id), name).toBe('active/');
        } finally {
          // Its session ends before the next trial, so each process holds one at a time.
          viewer.socket.close();
          await eventually(`${name}: its viewer closed`, 5_000, async () => viewer.closed ?? undefined);
          agent.close();
        }
      };
      const outcomes: string[] = [];
      for (const round of rounds) {
        const results = await Promise.allSettled(round.map(async (kind) => {
          // A periodic check can be skipped on main (its timer can stop for
          // reasons outside this case); such a trial is run again, at most twice.
          const skipped: string[] = [];
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try { return await trial(kind); } catch (err) {
              if (!(err instanceof Inconclusive)) throw err;
              skipped.push(err.message);
            }
          }
          throw new Error(`no conclusive trial: ${skipped.join('; ')}`);
        }));
        // Every kind's outcome, not only the first to fail.
        results.forEach((r, i) => outcomes.push(`${round[i]!.name}: ${r.status === 'fulfilled' ? 'ok' : String((r as PromiseRejectedResult).reason?.message ?? r.reason).slice(0, 240)}`));
      }
      expect(outcomes).toEqual(['terminal: ok', 'desktop: ok', 'tunnel: ok']);
    }, 480_000);

    it('item 1: a check inside the grace of an agent that then connects elsewhere: the session ends as moved, and the console starts over', async () => {
      const agent = await agentOn(API_1);
      const first = await openSession(PROXY, agent, 'terminal');
      const opened = first.viewer.openedAt;
      await until(opened + CHECK_MS - 4_000);
      agent.close();
      await eventually('the device written offline', 3_000, async () => deviceStatus(agent) === 'offline' || undefined);
      await until(opened + CHECK_MS + 2_000);
      expect(first.viewer.closed, 'not ended by the check while its agent was away').toBeNull();
      await agent.connect(API_2);
      await first.viewer.movedWithin(5_000);
      const second = await restart(() => openSession(PROXY, agent, 'terminal'));
      expect(second.viewer.closed).toBeNull();
      await becomes('the old session row', 5_000, () => sessionState(first.id), 'disconnected/connection_lost');
    }, 90_000);

    it('item 2: a stop that is repeated after its session id was taken again does not stop the new shell', async () => {
      const agent = await agentOn(API_1);
      let refusing = true;
      agent.refuse = ({ type }) => (type === 'terminal_stop' && refusing ? 'command rejected, worker pool full' : undefined);
      const { id, viewer } = await openSession(PROXY, agent, 'terminal');
      await move(agent, API_2);
      await viewer.movedWithin(5_000);
      // The refusal is answered on the agent's new process and does not cross back: the old one repeats after 10 s without an answer.
      await eventually('the old stop to be repeated', 15_000, async () => commands(agent, 'terminal_stop')[1]);
      await becomes('the old session row', 5_000, () => sessionState(id), 'disconnected/connection_lost');
      // The row's end failed after the old owner gave up the id: it stays open for a ticket.
      sql(`UPDATE remote_sessions SET status = 'active', ended_at = NULL, end_reason = NULL WHERE id = '${id}'`);
      const before = agent.received.length;
      const { ticket, slotUrl } = await admin.call<Ticket>(PROXY, 'POST', `/remote/sessions/${id}/ws-ticket`);
      const again = await Viewer.open(`${PROXY}${slotUrl ?? ''}/api/v1/remote/sessions/${id}/ws?ticket=${ticket}`, 'connected');
      viewers.push(again);
      const started = await eventually('the new shell', 5_000, async () => {
        const at = agent.received.findIndex((frame, i) => i >= before && frame.type === 'terminal_start' && frame.id.startsWith(`term-start-${id}-`));
        return at < 0 ? undefined : at;
      });
      refusing = false;
      // The old stop would be repeated within 12.5 s of its last attempt.
      await sleep(15_000);
      const later = agent.received.slice(started + 1).filter((frame) => frame.type === 'terminal_stop').map((frame) => frame.id);
      expect(later, `a stop of the old generation reached the new shell: ${agent.received.map((f) => `${f.type}:${f.id}`).join(' ')}`).toEqual([]);
      expect(again.closed).toBeNull();
      expect(sessionState(id)).toBe('active/');
    }, 90_000);

    it('item 2: a ticket that takes a newer generation and fails before it starts a shell does not keep the old shell from being stopped', async () => {
      const agent = await agentOn(API_1);
      let refusing = true;
      agent.refuse = ({ type }) => (type === 'terminal_stop' && refusing ? 'command rejected, worker pool full' : undefined);
      const { id, viewer } = await openSession(PROXY, agent, 'terminal');
      await move(agent, API_2);
      await viewer.movedWithin(5_000);
      await eventually('the old stop to be repeated', 15_000, async () => commands(agent, 'terminal_stop')[1]);
      await becomes('the old session row', 5_000, () => sessionState(id), 'disconnected/connection_lost');
      // A ticket minted while the row was open and redeemed after it ended: its
      // upgrade takes the next generation, then validation refuses it.
      sql(`UPDATE remote_sessions SET status = 'active', ended_at = NULL, end_reason = NULL WHERE id = '${id}'`);
      const { ticket, slotUrl } = await admin.call<Ticket>(PROXY, 'POST', `/remote/sessions/${id}/ws-ticket`);
      sql(`UPDATE remote_sessions SET status = 'disconnected', ended_at = now(), end_reason = 'connection_lost' WHERE id = '${id}'`);
      const generation = async () => Number(await redis.get(`remote:ws:{terminal:${id}}:generation`));
      const reservedBefore = await generation();
      const seen = agent.received.length;
      await expect(Viewer.open(`${PROXY}${slotUrl ?? ''}/api/v1/remote/sessions/${id}/ws?ticket=${ticket}`, 'connected')).rejects.toThrow();
      expect(await generation(), 'the refused ticket took a generation').toBe(reservedBefore + 1);
      expect(agent.received.slice(seen).filter((frame) => frame.type === 'terminal_start'), 'it started no shell').toEqual([]);
      const before = commands(agent, 'terminal_stop').length;
      refusing = false;
      // The old stop goes on: within the 10 s answer wait (and a quarter more) of its last attempt.
      await eventually('the old stop repeated after the refused ticket', 30_000, async () => commands(agent, 'terminal_stop').length > before || undefined);
      expect(commands(agent, 'terminal_stop').at(-1)).toMatch(new RegExp(`^term-stop-${id}-\\d+-r\\d+$`));
    }, 90_000);

    it('item 3: past one agent\'s share of stops, a close still reaches the agent through its new process', async () => {
      const agent = await agentOn(API_1);
      // One more than AGENT_STOP_MAX_PENDING_PER_AGENT.
      const count = 501;
      const ids: string[] = [];
      // 501 requests in well under a minute: past the admin's request budget of 600 a minute
      // with the rest of this file, and inside the next file's minute (#14469 Multi-API run).
      await resetRequestBudgets();
      for (let i = 0; i < count; i += 1) ids.push(await createTunnel(VIA_1, { deviceId: agent.deviceId, type: 'vnc' }));
      await resetRequestBudgets();
      tunnels.splice(0);
      const overflow = await stops(API_1, 'overflow');
      const confirmed = await stops(API_1, 'confirmed');
      // The agent takes them without answering for now, so that they all wait for its answer at once.
      let answering = false;
      agent.silent = ({ type }) => type === 'tunnel_close' && !answering;
      await move(agent, API_2);
      const closed = () => new Set(commands(agent, 'tunnel_close').map((cmd) => /^tun-close-([0-9a-f-]{36})/.exec(cmd)?.[1]));
      await eventually('every tunnel closed on the agent', 60_000, async () => {
        const missing = ids.filter((tunnel) => !closed().has(tunnel));
        if (missing.length > 0) throw new Error(`${missing.length} not closed`);
        return true;
      });
      // Sent once through the agent's new process; the agent took it, as it took the others.
      expect(await stops(API_1, 'overflow'), 'one of them past the share').toBe(overflow + 1);
      // The tracked ones are repeated until the agent says they are done; none is left for the next case.
      answering = true;
      await eventually('the tracked closes confirmed', 30_000, async () => {
        const now = await stops(API_1, 'confirmed');
        if (now < confirmed + count - 1) throw new Error(`${now - confirmed} confirmed`);
        return true;
      });
    }, 180_000);
  });
});

