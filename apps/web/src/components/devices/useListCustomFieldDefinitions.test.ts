import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useCustomFieldDefinitionsFor } from './useListCustomFieldDefinitions';
import { useCustomFieldDefinitionsStore, type CustomFieldDefinition } from '../../stores/customFieldDefinitions';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const mockFetch = vi.mocked(fetchWithAuth);

const def = (fieldKey: string): CustomFieldDefinition => ({
  id: `cf-${fieldKey}`,
  orgId: null,
  partnerId: 'p-1',
  name: fieldKey,
  fieldKey,
  type: 'text',
  options: null,
  required: false,
  defaultValue: null,
  deviceTypes: null,
});
const ok = (defs: CustomFieldDefinition[]) =>
  ({ ok: true, status: 200, json: async () => ({ data: defs }) }) as unknown as Response;
const overrideOf = (call: unknown[]) => (call[1] as { orgIdOverride?: string } | undefined)?.orgIdOverride;

beforeEach(async () => {
  vi.clearAllMocks();
  await import('../../stores/orgStore'); // let the store's lazy org-scope subscription attach
  await new Promise((r) => setTimeout(r, 0));
  useOrgStore.setState({ currentOrgId: 'org-switcher', currentPartnerId: 'p-1', allOrgs: false });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} });
});

describe('useCustomFieldDefinitionsFor (#14214)', () => {
  it('reads an organization other than the switcher\'s for itself', async () => {
    mockFetch.mockResolvedValue(ok([def('pinned_only')]));
    const { result } = renderHook(() => useCustomFieldDefinitionsFor('org-pinned'));
    await waitFor(() => expect(result.current.map((d) => d.fieldKey)).toEqual(['pinned_only']));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]![0]).toBe('/custom-fields');
    expect(overrideOf(mockFetch.mock.calls[0]!)).toBe('org-pinned');
    expect(useCustomFieldDefinitionsStore.getState().definitions).toEqual([]);
  });

  it('without an organization uses the cache shared in the switcher\'s scope', async () => {
    mockFetch.mockResolvedValue(ok([def('shared')]));
    const first = renderHook(() => useCustomFieldDefinitionsFor(null));
    const second = renderHook(() => useCustomFieldDefinitionsFor(null));
    await waitFor(() => expect(second.result.current.map((d) => d.fieldKey)).toEqual(['shared']));
    expect(first.result.current.map((d) => d.fieldKey)).toEqual(['shared']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]).toEqual(['/custom-fields']);
  });

  it('keeps a pinned organization\'s fields across an organization switch, without reading them again', async () => {
    mockFetch.mockResolvedValue(ok([def('pinned_only')]));
    const { result } = renderHook(() => useCustomFieldDefinitionsFor('org-pinned'));
    await waitFor(() => expect(result.current).toHaveLength(1));

    act(() => useOrgStore.setState({ currentOrgId: 'org-third' }));
    expect(result.current.map((d) => d.fieldKey)).toEqual(['pinned_only']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reads a pinned organization again after a partner change', async () => {
    mockFetch.mockResolvedValueOnce(ok([def('first')])).mockResolvedValueOnce(ok([def('second')]));
    const { result } = renderHook(() => useCustomFieldDefinitionsFor('org-pinned'));
    await waitFor(() => expect(result.current.map((d) => d.fieldKey)).toEqual(['first']));

    act(() => useOrgStore.setState({ currentPartnerId: 'p-2' }));
    await waitFor(() => expect(result.current.map((d) => d.fieldKey)).toEqual(['second']));
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(overrideOf(mockFetch.mock.calls[1]!)).toBe('org-pinned');
  });

  it('discards a pinned read that was in flight when the partner changed', async () => {
    let resolveFirst!: (r: Response) => void;
    mockFetch
      .mockReturnValueOnce(new Promise<Response>((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(ok([def('after_switch')]));
    const { result } = renderHook(() => useCustomFieldDefinitionsFor('org-pinned'));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    act(() => useOrgStore.setState({ currentPartnerId: 'p-2' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveFirst(ok([def('stale')]));
    });
    await waitFor(() => expect(result.current.map((d) => d.fieldKey)).toEqual(['after_switch']));
  });

  it('a failed read leaves no fields, says so in the console, and is not retried in a loop', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    const { result } = renderHook(() => useCustomFieldDefinitionsFor('org-pinned'));
    await waitFor(() => expect(useCustomFieldDefinitionsStore.getState().byOrg['org-pinned']?.status).toBe('error'));
    await new Promise((r) => setTimeout(r, 20));
    expect(result.current).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('org-pinned'));
    errorSpy.mockRestore();
  });
});
