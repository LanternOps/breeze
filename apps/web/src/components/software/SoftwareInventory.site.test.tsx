import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// Software inventory on one site (#14521): `#inventory&site=<id>` reads nothing
// until the site resolves under its own organization, then sends `siteId`.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const navigateMock = vi.hoisted(() => vi.fn(async () => 'soft'));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateMock }));

// The real ritual waits on a refresh and may navigate; here it only moves the selection.
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(async (orgId: string | null) => {
    useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null });
  }),
}));

vi.mock('./DeviceDrawer', () => ({
  default: (props: { softwareName: string; vendor?: string | null; siteId?: string; onClose: () => void }) => (
    <div data-testid="drawer">
      {props.softwareName}|{props.vendor ?? ''}|site:{props.siteId ?? 'none'}
      <button type="button" onClick={props.onClose}>close-drawer</button>
    </div>
  ),
}));

import { applyOrgSwitch } from '@/lib/orgSwitch';
import SoftwareInventory from './SoftwareInventory';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_A = '11111111-2222-4333-8444-555566667777';
const ORG_B = '99999999-2222-4333-8444-555566667777';
const ORGS = [
  { id: ORG_A, name: 'Org One' },
  { id: ORG_B, name: 'Org Two' },
];
const siteBody = { id: SITE, name: 'North Office', orgId: ORG_A };

const softwareRow = (name: string) => ({
  name,
  vendor: 'Vendor',
  deviceCount: 2,
  versions: [],
  firstSeen: null,
  lastSeen: null,
  policyStatus: 'no_policy',
});

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}
const listOf = (...names: string[]) =>
  jsonResponse({ data: names.map(softwareRow), pagination: { total: names.length } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
// The list reads only: each row's removal status line asks for its own summary (#14651).
const isRemovalSummary = (url: string) => url === '/software-inventory/removals/summary';
const inventoryUrls = () => urls().filter((u) => u.startsWith('/software-inventory') && !isRemovalSummary(u));

function route(handlers: { site?: () => Promise<Response>; list?: (url: string) => Promise<Response> }) {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/orgs/sites/')) return handlers.site ? handlers.site() : Promise.resolve(jsonResponse(siteBody));
    if (isRemovalSummary(url)) return Promise.resolve(jsonResponse({ data: {} }));
    if (url.startsWith('/software-inventory')) return handlers.list ? handlers.list(url) : Promise.resolve(listOf('SiteApp'));
    return Promise.resolve(jsonResponse({}));
  });
}

/** A title drawn in the list's table (the phone cards draw it a second time). */
async function findTitle(name: string) {
  const table = await screen.findByTestId('software-titles-table');
  return within(table).findByText(name);
}
const titleShown = (name: string) => screen.queryAllByText(name).length > 0;

