// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * #13240 W04 Task 21: the main window learns the per-person credential's
 * state (never its value) from `principal_state` and `principal-updated`.
 */

const handlers = new Map<string, (ev: { payload: unknown }) => void>();
const unlisten = vi.fn();
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: (ev: { payload: unknown }) => void) => {
    handlers.set(event, handler);
    return unlisten;
  }),
}));
vi.mock('../lib/helperFetch', () => ({ getTauriInvoke: vi.fn() }));

import { getTauriInvoke } from '../lib/helperFetch';
import { resetPrincipalForTests, toPrincipalView, usePrincipal } from './usePrincipal';

const invoke = vi.fn();

beforeEach(() => {
  resetPrincipalForTests();
  handlers.clear();
  unlisten.mockReset();
  invoke.mockReset();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe('toPrincipalView', () => {
  it('maps the Rust shape and fails closed on anything unexpected', () => {
    expect(toPrincipalView({ status: 'ready', display_name: 'Dana' })).toEqual({ status: 'ready', displayName: 'Dana' });
    expect(toPrincipalView({ status: 'not_supported', display_name: null })).toEqual({ status: 'not_supported', displayName: null });
    expect(toPrincipalView({ status: 'unavailable' })).toEqual({ status: 'unavailable', displayName: null });
    expect(toPrincipalView({ status: 'bogus' }).status).toBe('unavailable');
    expect(toPrincipalView(null).status).toBe('unavailable');
  });
});

describe('usePrincipal', () => {
  it('reads principal_state, then follows principal-updated', async () => {
    invoke.mockResolvedValue({ status: 'unavailable', display_name: null });
    const { result, unmount } = renderHook(() => usePrincipal());
    await waitFor(() => expect(result.current.status).toBe('unavailable'));
    expect(invoke).toHaveBeenCalledWith('principal_state');

    act(() => handlers.get('principal-updated')!({ payload: { status: 'ready', display_name: 'Dana' } }));
    expect(result.current).toEqual({ status: 'ready', displayName: 'Dana' });

    unmount();
    expect(unlisten).toHaveBeenCalled();
  });

  it('an update that arrives before the first read wins over it', async () => {
    let resolve: (v: unknown) => void = () => {};
    invoke.mockReturnValue(new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => usePrincipal());
    await waitFor(() => expect(handlers.has('principal-updated')).toBe(true));
    act(() => handlers.get('principal-updated')!({ payload: { status: 'ready', display_name: null } }));
    await act(async () => resolve({ status: 'unavailable', display_name: null }));
    expect(result.current.status).toBe('ready');
  });

  it('outside Tauri, or when the command is missing, keeps today’s behaviour', async () => {
    vi.mocked(getTauriInvoke).mockResolvedValue(null);
    const { result } = renderHook(() => usePrincipal());
    await act(async () => {});
    expect(result.current.status).toBe('not_supported');

    vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
    invoke.mockRejectedValue(new Error('unknown command'));
    const second = renderHook(() => usePrincipal());
    await act(async () => {});
    expect(second.result.current.status).toBe('not_supported');
  });
});
