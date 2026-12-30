import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSyncExternalStore } from 'react';

import AlertsPage from './AlertsPage';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseAlertsHash } from './alertsHash';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch, orgSwitchKeptHash } from '@/lib/orgSwitch';

// #14520: `/alerts#status=active,acknowledged&site=<id>` lists the open alerts
// one site owns. The page reads nothing until the site resolves under its own
// organization; an unreadable site shows the chip's state and no rows, and the
// site key is never dropped in favour of the unfiltered list.

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));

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
const SITE_B = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const siteBodyB = { id: SITE_B, name: 'South Office', orgId: 'org-1' };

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

const OPEN_AT_SITE = {
  filter: { operator: 'AND', conditions: [{ field: 'status', operator: 'in', value: ['active', 'acknowledged'] }] },
  search: '',
  unreadable: false,
  site: SITE,
};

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

/** A hash change the way Back or a link makes one: the URL moves, then `hashchange` fires. */
async function moveHash(hash: string) {
  await act(async () => {
    window.history.pushState(null, '', `/alerts${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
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

  it('shows both statuses on the chip', async () => {
    setUrl('/alerts#status=active,acknowledged');
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Alert at another site');
    expect(screen.getByTestId('alert-filter-chip-status')).toHaveTextContent('Active, Acknowledged');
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
      expect.stringMatching(/^\/alerts#/),
    );
    expect(parseAlertsHash(String(applyOrgSwitchMock.mock.calls[0]![2]).slice('/alerts'.length))).toEqual(OPEN_AT_SITE);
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
      expect(parseAlertsHash(window.location.hash)).toEqual(OPEN_AT_SITE);
      expect(window.location.hash).toContain(`site=${SITE}`);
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
      expect(parseAlertsHash(window.location.hash)).toEqual(OPEN_AT_SITE);
      expect(window.location.hash).toContain(`site=${SITE}`);
    });
  });

  describe('a refused list and the filter bar (#14888)', () => {
    const at = (...conditions: FilterCondition[]) => `#filters=${encodeListFilter({ operator: 'AND', conditions })}&site=${SITE}`;
    const HOST: FilterCondition = { field: 'device.hostname', operator: 'contains', value: 'web' };
    const HIGH: FilterCondition = { field: 'severity', operator: 'equals', value: 'high' };
    const refuse = (when: (params: URLSearchParams) => boolean) =>
      routeFetch(respond(siteBody), (url) => (url.startsWith('/alerts?') && when(query(url)) ? respond({ error: 'x' }, 403) : undefined));
    beforeEach(() => useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never }));
    afterEach(() => useAuthStore.setState({ user: null }));

    it.each([
      ['a device rule', HOST, 'alert-device-filter-error'],
      ['a device', { field: 'deviceId', operator: 'equals', value: SITE_B } as FilterCondition, 'alert-list-fetch-error'],
    ])('a refusal of a request that names %s is not about the site', async (_name, condition, shown) => {
      setUrl(`/alerts${at(condition)}`);
      refuse(() => true);
      render(<AlertsPage />);
      expect(await screen.findByTestId(shown)).toBeInTheDocument();
      expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'resolved');
      expect(screen.getByTestId('alert-filter')).toBeInTheDocument();
    });

    it('the bar stays when the site is refused, and a changed filter is read again', async () => {
      setUrl(`/alerts${at(HIGH)}`);
      refuse((params) => params.has('severity'));
      render(<AlertsPage />);
      await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'forbidden'));
      expect(screen.queryByText('Disk full on site device')).toBeNull();
      fireEvent.click(screen.getByTestId('alert-filter-chip-severity-remove'));
      expect(await screen.findByText('Disk full on site device')).toBeInTheDocument();
      expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'resolved');
    });

    it('what is typed stays while the site is read', async () => {
      let answer!: (r: Response) => void;
      setUrl(`/alerts${at(HIGH)}`);
      routeFetch(() => new Promise((resolve) => { answer = resolve; }));
      render(<AlertsPage />);
      const box = await screen.findByTestId('alert-filter-search');
      fireEvent.change(box, { target: { value: 'dis' } });
      expect(listRequests()).toEqual([]);
      await act(async () => answer(respond(siteBody)));
      expect(await screen.findByText('Disk full on site device')).toBeInTheDocument();
      expect(screen.getByTestId('alert-filter-search')).toBe(box);
      expect(box).toHaveValue('dis');
    });
  });

  describe('with a filter on the organization too', () => {
    const ORG = '11111111-1111-4111-8111-111111111111';
    beforeEach(() => {
      setOrgStore({ currentOrgId: ORG, organizations: [{ id: ORG, name: 'Org One' }] });
      setUrl(`/alerts#filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'orgId', operator: 'equals', value: ORG }] })}&site=${SITE}`);
    });
    const refuse = (path: string, error: string, status = 403) =>
      routeFetch(respond({ ...siteBody, orgId: ORG }), (url) => (url.startsWith(path) ? respond({ error }, status) : undefined));

    it.each([
      ['the list', '/alerts?', 'Access to this site denied', 403, 'forbidden'],
      ['the list', '/alerts?', 'Site not found', 404, 'notFound'],
      ['the counts', '/alerts/summary', 'Access to this site denied', 403, 'forbidden'],
    ])('a site that %s refuses (%s: %s, %i) is said at the site', async (_name, path, error, status, state) => {
      refuse(path, error, status);
      render(<AlertsPage />);
      await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', state));
    });

    it.each(['/alerts?', '/alerts/summary'])('a refused organization (%s) is not said to be the site', async (path) => {
      refuse(path, 'Access to this organization denied');
      render(<AlertsPage />);
      if (path === '/alerts?') expect(await screen.findByTestId('alert-list-fetch-error')).toBeInTheDocument();
      else await screen.findByText('Disk full on site device');
      await waitFor(() => expect(calledUrls().some((url) => url.startsWith(path))).toBe(true));
      await act(async () => {});
      expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'resolved');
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

  it('site A to site B: a late answer for A is dropped and only B is read', async () => {
    let answerA!: (res: Response) => void;
    let firstA = true;
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url === `/orgs/sites/${SITE}`) return Promise.resolve(respond(siteBody));
      if (url === `/orgs/sites/${SITE_B}`) return Promise.resolve(respond(siteBodyB));
      if (url.startsWith('/alerts/summary')) return Promise.resolve(respond({ total: 0, openBySeverity: {} }));
      if (url.startsWith('/alerts?')) {
        const id = query(url).get('siteId');
        if (id === SITE && firstA) {
          firstA = false;
          return new Promise<Response>((resolve) => { answerA = resolve; });
        }
        const rows = id === SITE_B ? [{ ...siteRow, id: 'alert-b', title: 'Printer offline at site B' }] : [];
        return Promise.resolve(respond({ data: rows, pagination: { page: 1, limit: 25, total: rows.length } }));
      }
      return Promise.resolve(respond({ data: [] }));
    });
    render(<AlertsPage />);
    await waitFor(() => expect(listRequests().some((u) => query(u).get('siteId') === SITE)).toBe(true));
    const before = listRequests().length;

    await moveHash(`#status=active,acknowledged&site=${SITE_B}`);
    await screen.findByText('Printer offline at site B');
    // A's answer arrives after B is showing: it must not replace B's rows.
    await act(async () => answerA(respond({ data: [siteRow], pagination: { page: 1, limit: 25, total: 1 } })));
    expect(screen.queryByText('Disk full on site device')).not.toBeInTheDocument();
    expect(screen.getByText('Printer offline at site B')).toBeInTheDocument();
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: South Office');
    for (const url of listRequests().slice(before)) expect(query(url).get('siteId')).toBe(SITE_B);
  });

  it('a late refusal for site A while site B resolves is dropped, not shown as B', async () => {
    let answerA!: (res: Response) => void;
    let answerB!: (res: Response) => void;
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url === `/orgs/sites/${SITE}`) return Promise.resolve(respond(siteBody));
      if (url === `/orgs/sites/${SITE_B}`) return new Promise<Response>((resolve) => { answerB = resolve; });
      if (url.startsWith('/alerts/summary')) return Promise.resolve(respond({ total: 0, openBySeverity: {} }));
      if (url.startsWith('/alerts?')) return new Promise<Response>((resolve) => { answerA = resolve; });
      return Promise.resolve(respond({ data: [] }));
    });
    render(<AlertsPage />);
    await waitFor(() => expect(listRequests().some((u) => query(u).get('siteId') === SITE)).toBe(true));

    await moveHash(`#status=active,acknowledged&site=${SITE_B}`);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending'));
    await act(async () => answerA(respond({ error: 'x' }, 403)));
    // A's refusal belongs to A: B is still resolving.
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending');
    await act(async () => answerB(respond(siteBodyB)));
    // B resolved: its own list is loading, and A's refusal is nowhere.
    expect(screen.queryByText('You do not have access to this site')).not.toBeInTheDocument();
    expect(listRequests().filter((u) => query(u).get('siteId') === SITE_B).length).toBeGreaterThan(0);
  });

  it('an alert drawer opened under site A is closed when the hash moves to site B', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody), (url) => (url === `/orgs/sites/${SITE_B}` ? respond(siteBodyB) : undefined));
    render(<AlertsPage />);
    fireEvent.click(await screen.findByTestId('alert-row-alert-site'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    await moveHash(`#status=active,acknowledged&site=${SITE_B}`);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: South Office'));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('removing a refused site reads the unfiltered list, keeping the other filters', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody), (url) =>
      url.startsWith('/alerts?') && query(url).get('siteId') ? respond({ error: 'x' }, 403) : undefined,
    );
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'forbidden'));
    const before = listRequests().length;

    await moveHash('#status=active,acknowledged');
    await screen.findByText('Alert at another site');
    expect(screen.queryByTestId('site-scope-chip')).not.toBeInTheDocument();
    const after = listRequests().slice(before);
    expect(after.length).toBeGreaterThan(0);
    for (const url of after) {
      expect(query(url).has('siteId')).toBe(false);
      expect(query(url).get('status')).toBe('active,acknowledged');
    }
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
    const [to] = navigateToMock.mock.calls[0]!;
    expect(parseAlertsHash(String(to).slice('/alerts'.length))).toEqual({ ...OPEN_AT_SITE, site: null });
  });

  it('a site key wins over ?orgId=: no switch to the param organization, and the param is dropped', async () => {
    setUrl(`/alerts?orgId=org-2#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    expect(applyOrgSwitchMock).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
    expect(parseAlertsHash(window.location.hash)).toEqual(OPEN_AT_SITE);
      expect(window.location.hash).toContain(`site=${SITE}`);
    for (const url of listRequests()) expect(query(url).get('siteId')).toBe(SITE);
  });

  it.each(['#status=active,acknowledged', '#status=active,acknowledged&severity=critical'])('keeps site beside the translated filter: %s', async (hash) => {
    setUrl(`/alerts${hash}&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    expect(parseAlertsHash(window.location.hash)).toEqual(parseAlertsHash(`${hash}&site=${SITE}`));
    expect(window.location.hash).toContain('filters=');
    expect(listRequests()).toHaveLength(1);
    expect(query(listRequests()[0]!).get('siteId')).toBe(SITE);
  });

  it('Clear keeps the site chip', async () => {
    setUrl(`/alerts#status=active,acknowledged&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByText('Disk full on site device');
    fireEvent.click(screen.getByTestId('alert-filter-clear'));
    await waitFor(() => expect(query(listRequests().at(-1)!).has('status')).toBe(false));
    expect(window.location.hash).toBe(`#site=${SITE}`);
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office');
    for (const url of listRequests()) expect(query(url).get('siteId')).toBe(SITE);
  });

  it('nothing is read until the site resolves, also when the filter cannot be read', async () => {
    setUrl(`/alerts#status=bogus&site=${SITE}`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    expect(await screen.findByTestId('alerts-filter-unreadable')).toBeInTheDocument();
    expect(listRequests()).toEqual([]);
    expect(summaryRequests()).toEqual([]);
    fireEvent.click(screen.getByTestId('alerts-filter-unreadable-clear'));
    await screen.findByText('Disk full on site device');
    for (const url of listRequests()) expect(query(url).get('siteId')).toBe(SITE);
  });

  describe('an organization switch from the header', () => {
    const GROUP = { field: 'device.groupId', operator: 'equals', value: SITE_B };
    const kept = async (hash: string) => {
      setUrl(`/alerts${hash}`);
      routeFetch(respond(siteBody));
      const view = render(<AlertsPage />);
      await act(async () => {});
      const next = orgSwitchKeptHash();
      view.unmount();
      return next === null ? null : parseAlertsHash(next);
    };

    it('it keeps the alert conditions and drops deviceId, device and group conditions', async () => {
      const filter = { operator: 'AND', conditions: [
        { field: 'severity', operator: 'equals', value: 'high' }, { field: 'deviceId', operator: 'equals', value: SITE_B }, GROUP,
      ] } as FilterConditionGroup;
      const high = parseAlertsHash('#severity=high');
      // With and without a site in the hash.
      expect(await kept(`#filters=${encodeListFilter(filter)}`)).toEqual(high);
      expect(await kept(`#filters=${encodeListFilter(filter)}&site=${SITE}`)).toEqual({ ...high, site: SITE });
      expect(await kept(`#filters=${encodeListFilter({ operator: 'AND', conditions: [GROUP] } as FilterConditionGroup)}`)).toBeNull();
    });
  });

  it('a linked alert is not read before the organization is known, also when the filter cannot be read', async () => {
    const ALERT = 'c1c1c1c1-0000-4000-8000-000000000001';
    setOrgStore({ currentOrgId: null, organizationsLoaded: false });
    setUrl(`/alerts#${ALERT}&status=bogus`);
    routeFetch(respond(siteBody));
    render(<AlertsPage />);
    await screen.findByTestId('alerts-filter-unreadable');
    const reads = () => fetchMock.mock.calls.filter(([u]) => String(u) === `/alerts/${ALERT}`).length;
    expect(reads()).toBe(0);
    act(() => setOrgStore({ currentOrgId: 'org-1', organizationsLoaded: true }));
    await waitFor(() => expect(reads()).toBe(1));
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
