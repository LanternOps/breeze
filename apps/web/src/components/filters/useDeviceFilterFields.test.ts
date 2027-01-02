import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { useDeviceFilterFields } from './useDeviceFilterFields';
import type { DeviceFactsAnswer, FilterConditionGroup } from '@breeze/shared';
import '../../lib/i18n';
import { forgetDeviceFacts } from '../devices/facts/useDeviceFacts';
import { describeFilterConditions } from '../devices/filterMigration';
import { FILTER_FIELDS } from './filterFields';
import { useCustomFieldDefinitionsStore, type CustomFieldDefinition } from '../../stores/customFieldDefinitions';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (state: typeof auth) => unknown) => select(auth), { getState: () => auth, subscribe: () => () => {} }),
}));
const mockFetch = vi.mocked(fetchWithAuth);

const DEF: CustomFieldDefinition = {
  id: 'cf-1',
  orgId: null,
  partnerId: 'p-1',
  name: 'Asset disposition',
  fieldKey: 'asset_disposition',
  type: 'dropdown',
  options: null,
  required: false,
  defaultValue: null,
  deviceTypes: null,
};

beforeEach(async () => {
  vi.clearAllMocks();
  auth.user = null;
  forgetDeviceFacts();
  await import('../../stores/orgStore'); // let the store's lazy org-scope subscription attach
  await new Promise((r) => setTimeout(r, 0));
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' });
});

