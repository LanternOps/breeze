import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EdrProviderRequestError } from '../types';
import { SOPHOS_MAX_PAGES, SophosClient, type SophosTenantRef } from './client';
import {
  FAKE_CREDS, FAKE_TOKEN, GLOBAL, HOST_A, HOST_B, PARTNER_ID, TENANT_A, TENANT_B, TOKEN_ROUTE,
  fakeSophos, fixture, page, uid, type FakeReply, type FakeRoute,
} from './__fixtures__/fakeSophos';

const A: SophosTenantRef = { tenantId: TENANT_A, apiHost: HOST_A };
const B: SophosTenantRef = { tenantId: TENANT_B, apiHost: HOST_B };
const EP = uid(11);
const EPS = `GET ${HOST_A}/endpoint/v1/endpoints`;
const ALERTS = `GET ${HOST_A}/common/v1/alerts`;
const ISO = `${HOST_A}/endpoint/v1/endpoints/${EP}/isolation`;
const SCAN = `POST ${HOST_A}/endpoint/v1/endpoints/${EP}/scans`;
const TENANTS = `GET ${GLOBAL}/partner/v1/tenants`;
const WHOAMI = `GET ${GLOBAL}/whoami/v1`;

let clock: Date;
const sleep = vi.fn(async (_ms: number) => {});
const acquire = vi.fn(async (_c?: string) => {});

function setup(routes: Record<string, FakeRoute>, o: { runCache?: Map<string, Promise<unknown>>; random?: () => number } = {}) {
  const v = fakeSophos(routes);
  const client = new SophosClient({
    creds: FAKE_CREDS, fetch: v.fetch, limiter: { acquire }, runCache: o.runCache ?? new Map(), sleep, now: () => clock, random: o.random ?? (() => 0.5),
  });
  return { ...v, client };
}
const errorOf = async (p: Promise<unknown>): Promise<EdrProviderRequestError> => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(EdrProviderRequestError);
  return e as EdrProviderRequestError;
};
const endpoint = (n: number, tenant = TENANT_A) => ({ id: uid(n), type: 'computer', tenant: { id: tenant } });
const alert = (n: number, tenant = TENANT_A) => ({ ...fixture('alerts-page.json').items[0], id: uid(n), tenant: { id: tenant } });

beforeEach(() => { vi.clearAllMocks(); clock = new Date('2026-12-22T12:00:00Z'); });

