import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import { useFilterPreview } from './useFilterPreview';
import { fetchWithAuth } from '../stores/auth';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }],
};

const lastBody = () => JSON.parse(String((mockFetch.mock.lastCall?.[1] as RequestInit | undefined)?.body));

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: { totalCount: 0, devices: [], evaluatedAt: '' } }),
  } as unknown as Response);
});

describe('useFilterPreview excludeDecommissioned (#9933)', () => {
  it('sends excludeDecommissioned when the caller asks for it', async () => {
    renderHook(() => useFilterPreview(FILTER, { debounceMs: 0, excludeDecommissioned: true }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(lastBody()).toMatchObject({ conditions: FILTER, excludeDecommissioned: true });
  });

  it('leaves it out by default, so other previews keep removed devices', async () => {
    renderHook(() => useFilterPreview(FILTER, { debounceMs: 0 }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(lastBody().excludeDecommissioned).toBeUndefined();
  });
});

describe('useFilterPreview asks for a finished rule and says why it was refused', () => {
  const rule = (...conditions: unknown[]) => ({ operator: 'AND', conditions }) as FilterConditionGroup;
  const HOST = { field: 'hostname', operator: 'contains', value: 'web' };

  it.each([
    ['a site condition without a site', rule({ field: 'siteId', operator: 'notIn', value: [] })],
    ['a finished condition beside one without a value', rule(HOST, { field: 'siteId', operator: 'notIn', value: [''] })],
    ['a nested group without conditions', rule(HOST, { operator: 'OR', conditions: [] })],
  ])('does not ask for %s', async (_name, filter) => {
    const { result } = renderHook(() => useFilterPreview(filter, { debounceMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.current.incomplete).toBe(true);
  });

  it('asks for a condition that needs no value', async () => {
    renderHook(() => useFilterPreview(rule({ field: 'groupId', operator: 'isNull', value: '' }), { debounceMs: 0 }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
  });

  it('shows the reason of the server', async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: 'Pick a site for this condition' }), { status: 400 }));
    const { result } = renderHook(() => useFilterPreview(FILTER, { debounceMs: 0 }));
    await waitFor(() => expect(result.current.error).toBe('Pick a site for this condition'));
  });

  it('drops the last result and the last error when the rule becomes unfinished', async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: 'No' }), { status: 400 }));
    const { result, rerender } = renderHook(({ f }) => useFilterPreview(f, { debounceMs: 0 }), { initialProps: { f: FILTER } });
    await waitFor(() => expect(result.current.error).toBe('No'));
    rerender({ f: rule({ field: 'siteId', operator: 'in', value: [] }) });
    await waitFor(() => expect(result.current.error).toBeNull());
  });
});

describe('useFilterPreview for the owner of a target', () => {
  const other: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'macos' }] };
  const answer = (totalCount: number) => new Response(JSON.stringify({ data: { totalCount, devices: [], evaluatedAt: '' } }));

  it('asks for all organizations without the one of the header', async () => {
    renderHook(() => useFilterPreview(FILTER, { debounceMs: 0, allOrgs: true, orgId: 'org-1', owner: 'partner', forRun: true }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockFetch.mock.lastCall).toEqual(['/filters/preview', expect.objectContaining({ skipOrgIdInjection: true })]);
    expect(lastBody()).toMatchObject({ owner: 'partner', forRun: true });
  });

  it('says that its answer is of another question, until the new one is answered', async () => {
    mockFetch.mockImplementation(async () => answer(3));
    const { result, rerender } = renderHook(({ f, orgId }) => useFilterPreview(f, { debounceMs: 5, orgId }), { initialProps: { f: FILTER, orgId: 'a' } });
    expect(result.current.pending).toBe(true);
    await waitFor(() => expect(result.current.pending).toBe(false));
    for (const next of [{ f: other, orgId: 'a' }, { f: other, orgId: 'b' }]) {
      rerender(next);
      expect(result.current.pending).toBe(true);
      await waitFor(() => expect(result.current.pending).toBe(false));
    }
    rerender({ f: { operator: 'AND', conditions: [] }, orgId: 'b' });
    expect(result.current.pending).toBe(false);
    // The same rule again after an unfinished one: its answer was let go, so it is awaited.
    rerender({ f: other, orgId: 'b' });
    expect(result.current.preview).toBeNull();
    expect(result.current.pending).toBe(true);
  });

  it('keeps no number of before when reading it again got no answer', async () => {
    mockFetch.mockImplementation(async () => answer(3));
    const { result } = renderHook(() => useFilterPreview(FILTER, { debounceMs: 0 }));
    await waitFor(() => expect(result.current.preview?.totalCount).toBe(3));
    mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));
    result.current.refresh();
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.preview).toBeNull();
  });
});
