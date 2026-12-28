import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyVendorActionError } from '../actionErrors';
import type { EdrActionRequest, EdrActionTargetFacts, EdrAdapterContext, EdrDetectionRef } from '../types';
import { EdrProviderRequestError } from '../types';
import { SOPHOS_MAX_CLOSURE_CONFIRMATIONS, sophosAdapter } from './adapter';
import { SOPHOS_MAX_PAGES } from './client';
import {
  FAKE_CREDS, FAKE_TOKEN, GLOBAL, HOST_A, PARTNER_ID, TENANT_A, TENANT_B, TOKEN_ROUTE, fakeSophos, fixture, page, uid, type FakeReply, type FakeRoute,
} from './__fixtures__/fakeSophos';

const NOW = new Date('2026-12-22T12:00:00Z');
const REF = { vendorTenantId: TENANT_A, apiHost: HOST_A };
const WHOAMI = `GET ${GLOBAL}/whoami/v1`;
const TENANTS = `GET ${GLOBAL}/partner/v1/tenants`;
const EPS = `GET ${HOST_A}/endpoint/v1/endpoints`;
const ALERTS = `GET ${HOST_A}/common/v1/alerts`;
const EP = uid(11);
const ISO = `${HOST_A}/endpoint/v1/endpoints/${EP}/isolation`;
const SCAN = `POST ${HOST_A}/endpoint/v1/endpoints/${EP}/scans`;
const acquire = vi.fn(async (_c?: string) => {});

function setup(routes: Record<string, FakeRoute>, creds: unknown = FAKE_CREDS) {
  const v = fakeSophos(routes);
  const ctx: EdrAdapterContext = { creds, baseUrl: null, region: null, fetch: v.fetch, limiter: { acquire }, runCache: new Map() };
  return { ...v, ctx };
}
const errorOf = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(EdrProviderRequestError);
  return e as EdrProviderRequestError;
};
const alert = (n: number, o: Record<string, unknown> = {}) => ({ ...fixture('alerts-page.json').items[0], id: uid(n), ...o });
const at = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0); // full jitter 0: retries do not wait
  return () => { vi.useRealTimers(); vi.restoreAllMocks(); };
});

describe('credentials', () => {
  it('two trimmed fields, strict, the secret marked secret', () => {
    const { credentialsSchema: s, credentialFields: f } = sophosAdapter;
    expect(s.parse({ clientId: ` ${FAKE_CREDS.clientId} `, clientSecret: FAKE_CREDS.clientSecret })).toEqual(FAKE_CREDS);
    for (const bad of [{ clientId: FAKE_CREDS.clientId }, { ...FAKE_CREDS, extra: 1 }, { ...FAKE_CREDS, clientSecret: 'short' }, { ...FAKE_CREDS, clientId: 'x'.repeat(129) }]) {
      expect(s.safeParse(bad).success).toBe(false);
    }
    expect(f).toEqual([
      { name: 'clientId', label: 'Client ID', secret: false, required: true },
      { name: 'clientSecret', label: 'Client secret', secret: true, required: true },
    ]);
    expect(sophosAdapter.baseUrlPolicy).toBeNull();
  });

  it('unusable stored credentials fail without a request and without being quoted', async () => {
    const s = setup({}, { clientId: 'x', clientSecret: 'leaky' });
    const e = await errorOf(sophosAdapter.listEndpoints(s.ctx, REF));
    expect(e).toMatchObject({ code: 'config', scope: 'connection', reauth: false });
    expect(e.message).not.toContain('leaky');
    expect(s.calls).toHaveLength(0);
  });
});

