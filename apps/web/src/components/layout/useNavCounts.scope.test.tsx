/**
 * With the real stores and the real `fetchWithAuth`: which organization a
 * request names is decided between them, out of sight of a mocked fetch.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useNavCounts } from './useNavCounts';

const ORG = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(
    JSON.stringify(String(url).includes(`orgId=${ORG}`) ? { alerts: 3, tickets: 1 } : { alerts: 80, tickets: 40 }),
  )));
  useAuthStore.setState({ tokens: { accessToken: 'x', expiresInSeconds: 900 } as never, isAuthenticated: true });
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useAuthStore.setState({ tokens: null, isAuthenticated: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: false });
  window.history.replaceState({}, '', '/');
});

it('keeps to the chosen organization on a page that lists for all of them', async () => {
  window.history.replaceState({}, '', '/scripts');
  const view = renderHook(() => useNavCounts(true, '/scripts'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(view.result.current.counts).toEqual({ alerts: 3, tickets: 1 });

  act(() => { useOrgStore.setState({ currentOrgId: null, allOrgs: true }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(view.result.current.counts).toEqual({ alerts: 80, tickets: 40 });
});