describe('token', () => {
  it('is minted with the client-credentials form body, and the secret goes nowhere else', async () => {
    const s = setup({ [WHOAMI]: { body: fixture('whoami-partner.json') } });
    await s.client.whoami();
    const [mint] = s.to(TOKEN_ROUTE);
    expect(Object.fromEntries(new URLSearchParams(mint!.body))).toEqual({
      grant_type: 'client_credentials', client_id: FAKE_CREDS.clientId, client_secret: FAKE_CREDS.clientSecret, scope: 'token',
    });
    expect(mint!.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' });
    expect(mint!.url.search).toBe('');
    const [who] = s.api();
    expect(who!.headers).toEqual({ Authorization: `Bearer ${FAKE_TOKEN}`, Accept: 'application/json' });
    expect(JSON.stringify([who!.url.href, who!.headers, who!.body])).not.toContain(FAKE_CREDS.clientSecret);
  });

  it('is reused across calls and clients of one runCache; concurrent first calls mint once', async () => {
    const runCache = new Map<string, Promise<unknown>>();
    const s = setup({ [EPS]: page([]), [`GET ${HOST_B}/endpoint/v1/endpoints`]: page([]) }, { runCache });
    await Promise.all([s.client.listEndpoints(A), s.client.listEndpoints(B), s.client.listEndpoints(A)]);
    const again = new SophosClient({ creds: FAKE_CREDS, fetch: s.fetch, limiter: { acquire }, runCache, sleep, now: () => clock });
    await again.listEndpoints(A);
    expect(s.to(TOKEN_ROUTE)).toHaveLength(1);
  });

  it('is refreshed when less than five minutes remain', async () => {
    const s = setup({ [EPS]: page([]) });
    await s.client.listEndpoints(A);
    clock = new Date(clock.getTime() + 54 * 60_000);
    await s.client.listEndpoints(A);
    expect(s.to(TOKEN_ROUTE)).toHaveLength(1);
    clock = new Date(clock.getTime() + 2 * 60_000);
    await Promise.all([s.client.listEndpoints(A), s.client.listEndpoints(A)]);
    expect(s.to(TOKEN_ROUTE)).toHaveLength(2);
  });

  it('a rejected mint is not cached', async () => {
    const s = setup({ [TOKEN_ROUTE]: [{ status: 401, body: {} }, { body: fixture('token.json') }], [EPS]: page([]) });
    await errorOf(s.client.listEndpoints(A));
    await expect(s.client.listEndpoints(A)).resolves.toEqual([]);
  });

  it('a read answered 401 refreshes the token and retries once, never more', async () => {
    const s = setup({
      [TOKEN_ROUTE]: [{ body: fixture('token.json') }, { body: { ...fixture('token.json'), access_token: 'eyJ.fake.second' } }],
      [EPS]: [{ status: 401 }, page([endpoint(11)])],
    });
    await expect(s.client.listEndpoints(A)).resolves.toHaveLength(1);
    expect(s.to(EPS).map((c) => c.headers.Authorization)).toEqual([`Bearer ${FAKE_TOKEN}`, 'Bearer eyJ.fake.second']);

    const dead = setup({ [EPS]: { status: 401 } });
    expect(await errorOf(dead.client.listEndpoints(A))).toMatchObject({ code: 'tenant_forbidden' });
    expect(dead.to(EPS)).toHaveLength(2);
    expect(dead.to(TOKEN_ROUTE)).toHaveLength(2);
  });

  it('two tenants answered 401 at once share one refresh', async () => {
    const s = setup({
      [TOKEN_ROUTE]: (_c, n) => ({ body: { ...fixture('token.json'), access_token: `eyJ.fake.${n}` } }),
      [EPS]: (c) => (c.headers.Authorization === 'Bearer eyJ.fake.0' ? { status: 401 } : page([])),
      [`GET ${HOST_B}/endpoint/v1/endpoints`]: (c) => (c.headers.Authorization === 'Bearer eyJ.fake.0' ? { status: 401 } : page([])),
    });
    await Promise.all([s.client.listEndpoints(A), s.client.listEndpoints(B)]);
    expect(s.to(TOKEN_ROUTE)).toHaveLength(2);
  });
});

describe('budget', () => {
  it('every request, the token included, is admitted by the limiter first', async () => {
    const s = setup({ [EPS]: page([]) });
    await s.client.listEndpoints(A);
    expect(acquire.mock.calls).toEqual([[undefined], [undefined]]);
    acquire.mockRejectedValueOnce(new EdrProviderRequestError('budget', { code: 'rate_budget_exhausted', reauth: false, scope: 'connection' }));
    expect(await errorOf(s.client.listEndpoints(A))).toMatchObject({ code: 'rate_budget_exhausted' });
    expect(s.to(EPS)).toHaveLength(1);
  });

  it('a write and the token it needs both use the actions class, so its reserve is reachable', async () => {
    const s = setup({ [`PATCH ${ISO}`]: { body: { enabled: true } } });
    await s.client.setIsolation(A, EP, true, 'x');
    expect(acquire.mock.calls).toEqual([['actions'], ['actions']]);
  });
});

describe('root calls', () => {
  it('whoami is asked once per run', async () => {
    const s = setup({ [WHOAMI]: { body: fixture('whoami-partner.json') } });
    await Promise.all([s.client.whoami(), s.client.whoami()]);
    expect(s.to(WHOAMI)).toHaveLength(1);
  });

  it.each([
    ['partner', 'X-Partner-ID', '/partner/v1/tenants'],
    ['organization', 'X-Organization-ID', '/organization/v1/tenants'],
  ] as const)('%s tenants: header, page numbers, all pages', async (kind, header, path) => {
    const [t1, t2] = fixture('tenants-page.json').items;
    const s = setup({ [`GET ${GLOBAL}${path}`]: (c) => ({ body: { items: [c.url.searchParams.get('page') === '1' ? t1 : t2], pages: { current: Number(c.url.searchParams.get('page')), size: 1, total: 2 } } }) });
    const got = await (kind === 'partner' ? s.client.listPartnerTenants(PARTNER_ID) : s.client.listOrganizationTenants(PARTNER_ID));
    expect(got.map((t) => t.id)).toEqual([TENANT_A, TENANT_B]);
    expect(s.api().map((c) => c.headers[header])).toEqual([PARTNER_ID, PARTNER_ID]);
    expect(s.api().every((c) => !('X-Tenant-ID' in c.headers))).toBe(true);
    expect(s.api().map((c) => c.url.searchParams.get('page'))).toEqual(['1', '2']);
    expect(s.api()[0]!.url.searchParams.get('pageSize')).toBe('100');
  });

  it('a tenant list that ends early, or does not say how long it is, fails instead of dropping tenants', async () => {
    const short = setup({ [TENANTS]: [{ body: { items: [fixture('tenants-page.json').items[0]], pages: { total: 2 } } }, { body: { items: [], pages: { total: 2 } } }] });
    expect(await errorOf(short.client.listPartnerTenants(PARTNER_ID))).toMatchObject({ code: 'malformed_response', scope: 'connection' });
    const silent = setup({ [TENANTS]: { body: { items: fixture('tenants-page.json').items, pages: {} } } });
    expect(await errorOf(silent.client.listPartnerTenants(PARTNER_ID))).toMatchObject({ code: 'malformed_response', scope: 'connection' });
  });

  it('past the page cap -> too_many_tenants', async () => {
    const s = setup({ [TENANTS]: { body: { items: [], pages: { total: SOPHOS_MAX_PAGES.tenants + 1 } } } });
    expect(await errorOf(s.client.listPartnerTenants(PARTNER_ID))).toMatchObject({ code: 'too_many_tenants', scope: 'connection', reauth: false });
  });
});

describe('endpoints', () => {
  it('follows pageFromKey with view=full', async () => {
    const s = setup({ [EPS]: (c) => (c.url.searchParams.get('pageFromKey') === 'k=2&' ? page([endpoint(12)]) : page([endpoint(11)], 'k=2&')) });
    expect((await s.client.listEndpoints(A)).map((e) => e.id)).toEqual([uid(11), uid(12)]);
    expect(s.api().map((c) => c.url.searchParams.get('view'))).toEqual(['full', 'full']);
    expect(s.api()[0]!.url.searchParams.get('pageSize')).toBe('100');
    expect(s.api()[0]!.url.searchParams.has('pageFromKey')).toBe(false);
  });

  it('a page that keeps failing fails the list, never a partial one', async () => {
    const s = setup({ [EPS]: (c) => (c.url.searchParams.has('pageFromKey') ? { status: 500 } : page([endpoint(11)], 'k2')) });
    expect(await errorOf(s.client.listEndpoints(A))).toMatchObject({ code: 'vendor_unavailable', scope: 'tenant' });
    expect(s.api()).toHaveLength(4);
  });

  it('a first page that stops short of the total Sophos reports fails (a paging key we did not recognise)', async () => {
    const s = setup({ [EPS]: page([endpoint(11)], undefined, { items: 240 }) });
    expect(await errorOf(s.client.listEndpoints(A))).toMatchObject({ code: 'malformed_response', scope: 'tenant' });
  });

  it('a repeated paging key fails instead of looping; the cap throws too_many_endpoints', async () => {
    const loop = setup({ [EPS]: page([endpoint(11)], 'same') });
    expect(await errorOf(loop.client.listEndpoints(A))).toMatchObject({ code: 'malformed_response' });
    expect(loop.api()).toHaveLength(2);
    const s = setup({ [EPS]: (_c, n) => page([endpoint(n)], `k${n}`) });
    expect(await errorOf(s.client.listEndpoints(A))).toMatchObject({ code: 'too_many_endpoints', scope: 'tenant' });
    expect(s.api()).toHaveLength(SOPHOS_MAX_PAGES.endpoints);
  });

  it('a list that ends early on a LATER page fails: the rows left out would be deleted as gone', async () => {
    const items = fixture('endpoints-page.json').items;
    const cut = setup({ [EPS]: [page([items[0]], 'k1', { items: 3 }), page([items[1]], undefined, { items: 3 })] });
    expect(await errorOf(cut.client.listEndpoints(A))).toMatchObject({ code: 'malformed_response', scope: 'tenant' });
    // The total is only on the first page.
    const once = setup({ [EPS]: [page([items[0]], 'k1', { items: 3 }), page([items[1]])] });
    expect(await errorOf(once.client.listEndpoints(A))).toMatchObject({ code: 'malformed_response', scope: 'tenant' });
  });

  it('a total that moves while paging is not a short list', async () => {
    const items = fixture('endpoints-page.json').items;
    for (const [first, last] of [[2, 3], [3, 2]] as const) {
      const s = setup({ [EPS]: [page([items[0]], 'k1', { items: first }), page([items[1]], undefined, { items: last })] });
      await expect(s.client.listEndpoints(A)).resolves.toHaveLength(2);
    }
  });

  it('a tenant list shorter than the total Sophos reports fails, also past the first page', async () => {
    const [t1, t2] = fixture('tenants-page.json').items;
    const s = setup({ [TENANTS]: [{ body: { items: [t1], pages: { total: 2, items: 3 } } }, { body: { items: [t2], pages: { total: 2, items: 3 } } }] });
    expect(await errorOf(s.client.listPartnerTenants(PARTNER_ID))).toMatchObject({ code: 'malformed_response', scope: 'connection' });
  });

  it('countEndpoints reads the total from one tiny page', async () => {
    const s = setup({ [EPS]: page([endpoint(11)], 'k', { items: 42 }) });
    await expect(s.client.countEndpoints(A)).resolves.toBe(42);
    expect(Object.fromEntries(s.api()[0]!.url.searchParams)).toMatchObject({ pageSize: '1', pageTotal: 'true' });
    const none = setup({ [EPS]: page([endpoint(11)]) });
    expect(await errorOf(none.client.countEndpoints(A))).toMatchObject({ code: 'malformed_response', scope: 'tenant' });
  });
});

describe('alerts', () => {
  it('lists from an inclusive instant, oldest first, endpoint and server products only', async () => {
    const s = setup({ [ALERTS]: page([alert(51)]) });
    const r = await s.client.listAlerts(A, { from: new Date('2026-12-20T00:00:00Z'), maxPages: 2 });
    expect(r).toMatchObject({ complete: true, alerts: [{ id: uid(51) }] });
    expect(Object.fromEntries(s.api()[0]!.url.searchParams)).toEqual({
      from: '2026-12-20T00:00:00.000Z', product: 'endpoint,server', sort: 'raisedAt:asc', pageSize: '100',
    });
  });

  it('stops at maxPages and says the list is not complete', async () => {
    const s = setup({ [ALERTS]: (_c, n) => page([alert(n)], `k${n}`) });
    const r = await s.client.listAlerts(A, { from: clock, maxPages: 3 });
    expect(r.complete).toBe(false);
    expect(r.alerts).toHaveLength(3);
    expect(s.api()).toHaveLength(3);
  });

  it('getAlertsByIds asks 120 ids as 50/50/20 and never calls for none', async () => {
    const s = setup({ [ALERTS]: page([]) });
    await s.client.getAlertsByIds(A, Array.from({ length: 120 }, (_, i) => uid(i)));
    expect(s.api().map((c) => c.url.searchParams.get('ids')!.split(',').length)).toEqual([50, 50, 20]);
    await s.client.getAlertsByIds(A, []);
    expect(s.api()).toHaveLength(3);
  });

  it('getAlertsByIds follows paging, so a small page never reads as "absent"', async () => {
    const s = setup({ [ALERTS]: (c) => (c.url.searchParams.has('pageFromKey') ? page([alert(2)]) : page([alert(1)], 'k')) });
    expect((await s.client.getAlertsByIds(A, [uid(1), uid(2)])).map((a) => a.id)).toEqual([uid(1), uid(2)]);
  });

  it('getAlert: 404 -> not_found; a body for another alert is malformed', async () => {
    const s = setup({ [`${ALERTS}/${uid(51)}`]: { status: 404 }, [`${ALERTS}/${uid(52)}`]: { body: alert(53) }, [`${ALERTS}/${uid(54)}`]: { body: alert(54) } });
    await expect(s.client.getAlert(A, uid(51))).resolves.toBe('not_found');
    expect(await errorOf(s.client.getAlert(A, uid(52)))).toMatchObject({ code: 'malformed_response' });
    await expect(s.client.getAlert(A, uid(54))).resolves.toMatchObject({ id: uid(54) });
  });
});

describe('writes', () => {
  it('setIsolation: PATCH with a clipped comment', async () => {
    const s = setup({ [`PATCH ${ISO}`]: { body: fixture('isolation.json') } });
    await expect(s.client.setIsolation(A, EP, true, 'c'.repeat(500))).resolves.toEqual({ enabled: true });
    const [c] = s.api();
    expect(JSON.parse(c!.body!)).toEqual({ enabled: true, comment: 'c'.repeat(400) });
    expect(c!.headers).toEqual({ Authorization: `Bearer ${FAKE_TOKEN}`, Accept: 'application/json', 'Content-Type': 'application/json', 'X-Tenant-ID': TENANT_A });
    expect(c!.deadlineMs).toBeGreaterThan(0);
  });

  it('startScan: POST {}', async () => {
    const s = setup({ [SCAN]: { status: 201, body: fixture('scan-accepted.json') } });
    await expect(s.client.startScan(A, EP)).resolves.toBeUndefined();
    expect(s.api()[0]!.body).toBe('{}');
  });

  const maybeSent: Array<[string, FakeReply]> = [
    ['a timeout', new Error('socket hang up')],
    ['HTTP 500', { status: 500 }],
    ['HTTP 502', { status: 502 }],
    ['HTTP 408', { status: 408 }],
    ['a redirect', { status: 307, headers: { location: 'https://evil.test/' } }],
    ['a 2xx that is not JSON', { status: 200, body: '<html>' }],
    ['a 2xx of another shape', { status: 200, body: { ok: 1 } }],
  ];
  it.each(maybeSent)('%s after a write -> outcome_unknown, exactly one request', async (_n, reply) => {
    const s = setup({ [`PATCH ${ISO}`]: reply, [SCAN]: reply });
    expect(await errorOf(s.client.setIsolation(A, EP, true, 'x'))).toMatchObject({ code: 'outcome_unknown', scope: 'operation', reauth: false });
    expect(await errorOf(s.client.startScan(A, EP))).toMatchObject({ code: 'outcome_unknown', scope: 'operation' });
    expect(s.api()).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a 2xx that reports the opposite state is not a success', async () => {
    const s = setup({ [`PATCH ${ISO}`]: { body: { enabled: false } } });
    expect(await errorOf(s.client.setIsolation(A, EP, true, 'x'))).toMatchObject({ code: 'outcome_unknown' });
  });

  it.each([
    [401, 'tenant_forbidden', 'tenant'],
    [403, 'forbidden', 'operation'],
    [404, 'target_not_found', 'operation'],
    [409, 'action_in_progress', 'operation'],
    [400, 'vendor_rejected', 'operation'],
    [422, 'vendor_rejected', 'operation'],
    [429, 'rate_limited', 'connection'],
  ])('HTTP %s on a write -> %s, one request, no reauth', async (status, code, scope) => {
    const s = setup({ [`PATCH ${ISO}`]: { status }, [SCAN]: { status } });
    expect(await errorOf(s.client.setIsolation(A, EP, true, 'x'))).toMatchObject({ code, scope, reauth: false });
    expect(await errorOf(s.client.startScan(A, EP))).toMatchObject({ code, scope, reauth: false });
    expect(s.api()).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a 403 on a write says the role cannot do it', async () => {
    const s = setup({ [`PATCH ${ISO}`]: { status: 403 } });
    expect((await errorOf(s.client.setIsolation(A, EP, true, 'x'))).message).toContain("The Sophos credential's role cannot perform this action");
  });

  it('a token that cannot be minted for a write fails it before anything is sent, without retrying', async () => {
    const s = setup({ [TOKEN_ROUTE]: { status: 503 }, [`PATCH ${ISO}`]: { body: { enabled: true } } });
    expect(await errorOf(s.client.setIsolation(A, EP, true, 'x'))).toMatchObject({ code: 'vendor_unavailable', scope: 'connection' });
    expect(s.calls).toHaveLength(1);
  });
});

describe('error table: reads', () => {
  type Case = [string, string, (c: SophosClient) => Promise<unknown>, FakeReply, Record<string, unknown>, number];
  const cases: Case[] = [
    ['token 400', TOKEN_ROUTE, (c) => c.whoami(), { status: 400 }, { code: 'invalid_credentials', scope: 'connection', reauth: true }, 1],
    ['token 401', TOKEN_ROUTE, (c) => c.whoami(), { status: 401 }, { code: 'invalid_credentials', scope: 'connection', reauth: true }, 1],
    ['token 403', TOKEN_ROUTE, (c) => c.whoami(), { status: 403 }, { code: 'vendor_rejected', scope: 'connection', reauth: false }, 1],
    ['token 429', TOKEN_ROUTE, (c) => c.whoami(), { status: 429 }, { code: 'rate_limited', scope: 'connection', reauth: false }, 3],
    ['token 500', TOKEN_ROUTE, (c) => c.whoami(), { status: 500 }, { code: 'vendor_unavailable', scope: 'connection', reauth: false }, 3],
    ['token without a token', TOKEN_ROUTE, (c) => c.whoami(), { body: { errorCode: 'x' } }, { code: 'vendor_unavailable', scope: 'connection', reauth: false }, 3],
    ['whoami 401', WHOAMI, (c) => c.whoami(), { status: 401 }, { code: 'unauthorized', scope: 'connection', reauth: true }, 2],
    ['whoami 403', WHOAMI, (c) => c.whoami(), { status: 403 }, { code: 'insufficient_role', scope: 'connection', reauth: true }, 1],
    ['whoami 500', WHOAMI, (c) => c.whoami(), { status: 500 }, { code: 'vendor_unavailable', scope: 'connection', reauth: false }, 3],
    ['tenants 401', TENANTS, (c) => c.listPartnerTenants(PARTNER_ID), { status: 401 }, { code: 'unauthorized', scope: 'connection', reauth: true }, 2],
    ['tenants 403', TENANTS, (c) => c.listPartnerTenants(PARTNER_ID), { status: 403 }, { code: 'insufficient_role', scope: 'connection', reauth: true }, 1],
    ['tenants 404', TENANTS, (c) => c.listPartnerTenants(PARTNER_ID), { status: 404 }, { code: 'vendor_rejected', scope: 'connection', reauth: false }, 1],
    ['endpoints 403', EPS, (c) => c.listEndpoints(A), { status: 403 }, { code: 'tenant_forbidden', scope: 'tenant', reauth: false }, 1],
    ['endpoints 404', EPS, (c) => c.listEndpoints(A), { status: 404 }, { code: 'tenant_not_found', scope: 'tenant', reauth: false }, 1],
    ['endpoints 400', EPS, (c) => c.listEndpoints(A), { status: 400 }, { code: 'vendor_rejected', scope: 'tenant', reauth: false }, 1],
    ['endpoints 429', EPS, (c) => c.listEndpoints(A), { status: 429 }, { code: 'rate_limited', scope: 'connection', reauth: false }, 3],
    ['endpoints timeout', EPS, (c) => c.listEndpoints(A), new Error('timeout'), { code: 'vendor_unavailable', scope: 'tenant', reauth: false }, 3],
    ['endpoints not JSON', EPS, (c) => c.listEndpoints(A), { body: '<html>' }, { code: 'vendor_unavailable', scope: 'tenant', reauth: false }, 3],
    ['endpoints without pages', EPS, (c) => c.listEndpoints(A), { body: { items: [] } }, { code: 'malformed_response', scope: 'tenant', reauth: false }, 1],
    ['alerts 403', ALERTS, (c) => c.listAlerts(A, { from: new Date(0), maxPages: 1 }), { status: 403 }, { code: 'tenant_forbidden', scope: 'tenant', reauth: false }, 1],
    ['alerts 404', ALERTS, (c) => c.getAlertsByIds(A, [uid(1)]), { status: 404 }, { code: 'tenant_not_found', scope: 'tenant', reauth: false }, 1],
    ['isolation 404', `GET ${ISO}`, (c) => c.getIsolation(A, EP), { status: 404 }, { code: 'target_not_found', scope: 'operation', reauth: false }, 1],
  ];
  it.each(cases)('%s', async (_n, route, run, reply, expected, requests) => {
    const s = setup({ [route]: reply });
    expect(await errorOf(run(s.client))).toMatchObject(expected);
    expect(s.to(route)).toHaveLength(requests);
  });

  it('backs off with full jitter: base 1 s doubling, never above 30 s', async () => {
    const s = setup({ [EPS]: { status: 429 } }, { random: () => 1 });
    const e = await errorOf(s.client.listEndpoints(A));
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_000, 2_000]);
    expect(e.retryAfterMs).toBe(4_000);
    sleep.mockClear();
    const zero = setup({ [EPS]: { status: 500 } }, { random: () => 0 });
    await errorOf(zero.client.listEndpoints(A));
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([0, 0]);
  });
});

