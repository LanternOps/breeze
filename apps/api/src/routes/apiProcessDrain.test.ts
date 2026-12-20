import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createAuditLogAsync } = vi.hoisted(() => ({ createAuditLogAsync: vi.fn() }));
vi.mock('../services/auditService', () => ({ createAuditLogAsync }));

import {
  __resetApiProcessDrainForTests,
  ApiProcessDrain,
  closeAgentSocketsForShutdown,
  DEFAULT_DRAIN_WINDOW_MS,
  getApiProcessDrain,
} from '../services/apiProcessDrain';
import { createApiProcessDrainRoutes, mountApiProcessDrain } from './apiProcessDrain';

const TOKEN = 'drain-token-0123456789abcdef0123456789abcdef';
const LOOPBACK = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };

function setup(opts: { token?: string | undefined; survivors?: number } = {}) {
  const drain = new ApiProcessDrain({
    sockets: () => [],
    survivors: opts.survivors ?? 1,
    wsRatePerSec: 10,
    pendingTeardown: () => 0,
  });
  const app = new Hono();
  app.route('/ops/api-process', createApiProcessDrainRoutes({
    drain: () => drain,
    token: () => ('token' in opts ? opts.token : TOKEN),
    slot: 'api-2',
    instanceId: 'instance-2',
  }));
  const call = (method: 'GET' | 'POST', path: string, init: { body?: unknown; auth?: string | null; headers?: Record<string, string>; env?: unknown } = {}) =>
    app.request(`/ops/api-process${path}`, {
      method,
      headers: {
        ...(init.auth === null ? {} : { authorization: init.auth ?? `Bearer ${TOKEN}` }),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }, init.env ?? LOOPBACK);
  return { drain, call };
}

describe('operator drain routes (#14262)', () => {
  beforeEach(() => { vi.useFakeTimers(); createAuditLogAsync.mockClear(); });
  afterEach(() => { vi.useRealTimers(); });

  it('starts a drain for a loopback caller with the deployment token, and writes an audit row', async () => {
    const { drain, call } = setup();
    const res = await call('POST', '/drain', { body: {} });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ started: true, status: { state: 'withdrawing', draining: true, windowMs: DEFAULT_DRAIN_WINDOW_MS } });
    expect(drain.isDraining()).toBe(true);
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      orgId: null,
      actorType: 'system',
      action: 'api_process.drain',
      resourceType: 'api_process',
      resourceName: 'api-2',
      ipAddress: '127.0.0.1',
      result: 'success',
      details: expect.objectContaining({ slot: 'api-2', instanceId: 'instance-2', windowMs: DEFAULT_DRAIN_WINDOW_MS, started: true, credential: 'drain-token' }),
    }));
    drain.stop();
  });

  it('answers a second drain request with the running drain', async () => {
    const { drain, call } = setup();
    await call('POST', '/drain', { body: { windowMs: 60_000 } });
    const res = await call('POST', '/drain', { body: { windowMs: 1_000 } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ started: false, status: { windowMs: 60_000 } });
    drain.stop();
  });

  it('accepts an IPv4-mapped loopback peer and the IPv6 loopback', async () => {
    for (const remoteAddress of ['::ffff:127.0.0.1', '::1']) {
      const { drain, call } = setup();
      const res = await call('GET', '/drain', { env: { incoming: { socket: { remoteAddress } } } });
      expect(res.status).toBe(200);
      drain.stop();
    }
  });

  it.each([
    ['a peer on the container network (the proxy)', { env: { incoming: { socket: { remoteAddress: '172.31.77.10' } } } }],
    ['a loopback request with X-Forwarded-For', { headers: { 'x-forwarded-for': '203.0.113.7' } }],
    ['a loopback request with Forwarded', { headers: { forwarded: 'for=203.0.113.7' } }],
    ['a loopback request with X-Forwarded-Host', { headers: { 'x-forwarded-host': 'example.test' } }],
    ['a loopback request with X-Forwarded-Proto', { headers: { 'x-forwarded-proto': 'https' } }],
    ['a loopback request with X-Real-IP', { headers: { 'x-real-ip': '203.0.113.7' } }],
    ['a loopback request with an empty X-Forwarded-For', { headers: { 'x-forwarded-for': '' } }],
    ['a request with no socket peer', { env: {} }],
  ])('is not there for %s: 404 and nothing changes', async (_label, init) => {
    const { drain, call } = setup();
    for (const [method, path] of [['POST', '/drain'], ['POST', '/shed'], ['GET', '/drain']] as const) {
      const res = await call(method, path, { ...init, body: method === 'POST' ? { count: 1 } : undefined });
      expect(res.status).toBe(404);
    }
    expect(drain.isDraining()).toBe(false);
    expect(createAuditLogAsync).not.toHaveBeenCalled();
  });

  it('is not there when no deployment token is set, or the token is too short to be one', async () => {
    for (const token of [undefined, '', 'short-token']) {
      const { drain, call } = setup({ token });
      expect((await call('POST', '/drain', { body: {}, auth: 'Bearer short-token' })).status).toBe(404);
      expect((await call('GET', '/drain', { auth: 'Bearer short-token' })).status).toBe(404);
      expect(drain.isDraining()).toBe(false);
    }
  });

  it.each([
    ['no credential', null],
    ['a wrong token', 'Bearer not-the-token-0123456789abcdef0123456789'],
    ['the token without the Bearer scheme', TOKEN],
    ['a user session token', 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2ln'],
  ])('refuses %s with 401, audits the refused drain, and changes nothing', async (_label, auth) => {
    const { drain, call } = setup();
    const res = await call('POST', '/drain', { body: {}, auth });
    expect(res.status).toBe(401);
    expect(drain.isDraining()).toBe(false);
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'api_process.drain', result: 'denied' }));
    expect((await call('GET', '/drain', { auth })).status).toBe(401);
  });

  it('refuses a drain with nowhere to send the agents: 409 no_other_process', async () => {
    const { drain, call } = setup({ survivors: 0 });
    const res = await call('POST', '/drain', { body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'no_other_process' });
    expect(drain.isDraining()).toBe(false);
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ result: 'failure' }));
  });

  it.each([
    [{ windowMs: -1 }],
    [{ windowMs: 1_800_001 }],
    [{ windowMs: 1.5 }],
    [{ windowMs: '300000' }],
    [{ extra: true }],
  ])('rejects a drain body %j with 400', async (body) => {
    const { drain, call } = setup();
    expect((await call('POST', '/drain', { body })).status).toBe(400);
    expect(drain.isDraining()).toBe(false);
  });

  it('sheds a count of sockets and keeps serving; a shed needs a count and is refused while draining', async () => {
    const { drain, call } = setup();
    expect((await call('POST', '/shed', { body: {} })).status).toBe(400);
    const shed = await call('POST', '/shed', { body: { count: 0 } });
    expect(shed.status).toBe(200);
    expect(await shed.json()).toMatchObject({ started: false });
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ action: 'api_process.shed', result: 'success' }));
    expect(drain.isDraining()).toBe(false);
    await call('POST', '/drain', { body: {} });
    const refused = await call('POST', '/shed', { body: { count: 5 } });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'draining' });
    drain.stop();
  });

  it('audits a refused shed and a malformed request under the shed action', async () => {
    const { drain, call } = setup();
    expect((await call('POST', '/shed', { body: { count: 1 }, auth: 'Bearer wrong-wrong-wrong-wrong-wrong-wrong-wrong' })).status).toBe(401);
    expect(createAuditLogAsync).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'api_process.shed', result: 'denied' }));
    expect((await call('POST', '/shed', { body: { count: -1 } })).status).toBe(400);
    expect(createAuditLogAsync).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'api_process.shed', result: 'failure', details: expect.objectContaining({ reason: 'invalid_body' }) }));
    await call('POST', '/drain', { body: {} });
    expect((await call('POST', '/shed', { body: { count: 1 } })).status).toBe(409);
    expect(createAuditLogAsync).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'api_process.shed', result: 'failure', details: expect.objectContaining({ reason: 'draining' }) }));
    drain.stop();
  });

  it('reports the status to the same caller', async () => {
    const { call } = setup();
    const res = await call('GET', '/drain');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ slot: 'api-2', status: { state: 'idle', draining: false, sockets: 0 } });
    expect(createAuditLogAsync).not.toHaveBeenCalled();
  });
});