describe('testConnection', () => {
  it.each([['partner', '/partner/v1/tenants'], ['organization', '/organization/v1/tenants']])('%s: counts tenants', async (idType, path) => {
    const s = setup({ [WHOAMI]: { body: fixture(`whoami-${idType}.json`) }, [`GET ${GLOBAL}${path}`]: { body: fixture('tenants-page.json') } });
    await expect(sophosAdapter.testConnection(s.ctx)).resolves.toEqual({
      ok: true, rootId: PARTNER_ID, rootName: `Sophos Central ${idType}`, rootType: idType, tenantCount: 2, capabilityNotes: [],
    });
  });

  it('tenant: one tenant, only with a valid data-region host', async () => {
    const who = fixture('whoami-tenant.json');
    const ok = setup({ [WHOAMI]: { body: who } });
    await expect(sophosAdapter.testConnection(ok.ctx)).resolves.toEqual({
      ok: true, rootId: TENANT_A, rootName: 'Sophos Central tenant', rootType: 'tenant', tenantCount: 1, capabilityNotes: [],
    });
    for (const dataRegion of [undefined, `${HOST_A}.evil.test`]) {
      const s = setup({ [WHOAMI]: { body: { ...who, apiHosts: { global: GLOBAL, dataRegion } } } });
      await expect(sophosAdapter.testConnection(s.ctx)).resolves.toEqual({ ok: false, reauth: false, error: 'Sophos did not return a data-region host for this tenant' });
    }
  });

  it('distributor and anything unknown are refused with a reason', async () => {
    for (const [idType, want] of [['distributor', /distributor credentials are not supported/], ['somethingNew', /unsupported kind/]] as const) {
      const s = setup({ [WHOAMI]: { body: { id: PARTNER_ID, idType } } });
      const r = await sophosAdapter.testConnection(s.ctx);
      expect(r).toMatchObject({ ok: false, reauth: false });
      expect((r as { error: string }).error).toMatch(want);
      expect((r as { error: string }).error).not.toContain('somethingNew');
    }
  });

  it('a rejected secret is a reauth result that quotes nothing', async () => {
    const s = setup({ [TOKEN_ROUTE]: { status: 401, body: fixture('error-echo.json') } });
    const r = await sophosAdapter.testConnection(s.ctx);
    expect(r).toMatchObject({ ok: false, reauth: true });
    expect(JSON.stringify(r)).not.toContain(FAKE_CREDS.clientSecret);
    expect(JSON.stringify(r)).not.toContain(FAKE_TOKEN);
  });
});

describe('listTenants', () => {
  it('partner and organization: the listed tenants under the root, a hostile host as null', async () => {
    const [a, b] = fixture('tenants-page.json').items;
    const listing = { body: { items: [a, { ...b, apiHost: 'https://api-us03.central.sophos.com.evil.test' }], pages: { total: 1 } } };
    const s = setup({ [WHOAMI]: { body: fixture('whoami-partner.json') }, [TENANTS]: listing });
    expect(await sophosAdapter.listTenants(s.ctx, { id: PARTNER_ID, type: 'partner' })).toEqual([
      { vendorTenantId: TENANT_A, name: 'Example Customer A', parentId: PARTNER_ID, tenantType: 'tenant', externalCode: null, apiHost: HOST_A },
      { vendorTenantId: TENANT_B, name: 'Example Customer B', parentId: PARTNER_ID, tenantType: 'tenant', externalCode: null, apiHost: null },
    ]);
    const o = setup({ [WHOAMI]: { body: fixture('whoami-organization.json') }, [`GET ${GLOBAL}/organization/v1/tenants`]: listing });
    expect(await sophosAdapter.listTenants(o.ctx, { id: PARTNER_ID, type: 'organization' })).toHaveLength(2);
    expect(o.api()[1]!.headers['X-Organization-ID']).toBe(PARTNER_ID);
  });

  it('tenant: itself, at the host whoami reports now', async () => {
    const s = setup({ [WHOAMI]: { body: fixture('whoami-tenant.json') } });
    expect(await sophosAdapter.listTenants(s.ctx, { id: TENANT_A, type: 'tenant' })).toEqual([
      { vendorTenantId: TENANT_A, name: 'Sophos Central tenant', parentId: null, tenantType: 'tenant', externalCode: null, apiHost: HOST_A },
    ]);
    const bad = setup({ [WHOAMI]: { body: { ...fixture('whoami-tenant.json'), apiHosts: { dataRegion: 'https://evil.test' } } } });
    expect((await sophosAdapter.listTenants(bad.ctx, { id: TENANT_A, type: 'tenant' }))[0]!.apiHost).toBeNull();
  });

  it.each([
    ['another id', { id: uid(9), type: 'partner' }, 'partner'],
    ['another kind', { id: PARTNER_ID, type: 'organization' }, 'partner'],
    ['no stored kind', { id: PARTNER_ID, type: null }, 'partner'],
    ['an unsupported kind on both sides', { id: PARTNER_ID, type: 'distributor' }, 'distributor'],
  ])('%s -> root_changed (reauth), no tenant listing', async (_n, root, idType) => {
    const s = setup({ [WHOAMI]: { body: { id: PARTNER_ID, idType } } });
    expect(await errorOf(sophosAdapter.listTenants(s.ctx, root))).toMatchObject({ code: 'root_changed', scope: 'connection', reauth: true });
    expect(s.api()).toHaveLength(1);
  });
});

