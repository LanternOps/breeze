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
import type { DrainStop } from '../services/apiProcessDrain';
import { hasLoadStateSource, hasServingStateSource, setLoadStateSource, setServingStateSource } from '../services/instanceRegistry';
import { hasAdmissionLevelListener, setAdmissionLevelListener } from '../services/admission/admissionRuntime';
import { MAX_MAX_HOLD_MS, MIN_MAX_HOLD_MS, type PeerLoad } from '../services/apiProcessDrainPacing';
import { auditDrainStop, createApiProcessDrainRoutes, mountApiProcessDrain } from './apiProcessDrain';

const TOKEN = 'drain-token-0123456789abcdef0123456789abcdef';
const LOOPBACK = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };

function setup(opts: { token?: string | undefined; survivors?: number; servingPeers?: string[] | Error; takers?: PeerLoad[] } = {}) {
  const peers = opts.servingPeers ?? ['api-1'];
  const drain = new ApiProcessDrain({
    ...(opts.takers ? { takers: { read: async () => opts.takers!, ownLevel: () => 0 } } : {}),
    sockets: () => [],
    survivors: opts.survivors ?? 1,
    wsRatePerSec: 10,
    pendingTeardown: () => 0,
    servingRegistry: {
      claimDrain: async () => { if (peers instanceof Error) throw peers; return { servingPeers: peers }; },
      publish: async () => {},
    },
  });
  const app = new Hono();
  app.route('/ops/api-process', createApiProcessDrainRoutes({
    drain: () => drain,
    token: () => ('token' in opts ? opts.token : TOKEN),
    slot: 'api-2',
    instanceId: 'instance-2',
  }));
  const call = (method: 'GET' | 'POST', path: string, init: { body?: unknown; raw?: string; auth?: string | null; headers?: Record<string, string>; env?: unknown } = {}) => {
    const body = init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined);
    return app.request(`/ops/api-process${path}`, {
      method,
      headers: {
        ...(init.auth === null ? {} : { authorization: init.auth ?? `Bearer ${TOKEN}` }),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      ...(body !== undefined ? { body } : {}),
    }, init.env ?? LOOPBACK);
  };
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
    ['a loopback request with Via', { headers: { via: '1.1 caddy' } }],
    ['a loopback request with X-Forwarded-Port', { headers: { 'x-forwarded-port': '443' } }],
    ['a loopback request with CF-Connecting-IP', { headers: { 'cf-connecting-ip': '203.0.113.7' } }],
    ['a loopback request with True-Client-IP', { headers: { 'true-client-ip': '203.0.113.7' } }],
    ['a request with no socket peer', { env: {} }],
  ])('is not there for %s: 404 and nothing changes', async (_label, init) => {
    const { drain, call } = setup();
    for (const [method, path] of [['POST', '/drain'], ['POST', '/shed'], ['POST', '/cancel'], ['GET', '/drain']] as const) {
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
      expect((await call('POST', '/cancel', { body: {}, auth: 'Bearer short-token' })).status).toBe(404);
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
    [{ force: 'yes' }],
    [{ force: 1 }],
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

  it.each([
    ['/drain', '{'],
    ['/drain', 'not json'],
    ['/drain', '[]'],
    ['/drain', 'null'],
    ['/shed', '{"count":'],
    ['/shed', 'nope'],
    ['/cancel', '{'],
  ])('answers a malformed body on %s (%s) with 400: never a default drain', async (path, raw) => {
    const { drain, call } = setup();
    const res = await call('POST', path, { raw });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_body' });
    expect(drain.isDraining()).toBe(false);
    expect(drain.status().state).toBe('idle');
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({ result: 'failure', details: expect.objectContaining({ reason: 'invalid_body' }) }));
  });

  it('a POST with no body at all is the default drain', async () => {
    const { drain, call } = setup();
    expect((await call('POST', '/drain')).status).toBe(202);
    expect(drain.status().windowMs).toBe(DEFAULT_DRAIN_WINDOW_MS);
    drain.stop();
  });

  it('refuses to drain the last serving process: 409 last_serving_process, audited, and still serving', async () => {
    const { drain, call } = setup({ servingPeers: [] });
    const res = await call('POST', '/drain', { body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'last_serving_process' });
    expect(drain.isDraining()).toBe(false);
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'api_process.drain', result: 'failure', details: expect.objectContaining({ reason: 'last_serving_process', force: false }),
    }));
  });

  it('refuses to drain when the registry cannot say who serves: 409 serving_state_unknown (fail closed)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { drain, call } = setup({ servingPeers: new Error('ECONNREFUSED') });
    const res = await call('POST', '/drain', { body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'serving_state_unknown' });
    expect(drain.isDraining()).toBe(false);
    warn.mockRestore();
  });

  it('force drains the last serving process and records the force in the audit row', async () => {
    const { drain, call } = setup({ servingPeers: [] });
    const res = await call('POST', '/drain', { body: { force: true } });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ started: true, force: true, servingPeers: [] });
    expect(drain.isDraining()).toBe(true);
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'api_process.drain', result: 'success', details: expect.objectContaining({ force: true, servingPeers: [] }),
    }));
    drain.stop();
  });

  it('records the other serving processes and force false on an ordinary drain', async () => {
    const { drain, call } = setup();
    await call('POST', '/drain', { body: {} });
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'api_process.drain', result: 'success', details: expect.objectContaining({ force: false, servingPeers: ['api-1'] }),
    }));
    drain.stop();
  });

  it('refuses a drain onto survivors that already shed (409 survivors_overloaded, audited); ignoreLoad overrides it and is audited', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { drain, call } = setup({ takers: [{ instanceId: 'i-1', slot: 'api-1', status: 'ok', level: 2 }] });
    const res = await call('POST', '/drain', { body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'survivors_overloaded', message: expect.stringContaining('api-1 level 2') });
    expect(drain.isDraining()).toBe(false);
    expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'api_process.drain', result: 'failure', details: expect.objectContaining({ reason: 'survivors_overloaded', ignoreLoad: false }),
    }));
    const forced = await call('POST', '/drain', { body: { ignoreLoad: true, maxHoldMs: 60_000 } });
    expect(forced.status).toBe(202);
    expect(await forced.json()).toMatchObject({ started: true, force: false, ignoreLoad: true, status: { hold: { maxHoldMs: 60_000 } } });
    expect(createAuditLogAsync).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'api_process.drain', result: 'success', details: expect.objectContaining({ ignoreLoad: true, maxHoldMs: 60_000 }),
    }));
    drain.stop();
    warn.mockRestore();
  });

  it('a hold bound must be a whole number of ms within its range, for a drain and for a shed', async () => {
    const { call } = setup();
    // Below the floor a drain would stop on its own first dwell.
    for (const body of [{ maxHoldMs: MAX_MAX_HOLD_MS + 1 }, { maxHoldMs: MIN_MAX_HOLD_MS - 1 }, { maxHoldMs: 0 }, { maxHoldMs: 1.5 }, { ignoreLoad: 'yes' }]) {
      expect((await call('POST', '/drain', { body })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('POST', '/shed', { body: { count: 1, maxHoldMs: MAX_MAX_HOLD_MS + 1 } })).status).toBe(400);
    expect((await call('POST', '/shed', { body: { count: 1, maxHoldMs: 0 } })).status).toBe(400);
  });

  it('cancels a drain: the process serves again, the cancel is audited, and a second cancel changes nothing', async () => {
    const { drain, call } = setup();
    await call('POST', '/drain', { body: {} });
    expect(drain.isDraining()).toBe(true);
    const res = await call('POST', '/cancel', { body: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ slot: 'api-2', cancelled: true, from: 'withdrawing', status: { state: 'idle', draining: false } });
    expect(drain.isDraining()).toBe(false);
    expect(createAuditLogAsync).toHaveBeenLastCalledWith(expect.objectContaining({
      orgId: null, actorType: 'system', action: 'api_process.drain_cancel', resourceType: 'api_process', result: 'success',
      details: expect.objectContaining({ cancelled: true, from: 'withdrawing', credential: 'drain-token' }),
    }));
    const again = await call('POST', '/cancel');
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ cancelled: false, from: 'idle' });
  });

  it('refuses a cancel without the token (401, audited) and once shutdown has begun (409)', async () => {
    const { drain, call } = setup();
    await call('POST', '/drain', { body: {} });
    expect((await call('POST', '/cancel', { auth: 'Bearer not-the-token-0123456789abcdef0123456789' })).status).toBe(401);
    expect(createAuditLogAsync).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'api_process.drain_cancel', result: 'denied' }));
    expect(drain.isDraining()).toBe(true);
    expect((await call('POST', '/cancel', { body: { extra: 1 } })).status).toBe(400);
    expect(drain.isDraining()).toBe(true);
    drain.closeAllForShutdown();
    const res = await call('POST', '/cancel');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'shutting_down' });
    drain.stop();
  });

  it('never logs or audits the token', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { drain, call } = setup({ servingPeers: new Error('ECONNREFUSED') });
    await call('POST', '/drain', { body: {} });
    await call('POST', '/drain', { body: { force: true } });
    await call('POST', '/cancel', { raw: '{' });
    await call('POST', '/cancel');
    await call('POST', '/shed', { body: { count: 1 }, auth: `Bearer ${TOKEN}x` });
    const seen = JSON.stringify([createAuditLogAsync.mock.calls, log.mock.calls, warn.mock.calls, error.mock.calls]);
    expect(seen).not.toContain(TOKEN);
    log.mockRestore(); warn.mockRestore(); error.mockRestore();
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

describe('auditDrainStop (#14833)', () => {
  const stop: DrainStop = {
    reason: 'hold_limit', limit: 'first_close', holdReason: 'takers_overloaded', mode: 'drain',
    startedAt: '2026-12-01T00:00:00.000Z', at: '2026-12-01T00:01:07.000Z', closed: 0, remaining: 50, heldMs: 60_000,
  };
  beforeEach(() => { createAuditLogAsync.mockReset(); });

  it.each(['drain', 'shed'] as const)('a %s that stopped by itself has a row of its own, told apart from a cancel', (mode) => {
    auditDrainStop({ slot: 'api-2', instanceId: 'instance-2' }, { ...stop, mode });
    expect(createAuditLogAsync).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      orgId: null, actorType: 'system', action: `api_process.${mode}_stopped`, result: 'failure', resourceId: 'instance-2', resourceName: 'api-2',
      details: expect.objectContaining({ limit: 'first_close', holdReason: 'takers_overloaded', closed: 0, remaining: 50, heldMs: 60_000 }),
    }));
  });

  it('a failing audit write does not reach the drain', () => {
    createAuditLogAsync.mockImplementation(() => { throw new Error('no queue'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => auditDrainStop({ slot: 'api-2', instanceId: 'instance-2' }, stop)).not.toThrow();
    error.mockRestore();
  });
});