describe('tenant isolation', () => {
  it('host and X-Tenant-ID come from the ref of each call: interleaved tenants never cross', async () => {
    const slow = async (tenant: string) => { await new Promise((r) => setTimeout(r, 1)); return page([endpoint(11, tenant)]); };
    const s = setup({ [EPS]: () => slow(TENANT_A), [`GET ${HOST_B}/endpoint/v1/endpoints`]: () => slow(TENANT_B) });
    await Promise.all(Array.from({ length: 10 }, (_, i) => s.client.listEndpoints(i % 2 ? A : B)));
    expect(s.api()).toHaveLength(10);
    for (const c of s.api()) expect(c.headers['X-Tenant-ID']).toBe(c.url.origin === HOST_A ? TENANT_A : TENANT_B);
    // A fresh object per request: nothing can mutate another request's headers.
    expect(new Set(s.calls.map((c) => c.headers)).size).toBe(s.calls.length);
  });

  const foreign: Array<[string, unknown]> = [['another tenant', { id: TENANT_B }], ['no tenant', undefined], ['an empty tenant', {}]];
  it.each(foreign)('an item that names %s fails the whole fetch', async (_n, tenant) => {
    const bad = { ...endpoint(12), tenant };
    const badAlert = { ...alert(52), tenant };
    const s = setup({
      [EPS]: page([endpoint(11), bad]), [ALERTS]: page([alert(51), badAlert]),
      [`${ALERTS}/${uid(52)}`]: { body: badAlert }, [`${EPS}/${uid(12)}`]: { body: bad },
    });
    for (const p of [
      s.client.listEndpoints(A), s.client.listAlerts(A, { from: clock, maxPages: 1 }), s.client.getAlertsByIds(A, [uid(51)]),
      s.client.getAlert(A, uid(52)), s.client.getEndpoint(A, uid(12)), s.client.countEndpoints(A),
    ]) {
      const e = await errorOf(p);
      expect(e).toMatchObject({ code: 'tenant_mismatch', scope: 'tenant', reauth: false });
      expect(e.message).not.toContain(TENANT_B);
    }
  });

  it.each([null, '', GLOBAL, 'http://api-eu01.central.sophos.com', 'https://api-eu01.central.sophos.com.evil.test', 'https://192.0.2.1', 'https://api-eu01.central.sophos.com/x'])(
    'host %j -> api_host_rejected before any request, for every tenant call', async (apiHost) => {
      const s = setup({});
      const t = { tenantId: TENANT_A, apiHost };
      for (const run of [
        () => s.client.listEndpoints(t), () => s.client.countEndpoints(t), () => s.client.getEndpoint(t, EP),
        () => s.client.listAlerts(t, { from: clock, maxPages: 1 }), () => s.client.getAlertsByIds(t, [uid(1)]), () => s.client.getAlert(t, uid(1)),
        () => s.client.getIsolation(t, EP), () => s.client.setIsolation(t, EP, true, 'x'), () => s.client.startScan(t, EP),
      ]) {
        const e = await errorOf(run());
        expect(e).toMatchObject({ code: 'api_host_rejected', scope: 'tenant', reauth: false });
        if (apiHost) expect(e.message).not.toContain(apiHost);
      }
      expect(s.calls).toHaveLength(0); // not even a token
    });

  it.each(['../whoami', 'a/b', 'a?b', 'a,b', 'a\r\nX: y', ''])('id %j never reaches a path, a query or a header', async (id) => {
    const s = setup({});
    for (const run of [
      () => s.client.getAlert(A, id), () => s.client.getAlertsByIds(A, [id]), () => s.client.getEndpoint(A, id),
      () => s.client.setIsolation(A, id, true, 'x'), () => s.client.startScan(A, id), () => s.client.listEndpoints({ tenantId: id, apiHost: HOST_A }),
    ]) expect(await errorOf(run())).toMatchObject({ code: 'invalid_vendor_id' });
    expect(s.calls).toHaveLength(0);
  });
});