describe('endpoints', () => {
  it('maps and counts', async () => {
    const s = setup({ [EPS]: { body: fixture('endpoints-page.json') } });
    expect((await sophosAdapter.listEndpoints(s.ctx, REF)).map((e) => [e.vendorEndpointId, e.isolationState])).toEqual([[uid(11), 'not_isolated'], [uid(12), 'isolated']]);
    await expect(sophosAdapter.countEndpoints!(s.ctx, REF)).resolves.toBe(2);
  });

  it('a null host (the framework stores null after refusing one) is refused by every tenant method, with no request', async () => {
    const s = setup({});
    const t = { vendorTenantId: TENANT_A, apiHost: null };
    const isolate: EdrActionRequest = { action: 'isolate', target: { kind: 'endpoint', vendorEndpointId: EP } };
    for (const p of [
      sophosAdapter.listEndpoints(s.ctx, t), sophosAdapter.countEndpoints!(s.ctx, t), sophosAdapter.listDetections(s.ctx, t, null, NOW),
      sophosAdapter.rereadDetectionStatus!(s.ctx, t, [ref(1)]), sophosAdapter.performAction!(s.ctx, t, isolate, 'a'), sophosAdapter.reconcileAction!(s.ctx, t, isolate),
    ]) expect(await errorOf(p)).toMatchObject({ code: 'api_host_rejected', scope: 'tenant', reauth: false });
    expect(s.calls).toHaveLength(0);
  });
});

