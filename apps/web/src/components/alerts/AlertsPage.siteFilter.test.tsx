import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSyncExternalStore } from 'react';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';

// #14520: `/alerts#status=active,acknowledged&site=<id>` lists the open alerts
// one site owns. The page reads nothing until the site resolves under its own
// organization; an unreadable site shows the chip's state and no rows, and the
// site key is never dropped in favour of the unfiltered list.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: { user: { canManagePartnerWide: boolean } }) => unknown) =>
    select({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));
vi.mock('../filters/DeviceFilterBar', () => ({ DeviceFilterBar: () => null }));

const ORGS = [
  { id: 'org-1', name: 'Org One' },
  { id: 'org-2', name: 'Org Two' },
];
const orgStoreState = {
  currentOrgId: 'org-1' as string | null,
  allOrgs: false,
  error: null as string | null,
  organizationsLoaded: true,
  organizations: ORGS,
};
let orgStoreVersion = 0;
const orgStoreListeners = new Set<() => void>();
function setOrgStore(partial: Partial<typeof orgStoreState>) {
  Object.assign(orgStoreState, partial);
  orgStoreVersion += 1;
  orgStoreListeners.forEach((listener) => listener());
}
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => {
    useSyncExternalStore(
      (listener) => {
        orgStoreListeners.add(listener);
        return () => orgStoreListeners.delete(listener);
      },
      () => orgStoreVersion,
    );
    return selector ? selector(orgStoreState) : orgStoreState;
  },
}));

// The real ritual navigates; here it only moves the selection, as its first step does.
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(async (orgId: string | null) => {
    setOrgStore({ currentOrgId: orgId, allOrgs: orgId === null });
  }),
}));

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const siteBody = { id: SITE, name: 'North Office', orgId: 'org-1' };

const fetchMock = vi.mocked(fetchWithAuth);
const applyOrgSwitchMock = vi.mocked(applyOrgSwitch);
const navigateToMock = vi.mocked(navigateTo);
const respond = (payload: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const calledUrls = () => fetchMock.mock.calls.map(([url]) => String(url));
const listRequests = () => calledUrls().filter((u) => u.startsWith('/alerts?'));
const summaryRequests = () => calledUrls().filter((u) => u.startsWith('/alerts/summary'));
const query = (url: string) => new URLSearchParams(url.split('?')[1] ?? '');

const siteRow = {
  id: 'alert-site',
  title: 'Disk full on site device',
  message: 'm',
  severity: 'high',
  status: 'active',
  deviceId: 'd1',
  deviceName: 'SRV-01',
  triggeredAt: new Date().toISOString(),
};
const otherRow = { ...siteRow, id: 'alert-other', title: 'Alert at another site' };

type Route = (url: string) => Response | Promise<Response> | undefined;
function routeFetch(site: Response | (() => Promise<Response>), extra?: Route) {
  fetchMock.mockImplementation((input) => {
    const url = String(input);
    const custom = extra?.(url);
    if (custom) return Promise.resolve(custom);
    if (url.startsWith('/orgs/sites/')) return typeof site === 'function' ? site() : Promise.resolve(site);
    if (url.startsWith('/alerts/summary')) {
      return Promise.resolve(respond({ total: 1, openBySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 } }));
    }
    if (url.startsWith('/alerts?')) {
      const rows = query(url).get('siteId') === SITE ? [siteRow] : [siteRow, otherRow];
      return Promise.resolve(respond({ data: rows, pagination: { page: 1, limit: 25, total: rows.length } }));
    }
    return Promise.resolve(respond({ data: [] }));
  });
}

function setUrl(url: string) {
  window.history.replaceState(null, '', url);
}

beforeEach(() => {
  vi.clearAllMocks();
  setOrgStore({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null, organizations: ORGS });
});
afterEach(() => setUrl('/'));

describe('AlertsPage — every hash status (#14520)', () => {
  it('sends every hash status, not the first', async () => {
    setUrl('/alerts#status=active,acknowledged');
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await waitFor(() => expect(listRequests().length).toBeGreaterThan(0));
    expect(query(listRequests().at(-1)!).get('status')).toBe('active,acknowledged');
  });

  it('shows both statuses in the status filter rather than "All Status"', async () => {
    setUrl('/alerts#status=active,acknowledged');
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Alert at another site');
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    const select = screen.getByLabelText('Status') as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe('Active, Acknowledged');
  });
});

