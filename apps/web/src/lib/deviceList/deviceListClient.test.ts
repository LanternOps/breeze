import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import type { ListQueryState } from '@/components/shared/list/types';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchMock }));
vi.mock('@/lib/i18n', () => ({ i18n: { t: (k: string) => k } }));

import {
  combinePresetFilter,
  createDeviceListSource,
  DeviceListLoadError,
  deviceRowId,
  loadDeviceListCounts,
  loadDevicePage,
  toDeviceListQuery,
} from './deviceListClient';
import { HttpError } from '@/lib/httpError';

const state = (over: Partial<ListQueryState> = {}): ListQueryState => ({
  filter: null, search: '', sort: null, page: 1, pageSize: 50, ...over,
});
const ALL = { scope: 'all' as const, orgId: null };
const cond = (field: string): FilterConditionGroup => ({
  operator: 'AND',
  conditions: [{ field, operator: 'equals', value: 'x' } as never],
});
const empty: FilterConditionGroup = { operator: 'AND', conditions: [] };

describe('toDeviceListQuery', () => {
  it('defaults: agent class, empty scope, no optional keys', () => {
    expect(toDeviceListQuery(state(), ALL)).toEqual({ scope: {}, class: 'agent', page: 1, pageSize: 50 });
  });

  it('class passes through valid values and falls back to agent', () => {
    expect(toDeviceListQuery(state({ cls: 'network' }), ALL).class).toBe('network');
    expect(toDeviceListQuery(state({ cls: 'all' }), ALL).class).toBe('all');
    expect(toDeviceListQuery(state({ cls: 'bogus' }), ALL).class).toBe('agent');
  });

  it('scopes to the org only in org scope with an org id', () => {
    expect(toDeviceListQuery(state(), { scope: 'org', orgId: 'o1' }).scope).toEqual({ orgIds: ['o1'] });
    // An organization-scoped list always names its organization (enforced by astro check).
    // @ts-expect-error orgId is required when scope is 'org'
    void toDeviceListQuery(state(), { scope: 'org', orgId: null });
    // @ts-expect-error an all-organizations list carries no orgId
    void toDeviceListQuery(state(), { scope: 'all', orgId: 'o1' });
  });

  it('adds group and site ids only when non-empty', () => {
    const q = toDeviceListQuery(state({ groupIds: ['g1'] }), ALL, { siteIds: ['s1'] });
    expect(q.scope).toEqual({ groupIds: ['g1'], siteIds: ['s1'] });
    expect(toDeviceListQuery(state({ groupIds: [] }), ALL, { siteIds: [] }).scope).toEqual({});
  });

  it('a list fixed to groups reads those groups whatever group the state names', () => {
    expect(toDeviceListQuery(state({ groupIds: ['g2'] }), ALL, { groupIds: ['g1'] }).scope).toEqual({ groupIds: ['g1'] });
    expect(toDeviceListQuery(state(), ALL, { groupIds: ['g1'] }).scope).toEqual({ groupIds: ['g1'] });
    expect(toDeviceListQuery(state({ groupIds: ['g2'] }), ALL, { groupIds: [] }).scope).toEqual({ groupIds: ['g2'] });
  });

  describe('conditions that have no value yet are not sent (#14308)', () => {
    const group = (...conditions: unknown[]): FilterConditionGroup =>
      ({ operator: 'AND', conditions } as FilterConditionGroup);
    const filterOf = (g: FilterConditionGroup) => toDeviceListQuery(state({ filter: g }), ALL).filter;

    it('drops a blank text condition, and the whole filter when nothing else is left', () => {
      expect(filterOf(group({ field: 'hostname', operator: 'equals', value: '' }))).toBeUndefined();
    });

    it('drops a Device Group condition with no group picked and keeps the complete ones', () => {
      const done = { field: 'hostname', operator: 'contains', value: 'web' };
      expect(filterOf(group(done, { field: 'groupId', operator: 'equals', value: '' }, { field: 'groupId', operator: 'in', value: [] })))
        .toEqual(group(done));
    });

    it('keeps value-less operators, numbers, booleans and filled ranges', () => {
      const keep = [
        { field: 'lastUser', operator: 'isNotNull', value: '' },
        { field: 'tags', operator: 'isEmpty', value: '' },
        { field: 'cpuPercent', operator: 'greaterThan', value: 0 },
        { field: 'isHeadless', operator: 'equals', value: false },
        { field: 'lastSeenAt', operator: 'between', value: { from: 'a', to: 'b' } },
      ];
      expect(filterOf(group(...keep))).toEqual(group(...keep));
    });

    it('drops a half-filled range and a software condition without a name', () => {
      expect(filterOf(group(
        { field: 'lastSeenAt', operator: 'between', value: { from: 'a', to: '' } },
        { field: 'software', operator: 'equals', value: { name: ' ' } },
      ))).toBeUndefined();
    });

    it('prunes inside nested groups and drops a group that ends up empty', () => {
      const done = { field: 'hostname', operator: 'contains', value: 'web' };
      const nested = group(done, group({ field: 'groupId', operator: 'equals', value: '' }));
      expect(filterOf(nested)).toEqual(group(done));
    });

    it('two states that differ only by an unfinished condition make the same query', () => {
      const done = { field: 'hostname', operator: 'contains', value: 'web' };
      expect(toDeviceListQuery(state({ filter: group(done, { field: 'hostname', operator: 'equals', value: '' }) }), ALL))
        .toEqual(toDeviceListQuery(state({ filter: group(done) }), ALL));
    });
  });

  it('search is trimmed, dropped under 2 chars and capped at 100', () => {
    expect(toDeviceListQuery(state({ search: '  ab ' }), ALL).search).toBe('ab');
    expect('search' in toDeviceListQuery(state({ search: ' a ' }), ALL)).toBe(false);
    expect(toDeviceListQuery(state({ search: 'x'.repeat(150) }), ALL).search).toHaveLength(100);
  });

  it('sort only for known sort keys', () => {
    expect(toDeviceListQuery(state({ sort: { key: 'hostname', dir: 'desc' } }), ALL).sort).toEqual({
      key: 'hostname', dir: 'desc',
    });
    expect('sort' in toDeviceListQuery(state({ sort: { key: 'nope', dir: 'asc' } }), ALL)).toBe(false);
  });

  it('includeTotal false and includeDecommissioned are only sent when set', () => {
    expect(toDeviceListQuery(state({ includeTotal: false }), ALL).includeTotal).toBe(false);
    expect('includeTotal' in toDeviceListQuery(state({ includeTotal: true }), ALL)).toBe(false);
    expect(toDeviceListQuery(state(), ALL, { includeDecommissioned: true }).includeDecommissioned).toBe(true);
    expect('includeDecommissioned' in toDeviceListQuery(state(), ALL, { includeDecommissioned: false })).toBe(false);
  });

  it('asks for optional fields from the visible columns', () => {
    expect(toDeviceListQuery(state({ columns: ['diskUsage'] }), ALL).fields).toEqual(['disks']);
    expect(toDeviceListQuery(state({ columns: ['warranty'] }), ALL).fields).toEqual(['warranty']);
    expect(toDeviceListQuery(state({ columns: ['hostname', 'custom.qa_tag', 'custom.seats'] }), ALL).fields).toEqual(['customFields']);
    expect(toDeviceListQuery(state({ columns: ['diskUsage', 'warranty'] }), ALL).fields).toEqual(['disks', 'warranty']);
    expect('fields' in toDeviceListQuery(state({ columns: ['hostname'] }), ALL)).toBe(false);
  });

  it('carries the combined filter', () => {
    const preset = cond('a');
    const user = cond('b');
    expect(toDeviceListQuery(state({ filter: user }), ALL, { preset }).filter).toEqual({
      operator: 'AND', conditions: [...preset.conditions, ...user.conditions],
    });
  });
});

