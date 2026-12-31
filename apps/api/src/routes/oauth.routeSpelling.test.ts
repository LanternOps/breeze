import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createAdaptorServer, type HttpBindings } from '@hono/node-server';
import { connect } from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair } from 'jose';
import { Provider } from 'oidc-provider';

// The provider's router folds letter case and retries a path without one
// trailing slash, so it answers more spellings of each endpoint than the route
// middleware compares against. This file drives the REAL provider (production
// routes and features, memory adapter, one static client) behind the real
// route middleware over a real socket, and checks that every spelling the
// provider would answer is either limited exactly like the canonical path or
// not served at all.

type CallableDelegate = (...args: any[]) => any;

const mocks = vi.hoisted(() => ({
  served: [] as string[],
  provider: null as unknown,
  rateLimiter: vi.fn<CallableDelegate>(),
  reserveRateLimitSlot: vi.fn<CallableDelegate>(),
  refundRateLimitEntries: vi.fn<CallableDelegate>(),
}));

vi.mock('../config/env', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/env')>(),
  MCP_OAUTH_ENABLED: true,
  OAUTH_DCR_ENABLED: true,
  OAUTH_ISSUER: 'https://issuer.example',
  OAUTH_RESOURCE_URL: 'https://issuer.example/mcp/server',
  OAUTH_COOKIE_SECRET: 'route-spelling-test-cookie-secret-0123456789',
}));
vi.mock('../services/connectionHealth/oauthRetryCounter', () => ({ recordRefreshRetry: vi.fn() }));
vi.mock('../db', () => ({
  db: { select: vi.fn(() => { throw new Error('unexpected db access'); }) },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => unknown) => fn()),
}));
vi.mock('../services/tenantStatus', () => ({
  TenantInactiveError: class TenantInactiveError extends Error {},
  assertActiveTenantContext: vi.fn(async () => {}),
  getActivePartner: vi.fn(async () => null),
  getActiveOrgTenant: vi.fn(async () => null),
}));
vi.mock('../services/redis', () => ({ getRedis: () => null }));
vi.mock('../oauth/cimdKnownClient', () => ({ isActiveMaterializedCimdClient: async () => false }));
vi.mock('../oauth/cimdClients', () => ({ cimdAllowClient: vi.fn(async () => false) }));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: mocks.rateLimiter,
  reserveRateLimitSlot: mocks.reserveRateLimitSlot,
  refundRateLimitEntries: mocks.refundRateLimitEntries,
}));
vi.mock('../oauth/provider', async (importOriginal) => ({
  ...await importOriginal<typeof import('../oauth/provider')>(),
  getProvider: async () => mocks.provider,
}));

import { buildOidcProviderConfiguration } from '../oauth/provider';
import { oauthRoutes } from './oauth';

const resetAt = new Date('2026-04-23T00:00:00.000Z');
const CLIENT_ID = 'route-spelling-client';
let server: Server | undefined;
let port = 0;

beforeAll(async () => {
  const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = { ...(await exportJWK(privateKey)), kid: 'test', alg: 'EdDSA', use: 'sig' };
  const { adapter: _adapter, ...config } = buildOidcProviderConfiguration({ keys: [jwk] } as never, { cimdEnabled: false });
  const provider = new Provider('https://issuer.example', {
    ...config,
    clients: [{
      client_id: CLIENT_ID,
      token_endpoint_auth_method: 'none',
      redirect_uris: ['http://127.0.0.1:3000/cb'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }],
  });
  provider.proxy = true;
  const realCallback = provider.callback();
  // Record every request the provider is handed, so "not served" is checked
  // against the provider itself rather than inferred from a status code.
  mocks.provider = {
    callback: () => (req: { method?: string; url?: string }, res: unknown) => {
      mocks.served.push(`${req.method} ${req.url}`);
      return realCallback(req as never, res as never);
    },
  };

  // Mounted the way the API mounts it.
  const app = new Hono<{ Bindings: HttpBindings }>();
  app.route('/oauth', oauthRoutes);
  server = createAdaptorServer({ fetch: app.fetch }) as Server;
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

beforeEach(() => {
  mocks.served = [];
  mocks.rateLimiter.mockReset();
  mocks.reserveRateLimitSlot.mockReset();
  mocks.rateLimiter.mockResolvedValue({ allowed: true, remaining: 10, resetAt });
  mocks.reserveRateLimitSlot.mockResolvedValue({ allowed: true, remaining: 10, resetAt, member: 'slot-1' });
  mocks.refundRateLimitEntries.mockReset();
  mocks.refundRateLimitEntries.mockResolvedValue(true);
});

type RawResponse = { status: number; body: string };

/** Sends one request with the request target written exactly as given. */
function rawRequest(method: string, target: string, body = '', contentType = 'application/x-www-form-urlencoded'): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let out = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => { out += chunk; });
    socket.on('error', reject);
    socket.on('end', () => {
      const status = Number(out.split('\r\n')[0]?.split(' ')[1] ?? 0);
      const bodyStart = out.indexOf('\r\n\r\n');
      resolve({ status, body: bodyStart === -1 ? '' : out.slice(bodyStart + 4) });
    });
    socket.write(
      `${method} ${target} HTTP/1.1\r\nHost: issuer.example\r\nContent-Type: ${contentType}\r\n`
      + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      'latin1',
    );
  });
}

const tokenBody = new URLSearchParams({
  client_id: CLIENT_ID,
  grant_type: 'authorization_code',
  code: 'not-a-real-code',
  redirect_uri: 'http://127.0.0.1:3000/cb',
  code_verifier: 'a'.repeat(43),
}).toString();