describe('AlertsPage — a site in the hash (#14520)', () => {
  it('sends siteId once the site resolves and not before', async () => {
    let answerSite!: (res: Response) => void;
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(() => new Promise<Response>((resolve) => { answerSite = resolve; }));
    render(<AlertsPage />);

    expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending');
    await act(async () => {});
    // Only the site lookup: no list, no summary while it is pending.
    expect(listRequests()).toEqual([]);
    expect(summaryRequests()).toEqual([]);

    await act(async () => answerSite(respond(siteBody)));
    await screen.findByText('Disk full on site device');
    expect(screen.queryByText('Alert at another site')).not.toBeInTheDocument();
    expect(listRequests().length).toBeGreaterThan(0);
    for (const url of listRequests()) {
      expect(query(url).get('siteId')).toBe(SITE);
      expect(query(url).get('status')).toBe('active,acknowledged');
    }
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office');
  });

  it('the summary request carries siteId', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    await waitFor(() => expect(summaryRequests().length).toBeGreaterThan(0));
    for (const url of summaryRequests()) expect(query(url).get('siteId')).toBe(SITE);
  });

  it('with All organizations, switches to the site organization first and reads nothing before', async () => {
    setOrgStore({ currentOrgId: null, allOrgs: true });
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    let callsAtSwitch: string[] = [];
    applyOrgSwitchMock.mockImplementationOnce(async (orgId) => {
      callsAtSwitch = calledUrls().filter((u) => !u.startsWith('/config/'));
      setOrgStore({ currentOrgId: orgId, allOrgs: false });
    });
    routeFetch(respond(siteBody));
    render(<AlertsPage />);

    await screen.findByText('Disk full on site device');
    expect(applyOrgSwitchMock).toHaveBeenCalledWith(
      'org-1',
      'Switched to Org One',
      `/alerts#status=active,acknowledged&site=${SITE}`,
    );
    expect(callsAtSwitch).toEqual([`/orgs/sites/${SITE}`]);
    for (const url of listRequests()) expect(query(url).get('siteId')).toBe(SITE);
  });

  describe('an unreadable site shows the chip state and no rows', () => {
    it.each([
      [403, 'forbidden', 'You do not have access to this site'],
      [404, 'notFound', 'This site was not found'],
      [500, 'error', 'Could not load this site'],
    ] as const)('site lookup HTTP %i → %s', async (status, state, text) => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
      routeFetch(respond({ error: 'x' }, status));
      render(<AlertsPage />);

      const chip = await screen.findByTestId('site-scope-chip');
      await waitFor(() => expect(chip).toHaveAttribute('data-status', state));
      expect(chip).toHaveTextContent(text);
      await act(async () => {});
      expect(listRequests()).toEqual([]);
      expect(summaryRequests()).toEqual([]);
      expect(screen.queryByText('Alert at another site')).not.toBeInTheDocument();
      expect(screen.queryByText('All clear')).not.toBeInTheDocument();
      // The site key stays: the page never turns into the unfiltered list.
      expect(window.location.hash).toBe(`#status=active,acknowledged&site=${SITE}`);
      errSpy.mockRestore();
    });

    it('a non-uuid site key → not found, with no request for rows', async () => {
      setUrl('/alerts#status=active,acknowledged&site=not-a-uuid');
      routeFetch(respond(siteBody));
      render(<AlertsPage />);
      expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound');
      await act(async () => {});
      expect(listRequests()).toEqual([]);
      expect(summaryRequests()).toEqual([]);
      expect(calledUrls().some((u) => u.startsWith('/orgs/sites/'))).toBe(false);
    });

    it.each([
      [403, 'forbidden'],
      [404, 'notFound'],
    ] as const)('a site-filtered list answering %i shows the state, no rows, and never retries without the site', async (status, state) => {
      setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
      // Only the list refuses: the state must come from the list's own answer.
      routeFetch(respond(siteBody), (url) => (url.startsWith('/alerts?') ? respond({ error: 'x' }, status) : undefined));
      render(<AlertsPage />);

      await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', state));
      await act(async () => {});
      expect(listRequests().length).toBeGreaterThan(0);
      for (const url of [...listRequests(), ...summaryRequests()]) expect(query(url).get('siteId')).toBe(SITE);
      expect(screen.queryByText('Disk full on site device')).not.toBeInTheDocument();
      expect(screen.queryByText('Alert at another site')).not.toBeInTheDocument();
      expect(window.location.hash).toBe(`#status=active,acknowledged&site=${SITE}`);
    });
  });

  it('a site-filtered summary answering 403 shows the state and no rows', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody), (url) => (url.startsWith('/alerts/summary') ? respond({ error: 'x' }, 403) : undefined));
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'forbidden'));
    await act(async () => {});
    expect(screen.queryByText('Disk full on site device')).not.toBeInTheDocument();
    for (const url of [...listRequests(), ...summaryRequests()]) expect(query(url).get('siteId')).toBe(SITE);
  });

  it('a manual switch after arrival shows the mismatch, drops the rows and reads nothing more', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    await act(async () => {});
    const before = listRequests().length + summaryRequests().length;

    act(() => setOrgStore({ currentOrgId: 'org-2' }));
    await act(async () => {});

    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch');
    expect(screen.queryByText('Disk full on site device')).not.toBeInTheDocument();
    expect(listRequests().length + summaryRequests().length).toBe(before);
  });

  it('removing the chip pushes the hash without the site', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(navigateToMock).toHaveBeenCalledWith('/alerts#status=active,acknowledged');
  });

  it('a site key wins over ?orgId=: no switch to the param organization, and the param is dropped', async () => {
    setUrl(`/alerts?orgId=org-2#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    expect(applyOrgSwitchMock).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe(`#status=active,acknowledged&site=${SITE}`);
    for (const url of listRequests()) expect(query(url).get('siteId')).toBe(SITE);
  });

  it('with no site in the hash, no siteId is sent', async () => {
    setUrl('/alerts#status=active');
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Alert at another site');
    expect(listRequests().every((u) => !query(u).has('siteId'))).toBe(true);
    expect(summaryRequests()).toEqual(['/alerts/summary']);
    expect(screen.queryByTestId('site-scope-chip')).not.toBeInTheDocument();
  });
});
