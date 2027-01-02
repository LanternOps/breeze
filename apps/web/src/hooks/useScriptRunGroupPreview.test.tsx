import '@/lib/i18n';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';
import { showToast } from '../components/shared/Toast';
import { SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS, useScriptRunGroupPreview } from './useScriptRunGroupPreview';

const ambient = vi.hoisted(() => ({ read: (() => null) as () => string | null }));
vi.mock('../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: (read: () => string | null) => { ambient.read = read; },
  getAmbientOrgId: () => ambient.read(),
}));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const answer = (count: number, status = 200) =>
  new Response(
    JSON.stringify(status === 200
      ? { data: { count, previewDigest: 'a'.repeat(64), maxTargets: 500, groups: [], organizations: [], osTypes: [], outsideSites: 0 } }
      : { error: 'boom', code: 'SOME_CODE' }),
    { status, headers: { 'content-type': 'application/json' } },
  );

const askedGroups = () =>
  fetchMock.mock.calls.map(([, init]) => (JSON.parse(String(init!.body)) as { target: { groupIds: string[] } }).target.groupIds);

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const render = (initial: { ids: string[]; enabled?: boolean }) =>
  renderHook(({ ids, enabled }: { ids: string[]; enabled?: boolean }) => useScriptRunGroupPreview(ids, { enabled }), { initialProps: initial });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: null });
  fetchMock.mockImplementation(async () => answer(3));
});
afterEach(() => vi.useRealTimers());

describe('useScriptRunGroupPreview', () => {
  it('asks nothing without a group, or while it is not enabled', async () => {
    const none = render({ ids: [] });
    const off = render({ ids: ['g-1'], enabled: false });
    await wait(1000);
    expect(none.result.current.status).toBe('idle');
    expect(off.result.current.status).toBe('idle');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for the last tick, then asks once for all chosen groups', async () => {
    const { result, rerender } = render({ ids: ['g-1'] });
    expect(result.current.status).toBe('loading');
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS - 1);
    rerender({ ids: ['g-1', 'g-2'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS - 1);
    expect(fetchMock).not.toHaveBeenCalled();
    await wait(1);
    expect(askedGroups()).toEqual([['g-1', 'g-2']]);
    expect(result.current).toMatchObject({ status: 'ready', error: null, preview: { count: 3 } });
  });

  it('drops the answer for an earlier selection', async () => {
    let answerFirst!: (response: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { answerFirst = resolve; }))
      .mockImplementationOnce(async () => answer(7));
    const { result, rerender } = render({ ids: ['g-1'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    rerender({ ids: ['g-1', 'g-2'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    expect(result.current.preview?.count).toBe(7);
    answerFirst(answer(99));
    await wait(0);
    expect(result.current.preview?.count).toBe(7);
  });

  it('shows no number of the earlier selection while the next one is read', async () => {
    const { result, rerender } = render({ ids: ['g-1'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    expect(result.current.status).toBe('ready');
    rerender({ ids: ['g-2'] });
    expect(result.current).toMatchObject({ status: 'loading', preview: null });
  });

  it('asks once for the same groups in another order', async () => {
    const { result, rerender } = render({ ids: ['g-2', 'g-1'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    rerender({ ids: ['g-1', 'g-2'] });
    expect(result.current.status).toBe('ready');
    await wait(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tells two organizations with the same groups apart', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a' });
    const { result } = render({ ids: ['g-1'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    fetchMock.mockImplementation(async () => answer(9));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
    expect(result.current).toMatchObject({ status: 'loading', preview: null });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    expect(result.current.preview?.count).toBe(9);
    expect(askedGroups()).toEqual([['g-1'], ['g-1']]);
  });

  it('tells two pinned organizations apart, and does not follow the header then', async () => {
    const { result, rerender } = renderHook(({ orgId }) => useScriptRunGroupPreview(['g-1'], { orgId }), { initialProps: { orgId: 'org-a' } });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    act(() => useOrgStore.setState({ currentOrgId: 'org-c' }));
    expect(result.current.status).toBe('ready');
    rerender({ orgId: 'org-b' });
    expect(result.current.status).toBe('loading');
  });

  it('gives the error without a toast, and retry asks again at once', async () => {
    fetchMock.mockImplementationOnce(async () => answer(0, 500));
    const { result } = render({ ids: ['g-1'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    expect(result.current).toMatchObject({ status: 'error', preview: null, error: { status: 500, code: 'SOME_CODE' } });
    expect(showToast).not.toHaveBeenCalled();

    act(() => result.current.retry());
    expect(result.current.status).toBe('loading');
    await wait(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ status: 'ready', error: null });
  });

  it('is an error when the answer is not a preview', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: { count: 3 } }), { status: 200 }));
    const { result } = render({ ids: ['g-1'] });
    await wait(SCRIPT_RUN_GROUP_PREVIEW_DELAY_MS);
    expect(result.current.status).toBe('error');
  });

  it('asks nothing after the dialog is gone', async () => {
    const { unmount } = render({ ids: ['g-1'] });
    unmount();
    await wait(1000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