describe('listDetections', () => {
  // The daily look-back has just run: these cases are about the forward read alone.
  const cursor = (from: string) => JSON.stringify({ v: 1, from, lookback: NOW.toISOString() });
  const run = (routes: Record<string, FakeRoute>, c: string | null) => { const s = setup(routes); return { s, p: sophosAdapter.listDetections(s.ctx, REF, c, NOW) }; };
  const askedFrom = (s: ReturnType<typeof setup>) => s.api()[0]!.url.searchParams.get('from');

  it('first sync: 30 days back, detections only, cursor at the newest alert read', async () => {
    const { s, p } = run({ [ALERTS]: page([alert(1, { raisedAt: at(60) }), alert(2, { raisedAt: at(50), category: 'updating' }), alert(3, { raisedAt: at(40), product: 'email' })]) }, null);
    const r = await p;
    expect(askedFrom(s)).toBe(new Date(NOW.getTime() - 30 * 86_400_000).toISOString());
    expect(r.detections.map((d) => d.vendorDetectionId)).toEqual([uid(1)]);
    expect(r).toMatchObject({ cursor: cursor(at(40)), warnings: [] });
  });

  it('first sync without alerts: the cursor starts 15 minutes ago', async () => {
    expect((await run({ [ALERTS]: page([]) }, null).p).cursor).toBe(cursor(at(15)));
  });

  it.each(['nonsense', '{"v":2,"from":"2026-12-22T00:00:00Z"}', '{"v":1,"from":"never"}', '{"v":1}', 'null', '[]'])('cursor %s is read as a first sync', async (c) => {
    const { s, p } = run({ [ALERTS]: page([]) }, c);
    await p;
    expect(askedFrom(s)).toBe(new Date(NOW.getTime() - 30 * 86_400_000).toISOString());
  });

  it('first sync past its cap throws, so a back-fill never lands in two halves', async () => {
    const { s, p } = run({ [ALERTS]: (_c, n) => page([alert(n, { raisedAt: at(1000 - n) })], `k${n}`) }, null);
    const e = await errorOf(p);
    expect(e).toMatchObject({ code: 'too_many_alerts', scope: 'tenant', reauth: false });
    expect(e.message).toMatch(/acknowledge/i);
    expect(s.api()).toHaveLength(SOPHOS_MAX_PAGES.alertsFirstSync);
  });

  it('delta: asks from 15 minutes before the cursor; no alerts keep it', async () => {
    const { s, p } = run({ [ALERTS]: page([]) }, cursor(at(100)));
    expect((await p).cursor).toBe(cursor(at(100)));
    expect(askedFrom(s)).toBe(at(115));
  });

  it('delta: an overlap that only repeats older alerts never moves the cursor back', async () => {
    const r = await run({ [ALERTS]: page([alert(1, { raisedAt: at(110) })]) }, cursor(at(100))).p;
    expect(r.cursor).toBe(cursor(at(100)));
    expect(r.detections).toHaveLength(1);
  });

  it('a time in the future never moves the cursor past now', async () => {
    const r = await run({ [ALERTS]: page([alert(1, { raisedAt: at(-600) })]) }, cursor(at(100))).p;
    expect(r.cursor).toBe(cursor(NOW.toISOString()));
    const { s, p } = run({ [ALERTS]: page([]) }, cursor(at(-600)));
    await p;
    expect(askedFrom(s)).toBe(at(15));
  });

  it('delta past its cap: returns what was read and continues from there', async () => {
    const { s, p } = run({ [ALERTS]: (_c, n) => page([alert(n, { raisedAt: at(90 - n) })], `k${n}`) }, cursor(at(100)));
    const r = await p;
    expect(r.detections).toHaveLength(SOPHOS_MAX_PAGES.alertsDelta);
    expect(r.cursor).toBe(cursor(at(90 - (SOPHOS_MAX_PAGES.alertsDelta - 1))));
    expect(s.api()).toHaveLength(SOPHOS_MAX_PAGES.alertsDelta);
  });

  it('a catch-up that cannot advance throws instead of standing still', async () => {
    const { p } = run({ [ALERTS]: (_c, n) => page([alert(n, { raisedAt: at(100) })], `k${n}`) }, cursor(at(100)));
    expect(await errorOf(p)).toMatchObject({ code: 'too_many_alerts', scope: 'tenant' });
  });

  it.each([
    ['newest first', (n: number) => at(50 + n)],
    ['without times', (_n: number) => null],
  ])('a cut-off list that is not oldest-first (%s) throws: advancing would skip alerts', async (_l, raisedAt) => {
    const { p } = run({ [ALERTS]: (_c, n) => page([alert(n, { raisedAt: raisedAt(n) })], `k${n}`) }, cursor(at(100)));
    expect(await errorOf(p)).toMatchObject({ code: 'alerts_unordered', scope: 'tenant' });
  });

  it('a page that fails mid-way throws (the framework keeps the stored cursor)', async () => {
    const { p } = run({ [ALERTS]: (c) => (c.url.searchParams.has('pageFromKey') ? { status: 500 } : page([alert(1)], 'k')) }, cursor(at(100)));
    expect(await errorOf(p)).toMatchObject({ code: 'vendor_unavailable', scope: 'tenant' });
  });

  it('keeps alerts of an unrecognised category and says how many', async () => {
    const r = await run({ [ALERTS]: page([alert(1, { category: 'brandNew', raisedAt: at(10) }), alert(2, { category: null, raisedAt: at(9) }), alert(3), alert(4, { category: 'brandNew', product: 'email' })]) }, cursor(at(100))).p;
    expect(r.detections).toHaveLength(3);
    expect(r.warnings).toEqual(['alerts: 2 alert(s) with an unrecognised category kept']);
  });

  it('says it once: the overlap does not repeat the warning for an alert the last run already reported', async () => {
    const r = await run({ [ALERTS]: page([alert(1, { category: 'brandNew', raisedAt: at(100) })]) }, cursor(at(100))).p;
    expect(r.detections).toHaveLength(1);
    expect(r.warnings).toEqual([]);
  });
});

