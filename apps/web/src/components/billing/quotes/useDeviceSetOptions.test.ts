import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useDeviceSetOptions } from './useDeviceSetOptions';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const json = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) }) as unknown as Response;

describe('useDeviceSetOptions when the customer changes', () => {
  const reads: Record<string, (r: Response) => void> = {};
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(reads)) delete reads[key];
    vi.mocked(fetchWithAuth).mockImplementation((url) => String(url).startsWith('/device-groups')
      ? new Promise<Response>((resolve) => { reads[/orgId=([^&]+)/.exec(String(url))![1]!] = resolve; })
      : Promise.resolve(json([])));
  });

  it('never offers the groups of the previous customer, also when their read ends last', async () => {
    const { result, rerender } = renderHook(({ org }) => useDeviceSetOptions(org), { initialProps: { org: 'a' } });
    await act(async () => reads.a!(json([{ id: 'ga', name: 'A', type: 'static' }])));
    await waitFor(() => expect(result.current.groups.items.map((g) => g.id)).toEqual(['ga']));

    act(() => { void result.current.groups.retry(); });
    rerender({ org: 'b' });
    expect(result.current.groups).toMatchObject({ items: [], status: 'loading' });
    await waitFor(() => expect(reads.b).toBeDefined());
    await act(async () => reads.b!(json([{ id: 'gb', name: 'B', type: 'static' }])));
    await act(async () => reads.a!(json([{ id: 'ga', name: 'A', type: 'static' }])));
    expect(result.current.groups.items.map((g) => g.id)).toEqual(['gb']);
  });
});

describe('useDeviceSetOptions on a quote with several lines', () => {
  const asked = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith(path)).length;
  const answer = (url: unknown) => json([{ id: /(?:orgId|organizationId)=([^&]+)/.exec(String(url))![1], name: 'N', type: 'static' }]);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => answer(url));
  });

  it('all of them share one read of the groups and one of the sites; one that comes later reads again', async () => {
    const lines = [1, 2, 3].map(() => renderHook(() => useDeviceSetOptions('a')));
    for (const { result } of lines) await waitFor(() => expect([result.current.groups.status, result.current.sites.status]).toEqual(['ready', 'ready']));
    expect([asked('/device-groups'), asked('/orgs/sites')]).toEqual([1, 1]);
    const late = renderHook(() => useDeviceSetOptions('a'));
    await waitFor(() => expect(late.result.current.sites.status).toBe('ready'));
    expect([asked('/device-groups'), asked('/orgs/sites')]).toEqual([2, 2]);
  });

  it('lines of different customers never share', async () => {
    const a = renderHook(() => useDeviceSetOptions('a'));
    const b = renderHook(() => useDeviceSetOptions('b'));
    await waitFor(() => expect(a.result.current.groups.items.map((g) => g.id)).toEqual(['a']));
    await waitFor(() => expect(b.result.current.sites.items.map((s) => s.id)).toEqual(['b']));
    expect([asked('/device-groups'), asked('/orgs/sites')]).toEqual([2, 2]);
  });

  it('after a failed read Retry asks again', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as Response);
    const { result } = renderHook(() => useDeviceSetOptions('a'));
    await waitFor(() => expect(result.current.groups.status).toBe('error'));
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => answer(url));
    await act(async () => { await result.current.groups.retry(); });
    expect(result.current.groups).toMatchObject({ status: 'ready', items: [{ id: 'a' }] });
  });
});
