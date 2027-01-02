import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import AutopayListPage from './AutopayListPage';

// With the real fetchWithAuth: it is what puts the organization in view into the request.
beforeEach(() => {
  window.history.replaceState(null, '', '/billing/autopay');
  useAuthStore.setState({ tokens: { accessToken: 'x', expiresInSeconds: 900 } as never, isAuthenticated: true });
});
afterEach(() => { vi.unstubAllGlobals(); useOrgStore.setState({ currentOrgId: null }); useAuthStore.setState({ tokens: null, isAuthenticated: false }); });

it.each([['org-a', '?orgId=org-a'], [null, '']])('with %s in view the list is asked for with "%s"', async (currentOrgId, query) => {
  useOrgStore.setState({ currentOrgId, error: null });
  const request = vi.fn(async (_url: string) => Response.json({ data: [] }));
  vi.stubGlobal('fetch', request);
  render(<AutopayListPage />);
  await screen.findByTestId('autopay-empty');
  const asked = request.mock.calls.map(([url]) => new URL(String(url), 'https://x.test')).filter((u) => u.pathname.endsWith('/billing/autopay'));
  expect(asked.map((u) => u.search)).toEqual([query]);
});
