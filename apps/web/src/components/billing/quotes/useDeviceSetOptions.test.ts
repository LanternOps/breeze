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