describe('secrets and redirects', () => {
  const SECRETS = [FAKE_TOKEN, FAKE_CREDS.clientSecret, FAKE_CREDS.clientId, TENANT_A, EP, 'pageSize', '?'];

  it('no error repeats a secret, the token, an id, a query or the body, even when Sophos echoes them', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const echo = fixture('error-echo.json');
    const messages: string[] = [];
    for (const status of [302, 400, 401, 403, 404, 409, 422, 429, 500, 200]) {
      const s = setup({ [WHOAMI]: { status, body: echo }, [EPS]: { status, body: echo }, [`PATCH ${ISO}`]: { status, body: echo }, [SCAN]: { status, body: echo } });
      const t = setup({ [TOKEN_ROUTE]: { status, body: echo } });
      for (const p of [s.client.whoami(), s.client.listEndpoints(A), s.client.setIsolation(A, EP, true, 'x'), t.client.whoami()]) {
        const e = await errorOf(p);
        messages.push(e.message);
        expect(e.cause).toBeUndefined();
      }
    }
    const net = setup({ [EPS]: new Error(`connect failed Bearer ${FAKE_TOKEN} ${HOST_A}/x?y`) });
    const e = await errorOf(net.client.listEndpoints(A));
    messages.push(e.message, String(e.stack), JSON.stringify(e));
    for (const m of messages) for (const x of SECRETS.filter((v) => v !== '?')) expect(m).not.toContain(x);
    expect(messages.some((m) => m.includes('/endpoint/v1/endpoints/{id}/isolation'))).toBe(true);
    for (const spy of spies) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
  });

  it('a success body that echoes the token or the secret comes back redacted', async () => {
    const s = setup({ [ALERTS]: page([{ ...alert(51), description: `x ${FAKE_TOKEN} ${FAKE_CREDS.clientSecret} y` }]) });
    const { alerts } = await s.client.listAlerts(A, { from: clock, maxPages: 1 });
    expect(alerts[0]!.description).toBe('x [redacted] [redacted] y');
  });

  it('an echo hidden by JSON escapes is redacted too', async () => {
    const escaped = [...FAKE_CREDS.clientSecret].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    const body = JSON.stringify({ items: [{ ...alert(51), description: 'ECHO' }], pages: {} }).replace('ECHO', escaped);
    const { alerts } = await setup({ [ALERTS]: { body } }).client.listAlerts(A, { from: clock, maxPages: 1 });
    expect(alerts[0]!.description).toBe('[redacted]');
  });

  it.each([301, 302, 303, 307, 308])('HTTP %s is never followed', async (status) => {
    const headers = { location: 'https://evil.test/steal' };
    const s = setup({ [EPS]: { status, headers }, [WHOAMI]: { status, headers } });
    expect(await errorOf(s.client.listEndpoints(A))).toMatchObject({ code: 'unexpected_redirect', scope: 'tenant', reauth: false });
    expect(await errorOf(s.client.whoami())).toMatchObject({ code: 'unexpected_redirect', scope: 'connection', reauth: false });
    const tok = setup({ [TOKEN_ROUTE]: { status, headers } });
    expect(await errorOf(tok.client.whoami())).toMatchObject({ code: 'unexpected_redirect', scope: 'connection' });
    expect([...s.calls, ...tok.calls].some((c) => c.url.hostname === 'evil.test')).toBe(false);
    expect(s.api()).toHaveLength(2);
    expect(tok.calls).toHaveLength(1);
  });
});
