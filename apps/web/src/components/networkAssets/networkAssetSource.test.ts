import { act, renderHook, waitFor } from '@testing-library/react';
import { networkAssetListQuerySchema, type FilterConditionGroup, type NetworkAssetListRow, type NetworkAssetSummary } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { ListQueryState } from '../shared/list/types';
import { networkAssetSource, networkAssetSupports, useNetworkAssetSummary } from './networkAssetSource';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const ORG = '11111111-1111-4111-8111-111111111111';
const SITE = '22222222-2222-4222-8222-222222222222';
const PROFILE = '33333333-3333-4333-8333-333333333333';

const all = { orgId: null, siteId: null };
const state = (over: Partial<ListQueryState> = {}): ListQueryState => ({
  filter: null, search: '', sort: { key: 'lastSeen', dir: 'desc' }, page: 1, pageSize: 50, ...over,
});
const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions }) as FilterConditionGroup;
const pending = { field: 'approval', operator: 'equals', value: 'pending' };
const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const paramsOf = (url: string) => new URLSearchParams(url.split('?')[1] ?? '');
const urlFor = (over: Partial<ListQueryState> = {}, o: Parameters<typeof networkAssetSource>[0] = all) => networkAssetSource(o).toServerQuery(state(over)).url;

beforeEach(() => fetchMock.mockReset());

describe('the request for a page', () => {
  it('writes nothing for the defaults: no organization, no site, page 1, 50 rows, last seen first', () => {
    expect(urlFor()).toBe('/network/assets');
    expect(urlFor({ sort: null, includeTotal: true, filter: and() })).toBe('/network/assets');
  });

  it('names the organization, the site and the pinned "monitored"', () => {
    const params = paramsOf(urlFor({}, { orgId: ORG, siteId: SITE, monitored: true }));
    expect(Object.fromEntries(params)).toEqual({ orgId: ORG, siteId: SITE, monitored: 'true' });
  });

  it('carries search, sort, page, page size and a skipped total', () => {
    const url = urlFor({ search: '  sw & co ', sort: { key: 'ip', dir: 'asc' }, page: 3, pageSize: 100, includeTotal: false });
    expect(Object.fromEntries(paramsOf(url))).toEqual({ search: 'sw & co', sortBy: 'ip', sortDir: 'asc', page: '3', limit: '100', includeTotal: 'false' });
  });

  it('says so when only the direction or only the column differs from the default', () => {
    const read = (sort: ListQueryState['sort']) => networkAssetListQuerySchema.parse(Object.fromEntries(paramsOf(urlFor({ sort }))));
    expect(read({ key: 'lastSeen', dir: 'asc' })).toMatchObject({ sortBy: 'lastSeen', sortDir: 'asc' });
    expect(read({ key: 'name', dir: 'desc' })).toMatchObject({ sortBy: 'name', sortDir: 'desc' });
  });

  it('carries the filter of the state', () => {
    const filter = and(pending, { operator: 'OR', conditions: [{ field: 'linked', operator: 'equals', value: false }] });
    expect(JSON.parse(paramsOf(urlFor({ filter })).get('filter')!)).toEqual(filter);
  });

  it('stays inside what the server takes, also from an old link', () => {
    const wild = { search: `${'a'.repeat(199)}😀\0`, page: 99_999, filter: and(pending) };
    const read = networkAssetListQuerySchema.parse(Object.fromEntries(paramsOf(urlFor(wild, { orgId: ORG, siteId: null }))));
    expect(read).toMatchObject({ search: 'a'.repeat(199), page: 10_000 });
    expect(paramsOf(urlFor({ search: '   ' })).has('search')).toBe(false);
  });
});