// Bucket names without the caller part (address key or client hash).
const BUCKETS = ['oauth:token:ip', 'oauth:token:client', 'oauth:revocation:ip', 'oauth:authorize', 'oauth:register'];
const bucketOf = (key: unknown) => BUCKETS.find((b) => String(key).startsWith(`${b}:`)) ?? String(key);
const limiterKeys = () => mocks.rateLimiter.mock.calls.map((call) => bucketOf(call[1]));
const reserveKeys = () => mocks.reserveRateLimitSlot.mock.calls.map((call) => bucketOf(call[1]));

describe('oauth provider routes: other spellings of a path', () => {
  it('limits the canonical token path and hands it to the provider', async () => {
    const res = await rawRequest('POST', '/oauth/token', tokenBody);
    expect(res.status).toBe(400);
    expect(res.body).toContain('invalid_grant');
    expect(mocks.served).toEqual(['POST /oauth/token']);
    expect(limiterKeys()).toEqual(['oauth:token:ip']);
    expect(reserveKeys()).toEqual(['oauth:token:client']);
  });

  // Each of these is answered as the token endpoint by the provider's router.
  it.each([
    '/oauth/token/',
    '/oauth/Token',
    '/oauth/TOKEN',
    '/oauth/TOKEN/',
    '/oauth/tOkEn/',
    '/oauth/Token?x=1',
    '/oauth/Token#x',
    '/oauth/token/#x',
  ])('does not serve POST %s', async (target) => {
    const res = await rawRequest('POST', target, tokenBody);
    expect(res.status).toBe(404);
    expect(mocks.served).toEqual([]);
    expect(mocks.reserveRateLimitSlot).not.toHaveBeenCalled();
  });

  it('does not serve a token path whose prefix differs in case (the API mount is exact)', async () => {
    const res = await rawRequest('POST', '/OAUTH/token', tokenBody);
    expect(res.status).toBe(404);
    expect(mocks.served).toEqual([]);
  });

  // [method, canonical target, a key prefix the canonical request is limited under or null]
  const routes: Array<[string, string, string | null]> = [
    ['POST', '/oauth/token/revocation', 'oauth:revocation:ip'],
    ['POST', '/oauth/token/introspection', null],
    ['GET', '/oauth/auth', 'oauth:authorize'],
    ['GET', '/oauth/auth/someInteractionUid', null],
    ['POST', '/oauth/reg', 'oauth:register'],
    ['GET', '/oauth/reg/someClientId', 'oauth:register'],
    ['PUT', '/oauth/reg/someClientId', 'oauth:register'],
    ['DELETE', '/oauth/reg/someClientId', 'oauth:register'],
    ['GET', '/oauth/jwks', null],
    ['GET', '/oauth/me', null],
    ['POST', '/oauth/me', null],
    ['GET', '/oauth/session/end', null],
    ['POST', '/oauth/session/end/confirm', null],
    ['GET', '/oauth/session/end/success', null],
  ];

  /** Variants the provider's router treats as the same route. */
  function spellings(target: string): string[] {
    const parts = target.split('/');
    // Static segments after "/oauth"; the last segment of a /:param route is
    // a value, not part of the route.
    const isParamRoute = /^\/oauth\/(auth|reg)\/[^/]+$/.test(target);
    const staticIdx = parts.map((_, i) => i).filter((i) => i >= 2 && !(isParamRoute && i === parts.length - 1));
    const upperOne = [...parts];
    upperOne[staticIdx[staticIdx.length - 1]!] = upperOne[staticIdx[staticIdx.length - 1]!]!.toUpperCase();
    const upperAll = parts.map((p, i) => (staticIdx.includes(i) ? p.toUpperCase() : p));
    return [`${target}/`, upperOne.join('/'), `${upperAll.join('/')}/`];
  }

  it.each(routes)('%s %s is served only under its canonical spelling', async (method, target, key) => {
    const body = method === 'POST' && target === '/oauth/reg' ? '{}' : '';
    const contentType = target.startsWith('/oauth/reg') ? 'application/json' : 'application/x-www-form-urlencoded';

    const canonical = await rawRequest(method, target, body, contentType);
    expect(canonical.status).not.toBe(404);
    expect(mocks.served).toEqual([`${method} ${target}`]);
    if (key) expect(limiterKeys()).toEqual([key]);

    for (const variant of spellings(target)) {
      mocks.served = [];
      mocks.rateLimiter.mockClear();
      const res = await rawRequest(method, variant, body, contentType);
      expect({ variant, status: res.status, served: mocks.served }).toEqual({ variant, status: 404, served: [] });
    }
  });

  // GET routes are also answered for HEAD by the provider.
  it('limits HEAD on the authorization endpoint like GET', async () => {
    await rawRequest('HEAD', '/oauth/auth?client_id=x');
    expect(mocks.served).toEqual(['HEAD /oauth/auth?client_id=x']);
    expect(limiterKeys()).toEqual(['oauth:authorize']);
  });

  it('limits HEAD on a registration path like GET', async () => {
    await rawRequest('HEAD', '/oauth/reg/someClientId');
    expect(mocks.served).toEqual(['HEAD /oauth/reg/someClientId']);
    expect(limiterKeys()).toEqual(['oauth:register']);
  });

  it('does not serve a provider path that carries characters outside printable ASCII', async () => {
    const res = await rawRequest('POST', '/oauth/Token ', tokenBody);
    expect(mocks.served).toEqual([]);
    expect(res.status === 404 || res.status === 400).toBe(true);
  });
});
