import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import de from '@/locales/de-DE/errors.json';
import en from '@/locales/en/errors.json';
import { loadErrorFromStatus } from '../states/loadError';
import type { ListLoadError, ListQueryState, Page } from './types';
import { LIST_READ_LIMIT_MS, QUERY_DEBOUNCE_MS, useListData } from './useListData';

interface Call { resolve(page: Page<string>): void; reject(err: unknown): void }

const STATE: ListQueryState = { page: 1, pageSize: 50, sort: null, filter: null, search: '', includeTotal: true };
const REFUSAL: ListLoadError = { kind: 'forbidden', message: 'Your role cannot see pears' };
const OFFLINE: ListLoadError = { kind: 'network', message: 'offline' };

function start() {
  const calls: Call[] = [];
  const source = {
    kind: 'server' as const,
    toServerQuery: (state: ListQueryState) => state,
    load: (_query: ListQueryState, signal: AbortSignal) => new Promise<Page<string>>((resolve, reject) => {
      calls.push({ resolve, reject });
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  };
  const hook = renderHook(
    ({ refreshToken, state, dataKey }) => useListData<string, ListQueryState>({ source, state, columns: [], dataKey, enabled: true, refreshToken }),
    { initialProps: { refreshToken: 0, state: STATE, dataKey: 'north' } },
  );
  let token = 0;
  let dataKey = 'north';
  return {
    calls,
    data: () => hook.result.current,
    again: () => hook.rerender({ refreshToken: token, state: STATE, dataKey }),
    readAgain: () => hook.rerender({ refreshToken: (token += 1), state: STATE, dataKey }),
    turnTo: (page: number) => hook.rerender({ refreshToken: token, state: { ...STATE, page }, dataKey }),
    switchTo: (next: string) => { dataKey = next; hook.rerender({ refreshToken: token, state: STATE, dataKey }); },
  };
}
const answer = (call: Call, rows: string[]) => act(async () => { call.resolve({ rows, total: rows.length }); });
const fail = (call: Call, err: unknown) => act(async () => { call.reject(err); });

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('useListData: a quiet re-read that fails', () => {
  it('ends, when it is refused, as a first load that is refused', async () => {
    const first = start();
    await fail(first.calls[0]!, REFUSAL);

    const list = start();
    await answer(list.calls[0]!, ['conference', 'williams']);
    list.readAgain();
    await fail(list.calls[1]!, REFUSAL);

    const { retry: _a, ...refused } = list.data();
    const { retry: _b, ...expected } = first.data();
    expect(refused).toEqual(expected);
    expect(refused).toMatchObject({ rows: [], total: null, loaded: false, current: false, query: null, error: REFUSAL, stale: null });
    expect(list.calls).toHaveLength(2);
  });

  it.each<[string, unknown]>([
    ['offline', OFFLINE],
    ['a timeout', { kind: 'timeout', message: 'slow' } satisfies ListLoadError],
    ['another error', new Error('502')],
  ])('keeps the rows after %s, and says they may be old', async (_name, err) => {
    const { calls, data, readAgain } = start();
    await answer(calls[0]!, ['conference']);
    readAgain();
    await fail(calls[1]!, err);
    expect(data()).toMatchObject({ rows: ['conference'], total: 1, loaded: true, current: true, error: null });
    expect(data().stale).not.toBeNull();
  });

  it('draws the rows again once a later re-read is allowed, with one request for each change', async () => {
    const { calls, data, readAgain } = start();
    await answer(calls[0]!, ['conference']);
    readAgain();
    await fail(calls[1]!, REFUSAL);
    readAgain();
    expect(calls).toHaveLength(3);
    // Until it has answered, the refusal stands.
    expect(data()).toMatchObject({ rows: [], error: REFUSAL, loading: false });
    await answer(calls[2]!, ['conference', 'williams']);
    expect(data()).toMatchObject({ rows: ['conference', 'williams'], total: 2, loaded: true, current: true, error: null, stale: null });
    expect(calls).toHaveLength(3);
  });

  it('reads again for a change after a first load that was refused', async () => {
    const { calls, data, readAgain } = start();
    await fail(calls[0]!, REFUSAL);
    readAgain();
    expect(calls).toHaveLength(2);
    await answer(calls[1]!, ['conference']);
    expect(data()).toMatchObject({ rows: ['conference'], error: null });
  });

  it('stays refused when the later re-read fails in another way', async () => {
    const { calls, data, readAgain } = start();
    await answer(calls[0]!, ['conference']);
    readAgain();
    await fail(calls[1]!, REFUSAL);
    readAgain();
    await fail(calls[2]!, OFFLINE);
    expect(data()).toMatchObject({ rows: [], loaded: false, error: REFUSAL, stale: null });
  });

  it('is refused also when the press of Retry above old rows is', async () => {
    const { calls, data, readAgain } = start();
    await answer(calls[0]!, ['conference']);
    readAgain();
    await fail(calls[1]!, OFFLINE);
    act(() => data().stale!.retry());
    await fail(calls[2]!, REFUSAL);
    expect(data()).toMatchObject({ rows: [], error: REFUSAL, stale: null });
  });

  it('takes no total from another organization when the answer after a refusal has none', async () => {
    const { calls, data, readAgain, switchTo } = start();
    await answer(calls[0]!, ['conference', 'williams']);
    switchTo('south');
    await fail(calls[1]!, REFUSAL);
    readAgain();
    await act(async () => { calls[2]!.resolve({ rows: ['bosc'], total: null }); });
    expect(data()).toMatchObject({ rows: ['bosc'], total: null, error: null });
  });

  it('drops a refusal that comes after another page was asked for', async () => {
    const { calls, data, readAgain, turnTo } = start();
    await answer(calls[0]!, ['conference']);
    readAgain();
    turnTo(2);
    await fail(calls[1]!, REFUSAL);
    await answer(calls[2]!, ['williams']);
    expect(data()).toMatchObject({ rows: ['williams'], error: null, stale: null });
  });
});

describe('useListData: a read without an answer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('fails after a minute, and Retry asks again', async () => {
    const list = start();
    await pass(LIST_READ_LIMIT_MS - 1);
    expect(list.data()).toMatchObject({ loading: true, error: null });
    await pass(1);
    expect(list.data()).toMatchObject({ loading: false, error: { kind: 'timeout' } });
    act(() => { list.data().retry(); });
    await pass(QUERY_DEBOUNCE_MS);
    expect(list.calls).toHaveLength(2);
    await answer(list.calls[1]!, ['conference']);
    expect(list.data()).toMatchObject({ rows: ['conference'], error: null });
  });

  it('keeps the rows when it is a quiet re-read, and says they may be old', async () => {
    const list = start();
    await answer(list.calls[0]!, ['conference']);
    list.readAgain();
    await pass(LIST_READ_LIMIT_MS);
    expect(list.data()).toMatchObject({ rows: ['conference'], error: null });
    expect(list.data().stale).not.toBeNull();
  });
});