describe('mountApiProcessDrain: one process is main (#14262)', () => {
  const setupFor = (slots: string[]) => ({
    slots, slot: slots[0] ?? null, instanceId: 'i-1', sockets: () => [], holdsRemoteSessions: () => false,
    wsRatePerSec: 10, pendingTeardown: () => 0, token: () => TOKEN, servingStatus: () => 'ok' as const, admissionLevel: () => 0,
  });
  afterEach(() => { __resetApiProcessDrainForTests(); setServingStateSource(null); setLoadStateSource(null); setAdmissionLevelListener(null); });

  it('installs nothing and mounts nothing with no API slots configured', async () => {
    const app = new Hono();
    app.notFound((c) => c.text('main 404', 404));
    expect(mountApiProcessDrain(app, setupFor([]))).toBeNull();
    expect(getApiProcessDrain()).toBeNull();
    for (const path of ['/ops/api-process/drain', '/ops/api-process/cancel', '/ops/api-process/shed']) {
      const res = await app.request(path, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } }, LOOPBACK);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('main 404');
    }
    // No serving state or admission level is published to the live-instance registry.
    expect(hasServingStateSource()).toBe(false);
    expect(hasLoadStateSource()).toBe(false);
    expect(hasAdmissionLevelListener()).toBe(false);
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
    expect(hasServingStateSource()).toBe(true);
    // Each process publishes its admission level, on the refresh and on every change (#14773).
    expect(hasLoadStateSource()).toBe(true);
    expect(hasAdmissionLevelListener()).toBe(true);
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
    await getApiProcessDrain()!.startDrain({ windowMs: 0, force: true });
    const result = closeAgentSocketsForShutdown(waitMs);
    await vi.advanceTimersByTimeAsync(waitMs);
    expect(await result).toBe(atOnce);
    expect(live.size).toBe(0);
    getApiProcessDrain()!.stop();
    vi.useRealTimers();
  });
});