describe('listDetections: the daily look-back', () => {
  const DAY = 24 * 60;
  const cursor = (from: string, lookback?: string) => JSON.stringify({ v: 1, from, ...(lookback ? { lookback } : {}) });
  /** A vendor that honours `from`, so a late alert is only seen by a read that reaches back to it. */
  const vendorWith = (alerts: Array<Record<string, any>>) => setup({
    [ALERTS]: (c) => page(alerts.filter((a) => a.raisedAt >= c.url.searchParams.get('from')!)),
  });
  const read = (s: ReturnType<typeof setup>, c: string | null) => sophosAdapter.listDetections(s.ctx, REF, c, NOW);
  const froms = (s: ReturnType<typeof setup>) => s.api().map((c) => c.url.searchParams.get('from'));

  it('finds an alert raised behind the cursor, once, and leaves the forward cursor to the forward read', async () => {
    const s = vendorWith([alert(1, { raisedAt: at(3 * DAY) }), alert(2, { raisedAt: at(110) }), alert(3, { raisedAt: at(50) })]);
    const r = await read(s, cursor(at(100), at(DAY)));
    expect(froms(s)).toEqual([at(115), at(7 * DAY)]);
    expect(r.detections.map((d) => d.vendorDetectionId).sort()).toEqual([uid(1), uid(2), uid(3)]);
    expect(r).toMatchObject({ cursor: cursor(at(50), NOW.toISOString()), warnings: [] });
  });

  it.each([
    ['less than a day ago', at(DAY - 1), 1], ['a day ago', at(DAY), 2], ['in the future', at(-10), 2], ['an unreadable time', 'never', 2], ['never (a cursor from before the look-back)', undefined, 2],
  ])('last look-back %s (%s): %s read(s)', async (_l, last, reads) => {
    const s = vendorWith([]);
    const r = await read(s, cursor(at(100), last));
    expect(s.api()).toHaveLength(reads);
    expect(r.cursor).toBe(cursor(at(100), reads === 2 ? NOW.toISOString() : last));
  });

  it('a first sync already reads further back, so the first look-back is a day later', async () => {
    const s = vendorWith([]);
    const r = await read(s, null);
    expect(s.api()).toHaveLength(1);
    expect(r.cursor).toBe(cursor(at(15), NOW.toISOString()));
  });

  it('a catch-up that is itself cut off goes first; the look-back stays due', async () => {
    const s = setup({ [ALERTS]: (_c, n) => page([alert(n, { raisedAt: at(90 - n) })], `k${n}`) });
    const r = await read(s, cursor(at(100), at(2 * DAY)));
    expect(s.api()).toHaveLength(SOPHOS_MAX_PAGES.alertsDelta);
    expect(JSON.parse(r.cursor!).lookback).toBe(at(2 * DAY));
  });

  it('past its page cap it keeps what it read, says so once, and waits a day', async () => {
    const s = setup({ [ALERTS]: (c, n) => (c.url.searchParams.get('from') === at(115) ? page([]) : page([alert(n, { raisedAt: at(5000 - n) })], `k${n}`)) });
    const r = await read(s, cursor(at(100), at(DAY)));
    expect(r.detections).toHaveLength(SOPHOS_MAX_PAGES.alertsFirstSync);
    expect(r.warnings).toEqual(['alerts: the daily look-back was cut off at its page limit']);
    expect(r.cursor).toBe(cursor(at(100), NOW.toISOString()));
  });

  it('a look-back that fails, or holds another tenant\'s alert, fails the tenant: cursor and look-back stay due', async () => {
    const failing = setup({ [ALERTS]: (c) => (c.url.searchParams.get('from') === at(115) ? page([alert(1)]) : { status: 500 }) });
    expect(await errorOf(read(failing, cursor(at(100), at(DAY))))).toMatchObject({ code: 'vendor_unavailable', scope: 'tenant' });
    const foreign = setup({ [ALERTS]: (c) => page(c.url.searchParams.get('from') === at(115) ? [] : [alert(1, { tenant: { id: TENANT_B } })]) });
    expect(await errorOf(read(foreign, cursor(at(100), at(DAY))))).toMatchObject({ scope: 'tenant' });
  });
});