describe('reading a page', () => {
  const load = (signal = new AbortController().signal) => networkAssetSource(all).load({ url: '/network/assets?page=2' }, signal);

  it('asks for exactly that address: no organization is added on the way', async () => {
    const rows = [{ id: 'a1' }] as NetworkAssetListRow[];
    fetchMock.mockResolvedValue(answer(200, { data: rows, page: 2, limit: 50, total: 51 }));
    const { signal } = new AbortController();
    await expect(load(signal)).resolves.toEqual({ rows, total: 51 });
    expect(fetchMock).toHaveBeenCalledWith('/network/assets?page=2', { signal, skipOrgIdInjection: true });
  });

  it('a total the server left out is unknown, not 0', async () => {
    fetchMock.mockResolvedValue(answer(200, { data: [], page: 1, limit: 50, total: null }));
    await expect(load()).resolves.toEqual({ rows: [], total: null });
  });

  it.each([
    [403, { error: 'Forbidden' }, 'forbidden'],
    [503, { error: 'Too slow', code: 'LIST_QUERY_TIMEOUT' }, 'timeout'],
    [400, { error: 'sortBy: unknown', code: 'INVALID_LIST_QUERY' }, 'invalid'],
    [404, { error: 'Not found' }, 'network'],
    [503, { error: 'Unavailable' }, 'network'],
    [500, null, 'network'],
  ])('%i %j is "%s"', async (status, body, kind) => {
    fetchMock.mockResolvedValue(answer(status, body));
    await expect(load()).rejects.toMatchObject({ kind });
  });

  it('a refused query says what the server said', async () => {
    fetchMock.mockResolvedValue(answer(400, { error: 'sortBy: unknown', code: 'INVALID_LIST_QUERY' }));
    await expect(load()).rejects.toMatchObject({ kind: 'invalid', message: 'sortBy: unknown' });
  });

  it.each([[null], [{}], [{ data: null }], [{ data: { rows: [] } }], [[]]])('a body without a list (%j) is an error, never an empty list', async (body) => {
    fetchMock.mockResolvedValue(answer(200, body));
    await expect(load()).rejects.toMatchObject({ kind: 'network' });
  });

  it('a body that is not JSON is an error', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } });
    await expect(load()).rejects.toMatchObject({ kind: 'network', message: '' });
  });

  it('no answer is an error without the browser\'s own words; an abort stays an abort', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(load()).rejects.toEqual({ kind: 'network', message: '' });
    const aborted = new DOMException('stop', 'AbortError');
    fetchMock.mockRejectedValue(aborted);
    await expect(load()).rejects.toBe(aborted);
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => { throw aborted; } });
    await expect(load()).rejects.toBe(aborted);
  });

  it('an ended session draws nothing: the sign-in page takes over', async () => {
    fetchMock.mockResolvedValue(answer(401, null));
    await expect(load()).rejects.toBeNull();
  });
});

describe('the filters the list takes', () => {
  const refused = (group: FilterConditionGroup) => {
    const support = networkAssetSupports(group);
    return support.ok ? [] : support.unsupported;
  };

  it('the source carries the check, so the list does not hold every filter', () => {
    expect(networkAssetSource(all).supports).toBe(networkAssetSupports);
  });

  it('takes what the server takes', () => {
    expect(networkAssetSupports(and(pending, { operator: 'OR', conditions: [{ field: 'tags', operator: 'isEmpty', value: '' }, { field: 'network', operator: 'equals', value: '10.0.0.0/8' }] }))).toEqual({ ok: true });
    expect(networkAssetSupports(and())).toEqual({ ok: true });
  });

  it('names every refused condition by its place, in words of the page', () => {
    const answer = refused(and(
      pending,
      { field: 'printerState', operator: 'equals', value: 'low' },
      { operator: 'OR', conditions: [{ field: 'type', operator: 'equals', value: 'printer' }, { field: 'approval', operator: 'contains', value: 'x' }] },
      { field: 'reachability', operator: 'equals', value: 'responding' },
    ));
    expect(answer).toEqual([[1], [2, 1], [3]].map((path) => ({ path, reason: 'This list cannot be filtered by that.' })));
  });

  it('a condition without a value says that', () => {
    expect(refused(and(pending, { field: 'manufacturer', operator: 'contains', value: '' }))).toEqual([{ path: [1], reason: 'This condition has no value' }]);
  });

  it('a network that cannot be read is named, as in the filter bar', () => {
    expect(refused(and({ field: 'network', operator: 'in', value: ['10.0.0.0/24', '10.0.0.0/99'] }))).toEqual([{ path: [0], reason: '"10.0.0.0/99": not a valid CIDR range or IP address' }]);
  });

  it('refuses an empty group inside the filter, which the server refuses', () => {
    expect(refused(and(pending, { operator: 'OR', conditions: [] }))).toEqual([{ path: [1], reason: 'Filter cannot be read' }]);
  });

  it('refuses a filter over the limits of the server: conditions, depth, values and length', () => {
    const words = 'This filter has too many conditions or is nested too deeply';
    expect(refused(and(...Array.from({ length: 20 }, () => pending)))).toEqual([]);
    expect(refused(and(...Array.from({ length: 21 }, () => pending)))).toEqual([{ path: [20], reason: words }]);
    expect(refused(and(and(and(and(pending)))))).toEqual([{ path: [0, 0, 0], reason: words }]);
    const ids = (n: number) => Array.from({ length: n }, () => SITE);
    expect(refused(and({ field: 'site', operator: 'in', value: ids(501) }))).toEqual([{ path: [0], reason: words }]);
    expect(refused(and({ field: 'site', operator: 'in', value: ids(100) }))).toEqual([]);
    // 300 ids are few enough by number, but longer than the 8,000 characters of the parameter.
    expect(refused(and({ field: 'site', operator: 'in', value: ids(300) }))).toEqual([{ path: [], reason: words }]);
  });
});

