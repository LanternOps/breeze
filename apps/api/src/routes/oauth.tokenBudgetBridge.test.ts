import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { createAdaptorServer, type HttpBindings } from '@hono/node-server';
import { request as httpRequest, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

// Drives the token endpoint through a real Node HTTP server, the real route
// middleware and the real provider bridge. Only the provider's request handler
// is a stand-in, so the client-wide budget is decided from what was actually
// written to the socket — including when the client goes away mid-request.

type CallableDelegate = (...args: any[]) => any;
type ProviderHandler = (req: IncomingMessage, res: ServerResponse) => void;

const mocks = vi.hoisted(() => ({
  getProvider: vi.fn(),
  getRedis: vi.fn(),
  rateLimiter: vi.fn<CallableDelegate>(),
  peekRateLimit: vi.fn<CallableDelegate>(),
  reserveRateLimitSlot: vi.fn<CallableDelegate>(),
  refundRateLimitEntries: vi.fn<CallableDelegate>(),
  restampRateLimitSlot: vi.fn<CallableDelegate>(),
}));

vi.mock('../config/env', () => ({
  MCP_OAUTH_ENABLED: true,
  OAUTH_ISSUER: 'https://test.example',
  OAUTH_RESOURCE_URL: 'https://test.example/mcp/server',
  OAUTH_DCR_ENABLED: true,
}));
vi.mock('../oauth/provider', () => ({ getProvider: mocks.getProvider }));
vi.mock('../services/redis', () => ({ getRedis: mocks.getRedis }));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: mocks.rateLimiter, peekRateLimit: mocks.peekRateLimit,
  reserveRateLimitSlot: mocks.reserveRateLimitSlot, refundRateLimitEntries: mocks.refundRateLimitEntries,
  restampRateLimitSlot: mocks.restampRateLimitSlot,
}));

import { oauthRoutes } from './oauth';

const resetAt = new Date('2026-04-23T00:00:00.000Z');
const CLIENT_ID = 'shared-public-client';
const clientKey = (clientId: string) =>
  `oauth:token:client:${createHash('sha256').update(clientId).digest('hex').slice(0, 32)}`;

// In-memory stand-in for the Redis sliding window: one set of members per key.
// A charge adds a member, a peek counts without adding, a reservation adds one
// only while the set is below the limit, and a refund removes members.
function inMemoryLimiter() {
  const members = new Map<string, Set<string>>();
  const set = (key: string) => members.get(key) ?? members.set(key, new Set()).get(key)!;
  let next = 0;
  const rateLimiter = vi.fn(async (_redis: unknown, key: string, limit: number) => {
    const entry = `m${next++}`;
    set(key).add(entry);
    const count = set(key).size;
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetAt, entries: [entry] };
  });
  const peekRateLimit = vi.fn(async (_redis: unknown, key: string, limit: number) => {
    const count = set(key).size;
    return { allowed: count < limit, remaining: Math.max(0, limit - count), resetAt };
  });
  // The score (time) each reserved member carries in the window.
  const scores = new Map<string, number>();
  const reserveRateLimitSlot = vi.fn(async (_redis: unknown, key: string, limit: number) => {
    if (set(key).size >= limit) return { allowed: false, remaining: 0, resetAt, member: null };
    const member = `m${next++}`;
    set(key).add(member);
    scores.set(member, Date.now());
    return { allowed: true, remaining: limit - set(key).size, resetAt, member };
  });
  const refundRateLimitEntries = vi.fn(async (_redis: unknown, key: string, entries: readonly string[]) => {
    for (const entry of entries) set(key).delete(entry);
    return true;
  });
  const restampRateLimitSlot = vi.fn(async (_redis: unknown, key: string, member: string) => {
    if (!set(key).has(member)) return false;
    scores.set(member, Date.now());
    return true;
  });
  return { members, set, scores, rateLimiter, peekRateLimit, reserveRateLimitSlot, refundRateLimitEntries, restampRateLimitSlot };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

