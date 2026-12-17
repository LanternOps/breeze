/**
 * The slot check and the owner lookup around a route (#13656 W3a2). The routes
 * that use them run against two real processes in
 * __tests__/multiApi/slotRoutes.test.ts; here are the states those cannot hold.
 */
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../services/redis', () => ({ getRedis: () => redisMock }));

import { agentOnAnotherProcess, apiSlotRouting, nameOwnerSlot, requestSlotPrefix, SLOT_ROUTING_METRIC } from './apiSlotRouting';
import { INSTANCE_ID } from '../services/instanceIdentity';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { metricsRegistry } from '../services/metricsRegistry';

const ELSEWHERE = 'agent-elsewhere';
const HERE = 'agent-here';

/** Redis as it is with the agent on `owner`, whose registry record names `slot`. */
function ownedBy(owner: string, slot: string | null) {
  redisMock.get.mockImplementation(async (key: string) => {
    if (key === `agent-presence:${ELSEWHERE}`) return JSON.stringify({ instanceId: owner, connectionToken: 't', epoch: 7 });
    if (key === `agent-relay-shard:${owner}`) return JSON.stringify({ v: 1, token: 't', slot });
    return null;
  });
}

const counted = async (outcome: string) =>
  (await metricsRegistry.getSingleMetric(SLOT_ROUTING_METRIC)!.get()).values.find((v) => v.labels.outcome === outcome)?.value;

function app() {
  const events: string[] = [];
  const hono = new Hono();
  hono.use('*', apiSlotRouting());
  // Stands in for the auth middleware, whose DB transaction spans the route.
  hono.use('*', async (_c, next) => {
    await next();
    events.push('transaction ended');
  });
  hono.post('/setup/:agent', (c) => {
    const agentId = c.req.param('agent');
    if (agentOnAnotherProcess(c, agentId)) return c.json({ error: 'Agent is not connected' }, 400);
    events.push('side effect');
    return c.json({ id: 'session-1' }, 201);
  });
  hono.post('/create/:agent', (c) => {
    nameOwnerSlot(c, c.req.param('agent'));
    return c.req.query('fail') ? c.json({ error: 'no' }, 400) : c.json({ id: 'session-1' }, 201);
  });
  hono.get('/prefix', (c) => c.text(`[${requestSlotPrefix(c)}]`));
  const get = redisMock.get.getMockImplementation();
  redisMock.get.mockImplementation(async (key: string) => { events.push('redis'); return get?.(key); });
  return { hono, events };
}

const post = (hono: Hono, path: string, slot?: string) =>
  hono.request(path, { method: 'POST', ...(slot ? { headers: { 'x-breeze-api-slot': slot } } : {}) });