describe('the numbers of the list', () => {
  const summary = (total: number): NetworkAssetSummary => ({
    total, approval: { pending: 1, approved: 2, dismissed: 0 }, pendingByType: [], monitoring: { configured: 1, active: 1, paused: 0, attention: 0 },
    sites: [], profiles: [], networks: [],
  });
  const setup = (first: Partial<Parameters<typeof useNetworkAssetSummary>[0]> = {}) =>
    renderHook((props: Parameters<typeof useNetworkAssetSummary>[0]) => useNetworkAssetSummary(props), {
      initialProps: { orgId: null, siteId: null, refreshToken: 0, ...first },
    });

  it('reads the summary of the same scope', async () => {
    fetchMock.mockResolvedValue(answer(200, { data: summary(3) }));
    const { result } = setup({ orgId: ORG, siteId: SITE, profileId: PROFILE });
    await waitFor(() => expect(result.current.data).toEqual(summary(3)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, unknown];
    expect(url.split('?')[0]).toBe('/network/assets/summary');
    expect(Object.fromEntries(paramsOf(url))).toEqual({ orgId: ORG, siteId: SITE, profileId: PROFILE });
    expect(init).toMatchObject({ skipOrgIdInjection: true });
  });

  it('names no organization with All organizations', async () => {
    fetchMock.mockResolvedValue(answer(200, { data: summary(3) }));
    const { result } = setup();
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(fetchMock.mock.calls[0]![0]).toBe('/network/assets/summary');
  });

  it('reads again on a new refresh token, and keeps the old numbers when that fails', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, { data: summary(3) }));
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.data?.total).toBe(3));
    fetchMock.mockResolvedValueOnce(answer(500, null));
    rerender({ orgId: null, siteId: null, refreshToken: 1 });
    await waitFor(() => expect(result.current.error?.kind).toBe('error'));
    expect(result.current.data?.total).toBe(3);
    fetchMock.mockResolvedValueOnce(answer(200, { data: summary(4) }));
    rerender({ orgId: null, siteId: null, refreshToken: 2 });
    await waitFor(() => expect(result.current.data?.total).toBe(4));
    expect(result.current.error).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('reads once when the scope and the token change together, and never shows the numbers of the old scope', async () => {
    fetchMock.mockResolvedValue(answer(200, { data: summary(3) }));
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.data).not.toBeNull());
    fetchMock.mockResolvedValue(answer(500, null));
    rerender({ orgId: ORG, siteId: null, refreshToken: 1 });
    expect(result.current.data).toBeNull();
    await waitFor(() => expect(result.current.error).not.toBeNull());
    await act(async () => {});
    expect(result.current.data).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([{}, { data: null }, { data: { total: 3 } }, { data: { ...summary(3), sites: null } }, { data: { ...summary(3), approval: {} } }])(
    'an answer without the numbers (%j) is an error',
    async (body) => {
      fetchMock.mockResolvedValue(answer(200, body));
      const { result } = setup();
      await waitFor(() => expect(result.current.error).toMatchObject({ kind: 'error', retryable: true }));
      expect(result.current.data).toBeNull();
    },
  );
});