describe('listDetections: the alert status, when Sophos sends one', () => {
  const run = (alerts: unknown[], cursorRaw: string | null) => sophosAdapter.listDetections(setup({ [ALERTS]: page(alerts) }).ctx, REF, cursorRaw, NOW);

  it.each([['first sync', null], ['later sync', JSON.stringify({ v: 1, from: at(100), lookback: NOW.toISOString() })]])('%s: closed arrives resolved, open and unstated arrive open', async (_l, c) => {
    const r = await run([alert(1, { status: 'closed', updatedAt: at(5) }), alert(2, { status: 'open' }), alert(3)], c);
    expect(r.detections.map((d) => [d.vendorDetectionId, d.status, d.resolvedAt])).toEqual([
      [uid(1), 'resolved', new Date(at(5))], [uid(2), 'open', null], [uid(3), 'open', null],
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('an unrecognised status stays open, with one warning that does not quote it', async () => {
    const r = await run([alert(1, { status: 'snoozed' }), alert(2, { status: 'parked' })], null);
    expect(r.detections.map((d) => d.status)).toEqual(['open', 'open']);
    expect(r.warnings).toEqual(['alerts: unrecognised status kept as open']);
  });
});

const ref = (n: number): EdrDetectionRef => ({ vendorDetectionId: uid(n), vendorKind: 'alert', vendorRef: null, groupKey: null });

describe('rereadDetectionStatus: two signals close, nothing else', () => {
  const byId = (n: number) => `${ALERTS}/${uid(n)}`;
  const closed = (n: number) => ({ kind: 'closed', vendorDetectionId: uid(n), vendorKind: 'alert', status: 'resolved', vendorStatus: 'no_longer_listed', resolvedAt: NOW });

  it('no refs, no request', async () => {
    const s = setup({});
    await expect(sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [])).resolves.toEqual([]);
    expect(s.calls).toHaveLength(0);
  });

  it('listed -> full update with the current severity; absent and 404 by id -> closed; never both', async () => {
    const s = setup({ [ALERTS]: page([alert(1, { severity: 'low' })]), [byId(2)]: { status: 404 } });
    const r = await sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1), ref(2)]);
    expect(r).toEqual([expect.objectContaining({ kind: 'full', vendorDetectionId: uid(1), status: 'open', severity: 'low' }), closed(2)]);
    expect(new Set(r.map((u) => u.vendorDetectionId)).size).toBe(r.length);
    expect(s.to(byId(1))).toHaveLength(0);
  });

  it('absent but still readable by id -> omitted, logged once per run without ids', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = setup({ [ALERTS]: page([]), [byId(1)]: { body: alert(1) } });
    await expect(sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1)])).resolves.toEqual([]);
    await sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1)]);
    expect(info.mock.calls).toEqual([['[edr:sophos] alert absent from list but readable by id', { count: 1 }]]);
  });

  it('an empty list from a glitch closes nothing unless each id says gone, and confirmations are capped', async () => {
    const refs = [1, 2, 3, 4, 5, 6, 7].map(ref);
    const s = setup({ [ALERTS]: page([]), ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [byId(n), { status: 404 }])) });
    expect(await sophosAdapter.rereadDetectionStatus!(s.ctx, REF, refs)).toEqual([1, 2, 3, 4, 5].map(closed));
    expect(SOPHOS_MAX_CLOSURE_CONFIRMATIONS).toBe(5);
    expect(s.api()).toHaveLength(6);
  });

  it.each([[500, 'vendor_unavailable'], [403, 'tenant_forbidden'], [400, 'vendor_rejected'], [302, 'unexpected_redirect']])(
    'HTTP %s on a confirmation throws: nothing closes', async (status, code) => {
      const s = setup({ [ALERTS]: page([]), [byId(1)]: { status: 404 }, [byId(2)]: { status } });
      expect(await errorOf(sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1), ref(2)]))).toMatchObject({ code, scope: 'tenant' });
    });

  it('a 404 on the list itself is a lost tenant, never a closure', async () => {
    const s = setup({ [ALERTS]: { status: 404 }, [byId(1)]: { status: 404 } });
    expect(await errorOf(sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1)]))).toMatchObject({ code: 'tenant_not_found' });
    expect(s.to(byId(1))).toHaveLength(0);
  });

  it('a listed closed alert is proof of its own: resolved, with no by-id read', async () => {
    const s = setup({ [ALERTS]: page([alert(1, { status: 'closed', updatedAt: at(5) }), alert(2, { status: 'open' })]) });
    expect(await sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1), ref(2)])).toEqual([
      expect.objectContaining({ kind: 'full', vendorDetectionId: uid(1), status: 'resolved', vendorStatus: 'closed', resolvedAt: new Date(at(5)) }),
      expect.objectContaining({ kind: 'full', vendorDetectionId: uid(2), status: 'open' }),
    ]);
    expect(s.api()).toHaveLength(1);
  });

  it('absent from the list but closed by id -> resolved', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const s = setup({ [ALERTS]: page([]), [byId(1)]: { body: alert(1, { status: 'closed' }) } });
    expect(await sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1)])).toEqual([
      expect.objectContaining({ kind: 'full', status: 'resolved', vendorStatus: 'closed', resolvedAt: NOW }),
    ]);
    expect(info).not.toHaveBeenCalled();
  });

  it('an unrecognised status stays open and is logged once per run, unquoted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = setup({ [ALERTS]: page([alert(1, { status: 'snoozed' })]) });
    for (let i = 0; i < 2; i += 1) {
      expect(await sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1)])).toEqual([expect.objectContaining({ status: 'open' })]);
    }
    expect(warn.mock.calls).toEqual([['[edr:sophos] alerts: unrecognised status kept as open']]);
  });

  it('alerts that were not asked for are ignored (a vendor that ignores the ids filter)', async () => {
    const s = setup({ [ALERTS]: page([alert(8), alert(9)]), [byId(1)]: { body: alert(1) } });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(sophosAdapter.rereadDetectionStatus!(s.ctx, REF, [ref(1)])).resolves.toEqual([]);
  });
});

