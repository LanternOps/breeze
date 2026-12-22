import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
const nav = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: nav }));

import { FLOW_BULK_MAX } from '@breeze/shared';
import { useFlowListActions } from './flowListActions';
import type { ObjectAction } from '../shared/list/types';

type Row = Parameters<ObjectAction<never, never>['appliesTo']>[0];

const flows: Record<string, { id: string; name: string; status: string; definitionVersion: number }> = {
  a: { id: 'a', name: 'A', status: 'draft', definitionVersion: 3 },
  b: { id: 'b', name: 'B', status: 'enabled', definitionVersion: 7 },
  c: { id: 'c', name: 'C', status: 'disabled', definitionVersion: 2 },
};

function setup() {
  const refresh = vi.fn();
  const { result } = renderHook(() =>
    useFlowListActions({ rowFor: (id) => flows[id] as never, refresh }),
  );
  const get = (id: string) => result.current.actions.find((a) => a.id === id)! as ObjectAction<Row, unknown>;
  return { get, refresh };
}

function bulkAnswer(over: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({ batchId: 'x', total: 2, succeeded: 2, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [], ...over }),
    { status: 200 },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useFlowListActions', () => {
  it('Enable and Disable send each flow\'s listed version to /flows/bulk', async () => {
    fetchWithAuth.mockResolvedValue(bulkAnswer());
    const { get, refresh } = setup();
    await act(async () => {
      await get('enable').run({ mode: 'ids', ids: ['a', 'c'], facts: [] });
    });
    const [url, init] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/flows/bulk');
    expect(JSON.parse(init.body)).toEqual({
      action: 'enable',
      items: [{ id: 'a', expectedVersion: 3 }, { id: 'c', expectedVersion: 2 }],
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('Delete draft sends nothing until the confirmation is accepted', async () => {
    const { get } = setup();
    await act(async () => {
      await get('delete_draft').run({ mode: 'ids', ids: ['a'], facts: [] });
    });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('Delete draft applies only to drafts, confirms as destructive and takes ticked rows only', () => {
    const { get } = setup();
    const del = get('delete_draft');
    expect(del.appliesTo(flows.a as never)).toBe(true);
    expect(del.appliesTo(flows.b as never)).toMatchObject({ reason: expect.any(String) });
    expect(del.confirm).toBe('destructive');
    expect(del.matching).toBe(false);
    expect(del.maxTargets).toBe(FLOW_BULK_MAX);
    expect(del.permission).toBe('automations:delete');
  });

  it('Enable skips an enabled flow and Disable skips a draft, each with a reason', () => {
    const { get } = setup();
    expect(get('enable').appliesTo(flows.b as never)).toMatchObject({ reason: expect.any(String) });
    expect(get('enable').appliesTo(flows.c as never)).toBe(true);
    expect(get('disable').appliesTo(flows.b as never)).toBe(true);
    expect(get('disable').appliesTo(flows.a as never)).toMatchObject({ reason: expect.any(String) });
  });

  it('a VERSION_CONFLICT item is named in the toast', async () => {
    fetchWithAuth.mockResolvedValue(
      bulkAnswer({ total: 2, succeeded: 1, skipped: 1, skippedReasons: { VERSION_CONFLICT: 1 } }),
    );
    const { get } = setup();
    await act(async () => {
      await get('enable').run({ mode: 'ids', ids: ['a', 'c'], facts: [] });
    });
    const arg = toast.mock.calls[0]![0];
    expect(arg.type).toBe('warning');
    expect(arg.detail).toMatch(/changed since the list loaded/i);
  });

  it.each([
    ['DELEGATION_SCOPE_RESTRICTED', /limited to some sites/i],
    ['SLUG_UNAVAILABLE', /name is already used/i],
    ['CONVERSION_NOT_SWITCHED', /not switched/i],
  ])('a %s item is named in the toast', async (code, words) => {
    fetchWithAuth.mockResolvedValue(
      bulkAnswer({ total: 2, succeeded: 1, skipped: 1, skippedReasons: { [code]: 1 } }),
    );
    const { get } = setup();
    await act(async () => {
      await get('enable').run({ mode: 'ids', ids: ['a', 'c'], facts: [] });
    });
    const arg = toast.mock.calls[0]![0];
    expect(arg.type).toBe('warning');
    expect(arg.detail).toMatch(words);
  });

  it('an unchanged flow is reported as already in that state, not as a success', async () => {
    fetchWithAuth.mockResolvedValue(
      bulkAnswer({ total: 1, succeeded: 0, unchanged: 1, skippedReasons: { ALREADY_ENABLED: 1 } }),
    );
    const { get } = setup();
    await act(async () => {
      await get('enable').run({ mode: 'ids', ids: ['a'], facts: [] });
    });
    expect(toast.mock.calls.some(([a]) => a.type === 'success')).toBe(false);
  });

  it('the request-level 403 for a non-interactive session toasts a clear error, never a success', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ error: 'interactive_session_required' }), { status: 403 }),
    );
    const { get, refresh } = setup();
    await act(async () => {
      await get('enable').run({ mode: 'ids', ids: ['a'], facts: [] });
    });
    const types = toast.mock.calls.map(([a]) => a.type);
    expect(types).toEqual(['error']);
    expect(toast.mock.calls[0]![0].message).toMatch(/signed-in browser session/i);
    expect(refresh).toHaveBeenCalled();
  });

  it('Open is a row action that goes to the flow page; Enable and Disable are row and bulk', () => {
    const { get } = setup();
    expect(get('open').surfaces).toEqual(['row']);
    get('open').run({ mode: 'ids', ids: ['a'], facts: [] });
    expect(nav).toHaveBeenCalledWith('/flows/a');
    expect(get('enable').surfaces).toEqual(['row', 'bulk']);
    expect(get('disable').surfaces).toEqual(['row', 'bulk']);
    expect(get('delete_draft').surfaces).toEqual(['bulk']);
  });
});