function goToHash(hash: string) {
  act(() => {
    window.history.pushState(null, '', `/software-inventory${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

describe('SoftwareInventory on one site (#14521)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    window.localStorage.clear();
    navigateMock.mockClear();
    vi.mocked(applyOrgSwitch).mockClear();
    useAuthStore.setState({ user: { id: 'u1' } as never });
    useOrgStore.setState({
      currentOrgId: ORG_A,
      allOrgs: false,
      organizations: ORGS as never,
      organizationsLoaded: true,
      error: null,
    });
    window.history.replaceState(null, '', `/software-inventory#inventory&site=${SITE}`);
  });

  it('sends siteId after resolution and not before, switching from another organization', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B });
    const lookup = deferred<Response>();
    route({ site: () => lookup.promise });

    render(<SoftwareInventory />);
    await act(async () => {});
    expect(urls()).toEqual([`/orgs/sites/${SITE}`]);
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending');
    expect(titleShown('SiteApp')).toBe(false);

    await act(async () => lookup.resolve(jsonResponse(siteBody)));
    expect(applyOrgSwitch).toHaveBeenCalledWith(ORG_A, expect.any(String), `/software-inventory#inventory&site=${SITE}`);
    expect(await findTitle('SiteApp')).toBeInTheDocument();
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office');

    // Every inventory read carried the site; none went out before the switch.
    expect(inventoryUrls().length).toBeGreaterThan(0);
    for (const url of inventoryUrls()) {
      expect(new URL(url, 'http://x').searchParams.get('siteId')).toBe(SITE);
    }
  });

  it('reads the unfiltered list when the hash names no site', async () => {
    window.history.replaceState(null, '', '/software-inventory#inventory');
    route({ list: () => Promise.resolve(listOf('OrgApp')) });

    render(<SoftwareInventory />);
    expect(await findTitle('OrgApp')).toBeInTheDocument();
    expect(urls().some((u) => u.startsWith('/orgs/sites/'))).toBe(false);
    expect(inventoryUrls().every((u) => !u.includes('siteId='))).toBe(true);
    expect(screen.queryByTestId('site-scope-chip')).not.toBeInTheDocument();
  });

  describe('an unreadable site shows the chip state and no rows', () => {
    it.each([
      [403, 'forbidden'],
      [404, 'notFound'],
      [500, 'error'],
    ] as const)('site lookup HTTP %i → %s, and the list request is never made', async (status, state) => {
      route({ site: () => Promise.resolve(jsonResponse({ error: 'x' }, status)) });

      render(<SoftwareInventory />);
      const chip = await screen.findByTestId('site-scope-chip');
      await waitFor(() => expect(chip).toHaveAttribute('data-status', state));
      await act(async () => {});
      expect(inventoryUrls()).toEqual([]);
      expect(titleShown('SiteApp')).toBe(false);
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      // The key stays: the page never turns into the unfiltered list.
      expect(window.location.hash).toBe(`#inventory&site=${SITE}`);
    });

    it('a non-uuid site key → not found, with no request at all', async () => {
      window.history.replaceState(null, '', '/software-inventory#inventory&site=not-a-uuid');
      route({});

      render(<SoftwareInventory />);
      expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound');
      await act(async () => {});
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
    });

    it('a manual switch after arrival shows the mismatch and reads nothing more', async () => {
      route({});
      render(<SoftwareInventory />);
      expect(await findTitle('SiteApp')).toBeInTheDocument();
      const before = fetchMock.mock.calls.length;

      act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
      await act(async () => {});

      expect(fetchMock.mock.calls.length).toBe(before);
      expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch');
      expect(titleShown('SiteApp')).toBe(false);
    });
  });

  it.each([
    [403, 'software-titles-state-forbidden', 'You do not have access to this site'],
    [404, 'software-titles-state-error', 'This site was not found'],
  ] as const)(
    'a %i from the site-filtered list shows the state with no rows and is never retried without the site',
    async (status, stateId, text) => {
      route({ list: () => Promise.resolve(jsonResponse({ error: 'x' }, status)) });

      render(<SoftwareInventory />);
      expect(await screen.findByTestId(stateId)).toHaveTextContent(text);
      await act(async () => {});
      expect(inventoryUrls().length).toBeGreaterThan(0);
      expect(inventoryUrls().every((u) => u.includes(`siteId=${SITE}`))).toBe(true);
      expect(titleShown('SiteApp')).toBe(false);
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
    },
  );

  it('a failed site-filtered read shows the error alone, not "no software"', async () => {
    route({ list: () => Promise.resolve(jsonResponse({ error: 'x' }, 500)) });
    render(<SoftwareInventory />);
    expect(await screen.findByText('Failed to load software inventory')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByTestId('software-titles-state-forbidden')).not.toBeInTheDocument();
  });

  it('a late answer for an earlier sort on the same site is dropped', async () => {
    const pending: Array<{ url: string; resolve: (r: Response) => void }> = [];
    route({
      list: (url) =>
        new Promise<Response>((resolve) => {
          pending.push({ url, resolve });
        }),
    });
    render(<SoftwareInventory />);
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0].resolve(listOf('ByCount')));
    expect(await findTitle('ByCount')).toBeInTheDocument();
    const sortByName = () =>
      fireEvent.click(within(screen.getByRole('columnheader', { name: /^name/i })).getByRole('button'));
    sortByName();
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1].url).toContain('sortBy=name&sortOrder=asc');
    sortByName();
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2].url).toContain('sortBy=name&sortOrder=desc');
    await act(async () => pending[2].resolve(listOf('ByNameDesc')));
    await act(async () => pending[1].resolve(listOf('ByNameAsc')));
    expect(await findTitle('ByNameDesc')).toBeInTheDocument();
    expect(titleShown('ByNameAsc')).toBe(false);
    expect(titleShown('ByCount')).toBe(false);
  });

  it('rows read without a site never show under the site view', async () => {
    window.history.replaceState(null, '', '/software-inventory#inventory');
    const unfiltered = deferred<Response>();
    const filtered = deferred<Response>();
    route({ list: (url) => (url.includes('siteId=') ? filtered.promise : unfiltered.promise) });

    render(<SoftwareInventory />);
    await act(async () => {});
    goToHash(`#inventory&site=${SITE}`);
    await act(async () => unfiltered.resolve(listOf('OrgWideApp')));
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office'));
    expect(titleShown('OrgWideApp')).toBe(false);

    await act(async () => filtered.resolve(listOf('SiteApp')));
    expect(await findTitle('SiteApp')).toBeInTheDocument();
    expect(titleShown('OrgWideApp')).toBe(false);
  });

  it('rows already shown for no site are dropped while the site list loads', async () => {
    window.history.replaceState(null, '', '/software-inventory#inventory');
    const filtered = deferred<Response>();
    route({ list: (url) => (url.includes('siteId=') ? filtered.promise : Promise.resolve(listOf('OrgWideApp'))) });

    render(<SoftwareInventory />);
    expect(await findTitle('OrgWideApp')).toBeInTheDocument();
    goToHash(`#inventory&site=${SITE}`);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office'));
    await waitFor(() => expect(inventoryUrls().some((u) => u.includes(`siteId=${SITE}`))).toBe(true));
    expect(titleShown('OrgWideApp')).toBe(false);

    await act(async () => filtered.resolve(listOf('SiteApp')));
    expect(await findTitle('SiteApp')).toBeInTheDocument();
  });

  it('the drawer gets the site, and opening and closing it keeps the site key', async () => {
    route({});
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    fireEvent.click(await within(table).findByRole('button', { name: 'SiteApp' }));
    expect(screen.getByTestId('drawer')).toHaveTextContent(`SiteApp|Vendor|site:${SITE}`);
    expect(window.location.hash).toBe(`#inventory&site=${SITE}&sort=deviceCount.desc&size=50&app=SiteApp&vendor=Vendor`);

    fireEvent.click(screen.getByText('close-drawer'));
    await waitFor(() => expect(screen.queryByTestId('drawer')).not.toBeInTheDocument());
    expect(window.location.hash).toBe(`#inventory&site=${SITE}&sort=deviceCount.desc&size=50`);
  });

  it('a drawer link on an unreadable site opens nothing', async () => {
    window.history.replaceState(null, '', `/software-inventory#inventory&site=${SITE}&app=SiteApp`);
    route({ site: () => Promise.resolve(jsonResponse({ error: 'x' }, 403)) });

    render(<SoftwareInventory />);
    expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'forbidden');
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
  });

  it('removing the chip asks for the hash without the site, keeping the tab', async () => {
    route({});
    render(<SoftwareInventory />);
    await findTitle('SiteApp');
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(navigateMock).toHaveBeenCalledWith('/software-inventory#inventory&sort=deviceCount.desc&size=50');
  });

  it('removing the chip leaves the page behind: it was one of the rows of that site', async () => {
    window.history.replaceState(null, '', `/software-inventory#inventory&site=${SITE}&page=3`);
    route({});
    render(<SoftwareInventory />);
    fireEvent.click(await screen.findByTestId('site-scope-chip-remove'));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(String(navigateMock.mock.calls[0]![0])).toMatch(/^\/software-inventory#inventory/);
    expect(String(navigateMock.mock.calls[0]![0])).not.toMatch(/page=|site=/);
  });

  it('removing the chip with the drawer open keeps the drawer', async () => {
    window.history.replaceState(null, '', `/software-inventory#inventory&site=${SITE}&app=SiteApp`);
    route({});
    render(<SoftwareInventory />);
    expect(await screen.findByTestId('drawer')).toHaveTextContent(`site:${SITE}`);
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(navigateMock).toHaveBeenCalledWith('/software-inventory#inventory&app=SiteApp&sort=deviceCount.desc&size=50');
  });
});
