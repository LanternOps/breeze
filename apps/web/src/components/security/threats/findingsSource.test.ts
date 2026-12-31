import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FindingListAnswer } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import type { ListQueryState } from '../../shared/list/types';
import { createFindingsSource } from './findingsSource';
import { exampleAnswer, exampleRow } from './threatsTestKit';

const fetchMock = vi.hoisted(() => ({ impl: (_path: string, _init?: { signal?: AbortSignal; orgIdOverride?: string }): Promise<unknown> => Promise.reject(new Error('no answer set')) }));
const calls: Array<{ path: string; init: { signal?: AbortSignal; orgIdOverride?: string } | undefined }> = [];
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  // A plain function: vitest fails a test whose spy records an AbortError.
  fetchWithAuth: (path: string, init?: { signal?: AbortSignal }) => {
    calls.push({ path, init });
    return fetchMock.impl(path, init);
  },
}));

const ORG = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const t = i18n.getFixedT('en');
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const answers = (status: number, body: unknown) => { fetchMock.impl = async () => reply(status, body); };
const state = (over: Partial<ListQueryState> = {}): ListQueryState => ({ filter: null, search: '', sort: null, page: 1, pageSize: 50, ...over });

function setUp(scope: { orgId?: string; deviceId?: string } = {}) {
  const heard: FindingListAnswer[] = [];
  const source = createFindingsSource({ t, ...scope, onAnswer: (answer) => heard.push(answer) });
  const { list } = source;
  if (list.kind !== 'server') throw new Error('a server source');
  const read = (over: Partial<ListQueryState> = {}, signal = new AbortController().signal) => list.load(list.toServerQuery(state(over)), signal);
  /** What the read rejects with. */
  const failure = (over?: Partial<ListQueryState>, signal?: AbortSignal) =>
    read(over, signal).then(() => { throw new Error('the read did not fail'); }, (err: unknown) => err);
  return { ...source, list, read, failure, heard };
}

const asked = () => {
  const url = new URL(calls.at(-1)!.path, 'http://x');
  return { path: url.pathname, params: Object.fromEntries(url.searchParams) };
};

