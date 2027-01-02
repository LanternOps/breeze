import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import { fetchWithAuth } from '@/stores/auth';
import { usePagedRead } from './usePagedRead';

type Answer = { data: string[] };
const parse = (body: unknown) => (Array.isArray((body as Answer | null)?.data) ? (body as Answer) : null);
const fetchMock = vi.mocked(fetchWithAuth);
let answers: Record<string, (ok: boolean, data?: string[]) => void>;

beforeEach(() => {
  answers = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation((url) => new Promise((resolve) => {
    answers[String(url)] = (ok, data = []) =>
      resolve({ ok, status: ok ? 200 : 500, json: async () => (ok ? { data } : {}) } as unknown as Response);
  }));
});

const draw = (url: string | null, scope = 'org-1', refresh = 0) =>
  renderHook((p: { url: string | null; scope: string; refresh: number }) => usePagedRead<Answer>(p.url, { ...p, parse }), {
    initialProps: { url, scope, refresh },
  });

describe('usePagedRead', () => {
  it('keeps the rows on screen while the next page loads', async () => {
    const { result, rerender } = draw('/a');
    await act(async () => answers['/a']!(true, ['1']));
    rerender({ url: '/b', scope: 'org-1', refresh: 0 });
    expect(result.current).toMatchObject({ answer: { data: ['1'] }, loading: true });
    await act(async () => answers['/b']!(true, ['2']));
    expect(result.current).toMatchObject({ answer: { data: ['2'] }, loading: false });
  });

  it('never shows the rows of one organization for another', async () => {
    const { result, rerender } = draw('/a');
    await act(async () => answers['/a']!(true, ['1']));
    rerender({ url: '/b', scope: 'org-2', refresh: 0 });
    expect(result.current.answer).toBeNull();
  });

  it('drops an older answer that comes after a newer one', async () => {
    const { result, rerender } = draw('/old');
    rerender({ url: '/new', scope: 'org-1', refresh: 0 });
    await act(async () => answers['/new']!(true, ['new']));
    await act(async () => answers['/old']!(true, ['old']));
    expect(result.current.answer).toEqual({ data: ['new'] });
  });

  it('gives the error in place of the rows, and reads again on reload', async () => {
    const { result, rerender } = draw('/a');
    await act(async () => answers['/a']!(true, ['1']));
    rerender({ url: '/b', scope: 'org-1', refresh: 0 });
    await act(async () => answers['/b']!(false));
    expect(result.current).toMatchObject({ answer: null, error: { kind: 'error', retryable: true } });
    act(() => result.current.reload());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    // The rows from before the failure do not come back as if they were current.
    expect(result.current).toMatchObject({ answer: null, error: null, loading: true });
  });

  it('takes an answer that cannot be parsed for a failed read', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => null } as unknown as Response);
    const { result } = draw('/a');
    await waitFor(() => expect(result.current).toMatchObject({ answer: null, loading: false, error: { kind: 'error', retryable: true } }));
  });

  it('reads again when the page is refreshed, and reads nothing without a URL', async () => {
    const { rerender } = draw(null);
    expect(fetchMock).not.toHaveBeenCalled();
    rerender({ url: '/a', scope: 'org-1', refresh: 0 });
    rerender({ url: '/a', scope: 'org-1', refresh: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