let server: Server | undefined;
let limiter: ReturnType<typeof inMemoryLimiter>;
let providerHandler: ProviderHandler;
let standIn: EventEmitter & { callback: () => ProviderHandler };
// One entry per request that finished unwinding: the status the rest of the
// middleware chain (request logger, metrics) sees for it.
let settled: Array<{ status: number }>;
let settledWaiters: Array<() => void>;

function waitForSettled(count: number): Promise<void> {
  if (settled.length >= count) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (settled.length >= count) resolve();
      else settledWaiters.push(check);
    };
    settledWaiters.push(check);
  });
}

async function startServer(): Promise<number> {
  const app = new Hono<{ Bindings: HttpBindings }>();
  app.use('*', async (c, next) => {
    await next();
    settled.push({ status: c.res.status });
    const waiters = settledWaiters;
    settledWaiters = [];
    waiters.forEach((w) => w());
  });
  app.route('/oauth', oauthRoutes);
  server = createAdaptorServer({ fetch: app.fetch }) as Server;
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

type ClientOutcome = { status?: number; body?: string; aborted: boolean };

/**
 * Sends one token request. `abortOn` closes the client connection either once
 * the provider has started handling it (`provider`) or once the response
 * headers have arrived (`headers`).
 */
function sendTokenRequest(
  port: number,
  code: string,
  opts: { abortOn?: 'provider' | 'headers'; providerEntered?: Promise<void> } = {},
): Promise<ClientOutcome> {
  const body = new URLSearchParams({ client_id: CLIENT_ID, grant_type: 'authorization_code', code }).toString();
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome: ClientOutcome) => { if (!done) { done = true; resolve(outcome); } };
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      if (opts.abortOn === 'headers') {
        req.destroy();
        finish({ status: res.statusCode, aborted: true });
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), aborted: false }));
      res.on('error', () => finish({ status: res.statusCode, aborted: true }));
    });
    req.on('error', () => finish({ aborted: true }));
    req.end(body);
    if (opts.abortOn === 'provider' && opts.providerEntered) {
      void opts.providerEntered.then(() => {
        req.destroy();
        finish({ aborted: true });
      });
    }
  });
}

// Slots of the client-wide budget still held once requests have settled.
const clientCharges = () => limiter.set(clientKey(CLIENT_ID)).size;