describe('useListData: the words of a failed read', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

  it.each<[string, unknown]>([
    ['an answer that is not JSON', new SyntaxError(`Unexpected token '<', "<!doctype "... is not valid JSON`)],
    ['no connection', new TypeError('Failed to fetch')],
  ])('leaves out the technical text of %s', async (_name, err) => {
    const list = start();
    await fail(list.calls[0]!, err);
    expect(list.data().error).toEqual({ kind: 'network', message: '' });
  });

  it("does not pass on the server's English sentence for a refusal", async () => {
    const list = start();
    await fail(list.calls[0]!, loadErrorFromStatus(403, { error: 'Insufficient permissions', code: 'NO_SUCH_CODE' }));
    expect(list.data().error).toEqual({ kind: 'forbidden', message: '' });
  });

  it("says the app's sentence for the code of a refusal, in the language of the moment", async () => {
    const list = start();
    await fail(list.calls[0]!, loadErrorFromStatus(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    expect(list.data().error).toEqual({ kind: 'forbidden', message: en.MFA_REQUIRED });
    await act(async () => { i18n.addResourceBundle('de-DE', 'errors', de); await i18n.changeLanguage('de-DE'); });
    list.again();
    expect(list.data().error).toEqual({ kind: 'forbidden', message: de.MFA_REQUIRED });
  });
});
