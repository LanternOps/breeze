/**
 * Slot routes on two real API processes (#13656 W3a2): whatever process the
 * proxy would have picked, a remote session is set up and opened on the one
 * that holds the agent's socket. The contract is in services/apiSlots.ts.
 *
 * The client here does what the web app and the viewer do: it sends a request
 * where it always did, repeats it once under the slot URL of a typed refusal,
 * and opens a ticket under the slot URL that came with it. To make "the wrong
 * process" certain and not a matter of the proxy's pick, the first request goes
 * through the slot route of the process that does not hold the agent. All of a
 * viewer's requests go through the proxy: a ticket is bound to its address.
 */
import { randomUUID } from 'node:crypto';
import { request, type IncomingHttpHeaders } from 'node:http';
import type Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Admin, API_1, API_2, API_2_CONTAINER, docker, eventually, metric, openRedis, ownerOf, PROXY, SimAgent, sql, stackSettled,
} from './stack';

/** The two processes as a client reaches them, through the proxy. */
const VIA_1 = `${PROXY}/i/api-1`;
const VIA_2 = `${PROXY}/i/api-2`;
const SIDES = [
  { name: 'api-1', owner: API_1, other: VIA_2 },
  { name: 'api-2', owner: API_2, other: VIA_1 },
];
const TUNNEL_SUFFIX = 'multi-api-tunnel.test';
/** A LAN address nothing answers on; the agent is simulated. */
const TARGET = '10.77.0.9';
/** Tickets are bound to the minting user agent, here Node's fetch. */
const USER_AGENT = 'node';

interface Ticket { ticket: string; slotUrl?: string }
interface Refusal { code?: string; slotUrl?: string; retryable?: boolean; error?: string }
interface Raw { status: number; headers: IncomingHttpHeaders; body: string }

/** One request without fetch's rules, which would not let a test set Host. */
function raw(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers: { 'user-agent': USER_AGENT, ...headers }, timeout: 15_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: 101, headers: res.headers, body: '' }); });
    req.on('timeout', () => req.destroy(new Error(`no answer from ${url}`)));
    req.on('error', reject);
    req.end();
  });
}

const upgrade = (url: string) => raw(url, {
  connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
  'sec-websocket-key': Buffer.from(randomUUID().slice(0, 16)).toString('base64'),
});

/** Open a viewer socket and wait until the server says the session is up, or for `open` alone. */
async function openViewer(url: string, until: 'open' | 'connected'): Promise<WebSocket> {
  const socket = new WebSocket(url.replace(/^http/, 'ws'));
  await new Promise<void>((resolve, reject) => {
    const done = () => { clearTimeout(timer); resolve(); };
    const fail = (why: string) => { clearTimeout(timer); reject(new Error(`viewer socket ${url.split('?')[0]}: ${why}`)); };
    const timer = setTimeout(() => fail('not up in time'), 15_000);
    socket.addEventListener('error', () => fail('failed'));
    socket.addEventListener('close', (event) => fail(`closed with ${event.code} ${event.reason}`));
    socket.addEventListener('open', () => { if (until === 'open') done(); });
    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string' && (JSON.parse(event.data) as { type?: string }).type === 'connected') done();
    });
  });
  return socket;
}

