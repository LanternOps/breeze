import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { hydrateFromServer } from '@/__tests__/hydrateFromServer';

// The pages whose HTML holds their list already, loaded as a browser loads them.

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
vi.mock('@/components/monitoring/BuiltInAlertRules', () => ({ default: () => null }));
vi.mock('@/components/monitoring/conversion/ConversionPendingBanner', () => ({ default: () => null }));

import MonitorsListPage from '@/components/monitoring/MonitorsListPage';
import SitesPage from '@/components/settings/SitesPage';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

const ORG = '11111111-1111-4111-8111-111111111111';
const monitors = ['b', 'a', 'c'].map((name) => ({ id: name, name, kind: 'disk', severity: 'high', enabled: true, orgId: ORG, partnerId: null, attachmentCount: 0 }));
const sites = ['b', 'a', 'c'].map((name) => ({ id: name, name, orgId: ORG, deviceCount: 1 }));

let page: Awaited<ReturnType<typeof hydrateFromServer>> | undefined;
const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/list');
  useAuthStore.setState({ user: null, preferencesUnread: false });
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === 'PATCH' ? { data: JSON.parse(String(init.body)) } : url.startsWith('/monitor-definitions') ? { data: monitors } : url.includes('/sites') ? { data: sites, pagination: { page: 1, limit: 100, total: 3 } } : { data: [] })));
});
afterEach(() => {
  page?.unmount();
  page = undefined;
  window.matchMedia = originalMatchMedia;
  useAuthStore.setState({ user: null });
  useOrgStore.setState({ currentOrgId: null, organizations: [] });
});

const CASES: [string, ReactElement, string, string][] = [
  ['Monitors', <MonitorsListPage />, 'monitors', 'monitors-list'],
  ['Sites', <SitesPage />, 'settings.sites', 'sites-list'],
];

describe.each(CASES)('%s, on a full page load', (_name, ui, listId, testId) => {
  const key = `breeze.list.u1.${listId}`;

  it.each([390, 1440])('shows the saved settings at %i px, and one change keeps the rest', async (width) => {
    page = await hydrateFromServer(ui, width, () => {
      window.localStorage.setItem(key, JSON.stringify({ v: 1, columns: [], pageSize: 100, sort: { key: 'name', dir: 'desc' } }));
      useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: true } as never });
      useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizationsLoaded: true, organizations: [{ id: ORG, name: 'One' }] as never });
    });
    expect(page.mismatches).toEqual([]);
    const table = await screen.findByTestId(`${testId}-table`);
    await waitFor(() => expect(within(table).getAllByRole('row').slice(1).map((row) => /\b[abc]\b/.exec(row.textContent!.replace(/([abc])/, ' $1 '))?.[0])).toEqual(['c', 'b', 'a']));
    expect(window.location.hash).toContain('size=100');
    expect(window.location.hash).toContain('sort=name.desc');
    fireEvent.click(screen.getByTestId(`${testId}-columns-trigger`));
    const boxes = within(screen.getByTestId(`${testId}-columns`)).getAllByRole('checkbox');
    fireEvent.click(boxes.find((box) => !(box as HTMLInputElement).disabled)!);
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({ pageSize: 100, sort: { key: 'name', dir: 'desc' } });
  });
});