describe('supportsAction', () => {
  const facts = (o: Partial<EdrActionTargetFacts> = {}): EdrActionTargetFacts => ({
    vendorEndpointId: EP, osPlatform: 'linux', isolationState: 'unknown', online: true, tenantUnsupportedActions: [], connectionCapabilityNotes: [], ...o,
  });
  const no = (reason: string) => ({ ok: false, reason });
  it('applies the rules in order', () => {
    const f = sophosAdapter.supportsAction!;
    expect(f(facts({ vendorEndpointId: null }), 'kill_process')).toEqual(no('Not supported by Sophos Central'));
    expect(f(facts({ vendorEndpointId: null, tenantUnsupportedActions: ['scan'] }), 'scan')).toEqual(no('Endpoint not linked to this vendor'));
    expect(f(facts({ tenantUnsupportedActions: ['isolate'], isolationState: 'isolated' }), 'isolate')).toEqual(no("This tenant's Sophos licence does not include this action"));
    expect(f(facts({ isolationState: 'isolated' }), 'isolate')).toEqual(no('Already isolated'));
    expect(f(facts({ isolationState: 'not_isolated' }), 'unisolate')).toEqual(no('Not isolated'));
    expect(f(facts({ isolationState: 'not_isolated' }), 'isolate')).toEqual({ ok: true });
    expect(f(facts({ isolationState: 'isolated' }), 'unisolate')).toEqual({ ok: true });
    for (const a of ['isolate', 'unisolate', 'scan'] as const) expect(f(facts(), a)).toEqual({ ok: true });
  });
});

describe('performAction', () => {
  const req = (action: 'isolate' | 'unisolate' | 'scan'): EdrActionRequest => ({ action, target: { kind: 'endpoint', vendorEndpointId: EP } });

  it.each([['isolate', true], ['unisolate', false]] as const)('%s: one PATCH with a traceable comment, on the actions budget', async (action, enabled) => {
    const s = setup({ [`PATCH ${ISO}`]: { body: { enabled } } });
    await expect(sophosAdapter.performAction!(s.ctx, REF, req(action), 'trace-1')).resolves.toEqual({ status: 'succeeded' });
    expect(JSON.parse(s.api()[0]!.body!)).toEqual({ enabled, comment: 'Breeze action trace-1' });
    expect(s.api()[0]!.headers['X-Tenant-ID']).toBe(TENANT_A);
    expect(acquire.mock.calls.every(([c]) => c === 'actions')).toBe(true);
  });

  it('scan: one POST', async () => {
    const s = setup({ [SCAN]: { status: 201, body: fixture('scan-accepted.json') } });
    await expect(sophosAdapter.performAction!(s.ctx, REF, req('scan'), 't')).resolves.toEqual({ status: 'succeeded' });
    expect(s.api()).toHaveLength(1);
  });

  it('refuses any other action or target before a request', async () => {
    const s = setup({});
    for (const r of [
      { action: 'kill_process', target: { kind: 'process', vendorEndpointId: EP, pid: 1 } },
      { action: 'update_agent', target: { kind: 'endpoint', vendorEndpointId: EP } },
      { action: 'resolve_detection', target: { kind: 'detection', vendorDetectionId: uid(1), vendorKind: 'alert' } },
    ] as EdrActionRequest[]) expect(await errorOf(sophosAdapter.performAction!(s.ctx, REF, r, 't'))).toMatchObject({ code: 'unsupported_action', scope: 'operation' });
    expect(s.calls).toHaveLength(0);
  });

  it.each([
    ['timeout', new Error('hang up'), 'queued', 'dispatch_outcome_unknown'],
    ['500', { status: 500 }, 'queued', 'dispatch_outcome_unknown'],
    ['403', { status: 403, body: fixture('error-echo.json') }, 'failed', 'vendor_rejected'],
    ['409', { status: 409 }, 'failed', 'vendor_rejected'],
    ['401', { status: 401 }, 'failed', 'vendor_rejected'],
    ['429', { status: 429 }, 'failed', 'rate_limited'],
  ] as Array<[string, FakeReply, string, string]>)('a %s settles the ledger row right and is sent once', async (_n, reply, rowStatus, code) => {
    const s = setup({ [`PATCH ${ISO}`]: reply });
    const e = await errorOf(sophosAdapter.performAction!(s.ctx, REF, req('isolate'), 't'));
    const c = classifyVendorActionError(e, []);
    expect(c).toMatchObject({ rowStatus, code, recordTenantDenial: false, markReauth: false });
    // What reaches the audit row and the response, with no scrubbing list to help.
    expect(JSON.stringify(c)).not.toMatch(new RegExp(`${FAKE_TOKEN}|${FAKE_CREDS.clientSecret}|${TENANT_A}|${EP}`));
    expect(s.api()).toHaveLength(1);
  });

  it('a rejected credential marks the connection for reauth', async () => {
    const s = setup({ [TOKEN_ROUTE]: { status: 401 } });
    expect(classifyVendorActionError(await errorOf(sophosAdapter.performAction!(s.ctx, REF, req('scan'), 't')))).toMatchObject({ code: 'vendor_auth', markReauth: true });
  });
});