describe('useDeviceFilterFields (#8843)', () => {
  it('returns the static catalog itself while no definitions are loaded (fetch failed)', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    const { result } = renderHook(() => useDeviceFilterFields());

    await waitFor(() => expect(useCustomFieldDefinitionsStore.getState().status).toBe('error'));
    expect(result.current).toBe(FILTER_FIELDS);
  });

  it('appends custom.<key> fields and keeps a stable reference across re-renders', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [DEF] }) } as unknown as Response);
    const { result, rerender } = renderHook(() => useDeviceFilterFields());

    await waitFor(() => expect(result.current).toHaveLength(FILTER_FIELDS.length + 1));
    expect(result.current.at(-1)).toMatchObject({ key: 'custom.asset_disposition', label: 'Asset disposition', category: 'custom' });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // FilterBuilder children memo on this array — a fresh array per render
    // would re-derive every ConditionRow on each parent render.
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);

    // A new definitions list (e.g. after a refetch) yields a new catalog.
    act(() => useCustomFieldDefinitionsStore.setState({ definitions: [DEF, { ...DEF, id: 'cf-2', fieldKey: 'k2', name: 'K2' }] }));
    expect(result.current).not.toBe(first);
    expect(result.current).toHaveLength(FILTER_FIELDS.length + 2);
  });

  it('drops the previous org\'s definitions and refetches when the header org changes (#8946)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', currentPartnerId: 'p-1', allOrgs: false });
    const DEF_B = { ...DEF, id: 'cf-b', fieldKey: 'org_b_only', name: 'Org B only' };
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [DEF] }) } as unknown as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [DEF_B] }) } as unknown as Response);
    const { result } = renderHook(() => useDeviceFilterFields());
    await waitFor(() => expect(result.current.at(-1)).toMatchObject({ key: 'custom.asset_disposition' }));

    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));

    await waitFor(() => expect(result.current.at(-1)).toMatchObject({ key: 'custom.org_b_only' }));
    expect(result.current.some((f) => f.key === 'custom.asset_disposition')).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('discards a response that was in flight for the previous org (#8946)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', currentPartnerId: 'p-1', allOrgs: false });
    let resolveA!: (r: Response) => void;
    mockFetch
      .mockReturnValueOnce(new Promise<Response>((r) => { resolveA = r; }))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ ...DEF, id: 'cf-b', fieldKey: 'org_b_only', name: 'B' }] }) } as unknown as Response);
    const { result } = renderHook(() => useDeviceFilterFields());
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveA({ ok: true, status: 200, json: async () => ({ data: [DEF] }) } as unknown as Response);
    });
    await waitFor(() => expect(result.current.at(-1)).toMatchObject({ key: 'custom.org_b_only' }));
    expect(result.current.some((f) => f.key === 'custom.asset_disposition')).toBe(false);
  });

  it('refetches on a partner switch but not on an unrelated org store update (#8946)', async () => {
    useOrgStore.setState({ currentOrgId: null, currentPartnerId: 'p-1', allOrgs: false });
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [DEF] }) } as unknown as Response);
    renderHook(() => useDeviceFilterFields());
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    act(() => useOrgStore.setState({ sites: [] }));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    act(() => useOrgStore.setState({ currentPartnerId: 'p-2' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
  });

  it('clears the cache without refetching when the scope is reset (logout) (#8946)', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', currentPartnerId: 'p-1', allOrgs: false });
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [DEF] }) } as unknown as Response);
    renderHook(() => useDeviceFilterFields());
    await waitFor(() => expect(useCustomFieldDefinitionsStore.getState().status).toBe('loaded'));

    act(() => useOrgStore.setState({ currentOrgId: null, currentPartnerId: null, allOrgs: false }));
    expect(useCustomFieldDefinitionsStore.getState()).toMatchObject({ definitions: [], status: 'idle' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('the device facts in a rule (#15690)', () => {
  const USE = (group: boolean) => ({ list: true, group });
  const serve = (families: DeviceFactsAnswer['families'] | null) => {
    auth.user = { id: 'u1' };
    mockFetch.mockImplementation(async (url) => {
      if (url !== '/devices/query/fields') return { ok: true, status: 200, json: async () => ({ data: [] }) } as unknown as Response;
      if (!families) return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
      const answer: DeviceFactsAnswer = { families, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false } };
      return { ok: true, status: 200, json: async () => answer } as unknown as Response;
    });
  };
  const answered = () => waitFor(async () => {
    const read = mockFetch.mock.results.find((_result, i) => mockFetch.mock.calls[i]![0] === '/devices/query/fields');
    expect(read).toBeDefined();
    await act(async () => { await read!.value; await new Promise((r) => setTimeout(r, 0)); });
  });
  const RULE: FilterConditionGroup = {
    operator: 'AND',
    conditions: [
      { field: 'osType', operator: 'equals', value: 'windows' },
      { operator: 'OR', conditions: [{ field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }] },
    ],
  };
  const keys = (fields: ReturnType<typeof useDeviceFilterFields>) => fields.map((field) => field.key).filter((key) => key.startsWith('onedrive.'));

  it('offers a family only when the server says group', async () => {
    serve({ onedrive: USE(true) });
    const open = renderHook(() => useDeviceFilterFields());
    await waitFor(() => expect(keys(open.result.current)).toHaveLength(10));
    // The catalog first and unchanged, then the facts under their own heading.
    expect(open.result.current.slice(0, FILTER_FIELDS.length)).toEqual(FILTER_FIELDS);
    expect(open.result.current.find((field) => field.key === 'onedrive.driftCount'))
      .toMatchObject({ label: 'Library drift', type: 'number', category: 'facts.onedrive', categoryLabel: 'OneDrive' });
    open.unmount();

    for (const closed of [{ onedrive: USE(false) }, {}, null]) {
      forgetDeviceFacts();
      mockFetch.mockReset();
      serve(closed);
      const { result, unmount } = renderHook(() => useDeviceFilterFields());
      await answered();
      expect(result.current).toBe(FILTER_FIELDS);
      unmount();
    }
  });

  it('offers only the group operators', async () => {
    serve({ onedrive: USE(true) });
    const { result } = renderHook(() => useDeviceFilterFields());
    await waitFor(() => expect(keys(result.current)).not.toEqual([]));
    const operators = (key: string) => result.current.find((field) => field.key === key)!.operators;
    // On a list this one also takes before, after and "is empty".
    expect(operators('onedrive.lastReportedAt')).toEqual(['withinLast', 'notWithinLast']);
    expect(operators('onedrive.kfmFolders')).toContain('isNull');
    expect(operators('onedrive.signedIn')).toEqual(['equals', 'notEquals']);
  });

  it.each([['closes groups', { onedrive: USE(false) }], ['does not know the facts', null]])(
    "a stored rule keeps its field's name while the server %s, and a new group is not offered that field", async (_case, families) => {
      serve(families);
      const stored = renderHook(() => useDeviceFilterFields(null, { alsoName: RULE }));
      const fresh = renderHook(() => useDeviceFilterFields());
      await answered();
      // Only the fact this rule holds, not its family.
      expect(keys(stored.result.current)).toEqual(['onedrive.driftCount']);
      expect(describeFilterConditions(RULE, stored.result.current)[1]).toMatch(/^\(Library drift .* 0\)$/);
      expect(fresh.result.current).toBe(FILTER_FIELDS);
    });

  it('names a fact once when the family is open too, and keeps the list across renders with an equal rule', async () => {
    serve({ onedrive: USE(true) });
    const { result, rerender } = renderHook(() => useDeviceFilterFields(null, { alsoName: structuredClone(RULE) }));
    await waitFor(() => expect(keys(result.current)).toHaveLength(10));
    await answered();
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