describe('mountApiProcessDrain: one process is main (#14262)', () => {
  const setupFor = (slots: string[]) => ({
    slots, slot: slots[0] ?? null, instanceId: 'i-1', sockets: () => [], holdsRemoteSessions: () => false,
    wsRatePerSec: 10, pendingTeardown: () => 0, token: () => TOKEN,
  });
  afterEach(() => { __resetApiProcessDrainForTests(); });

  it('installs nothing and mounts nothing with no API slots configured', async () => {
    const app = new Hono();
    app.notFound((c) => c.text('main 404', 404));
    expect(mountApiProcessDrain(app, setupFor([]))).toBeNull();
    expect(getApiProcessDrain()).toBeNull();
    const res = await app.request('/ops/api-process/drain', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } }, LOOPBACK);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('main 404');
    expect(await closeAgentSocketsForShutdown(1_000)).toBeNull();
  });

  it('with slots, installs the drain (no timer until asked) and mounts its routes', async () => {
    vi.useFakeTimers();
    const app = new Hono();
    const drain = mountApiProcessDrain(app, setupFor(['api-1', 'api-2']));
    expect(drain).not.toBeNull();
    expect(getApiProcessDrain()).toBe(drain);
    expect(vi.getTimerCount()).toBe(0);
    expect((await app.request('/ops/api-process/drain', { headers: { authorization: `Bearer ${TOKEN}` } }, LOOPBACK)).status).toBe(200);
    vi.useRealTimers();
  });

  it.each([
    // The drain closes both, paced, within the wait; nothing is left to close at once.
    [20_000, 0],
    // The wait ends during the proxy withdrawal: both are closed at once.
    [2_000, 2],
  ])('at shutdown, lets a running drain finish within %i ms, then closes the %i left at once', async (waitMs, atOnce) => {
    vi.useFakeTimers();
    const live = new Set(['a', 'b']);
    const app = new Hono();
    mountApiProcessDrain(app, {
      ...setupFor(['api-1', 'api-2']),
      sockets: () => [...live].map((agentId) => ({ key: agentId, agentId, drain: () => { live.delete(agentId); return { hinted: true, closed: true }; } })),
    });
    getApiProcessDrain()!.startDrain({ windowMs: 0 });
    const result = closeAgentSocketsForShutdown(waitMs);
    await vi.advanceTimersByTimeAsync(waitMs);
    expect(await result).toBe(atOnce);
    expect(live.size).toBe(0);
    getApiProcessDrain()!.stop();
    vi.useRealTimers();
  });
});
