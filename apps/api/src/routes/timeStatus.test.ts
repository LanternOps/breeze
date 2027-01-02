import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
const m = vi.hoisted(() => ({
  authorized: true,
  permitted: true,
  list: vi.fn(),
  domains: vi.fn(),
  current: vi.fn(),
  history: vi.fn(),
  context: vi.fn(),
  capture: vi.fn(),
  globalError: vi.fn(),
  finalized: vi.fn(),
  org: '11111111-1111-4111-8111-111111111111',
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    // The real middleware throws; the route's onError must not swallow it.
    if (!m.authorized) throw new HTTPException(401, { message: 'Unauthorized' });
    c.set('auth', {
      scope: 'organization',
      orgId: m.org,
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === m.org,
    });
    await next();
  },
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: () => async (_c: any, next: any) => {
    if (!m.permitted) throw new HTTPException(403, { message: 'Forbidden' });
    await next();
  },
}));
vi.mock('../db', () => ({
  db: { select: vi.fn() },
  getCurrentDbAccessContext: () => ({ scope: 'organization', orgId: m.org }),
  runOutsideDbContext: (fn: any) => fn(),
  withDbAccessContext: m.context,
}));
vi.mock('../services/sentry', () => ({ captureException: m.capture }));
vi.mock('../services/timeSync/fleet', async (original) => ({
  ...(await original<typeof import('../services/timeSync/fleet')>()),
  listFleetTimeStatus: m.list,
}));
vi.mock('../services/timeSync/fleetDomains', () => ({
  listFleetTimeDomains: m.domains,
}));
vi.mock('../services/timeSync/exports', async (original) => ({
  ...(await original<typeof import('../services/timeSync/exports')>()),
  exportCurrentTimeCsv: m.current,
  exportHistoryTimeCsv: m.history,
}));
import { timeStatusRoutes } from './timeStatus';
import {
  getRequestStatementBudgetMs,
  runWithRequestStatementBudget,
} from '../db/requestStatementBudget';
// Stand-in for the global app.onError in index.ts: the only place that logs,
// diagnoses and reports an unexpected error to Sentry.
const app = new Hono()
  .route('/time-status', timeStatusRoutes)
  .onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    m.globalError(err);
    return c.json({ error: 'Internal Server Error' }, 500);
  });
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-28T12:00:00Z'));
  m.authorized = true;
  m.permitted = true;
  m.list
    .mockReset()
    .mockResolvedValue({ data: [], total: 0, page: 1, limit: 50, domains: [] });
  m.domains
    .mockReset()
    .mockResolvedValue({ data: [], total: 0, page: 1, limit: 50 });
  m.capture.mockReset();
  m.globalError.mockReset();
  m.finalized.mockReset();
  m.context
    .mockReset()
    .mockImplementation(async (_context: any, fn: any) => fn());
  m.current.mockReset().mockImplementation(async function* () {
    yield 'header\r\n';
    yield 'current 1\r\n';
    yield 'current 2\r\n';
  });
  m.history.mockReset().mockImplementation(async function* () {
    yield 'header\r\n';
    yield 'history 1\r\n';
    yield 'history 2\r\n';
  });
});
afterEach(() => vi.useRealTimers());
it('requires authentication and device read for all four routes', async () => {
  for (const path of [
    '/time-status',
    '/time-status/domains',
    '/time-status/export',
    '/time-status/history/export?from=2026-09-28&to=2026-09-28',
  ]) {
    m.authorized = false;
    expect((await app.request(path)).status).toBe(401);
    m.authorized = true;
    m.permitted = false;
    expect((await app.request(path)).status).toBe(403);
    m.permitted = true;
  }
  expect(m.list).not.toHaveBeenCalled();
  expect(m.domains).not.toHaveBeenCalled();
  expect(m.current).not.toHaveBeenCalled();
  expect(m.history).not.toHaveBeenCalled();
});
it('returns a paginated result and rejects invalid filters', async () => {
  expect(
    (
      await app.request(
        '/time-status?finding=sync_stale&role=member&page=2&limit=10',
      )
    ).status,
  ).toBe(200);
  expect(m.list.mock.calls[0]![0]).toMatchObject({
    finding: 'sync_stale',
    role: 'member',
    page: 2,
    limit: 10,
  });
  expect(m.list.mock.calls[0]![1]).toMatchObject({
    scope: 'organization',
    orgId: m.org,
  });
  for (const query of [
    'limit=101',
    'page=0',
    'finding=bad',
    'orgId=invalid',
    'role=bad',
  ])
    expect((await app.request(`/time-status?${query}`)).status).toBe(400);
});
it('gives the domains for the filters of the report', async () => {
  const response = await app.request(
    '/time-status/domains?health=warning&noDomain=true&page=2&limit=10',
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: [], total: 0, page: 1, limit: 50 });
  expect(m.domains.mock.calls[0]![0]).toMatchObject({
    health: 'warning',
    noDomain: true,
    page: 2,
    limit: 10,
  });
  expect(m.domains.mock.calls[0]![1]).toMatchObject({ orgId: m.org });
  expect(m.list).not.toHaveBeenCalled();
  for (const query of ['limit=101', 'noDomain=maybe', 'groupBy=domain'])
    expect((await app.request(`/time-status/domains?${query}`)).status).toBe(400);
});
it('passes "no domain" to the list and to both exports', async () => {
  await app.request('/time-status?noDomain=true');
  await app.request('/time-status/export?noDomain=true');
  await app.request(
    '/time-status/history/export?noDomain=true&from=2026-09-28&to=2026-09-28',
  );
  for (const call of [m.list, m.current, m.history])
    expect(call.mock.calls[0]![0]).toMatchObject({ noDomain: true });
});
it('passes the search, the order and the choice about removed devices to the list and to both exports', async () => {
  const query = 'search=%20front%20&sort=received&sortDir=desc&includeDecommissioned=false';
  for (const path of [
    `/time-status?${query}`,
    `/time-status/export?${query}`,
    `/time-status/history/export?${query}&from=2026-09-28&to=2026-09-28`,
  ])
    expect((await app.request(path)).status, path).toBe(200);
  for (const call of [m.list, m.current, m.history])
    expect(call.mock.calls[0]![0]).toMatchObject({
      search: 'front',
      sort: 'received',
      sortDir: 'desc',
      includeDecommissioned: false,
    });
});
it('refuses an unknown order and a search that is too long', async () => {
  for (const query of [
    'sort=hostname',
    'sort=findings',
    'sort=toString',
    'sort=device&sortDir=up',
    `search=${'a'.repeat(256)}`,
    'includeDecommissioned=maybe',
  ])
    for (const path of ['', '/export', '/domains'])
      expect((await app.request(`/time-status${path}?${query}`)).status, `${path} ${query}`).toBe(400);
  expect(m.list).not.toHaveBeenCalled();
});
it('searches the domains too, which have an order of their own', async () => {
  const ok = await app.request('/time-status/domains?search=front&includeDecommissioned=false');
  expect(ok.status).toBe(200);
  expect(m.domains.mock.calls[0]![0]).toMatchObject({ search: 'front', includeDecommissioned: false });
  expect((await app.request('/time-status/domains?sort=device')).status).toBe(400);
});
const deviceIdAt = (n: number) => `66666666-6666-4666-8666-${String(n).padStart(12, '0')}`;
const deviceIdList = (count: number) => Array.from({ length: count }, (_, n) => deviceIdAt(n));
it('hands several devices to the list, with the other filters', async () => {
  for (const ids of [deviceIdList(1), deviceIdList(100)]) {
    m.list.mockClear();
    const response = await app.request(
      `/time-status?deviceIds=${encodeURIComponent(ids.join(','))}&role=member&page=2&limit=10`,
    );
    expect(response.status).toBe(200);
    expect(m.list.mock.calls[0]![0]).toEqual({ deviceIds: ids, role: 'member', page: 2, limit: 10 });
  }
});
it.each([
  ['an empty list', 'deviceIds='],
  ['an empty entry', `deviceIds=${deviceIdAt(1)},`],
  ['something that is no id', `deviceIds=${deviceIdAt(1)},server-1`],
  ['the same id twice', `deviceIds=${deviceIdAt(1)},${deviceIdAt(1)}`],
  ['the same id twice, in upper case', `deviceIds=aaaaaaaa-6666-4666-8666-000000000001,AAAAAAAA-6666-4666-8666-000000000001`],
  ['more than 100 ids', `deviceIds=${deviceIdList(101).join(',')}`],
  ['the parameter twice', `deviceIds=${deviceIdAt(1)}&deviceIds=${deviceIdAt(2)}`],
  ['one device and several together', `deviceId=${deviceIdAt(1)}&deviceIds=${deviceIdAt(1)}`],
])('refuses %s', async (_what, query) => {
  expect((await app.request(`/time-status?${query}`)).status).toBe(400);
  expect(m.list).not.toHaveBeenCalled();
});
it('takes several devices for the list only', async () => {
  const query = `deviceIds=${deviceIdAt(1)}`;
  for (const path of [
    `/domains?${query}`,
    `/export?${query}`,
    `/history/export?${query}&from=2026-09-28&to=2026-09-28`,
  ])
    expect((await app.request(`/time-status${path}`)).status, path).toBe(400);
});
it('still takes one device', async () => {
  expect((await app.request(`/time-status?deviceId=${deviceIdAt(1)}`)).status).toBe(200);
  expect(m.list.mock.calls[0]![0]).toEqual({ deviceId: deviceIdAt(1), page: 1, limit: 50 });
});
it('hands a caller without the new parameters on as before', async () => {
  await app.request('/time-status?role=member');
  expect(m.list.mock.calls[0]![0]).toEqual({ role: 'member', page: 1, limit: 50 });
});
it('denies foreign organization exports before creating the iterator', async () => {
  expect(
    (
      await app.request(
        '/time-status/export?orgId=22222222-2222-4222-8222-222222222222',
      )
    ).status,
  ).toBe(403);
  expect(m.current).not.toHaveBeenCalled();
});
it('streams both exports inside fresh caller contexts', async () => {
  for (const [path, text, file] of [
    [
      '/time-status/export',
      'header\r\ncurrent 1\r\ncurrent 2\r\n',
      'time-status.csv',
    ],
    [
      '/time-status/history/export?from=2026-09-27&to=2026-09-28',
      'header\r\nhistory 1\r\nhistory 2\r\n',
      'time-status-history.csv',
    ],
  ]) {
    const response = await app.request(path!);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/csv');
    expect(response.headers.get('Content-Disposition')).toContain(file!);
    expect(await response.text()).toBe(text);
  }
  expect(m.context).toHaveBeenCalled();
  for (const [context] of m.context.mock.calls)
    expect(context).toEqual({ scope: 'organization', orgId: m.org });
});
it.each([
  ['the request limit', 4321],
  ['an explicit 0 (limit off)', 0],
])('passes the statement limit captured when the response was created to every later page: %s', async (_label, ms) => {
  // The response is created inside the request (with its statement budget);
  // the client's later reads, and so the later pages, run outside it.
  const response = await runWithRequestStatementBudget(ms, () =>
    app.request('/time-status/export'),
  );
  expect(getRequestStatementBudgetMs()).toBeUndefined();
  expect(await response.text()).toBe('header\r\ncurrent 1\r\ncurrent 2\r\n');
  expect(m.context).toHaveBeenCalled();
  for (const call of m.context.mock.calls)
    expect(call[2]).toEqual({ statementTimeoutMs: ms });
});
it('rejects missing dates and overlong/future ranges', async () => {
  for (const query of [
    '',
    '?from=2026-09-28',
    '?from=2025-08-24&to=2026-09-28',
    '?from=2026-09-29&to=2026-09-29',
  ])
    expect(
      (await app.request(`/time-status/history/export${query}`)).status,
    ).toBe(400);
  expect(m.history).not.toHaveBeenCalled();
});
it('rethrows unexpected errors to the global handler', async () => {
  const failure = new Error('database unavailable');
  m.list.mockRejectedValueOnce(failure);
  const response = await app.request('/time-status');
  expect(response.status).toBe(500);
  expect(m.globalError).toHaveBeenCalledWith(failure);
});
it('fails an export before its first data page as a real 500, not a 200', async () => {
  const failure = new Error('page 1 failed');
  m.history.mockImplementation(async function* () {
    try {
      yield 'header\r\n';
      throw failure;
    } finally {
      m.finalized();
    }
  });
  const response = await app.request(
    '/time-status/history/export?from=2026-09-27&to=2026-09-28',
  );
  expect(response.status).toBe(500);
  expect(m.globalError).toHaveBeenCalledWith(failure);
  expect(m.finalized).toHaveBeenCalled();
});
it('errors the stream, logs and reports when a later page fails', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new Error('page 2 failed');
  m.current.mockImplementation(async function* () {
    try {
      yield 'header\r\n';
      yield 'page 1\r\n';
      throw failure;
    } finally {
      m.finalized();
    }
  });
  const response = await app.request('/time-status/export');
  expect(response.status).toBe(200);
  // A truncated evidence file must not read as a complete one.
  await expect(response.text()).rejects.toBe(failure);
  expect(m.finalized).toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(
    '[time-status] CSV export failed mid-stream',
    expect.objectContaining({ filename: 'time-status.csv', error: failure }),
  );
  expect(m.capture).toHaveBeenCalledWith(failure, expect.anything());
  log.mockRestore();
});
it('closes the iterator when the client cancels the download', async () => {
  m.current.mockImplementation(async function* () {
    try {
      for (let page = 0; ; page++) yield `page ${page}\r\n`;
    } finally {
      m.finalized();
    }
  });
  const response = await app.request('/time-status/export');
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(
    'page 0\r\n',
  );
  await reader.cancel();
  expect(m.finalized).toHaveBeenCalled();
});