describe('reconcileAction: containment is what the endpoint shows, not what was requested', () => {
  const ONE = `${EPS}/${EP}`;
  const req = (action: 'isolate' | 'unisolate' | 'scan'): EdrActionRequest => ({ action, target: { kind: 'endpoint', vendorEndpointId: EP } });
  const ep = (isolation: unknown) => ({ body: { ...fixture('endpoints-page.json').items[0], isolation } });

  it.each([
    ['isolate', { status: 'isolated', adminIsolated: true }, true, 'applied'],
    ['isolate', { status: 'isolated' }, true, 'applied'],
    ['isolate', { status: 'isolated', adminIsolated: true }, false, 'unknown'], // a release is pending
    ['isolate', { status: 'isolated', adminIsolated: false, selfIsolated: true }, true, 'unknown'],
    ['isolate', { status: 'isolated', selfIsolated: true }, true, 'unknown'],
    ['isolate', { status: 'isolated', adminIsolated: true, selfIsolated: true }, true, 'applied'],
    ['isolate', { status: 'notIsolated' }, true, 'unknown'], // accepted, not in effect yet
    ['isolate', { status: 'notIsolated' }, false, 'not_applied'],
    ['unisolate', { status: 'notIsolated' }, false, 'applied'],
    ['unisolate', { status: 'notIsolated' }, true, 'unknown'], // an isolate is pending
    ['unisolate', { status: 'isolated' }, false, 'unknown'],
    ['unisolate', { status: 'isolated' }, true, 'not_applied'],
    ['isolate', { status: 'pending' }, null, 'unknown'],
    ['isolate', undefined, null, 'unknown'],
  ] as const)('%s, endpoint %j, requested %s -> %s', async (action, isolation, requested, want) => {
    const s = setup({ [ONE]: ep(isolation), ...(requested === null ? {} : { [`GET ${ISO}`]: { body: { enabled: requested } } }) });
    await expect(sophosAdapter.reconcileAction!(s.ctx, REF, req(action))).resolves.toBe(want);
    expect(s.api().every((c) => c.method === 'GET')).toBe(true);
    expect(s.api()).toHaveLength(requested === null ? 1 : 2);
  });

  it('an endpoint Sophos no longer has -> unknown; a scan is never observable', async () => {
    const s = setup({ [ONE]: { status: 404 } });
    await expect(sophosAdapter.reconcileAction!(s.ctx, REF, req('isolate'))).resolves.toBe('unknown');
    const scan = setup({});
    await expect(sophosAdapter.reconcileAction!(scan.ctx, REF, req('scan'))).resolves.toBe('unknown');
    expect(scan.calls).toHaveLength(0);
  });

  it('a failed read throws, so the reconciler leaves the row alone', async () => {
    const s = setup({ [ONE]: { status: 403 } });
    expect(await errorOf(sophosAdapter.reconcileAction!(s.ctx, REF, req('isolate')))).toMatchObject({ code: 'tenant_forbidden', scope: 'tenant' });
  });
});

