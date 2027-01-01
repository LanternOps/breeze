import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { useSiteLimited } from './useSiteLimited';

const signIn = (permissions: unknown[]) => act(() => useAuthStore.setState({
  user: { id: 'u1', permissions } as never,
  tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization', orgId: 'org-1' }))}.x` } as never,
}));
const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 10); }));

beforeEach(() => {
  runLogoutHooks();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ siteRestricted: true })));
});

it('a person limited to some sites is known before any removal progress was read', async () => {
  signIn([{ resource: 'devices', action: 'write' }]);
  const { result } = renderHook(() => useSiteLimited('org-1', null));
  expect(result.current).toBe(false);
  await waitFor(() => expect(result.current).toBe(true));
});

it('without the right to change, the limit is not the reason', async () => {
  signIn([]);
  const { result } = renderHook(() => useSiteLimited('org-1', null));
  await settle();
  expect(result.current).toBe(false);
});