beforeEach(() => {
  settled = [];
  settledWaiters = [];
  limiter = inMemoryLimiter();
  mocks.rateLimiter.mockReset();
  mocks.rateLimiter.mockImplementation(limiter.rateLimiter);
  mocks.peekRateLimit.mockReset();
  mocks.peekRateLimit.mockImplementation(limiter.peekRateLimit);
  mocks.reserveRateLimitSlot.mockReset();
  mocks.reserveRateLimitSlot.mockImplementation(limiter.reserveRateLimitSlot);
  mocks.refundRateLimitEntries.mockReset();
  mocks.refundRateLimitEntries.mockImplementation(limiter.refundRateLimitEntries);
  mocks.restampRateLimitSlot.mockReset();
  mocks.restampRateLimitSlot.mockImplementation(limiter.restampRateLimitSlot);
  mocks.getRedis.mockReset();
  mocks.getRedis.mockReturnValue(null);
  providerHandler = (_req, res) => {
    res.writeHead(500);
    res.end();
  };
  mocks.getProvider.mockReset();
  // The stand-in emits the provider's `grant.success` event (with the Koa
  // context's Node request) where the real provider would: after it accepted
  // the grant and before it writes the token response.
  standIn = Object.assign(new EventEmitter(), {
    callback: () => (req: IncomingMessage, res: ServerResponse) => providerHandler(req, res),
  });
  mocks.getProvider.mockResolvedValue(standIn);
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

/** What the provider does for a grant it accepts: emit `grant.success`, then answer 200. */
function issue(req: IncomingMessage, res: ServerResponse, payload: unknown) {
  standIn.emit('grant.success', { req, res });
  answer(res, 200, payload);
}

function answer(res: ServerResponse, status: number, payload: unknown) {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

describe('token endpoint client-wide budget, through the provider bridge', () => {
  it('does not charge a request whose client went away before the provider answered', async () => {
    const port = await startServer();
    for (let i = 0; i < 30; i++) {
      const entered = deferred();
      providerHandler = (_req, res) => {
        entered.resolve();
        // The provider is still looking up the grant; it answers only after
        // the client has gone, as an invalid grant would.
        res.once('close', () => setImmediate(() => answer(res, 400, { error: 'invalid_grant' })));
      };
      const outcome = await sendTokenRequest(port, `made-up-${i}`, { abortOn: 'provider', providerEntered: entered.promise });
      expect(outcome.aborted).toBe(true);
      await waitForSettled(i + 1);
    }
    expect(clientCharges()).toBe(0);
    // The rest of the chain sees "client closed request", not a success.
    expect(settled.map((s) => s.status)).toEqual(Array(30).fill(499));
  });

  it('does not charge a request whose client went away while the provider was answering', async () => {
    const port = await startServer();
    providerHandler = (req, res) => {
      standIn.emit('grant.success', { req, res });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"access_token":"is');
      res.once('close', () => setImmediate(() => { try { res.end('sued"}'); } catch { /* socket gone */ } }));
    };
    const outcome = await sendTokenRequest(port, 'valid-code', { abortOn: 'headers' });
    expect(outcome.aborted).toBe(true);
    await waitForSettled(1);
    expect(clientCharges()).toBe(0);
    expect(settled[0]!.status).toBe(499);
  });

  it('does not charge a request the provider refused with a 4xx', async () => {
    const port = await startServer();
    providerHandler = (_req, res) => answer(res, 400, { error: 'invalid_grant' });
    const outcome = await sendTokenRequest(port, 'made-up');
    expect(outcome.status).toBe(400);
    await waitForSettled(1);
    expect(clientCharges()).toBe(0);
    expect(settled[0]!.status).toBe(400);
  });

  it('does not charge, and still answers, a request on which the provider threw', async () => {
    const port = await startServer();
    providerHandler = () => {
      throw new Error('provider failed');
    };
    const outcome = await sendTokenRequest(port, 'valid-code');
    // The caller gets a 500 answer instead of an empty 200.
    expect(outcome.aborted).toBe(false);
    expect(outcome.status).toBe(500);
    await waitForSettled(1);
    expect(clientCharges()).toBe(0);
    expect(settled[0]!.status).toBe(500);
  });

  it('does not charge a request whose response failed with an error before it completed', async () => {
    const port = await startServer();
    providerHandler = (_req, res) => {
      res.emit('error', new Error('write failed'));
      res.destroy();
    };
    await sendTokenRequest(port, 'valid-code');
    await waitForSettled(1);
    expect(clientCharges()).toBe(0);
    expect(settled[0]!.status).toBe(500);
  });

  it('charges exactly once for a token the provider issued and finished writing', async () => {
    const port = await startServer();
    providerHandler = (req, res) => issue(req, res, { access_token: 'issued', token_type: 'Bearer' });
    const outcome = await sendTokenRequest(port, 'valid-code');
    expect(outcome.status).toBe(200);
    expect(JSON.parse(outcome.body ?? '{}')).toMatchObject({ access_token: 'issued' });
    await waitForSettled(1);
    expect(clientCharges()).toBe(1);
    expect(settled[0]!.status).toBe(200);
  });

  it('measures the charge for an issued token from when it was issued, not when the request was admitted', async () => {
    const port = await startServer();
    const admittedAt = Date.now();
    let issuedAt = 0;
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      providerHandler = (req, res) => {
        // The provider takes a while to issue: time moves on between the
        // reservation and the token.
        issuedAt = admittedAt + 7_000;
        nowSpy.mockImplementation(() => issuedAt);
        issue(req, res, { access_token: 'issued', token_type: 'Bearer' });
      };
      expect((await sendTokenRequest(port, 'valid-code')).status).toBe(200);
      await waitForSettled(1);
    } finally {
      nowSpy.mockRestore();
    }
    const [member] = [...limiter.set(clientKey(CLIENT_ID))];
    expect(member).toBeDefined();
    expect(limiter.scores.get(member!)).toBe(issuedAt);
  });

  it('does not charge a completed 2xx on which the provider issued no token', async () => {
    const port = await startServer();
    providerHandler = (_req, res) => {
      res.writeHead(204);
      res.end();
    };
    expect((await sendTokenRequest(port, 'no-token')).status).toBe(204);
    providerHandler = (_req, res) => answer(res, 200, { note: 'not a token response' });
    expect((await sendTokenRequest(port, 'no-token')).status).toBe(200);
    await waitForSettled(2);
    expect(clientCharges()).toBe(0);
  });

  it('does not count a token issued on one request toward another request on the same connection', async () => {
    const port = await startServer();
    let n = 0;
    providerHandler = (req, res) => {
      n += 1;
      if (n === 1) issue(req, res, { access_token: 'issued', token_type: 'Bearer' });
      else answer(res, 200, { note: 'not a token response' });
    };
    expect((await sendTokenRequest(port, 'first')).status).toBe(200);
    expect((await sendTokenRequest(port, 'second')).status).toBe(200);
    await waitForSettled(2);
    expect(clientCharges()).toBe(1);
  });

  it('a flood of invalid grants from one source does not stop another source with a valid grant for the same client', async () => {
    const port = await startServer();
    providerHandler = (req, res) => {
      // The route pre-buffers the body onto the request for the provider.
      const body = (req as IncomingMessage & { rawBody?: Buffer }).rawBody;
      const params = new URLSearchParams(body?.toString('utf8') ?? '');
      if (params.get('code') === 'valid-code') issue(req, res, { access_token: 'issued', token_type: 'Bearer' });
      else answer(res, 400, { error: 'invalid_grant' });
    };
    for (let i = 0; i < 45; i++) {
      expect((await sendTokenRequest(port, `made-up-${i}`)).status).toBe(400);
    }
    await waitForSettled(45);
    expect(clientCharges()).toBe(0);
    const res = await sendTokenRequest(port, 'valid-code');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({ access_token: 'issued' });
  });

  it('holds the budget for requests in flight, so concurrent exchanges cannot pass the limit', async () => {
    const port = await startServer();
    // 29 tokens already issued in this window: one slot is left.
    for (let i = 0; i < 29; i++) limiter.set(clientKey(CLIENT_ID)).add(`earlier-${i}`);
    const gate = deferred();
    const entered = deferred();
    providerHandler = (req, res) => {
      entered.resolve();
      void gate.promise.then(() => issue(req, res, { access_token: 'issued', token_type: 'Bearer' }));
    };
    const first = sendTokenRequest(port, 'valid-code-1');
    await entered.promise;
    // The second exchange arrives while the first is still with the provider.
    const second = sendTokenRequest(port, 'valid-code-2');
    const secondOutcome = await Promise.race([second, new Promise<null>((r) => setTimeout(() => r(null), 200))]);
    gate.resolve();
    const outcomes = [await first, secondOutcome ?? await second];
    await waitForSettled(2);
    expect(outcomes.map((o) => o.status).sort()).toEqual([200, 429]);
    expect(clientCharges()).toBe(30);
  });

  it('still bounds issued tokens per client: the 31st in a window is refused', async () => {
    const port = await startServer();
    providerHandler = (req, res) => issue(req, res, { access_token: 'issued', token_type: 'Bearer' });
    for (let i = 0; i < 30; i++) {
      expect((await sendTokenRequest(port, 'valid-code')).status).toBe(200);
      await waitForSettled(i + 1);
    }
    const res = await sendTokenRequest(port, 'valid-code');
    expect(res.status).toBe(429);
    expect(JSON.parse(res.body ?? '{}')).toEqual({ error: 'rate_limited' });
  });
});
