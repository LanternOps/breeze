import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

// The number beside a page in the organization switcher and the rows that page
// then lists. What each number counts: apps/api/src/services/orgSummary.ts.

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: applyOrgSwitchMock,
}));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-b', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-b', name: 'Acme Dental' }] };
  return { useOrgStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state, subscribe: () => () => {} }) };
});

import AlertsPage from '../alerts/AlertsPage';
import { listClassFromHash } from '../devices/list/DeviceListView';
import { tabQuery, type LiveTab } from '../tickets/ticketsPageHash';
import { useTicketQueueHash } from '../tickets/useTicketQueueHash';
import { fetchWithAuth } from '../../stores/auth';
import OrgSwitcherPane from './OrgSwitcherPane';
import { ORG_SWITCHER_DESTINATIONS, type OrgSwitcherDestination } from './orgSwitcherDestinations';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = { id: 'org-b', partnerId: 'p1', name: 'Acme Dental', status: 'active', createdAt: '2024-01-01' } as const;
const summaryWith = (critical: number) => ({
  orgId: 'org-b', devices: { total: 42, online: 39, offline: 3 }, alerts: { open: 7, critical, high: 2 },
  tickets: { open: 2, awaitingCustomer: 0 }, sites: { count: 3 },
});

/** The address that a click on this line opens. */
function opened(dest: OrgSwitcherDestination, over: Partial<React.ComponentProps<typeof OrgSwitcherPane>> = {}): string {
  const onDestination = vi.fn();
  const { unmount } = render(
    <OrgSwitcherPane org={ORG} summary={summaryWith(3)} summaryStatus="ready" destinations={[...ORG_SWITCHER_DESTINATIONS]} onDestination={onDestination} {...over} />,
  );
  fireEvent.click(screen.getByTestId(`org-switcher-dest-${dest}`));
  unmount();
  expect(onDestination).toHaveBeenCalledWith('org-b', expect.any(String));
  return onDestination.mock.calls[0]![1] as string;
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }) as unknown as Response);
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('a line with a number opens the rows that it counts', () => {
  it('"3 critical": the page asks for the open critical alerts of that organization, and switches nothing again', async () => {
    window.history.replaceState(null, '', opened('alerts'));
    render(<AlertsPage />);
    const listed = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/alerts?'));
    await waitFor(() => expect(listed().length).toBeGreaterThan(0));
    for (const url of listed()) {
      const asked = new URLSearchParams(url.split('?')[1]);
      expect(asked.get('status')).toBe('active,acknowledged');
      expect(asked.get('severity')).toBe('critical');
    }
    expect(applyOrgSwitchMock).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
  });

  // From /alerts itself a change of only the hash swaps no page: the list of the former organization would stay.
  it('"3 critical" is another address than any the Alerts page rests on, so that page is loaded anew', () => {
    const target = new URL(opened('alerts'), 'http://localhost');
    expect(target.pathname).toBe('/alerts');
    expect(target.search).toBe('?orgId=org-b');
  });

  it('"2 open": the Open queue without a filter', () => {
    window.history.replaceState(null, '', opened('tickets'));
    const { result } = renderHook(() => useTicketQueueHash({ access: { review: false, archived: false } }));
    expect(tabQuery(result.current.tab as LiveTab)).toBe('statusGroup=open');
    expect(result.current.queueHash).toMatchObject({ filter: null, search: '', showMerged: false });
  });

  it('"42": the devices with an agent, without a filter', () => {
    const target = opened('devices');
    expect(target).toBe('/devices');
    expect(listClassFromHash('')).toBe('agent');
  });
});

describe('a line without a number opens the page', () => {
  it.each([
    ['no critical alert', { summary: summaryWith(0) }],
    ['a summary that is not there yet', { summary: undefined, summaryStatus: 'loading' as const }],
    ['a summary that could not be read', { summary: undefined, summaryStatus: 'error' as const }],
    ['a summary without the alerts', { summary: { orgId: 'org-b', sites: { count: 3 } } }],
  ])('%s', (_name, over) => {
    expect(opened('alerts', over)).toBe('/alerts');
  });
});