describe('apiSlotRouting', () => {
  beforeEach(() => {
    redisMock.get.mockReset();
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-1');
    registerLocalAgentSockets({ isAgentConnected: (id: string) => id === HERE } as unknown as LocalAgentSockets);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('refuses a setup request for an agent on another process, naming the slot, before any side effect', async () => {
    ownedBy('other', 'api-2');
    const { hono, events } = app();
    const before = (await counted('owner_named'))!;
    const res = await post(hono, `/setup/${ELSEWHERE}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'The agent is connected to another API process. Please try again.',
      code: 'AGENT_ON_OTHER_SLOT', retryable: true, slotUrl: '/i/api-2',
    });
    expect(events, 'Redis is read once the transaction has ended').toEqual(['transaction ended', 'redis', 'redis']);
    expect(await counted('owner_named')).toBe(before + 1);
  });

  it('keeps the CORS headers on the refusal, so a viewer on another origin can read it', async () => {
    ownedBy('other', 'api-2');
    const outer = new Hono();
    outer.use('*', cors({ origin: 'tauri://localhost', credentials: true }));
    outer.route('/', app().hono);
    const res = await outer.request(`/setup/${ELSEWHERE}`, { method: 'POST', headers: { origin: 'tauri://localhost' } });
    expect(res.status).toBe(409);
    expect(res.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
  });

  it('is the first middleware of the API, outside every DB transaction', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(/^api\.use\(.*$/m.exec(index)?.[0]).toBe("api.use('*', apiSlotRouting());");
    expect(index.indexOf('\napi.route(')).toBeGreaterThan(index.indexOf("api.use('*', apiSlotRouting());"));
  });

  it('exports every outcome from the start, and no other label', async () => {
    const { values } = await metricsRegistry.getSingleMetric(SLOT_ROUTING_METRIC)!.get();
    expect(values.map((v) => v.labels)).toEqual(
      ['slot_mismatch', 'owner_named', 'owner_unknown', 'close_relayed', 'close_unconfirmed'].map((outcome) => ({ outcome })));
  });

  it('runs the route, and asks nothing, for an agent connected here', async () => {
    const { hono, events } = app();
    expect((await post(hono, `/setup/${HERE}`)).status).toBe(201);
    expect(events).toEqual(['side effect', 'transaction ended']);
  });

  it.each<[string, () => void]>([
    ['connected nowhere', () => redisMock.get.mockResolvedValue(null)],
    ['held by a process with no slot', () => ownedBy('other', null)],
    ['held by a slot the proxy has no route to', () => ownedBy('other', 'api-3')],
    ['held by a record with a hostile slot', () => ownedBy('other', '//evil.example')],
    ['held by a process that shares this slot', () => ownedBy('other', 'api-1')],
    ['connected here since', () => ownedBy(INSTANCE_ID, 'api-1')],
    ['not known, because Redis fails', () => redisMock.get.mockRejectedValue(new Error('down'))],
  ])("the route's own answer goes out unchanged for an agent %s", async (_name, arrange) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    arrange();
    const { hono } = app();
    const res = await post(hono, `/setup/${ELSEWHERE}`);
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 400, body: { error: 'Agent is not connected' } });
  });

  it("adds the owner's slot to a create answer, this process's own included, and to no failed one", async () => {
    ownedBy('other', 'api-2');
    let { hono } = app();
    const created = await post(hono, `/create/${ELSEWHERE}`);
    expect({ status: created.status, body: await created.json() }).toEqual({ status: 201, body: { id: 'session-1', slotUrl: '/i/api-2' } });
    expect(await (await post(hono, `/create/${ELSEWHERE}?fail=1`)).json()).toEqual({ error: 'no' });

    redisMock.get.mockReset();
    ownedBy(INSTANCE_ID, 'api-1');
    ({ hono } = app());
    expect(await (await post(hono, `/create/${ELSEWHERE}`)).json()).toEqual({ id: 'session-1', slotUrl: '/i/api-1' });

    redisMock.get.mockReset().mockResolvedValue(null);
    ({ hono } = app());
    expect(await (await post(hono, `/create/${ELSEWHERE}`)).json()).toEqual({ id: 'session-1' });
  });

  it('refuses a request sent to another slot before any route runs', async () => {
    const { hono, events } = app();
    const res = await post(hono, `/setup/${HERE}`, 'api-2');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'API_SLOT_MISMATCH', retryable: true });
    expect(events).toEqual([]);
    expect((await post(hono, `/setup/${HERE}`, 'api-1')).status).toBe(201);
  });

  it('a request through its own slot is told the public prefix; the pool is told none', async () => {
    const { hono } = app();
    expect(await (await hono.request('/prefix', { headers: { 'x-breeze-api-slot': 'api-1' } })).text()).toBe('[/i/api-1]');
    expect(await (await hono.request('/prefix')).text()).toBe('[]');
  });

  it('with no slots configured, every answer is as on main and Redis is never asked, whatever a client sends', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    ownedBy('other', 'api-2');
    const { hono, events } = app();
    for (const slot of [undefined, 'api-2']) {
      // As on main: the route decides alone, from its own socket map.
      expect(await (await post(hono, `/create/${ELSEWHERE}`, slot)).json()).toEqual({ id: 'session-1' });
      expect((await post(hono, `/setup/${ELSEWHERE}`, slot)).status).toBe(201);
    }
    expect(await (await hono.request('/prefix', { headers: { 'x-breeze-api-slot': 'api-1' } })).text()).toBe('[]');
    expect(events).not.toContain('redis');
  });
});