beforeEach(() => {
  calls.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('reading a page of the list', () => {
  it('the state of the list becomes the request', async () => {
    answers(200, exampleAnswer([]));
    await setUp().read({
      filter: { operator: 'AND', conditions: [{ field: 'severity', operator: 'in', value: ['critical', 'high'] } as FilterCondition] },
      search: 'eicar', sort: { key: 'detectedAt', dir: 'asc' }, page: 3, pageSize: 25,
    });
    expect(asked()).toEqual({
      path: '/security/findings',
      params: { state: 'open,in_progress', severity: 'critical,high', search: 'eicar', sort: 'detectedAt', dir: 'asc', page: '3', limit: '25' },
    });
    expect(calls[0]!.init?.orgIdOverride).toBeUndefined();
  });

  it('the organization and the device it is fixed to, whatever the switcher shows', async () => {
    answers(200, exampleAnswer([]));
    await setUp({ orgId: ORG, deviceId: DEVICE }).read();
    expect(asked().params).toMatchObject({ orgId: ORG, deviceId: DEVICE });
    expect(calls[0]!.init?.orgIdOverride).toBe(ORG);
  });

  it('gives the rows and the total, and hands on the whole answer', async () => {
    const answer = exampleAnswer([exampleRow('breeze'), exampleRow('s1')], { pagination: { page: 1, limit: 50, total: 77 }, siteLimited: true });
    answers(200, answer);
    const { read, heard } = setUp();
    expect(await read()).toEqual({ rows: answer.data, total: 77 });
    expect(heard).toEqual([answer]);
  });

  it('refuses a filter that the request cannot say, with the rule of the list', () => {
    const other = { operator: 'AND' as const, conditions: [{ field: 'deviceId', operator: 'equals', value: ORG } as FilterCondition] };
    expect(setUp().list.supports!(other).ok).toBe(true);
    expect(setUp({ deviceId: DEVICE }).list.supports!(other).ok).toBe(false);
  });
});

describe('rowOf', () => {
  it('a row of an earlier page is still known, and a newer read replaces it', async () => {
    const [first, second] = [exampleRow('breeze'), exampleRow('s1')];
    const { read, rowOf } = setUp();
    expect(rowOf(first.key)).toBeUndefined();
    answers(200, exampleAnswer([first]));
    await read();
    answers(200, exampleAnswer([second]));
    await read({ page: 2 });
    expect(rowOf(first.key)).toEqual(first);
    expect(rowOf(second.key)).toEqual(second);

    const contained = exampleRow('breeze', { state: 'contained' });
    answers(200, exampleAnswer([contained]));
    await read();
    expect(rowOf(first.key)).toEqual(contained);
  });
});

describe('a read that fails', () => {
  it('404 is a server without the route: its text, and a kind that offers Retry', async () => {
    answers(404, { error: 'Not Found' });
    const { failure, heard } = setUp();
    expect(await failure()).toEqual({
      kind: 'network',
      message: 'This server does not have the combined threat list yet. Try again after the update.',
    });
    expect(heard).toEqual([]);
  });

  it.each([
    ['403', 403, { error: 'Access to this organization denied' }, { kind: 'forbidden', message: 'Access to this organization denied' }],
    ['500', 500, { error: 'Internal error' }, { kind: 'network', message: 'Internal error' }],
    ['500 without a text', 500, null, { kind: 'network', message: 'The threats could not be loaded' }],
    ['a query over its time', 503, { code: 'LIST_QUERY_TIMEOUT' }, { kind: 'timeout', message: 'The threats could not be loaded' }],
    // The same request would be refused again, so no Retry.
    ['400', 400, { error: 'unknown source' }, { kind: 'invalid', message: 'unknown source' }],
  ])('%s', async (_name, status, body, expected) => {
    answers(status, body);
    expect(await setUp().failure()).toEqual(expected);
  });

  it('no answer at all', async () => {
    fetchMock.impl = async () => { throw new TypeError('Failed to fetch'); };
    expect(await setUp().failure()).toEqual({ kind: 'network', message: 'The threats could not be loaded' });
  });

  it('an error page in place of JSON', async () => {
    fetchMock.impl = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } });
    expect(await setUp().failure()).toEqual({ kind: 'network', message: 'The threats could not be loaded' });
  });

  it('401 is left to the sign-in redirect: no error to draw', async () => {
    answers(401, { error: 'Unauthorized' });
    expect(await setUp().failure()).toBeNull();
  });

  it.each([['no data', {}], ['data that is no list', { data: { rows: [] } }], ['null', null]])('an answer without a list is an error, not an empty list: %s', async (_name, body) => {
    answers(200, body);
    const { failure, heard } = setUp();
    expect(await failure()).toEqual({ kind: 'network', message: 'The threats could not be loaded' });
    expect(heard).toEqual([]);
  });

  it('a search that the server would refuse is not sent, and says why', async () => {
    const { failure } = setUp();
    for (const search of ['e', 'e '.repeat(101)]) {
      expect(await failure({ search })).toEqual({ kind: 'invalid', message: 'Search with 2 to 200 characters' });
    }
    expect(calls).toEqual([]);
  });
});

describe('an aborted read gives no answer', () => {
  it('passes the signal on, and the abort', async () => {
    const controller = new AbortController();
    const abort = new DOMException('aborted', 'AbortError');
    fetchMock.impl = async () => { throw abort; };
    expect(await setUp().failure({}, controller.signal)).toBe(abort);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it('also when it is aborted after the answer came', async () => {
    const controller = new AbortController();
    const row = exampleRow('breeze');
    fetchMock.impl = async () => ({ ok: true, status: 200, json: async () => { controller.abort(); return exampleAnswer([row]); } });
    const { failure, heard, rowOf } = setUp();
    expect(await failure({}, controller.signal)).toMatchObject({ name: 'AbortError' });
    expect(heard).toEqual([]);
    expect(rowOf(row.key)).toBeUndefined();
  });
});