const cookieOf = (answer: Raw) => (answer.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');

describe('slot routes on two real API processes', () => {
  let redis: Redis;
  let admin: Admin;
  let key: string;
  const agents: SimAgent[] = [];
  const viewers: WebSocket[] = [];
  const sessions: string[] = [];
  const tunnels: string[] = [];

  /** What the web app and the viewer do with a typed refusal: follow it once. */
  async function follow(first: string, send: (base: string) => Promise<Response>): Promise<{ refusal: Refusal; res: Response }> {
    const refused = await send(first);
    const refusal = await refused.json() as Refusal;
    expect({ status: refused.status, ...refusal }).toMatchObject({ status: 409, code: 'AGENT_ON_OTHER_SLOT', retryable: true });
    return { refusal, res: await send(`${PROXY}${refusal.slotUrl}`) };
  }

  /** An enrolled agent whose socket and online device are on `owner`. */
  async function agentOn(owner: string): Promise<SimAgent> {
    const agent = await SimAgent.enroll(owner, key);
    agents.push(agent);
    await agent.connect(owner);
    await eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
    await eventually('the device to be online', 10_000, async () =>
      (await admin.call<{ status: string }>(owner, 'GET', `/devices/${agent.deviceId}`)).status === 'online' || undefined);
    // What an agent must report before it may stream a desktop; the simulator reports nothing.
    sql(`UPDATE devices SET revocation_lease_protocol_version = 1, desktop_fence_protocol_version = 1, consent_prompt_protocol_version = 2 WHERE id = '${agent.deviceId}'`);
    return agent;
  }

  async function session(base: string, agent: SimAgent, type: 'terminal' | 'desktop') {
    const created = await admin.call<{ id: string; slotUrl?: string }>(base, 'POST', '/remote/sessions', { deviceId: agent.deviceId, type }, [201]);
    sessions.push(created.id);
    return created;
  }

  /** A desktop viewer's own token, from a connect code redeemed at `base`. */
  async function viewerToken(base: string, sessionId: string): Promise<string> {
    const { code } = await admin.call<{ code: string }>(base, 'POST', `/remote/sessions/${sessionId}/desktop-connect-code`);
    const res = await fetch(`${base}/api/v1/desktop-ws/connect/exchange`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, code }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json() as { accessToken: string }).accessToken;
  }

  const asViewer = (token: string, route: string, body?: unknown) => (base: string) => fetch(`${base}/api/v1${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  async function tunnel(other: string, body: unknown): Promise<{ id: string; slotUrl: string }> {
    const { refusal, res } = await follow(other, (base) => admin.request(base, 'POST', '/tunnels', body));
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = await res.json() as { id: string };
    tunnels.push(id);
    return { id, slotUrl: refusal.slotUrl! };
  }

  const types = (agent: SimAgent) => agent.received.map((frame) => frame.type);

  beforeAll(async () => {
    redis = openRedis();
    await stackSettled();
    admin = await Admin.login(API_1);
    key = await admin.enrollmentKey(API_1);
    const { data: [site] } = await admin.call<{ data: Array<{ orgId: string }> }>(API_1, 'GET', '/orgs/sites');
    // 409: an earlier run on this stack added it.
    await admin.call(API_1, 'POST', `/tunnels/allowlist?orgId=${site!.orgId}`, { direction: 'destination', pattern: `${TARGET}/32:80` }, [201, 409]);
  });

  // One user may hold five sessions, so no test leaves one open.
  afterEach(async () => {
    for (const viewer of viewers.splice(0)) viewer.close();
    for (const id of sessions.splice(0)) await admin.call(API_1, 'POST', `/remote/sessions/${id}/end`, {}, [200, 400]);
    for (const id of tunnels.splice(0)) await admin.call(API_1, 'DELETE', `/tunnels/${id}`);
    for (const agent of agents.splice(0)) agent.close();
  });

  afterAll(async () => { await redis?.quit(); });

  /** Every partner of this throwaway stack; reset first, as an earlier run may have been cut short. */
  const hostMode = (on: boolean) => sql(`UPDATE partners SET settings = COALESCE(settings, '{}'::jsonb) || '{"networkProxy":{"dedicatedTunnelOrigin":${on}}}'::jsonb`);

  describe.each(SIDES)('viewer on the non-owner entry reaches the owner $name', ({ name, owner, other }) => {
    it('terminal', async () => {
      const agent = await agentOn(owner);
      const created = await session(other, agent, 'terminal');
      expect(created.slotUrl, 'the create answer names the owner').toBe(`/i/${name}`);
      const { ticket, slotUrl } = await admin.call<Ticket>(other, 'POST', `/remote/sessions/${created.id}/ws-ticket`);
      expect(slotUrl).toBe(`/i/${name}`);
      viewers.push(await openViewer(`${PROXY}${slotUrl}/api/v1/remote/sessions/${created.id}/ws?ticket=${ticket}`, 'connected'));
      await eventually('terminal_start on the agent', 5_000, async () => types(agent).includes('terminal_start') || undefined);
    });

    it('desktop', async () => {
      const agent = await agentOn(owner);
      const { id } = await session(other, agent, 'desktop');
      const token = await viewerToken(other, id);
      const { ticket, slotUrl } = await (await asViewer(token, `/desktop-ws/${id}/viewer/ws-ticket`)(other)).json() as Ticket;
      expect(slotUrl).toBe(`/i/${name}`);
      viewers.push(await openViewer(`${PROXY}${slotUrl}/api/v1/desktop-ws/${id}/ws?ticket=${ticket}`, 'open'));
      await eventually('desktop_stream_start on the agent', 5_000, async () => types(agent).includes('desktop_stream_start') || undefined);
    });

    it('tunnel: created, opened and closed on the owner', async () => {
      const agent = await agentOn(owner);
      const { id, slotUrl } = await tunnel(other, { deviceId: agent.deviceId, type: 'vnc' });
      expect(slotUrl).toBe(`/i/${name}`);
      expect(types(agent), 'refused before anything was sent, then sent once').toEqual(['tunnel_open']);
      const open = await admin.call<Array<{ id: string; deviceId: string }>>(owner, 'GET', '/tunnels');
      expect(open.filter((row) => row.deviceId === agent.deviceId).map((row) => row.id), 'the refused request left no session').toEqual([id]);

      const minted = await admin.call<{ ticket: Ticket }>(other, 'POST', `/tunnels/${id}/ws-ticket`);
      expect(minted.ticket.slotUrl).toBe(`/i/${name}`);
      viewers.push(await openViewer(`${PROXY}${slotUrl}/api/v1/tunnel-ws/${id}/ws?ticket=${minted.ticket.ticket}`, 'open'));

      await admin.call(other, 'DELETE', `/tunnels/${tunnels.pop()}`);
      await eventually('tunnel_close on the agent', 5_000, async () => types(agent).includes('tunnel_close') || undefined);
    });
  });

  describe('the owner is found before setup', () => {
    it('WebRTC signalling: the offer is refused with no side effect, then started once by the owner', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'desktop');
      const token = await viewerToken(VIA_1, id);
      const offer = asViewer(token, `/desktop-ws/${id}/viewer/offer`, { offer: 'v=0\r\n' });

      const refused = await offer(VIA_1);
      expect({ status: refused.status, ...await refused.json() as Refusal }).toMatchObject({ status: 409, code: 'AGENT_ON_OTHER_SLOT', slotUrl: '/i/api-2' });
      expect((await admin.call<{ status: string }>(VIA_1, 'GET', `/remote/sessions/${id}`)).status, 'no start was committed').toBe('pending');

      const { res } = await follow(VIA_1, offer);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(types(agent)).toEqual(['start_desktop']);
    });

    it('late ICE after an offer the pool sent straight to the owner reaches the owner', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'desktop');
      const token = await viewerToken(VIA_1, id);
      // Through the pool until its pick is the owner: a refused offer starts nothing, and none is followed.
      let accepted: Response;
      let picks = 0;
      do {
        accepted = await asViewer(token, `/desktop-ws/${id}/viewer/offer`, { offer: 'v=0\r\n' })(PROXY);
        picks += 1;
      } while (accepted.status === 409 && picks < 30);
      expect(accepted.status, `after ${picks} picks: ${await accepted.clone().text()}`).toBe(200);
      const { slotUrl } = await accepted.json() as { slotUrl?: string };

      // Where the pool may send a candidate instead: refused by name, not accepted and dropped.
      const candidate = (n: number) => asViewer(token, `/desktop-ws/${id}/viewer/ice`, { candidate: { candidate: `candidate:late-${n}` } });
      const refused = await candidate(0)(VIA_1);
      expect({ status: refused.status, ...await refused.json() as Refusal }).toMatchObject({ status: 409, code: 'AGENT_ON_OTHER_SLOT', slotUrl: '/i/api-2' });

      expect(slotUrl, 'the answer names the process that took the offer').toBe('/i/api-2');
      for (let n = 1; n <= 4; n += 1) {
        const res = await candidate(n)(`${PROXY}${slotUrl}`);
        expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { accepted: true, forwarded: true } });
      }
      await eventually('every later candidate on the agent', 5_000, async () => agent.candidates.length === 4 || undefined);
      expect(agent.candidates).toEqual([1, 2, 3, 4].map((n) => `candidate:late-${n}`));
      expect(types(agent)).toEqual(['start_desktop']);
    });

    it('the desktop viewer switches to VNC on the owner, and both VNC answers carry the slot in their URL', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'desktop');
      const token = await viewerToken(VIA_1, id);
      const { res } = await follow(VIA_1, asViewer(token, '/vnc-viewer/downgrade-to-vnc'));
      expect(res.status, await res.clone().text()).toBe(200);
      const downgraded = await res.json() as { tunnelId: string; wsUrl: string };
      tunnels.push(downgraded.tunnelId);
      expect(new URL(downgraded.wsUrl).pathname).toBe(`/i/api-2/api/v1/tunnel-ws/${downgraded.tunnelId}/ws`);

      const { code } = await admin.call<{ code: string }>(VIA_1, 'POST', `/tunnels/${downgraded.tunnelId}/connect-code`);
      const exchanged = await (await fetch(`${PROXY}/api/v1/vnc-exchange/${code}`, { method: 'POST' })).json() as { wsUrl: string };
      const url = new URL(exchanged.wsUrl);
      expect(url.pathname).toBe(`/i/api-2/api/v1/tunnel-ws/${downgraded.tunnelId}/ws`);
      // The public host does not resolve here; the path and the ticket are the server's.
      viewers.push(await openViewer(`${PROXY}${url.pathname}${url.search}`, 'open'));
    });

    it('a path-mode proxied page stays on the owner: ticket, redirect, cookie and links', async () => {
      hostMode(false);
      const agent = await agentOn(API_2);
      agent.respond = ({ type }) => (type === 'http_request' ? JSON.stringify({
        status: 200, headers: { 'Content-Type': ['text/html'] },
        bodyB64: Buffer.from('<html><head></head><body><a href="/status">status</a></body></html>').toString('base64'),
      }) : undefined);
      const { id } = await tunnel(VIA_1, { deviceId: agent.deviceId, type: 'proxy', targetHost: TARGET, targetPort: 80 });
      const { url } = await admin.call<{ url: string }>(VIA_1, 'POST', `/tunnels/${id}/http-ticket`);
      const root = `/i/api-2/api/v1/tunnel-http/${id}/`;
      expect(url.startsWith(`${root}?__bzt=`), url.split('?')[0]).toBe(true);

      const entered = await raw(`${PROXY}${url}`);
      expect(entered.status, entered.body).toBe(302);
      const location = entered.headers.location!;
      expect(location.startsWith(root)).toBe(true);
      expect(entered.headers['set-cookie']![0]).toContain(`Path=${location}`);

      // Several times: without the slot every second one would land elsewhere.
      for (let i = 0; i < 4; i += 1) {
        const page = await raw(`${PROXY}${location}index.html`, { cookie: cookieOf(entered) });
        expect(page.status, page.body).toBe(200);
        expect(page.body).toContain(`${location}status`);
      }
      expect(types(agent).filter((type) => type === 'http_request')).toHaveLength(4);
    });

    it('a host-mode proxied page stays on the owner: the slot is in the tunnel host', async () => {
      hostMode(true);
      const agent = await agentOn(API_2);
      agent.respond = ({ type }) => (type === 'http_request'
        ? JSON.stringify({ status: 200, headers: { 'Content-Type': ['text/plain'] }, bodyB64: Buffer.from('device page').toString('base64') })
        : undefined);
      const { id } = await tunnel(VIA_1, { deviceId: agent.deviceId, type: 'proxy', targetHost: TARGET, targetPort: 80 });
      const minted = await admin.call<{ url: string; mode: string }>(VIA_1, 'POST', `/tunnels/${id}/http-ticket`);
      const enter = new URL(minted.url);
      expect({ mode: minted.mode, host: enter.host }).toEqual({ mode: 'host', host: `${id}--api-2.${TUNNEL_SUFFIX}` });

      const entered = await raw(`${PROXY}${enter.pathname}${enter.search}`, { host: enter.host });
      expect(entered.status, entered.body).toBe(200);
      for (let i = 0; i < 4; i += 1) {
        const page = await raw(`${PROXY}/`, { host: enter.host, cookie: cookieOf(entered) });
        expect({ status: page.status, body: page.body }).toEqual({ status: 200, body: 'device page' });
      }

      const unknown = await raw(`${PROXY}/`, { host: `${id}--api-9.${TUNNEL_SUFFIX}`, cookie: cookieOf(entered) });
      expect({ status: unknown.status, body: unknown.body }).toEqual({ status: 404, body: 'Not found' });
    });

    it('session list for an agent on the other process answers through its slot', async () => {
      const agent = await agentOn(API_2);
      agent.respond = ({ type }) => (type === 'list_sessions'
        ? JSON.stringify({ sessions: [{ sessionId: 1, username: 'kim', state: 'active', type: 'console' }] })
        : undefined);
      const { res } = await follow(VIA_1, (base) => admin.request(base, 'GET', `/devices/${agent.deviceId}/sessions/live`));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ data: { sessions: [{ sessionId: 1, username: 'kim' }] } });
      expect(types(agent)).toEqual(['list_sessions']);
    });

    it('an agent connected nowhere gets the ordinary answer', async () => {
      const agent = await agentOn(API_2);
      agent.close();
      await eventually('the lease to go', 10_000, async () => ((await ownerOf(redis, agent.agentId)) === undefined) || undefined);
      const res = await admin.request(VIA_1, 'GET', `/devices/${agent.deviceId}/sessions/live`);
      expect({ status: res.status, ...await res.json() as Refusal }).toEqual({ status: 502, error: 'agent offline' });
    });
  });

  describe('a slot is routing only', () => {
    it('an unknown slot is refused by the proxy', async () => {
      const refused = { status: 404, body: 'Not found' };
      const get = async (path: string) => { const { status, body } = await raw(`${PROXY}${path}`); return { status, body }; };
      for (const path of ['/i/api-9/api/v1/tunnels', '/i/api-9/api/v1/remote/sessions/x/ws', '/i/api:3001/api/v1/tunnels']) {
        expect(await get(path), path).toEqual(refused);
      }
      // A slot that exists routes remote sessions and nothing else.
      for (const path of ['/i/api-1/api/v1/agents/enroll', '/i/api-1/api/v1/users/me', '/i/api-1/api/v1/remote/../users/me']) {
        expect(await get(path), path).toEqual(refused);
      }
      expect((await get('/i/api-1/api/v1/tunnels')).status, 'the route itself, unauthenticated').toBe(401);
      // The invite landing page keeps its path.
      expect((await get('/i/api-1')).body).not.toBe(refused.body);
    });

    it('a slot route with a ticket for another generation is refused', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'terminal');
      const mint = () => admin.call<Ticket>(VIA_1, 'POST', `/remote/sessions/${id}/ws-ticket`);
      const url = ({ ticket, slotUrl }: Ticket) => `${PROXY}${slotUrl}/api/v1/remote/sessions/${id}/ws?ticket=${ticket}`;
      const stale = await mint();
      const before = await redis.get(`agent-presence:${agent.agentId}`);
      await agent.connect(API_2);
      await eventually('the lease to name the new socket', 5_000, async () =>
        (await redis.get(`agent-presence:${agent.agentId}`)) !== before || undefined);
      const refusals = () => metric(API_2, 'breeze_remote_ticket_owner_refusals_total{reason="generation_mismatch"}');
      const counted = await refusals();
      expect((await upgrade(url(stale))).status).toBe(401);
      expect(await refusals()).toBe(counted + 1);
      viewers.push(await openViewer(url(await mint()), 'connected'));
    });

    it('a request for another slot is refused before any route, and a client cannot assert one through the proxy', async () => {
      const refused = await raw(`${API_1}/api/v1/tunnels`, { 'x-breeze-api-slot': 'api-2' });
      expect(refused.status).toBe(409);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'API_SLOT_MISMATCH', retryable: true });
      for (let i = 0; i < 4; i += 1) {
        expect((await raw(`${PROXY}/api/v1/tunnels`, { 'x-breeze-api-slot': 'api-9' })).status).toBe(401);
      }
    });
  });

  it('a tunnel closed through a process that just started, which knows no other process yet, is closed on its owner', async () => {
    const agent = await agentOn(API_1);
    const { id } = await tunnel(VIA_2, { deviceId: agent.deviceId, type: 'vnc' });
    const restartedAt = Date.now();
    docker('restart', API_2_CONTAINER);
    await stackSettled();
    await admin.call(API_2, 'DELETE', `/tunnels/${id}`);
    tunnels.pop();
    // It counts another process as running only once it has seen it for 40 s.
    expect(Date.now() - restartedAt, 'the close came too late to test a fresh process').toBeLessThan(40_000);
    await eventually('tunnel_close on the agent', 5_000, async () => types(agent).includes('tunnel_close') || undefined);
  }, 180_000);

  /**
   * Clients of an older release send each request once, where they always did,
   * and ignore `slotUrl`. Nothing makes them try again by themselves: on the
   * wrong process each feature fails with the error the client shows for any
   * refusal. What each surface does is listed in the plan, "As built" of W3a2.
   */
  describe('installed clients of an older release, which ignore slot URLs', () => {
    it('desktop viewer: the offer fails, its one WebSocket ticket is refused, and only a retry that reaches the owner connects', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'desktop');
      const token = await viewerToken(VIA_1, id);
      // One connection attempt, as far as the viewer takes it: the offer, then one ticket and one socket.
      const attempt = async (entry: string) => {
        const offer = await asViewer(token, `/desktop-ws/${id}/viewer/offer`, { offer: 'v=0\r\n' })(entry);
        if (offer.ok) return { offer: offer.status };
        const { ticket } = await (await asViewer(token, `/desktop-ws/${id}/viewer/ws-ticket`)(entry)).json() as Ticket;
        return { offer: offer.status, socket: (await upgrade(`${entry}/api/v1/desktop-ws/${id}/ws?ticket=${ticket}`)).status };
      };
      expect(await attempt(VIA_1)).toEqual({ offer: 409, socket: 401 });
      expect(await attempt(VIA_1), 'a retry that reaches the wrong process again').toEqual({ offer: 409, socket: 401 });
      expect(types(agent), 'nothing was started').toEqual([]);
      expect(await attempt(VIA_2), 'a retry that reaches the owner').toEqual({ offer: 200 });
    });

    it('desktop viewer switching to VNC: refused on the wrong process', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'desktop');
      const res = await asViewer(await viewerToken(VIA_1, id), '/vnc-viewer/downgrade-to-vnc')(VIA_1);
      expect(res.status).toBe(409);
      expect(types(agent)).toEqual([]);
    });

    it('cached web bundle: terminal and VNC sockets, tunnel create and the live list are refused on the wrong process', async () => {
      const agent = await agentOn(API_2);
      const { id } = await session(VIA_1, agent, 'terminal');
      const terminal = await admin.call<Ticket>(VIA_1, 'POST', `/remote/sessions/${id}/ws-ticket`);
      const { id: tunnelId } = await tunnel(VIA_1, { deviceId: agent.deviceId, type: 'vnc' });
      const vnc = await admin.call<{ ticket: Ticket }>(VIA_1, 'POST', `/tunnels/${tunnelId}/ws-ticket`);
      expect({
        terminal: (await upgrade(`${VIA_1}/api/v1/remote/sessions/${id}/ws?ticket=${terminal.ticket}`)).status,
        vnc: (await upgrade(`${VIA_1}/api/v1/tunnel-ws/${tunnelId}/ws?ticket=${vnc.ticket.ticket}`)).status,
        create: (await admin.request(VIA_1, 'POST', '/tunnels', { deviceId: agent.deviceId, type: 'vnc' })).status,
        liveList: (await admin.request(VIA_1, 'GET', `/devices/${agent.deviceId}/sessions/live`)).status,
      }).toEqual({ terminal: 401, vnc: 401, create: 409, liveList: 409 });
    });
  });
});
