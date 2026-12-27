import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { createSoftwareTitleSource } from './source';
import { filterForPolicyStatuses } from './titleFilterQuery';
import { titleKeyFromRowId, titleRowId } from './types';
import type { ListQueryState } from '../../shared/list/types';

const fetchMock = vi.hoisted(() => vi.fn());
const plainFetch = vi.hoisted(() => ({ impl: null as null | (() => never) }));
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => (plainFetch.impl ? plainFetch.impl() : fetchMock(...args)),
}));

function state(over: Partial<ListQueryState> = {}): ListQueryState {
  return { filter: null, search: '', sort: null, page: 1, pageSize: 50, ...over };
}
function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}
function failing(status: number) {
  return { ok: false, status, json: async () => ({}) };
}
function urlOf(call = 0): URLSearchParams {
  const url = String(fetchMock.mock.calls[call]![0]);
  return new URLSearchParams(url.split('?')[1]);
}

beforeEach(() => {
  fetchMock.mockReset();
  plainFetch.impl = null;
});

describe('software title source: the filters it takes', () => {
  const supports = createSoftwareTitleSource({ orgId: 'o1', siteId: null }).supports!;
  const status = (value: unknown, operator = 'in') => ({ field: 'policyStatus', operator, value });
  const ok_ = (operator: 'AND' | 'OR', ...conditions: unknown[]) => supports({ operator, conditions } as never).ok;

  it('takes what the status chips write', () => {
    expect(supports(filterForPolicyStatuses(['blocked', 'audit'])!).ok).toBe(true);
    expect(ok_('OR', status(['blocked']), status(['audit']))).toBe(true);
  });

  it('refuses everything it would leave out of the request', () => {
    expect(ok_('AND', status('blocked', 'equals'))).toBe(false);
    expect(ok_('AND', status(['blocked'], 'notIn'))).toBe(false);
    expect(ok_('AND', status(['blocked', 'bogus']))).toBe(false);
    expect(ok_('AND', status([]))).toBe(false);
    expect(ok_('AND', status(['blocked']), status(['audit']))).toBe(false);
    expect(ok_('AND', status(['blocked']), { field: 'name', operator: 'contains', value: 'x' })).toBe(false);
    expect(ok_('AND', { operator: 'AND', conditions: [status(['blocked'])] })).toBe(false);
  });
});

describe('software title source', () => {
  it('page 3 at size 50 sends offset 100 and limit 50', async () => {
    fetchMock.mockResolvedValue(ok({ data: [], pagination: { total: 0 } }));
    const src = createSoftwareTitleSource({ orgId: 'o1', siteId: null });
    await src.load(src.toServerQuery(state({ page: 3 })), new AbortController().signal);
    expect(urlOf().get('offset')).toBe('100');
    expect(urlOf().get('limit')).toBe('50');
    expect(urlOf().get('orgId')).toBe('o1');
  });

  it('sort name asc sends sortBy name and sortOrder asc', async () => {
    fetchMock.mockResolvedValue(ok({ data: [] }));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    await src.load(src.toServerQuery(state({ sort: { key: 'name', dir: 'asc' } })), new AbortController().signal);
    expect(urlOf().get('sortBy')).toBe('name');
    expect(urlOf().get('sortOrder')).toBe('asc');
  });

  it('an unknown sort key falls back to deviceCount desc', () => {
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    expect(src.toServerQuery(state({ sort: { key: 'bogus', dir: 'asc' } })).sort).toEqual({
      by: 'deviceCount',
      order: 'desc',
    });
    expect(src.toServerQuery(state()).sort).toEqual({ by: 'deviceCount', order: 'desc' });
  });

  it('leaves out search and siteId when absent', () => {
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    const q = src.toServerQuery(state());
    expect(Object.keys(q).sort()).toEqual(['limit', 'offset', 'orgId', 'sort']);
  });

  it('a site in the hash sends siteId', async () => {
    fetchMock.mockResolvedValue(ok({ data: [] }));
    const src = createSoftwareTitleSource({ orgId: 'o1', siteId: 's1' });
    await src.load(src.toServerQuery(state({ search: 'chrome' })), new AbortController().signal);
    expect(urlOf().get('siteId')).toBe('s1');
    expect(urlOf().get('search')).toBe('chrome');
  });

  it('a 403 for a site rejects with kind forbidden', async () => {
    fetchMock.mockResolvedValue(failing(403));
    const src = createSoftwareTitleSource({ orgId: null, siteId: 's1' });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toMatchObject({
      kind: 'forbidden',
    });
  });

  it('a 404 for a site rejects with kind invalid and the not-found text', async () => {
    fetchMock.mockResolvedValue(failing(404));
    const src = createSoftwareTitleSource({ orgId: null, siteId: 's1' });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'invalid',
      message: 'This site was not found',
    });
  });

  it('a 500 rejects with kind network and the failed text', async () => {
    fetchMock.mockResolvedValue(failing(500));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'network',
      message: 'Failed to load software inventory',
    });
  });

  it('an AbortError is rethrown', async () => {
    const abort = new DOMException('aborted', 'AbortError');
    // Thrown by a plain function: vitest fails a test whose spy records an AbortError.
    plainFetch.impl = () => {
      throw abort;
    };
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    const caught = await src
      .load(src.toServerQuery(state()), new AbortController().signal)
      .then(() => null, (e: unknown) => e);
    expect(caught).toBe(abort);
  });

  it('passes the signal to fetchWithAuth', async () => {
    fetchMock.mockResolvedValue(ok({ data: [] }));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    const controller = new AbortController();
    await src.load(src.toServerQuery(state()), controller.signal);
    expect(fetchMock.mock.calls[0]![1]).toEqual({ signal: controller.signal });
  });

  it.each([
    ['no data', {}],
    ['data that is not a list', { data: { rows: [] }, pagination: { total: 0 } }],
    ['data null', { data: null }],
    ['an empty answer', null],
  ])('a 200 with %s rejects with the failed text', async (_name, body) => {
    fetchMock.mockResolvedValue(ok(body));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'network',
      message: 'Failed to load software inventory',
    });
  });

  it('returns rows and the total', async () => {
    fetchMock.mockResolvedValue(ok({ data: [{ name: 'a' }], pagination: { total: 7 } }));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    const page = await src.load(src.toServerQuery(state()), new AbortController().signal);
    expect(page).toEqual({ rows: [{ name: 'a' }], total: 7 });
  });
});

describe('titleRowId', () => {
  it('a 403 with no site is forbidden with no site text', async () => {
    fetchMock.mockResolvedValue(failing(403));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'forbidden',
      message: '',
    });
  });

  it('a 400 rejects with kind invalid', async () => {
    fetchMock.mockResolvedValue(failing(400));
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'invalid',
      message: 'Failed to load software inventory',
    });
  });

  it('a failed request or an unreadable body rejects with the failed text', async () => {
    const src = createSoftwareTitleSource({ orgId: null, siteId: null });
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'network',
      message: 'Failed to load software inventory',
    });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } });
    await expect(src.load(src.toServerQuery(state()), new AbortController().signal)).rejects.toEqual({
      kind: 'network',
      message: 'Failed to load software inventory',
    });
  });

  it('titleRowId round-trips a name with a pipe and a null vendor', () => {
    const id = titleRowId({ name: 'a|b', vendor: null });
    expect(titleKeyFromRowId(id)).toEqual({ name: 'a|b', vendor: null });
    expect(() => titleKeyFromRowId('not json')).toThrow();
  });
});