describe('combinePresetFilter', () => {
  it('ANDs preset first, passes a single side through, omits when both empty', () => {
    const a = cond('a');
    const b = cond('b');
    // Two AND groups merge into one, preset conditions first, so no nesting level is added.
    expect(combinePresetFilter(a, b)).toEqual({ operator: 'AND', conditions: [...a.conditions, ...b.conditions] });
    // An OR group keeps its own level inside the AND.
    const or: FilterConditionGroup = { operator: 'OR', conditions: [...cond('c').conditions, ...cond('d').conditions] };
    expect(combinePresetFilter(a, or)).toEqual({ operator: 'AND', conditions: [...a.conditions, or] });
    expect(combinePresetFilter(or, b)).toEqual({ operator: 'AND', conditions: [or, ...b.conditions] });
    expect(combinePresetFilter(a, null)).toBe(a);
    expect(combinePresetFilter(empty, b)).toBe(b);
    expect(combinePresetFilter(a, empty)).toBe(a);
    expect(combinePresetFilter(null, null)).toBeUndefined();
    expect(combinePresetFilter(empty, empty)).toBeUndefined();
  });
});

const res = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const query = toDeviceListQuery(state(), ALL);

describe('loadDevicePage', () => {
  beforeEach(() => fetchMock.mockReset());

  it('posts the query with the caller signal and no ambient org injection', async () => {
    fetchMock.mockResolvedValue(res({ data: [], pagination: { total: 0 } }));
    const signal = new AbortController().signal;
    await loadDevicePage(query, signal);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/devices/query');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(query);
    expect(init.signal).toBe(signal);
    expect(init.skipOrgIdInjection).toBe(true);
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('maps a 200 to a page, with classCounts only when present', async () => {
    fetchMock.mockResolvedValueOnce(
      res({ data: [{ rowId: 'agent:1' }], pagination: { total: 7 }, classCounts: { agent: 7 } }),
    );
    const sig = new AbortController().signal;
    expect(await loadDevicePage(query, sig)).toEqual({ rows: [{ rowId: 'agent:1' }], total: 7, classCounts: { agent: 7 } });
    fetchMock.mockResolvedValueOnce(res({ data: [], pagination: { total: null } }));
    const page = await loadDevicePage(query, sig);
    expect(page).toEqual({ rows: [], total: null });
    expect('classCounts' in page).toBe(false);
  });

  const fail = async (r: Response | Error) => {
    if (r instanceof Error) fetchMock.mockRejectedValueOnce(r);
    else fetchMock.mockResolvedValueOnce(r);
    return loadDevicePage(query, new AbortController().signal).catch((e) => e);
  };

  it.each([
    [403, 'forbidden', 'devices:deviceListV2.loadError.forbidden'], [503, 'timeout'], [400, 'invalid'], [404, 'invalid'],
    [401, 'network'], [500, 'network'], [429, 'network'],
  ])('status %i -> %s, carrying the server message and code', async (status, kind, message = 'server says no') => {
    const err = await fail(res({ error: 'server says no', code: 'X_CODE' }, status));
    expect(err).toBeInstanceOf(DeviceListLoadError);
    expect(err).toMatchObject({ kind, message, status, code: 'X_CODE' });
  });

  it('marks a 400 that names the sort as a refused sort, and only that one', async () => {
    const sortErr = await fail(
      res({ error: 'Sort key type is not valid for agent devices', code: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } }, 400),
    );
    expect(sortErr).toMatchObject({ kind: 'invalid', refused: 'sort' });
    const filterErr = await fail(res({ error: 'bad filter', code: 'INVALID_LIST_QUERY', details: { path: ['filter'] } }, 400));
    expect(filterErr.refused).toBeUndefined();
    const noPath = await fail(res({ error: 'no', code: 'INVALID_LIST_QUERY' }, 400));
    expect(noPath.refused).toBeUndefined();
  });

  it('falls back to a translated message when the body has no error string', async () => {
    const err = await fail(res({ error: '' }, 503));
    expect(err).toBeInstanceOf(DeviceListLoadError);
    expect(err.message).toBe('devices:deviceListV2.loadError.timeout');
  });

  it('wraps a non-JSON error body', async () => {
    const bad = { ok: false, status: 502, json: async () => { throw new SyntaxError('x'); } } as unknown as Response;
    const err = await fail(bad);
    expect(err).toBeInstanceOf(DeviceListLoadError);
    expect(err.kind).toBe('network');
  });

  it('treats a malformed OK body as a network error', async () => {
    for (const body of [{ pagination: { total: 1 } }, { data: [] }, null]) {
      const err = await fail(res(body));
      expect(err).toBeInstanceOf(DeviceListLoadError);
      expect(err.kind).toBe('network');
    }
    const bad = { ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } } as unknown as Response;
    expect((await fail(bad)).kind).toBe('network');
  });

  it('reads a missing or non-numeric total as unknown', async () => {
    for (const pagination of [{}, { total: '7' }]) {
      fetchMock.mockResolvedValueOnce(res({ data: [], pagination }));
      expect((await loadDevicePage(query, new AbortController().signal)).total).toBeNull();
    }
  });

  it('never uses a non-string error body as the message', async () => {
    const err = await fail(res({ error: { x: 1 } }, 403));
    expect(err).toMatchObject({ kind: 'forbidden', message: 'devices:deviceListV2.loadError.forbidden' });
  });

  it('wraps a thrown fetch failure', async () => {
    const cause = new TypeError('Failed to fetch');
    const err = await fail(cause);
    expect(err.cause).toBe(cause);
    expect(err).toBeInstanceOf(DeviceListLoadError);
    expect(err.kind).toBe('network');
  });

  it('rethrows an abort unchanged', async () => {
    const ac = new AbortController();
    const abort = new DOMException('aborted', 'AbortError');
    fetchMock.mockRejectedValueOnce(abort);
    ac.abort();
    await expect(loadDevicePage(query, ac.signal)).rejects.toBe(abort);
    const named = Object.assign(new Error('x'), { name: 'AbortError' });
    fetchMock.mockRejectedValueOnce(named);
    await expect(loadDevicePage(query, new AbortController().signal)).rejects.toBe(named);
  });

  it('reports an abort during the body read as the abort, not as a bad page', async () => {
    const ac = new AbortController();
    const reason = new DOMException('aborted', 'AbortError');
    const slow = {
      ok: true,
      status: 200,
      json: async () => {
        ac.abort(reason);
        throw reason;
      },
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(slow);
    await expect(loadDevicePage(query, ac.signal)).rejects.toBe(reason);
  });

  it('reports an abort during the body read even when the abort carries no reason object', async () => {
    const ac = new AbortController();
    const slow = { ok: true, status: 200, json: async () => { ac.abort(); throw new Error('read cut off'); } } as unknown as Response;
    fetchMock.mockResolvedValueOnce(slow);
    const err = await loadDevicePage(query, ac.signal).catch((e) => e);
    expect(err).not.toBeInstanceOf(DeviceListLoadError);
    expect(err.name).toBe('AbortError');
  });
});

describe('createDeviceListSource / deviceRowId', () => {
  it('builds a server source that applies its options', () => {
    const preset = cond('p');
    const src = createDeviceListSource({
      context: { scope: 'org', orgId: 'o1' }, preset, includeDecommissioned: true, siteIds: ['s1'],
    });
    expect(src.kind).toBe('server');
    if (src.kind !== 'server') throw new Error('unreachable');
    expect(src.load).toBe(loadDevicePage);
    expect(src.toServerQuery(state())).toEqual({
      scope: { orgIds: ['o1'], siteIds: ['s1'] }, class: 'agent', filter: preset,
      page: 1, pageSize: 50, includeDecommissioned: true,
    });
  });

  it('row id is the rowId', () => {
    expect(deviceRowId({ rowId: 'agent:abc' } as never)).toBe('agent:abc');
  });
});

describe('loadDeviceListCounts', () => {
  const request = {
    query: { scope: { orgIds: ['org-a'] }, class: 'agent' as const, page: 1, pageSize: 25 as const },
    counts: [{ key: 'total' }, { key: 'signedIn', filter: cond('onedrive.signedIn') }],
  };
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  beforeEach(() => fetchMock.mockReset());

  it('posts the request with the scope in the body and returns each count by key', async () => {
    fetchMock.mockResolvedValue(respond({ counts: { total: 3, signedIn: 1, extra: 9 }, evaluatedAt: 'x' }));
    const signal = new AbortController().signal;
    expect(await loadDeviceListCounts(request, signal)).toEqual({ total: 3, signedIn: 1 });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/devices/query/counts');
    expect(init).toMatchObject({ method: 'POST', signal, skipOrgIdInjection: true });
    expect(JSON.parse(init.body)).toEqual(request);
  });

  it('a refusal keeps its status: a 403 is an HttpError 403', async () => {
    fetchMock.mockResolvedValue(respond({ error: 'Forbidden' }, 403));
    const error = await loadDeviceListCounts(request, new AbortController().signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(403);
  });

  it('an answer missing a count, or with a count that is not a number, is a failure, never a 0', async () => {
    for (const counts of [{ total: 3 }, { total: 3, signedIn: null }, { total: 3, signedIn: '1' }]) {
      fetchMock.mockResolvedValue(respond({ counts }));
      await expect(loadDeviceListCounts(request, new AbortController().signal), JSON.stringify(counts)).rejects.toThrow(/signedIn/);
    }
  });
});

describe('a filter that names the removed status', () => {
  const status = (operator: string, value: unknown) => ({ field: 'status', operator, value }) as never;
  const query = (filter: FilterConditionGroup, preset?: FilterConditionGroup) => toDeviceListQuery(state({ filter }), ALL, { preset });
  const and = (...conditions: never[]): FilterConditionGroup => ({ operator: 'AND', conditions });

  it('asks for removed devices: is, in, inside a group, and in a preset', () => {
    expect(query(and(status('equals', 'decommissioned'))).includeDecommissioned).toBe(true);
    expect(query(and(status('in', ['online', 'decommissioned']))).includeDecommissioned).toBe(true);
    // A one-item list where one value is expected: the server reads it as that value.
    expect(query(and(status('equals', ['decommissioned']))).includeDecommissioned).toBe(true);
    const nested = and(cond('hostname') as never, { operator: 'OR', conditions: [status('equals', 'offline'), status('equals', 'decommissioned')] } as never);
    expect(query(nested).includeDecommissioned).toBe(true);
    expect(query(cond('hostname'), and(status('equals', 'decommissioned'))).includeDecommissioned).toBe(true);
  });

  it('does not for another status, an exclusion, or the word in another field', () => {
    for (const leaf of [
      status('equals', 'offline'), status('equals', ['offline']), status('in', ['online', 'offline']), status('notEquals', 'decommissioned'),
      status('notIn', ['decommissioned']), { field: 'hostname', operator: 'equals', value: 'decommissioned' } as never,
    ]) expect('includeDecommissioned' in query(and(leaf))).toBe(false);
  });
});
