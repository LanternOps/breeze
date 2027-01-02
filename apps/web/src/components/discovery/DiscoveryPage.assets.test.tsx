/** The Assets tab in the page: which reads it starts, the quick view by id, and what the other tabs keep. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { giveTabsRoom } from '../../testUtils/tabWidths';
import DiscoveryPage from './DiscoveryPage';
import { assetPage, assetRow, assetSummary, ORG, reply, SITE } from './discoveryAssetFixtures';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

giveTabsRoom();

const ROWS = Array.from({ length: 30 }, (_, i) => assetRow(i + 1));
const record = (id: string) => ({ id, hostname: `host-${id}`, ipAddress: '10.0.0.9', assetType: 'printer', approvalStatus: 'pending', openPorts: [] });
let details: Record<string, () => Response | Promise<Response>>;
let list: (url: string) => Response;
let summary: () => Response;
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
const assetReads = () => urls().filter((url) => /^\/(network|discovery)\/assets/.test(url));

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({
    currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Contoso' }],
    sites: [{ id: SITE, orgId: ORG, name: 'HQ' }], fetchSites: vi.fn(),
  } as never);
  details = {};
  list = (url) => assetPage(url, ROWS);
  summary = () => reply({ data: assetSummary() });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/orgs/sites/')) return url.endsWith(SITE) ? reply({ id: SITE, name: 'HQ', orgId: ORG }) : reply({ error: 'x' }, 404);
    if (url.startsWith('/network/assets/summary')) return summary();
    if (url.startsWith('/network/assets')) return list(url);
    const id = /^\/discovery\/assets\/([^/?]+)$/.exec(url)?.[1];
    if (id) return details[id]?.() ?? reply({ data: record(id) });
    if (url === '/discovery/profiles') return reply({ data: [{ id: 'p-1', name: 'HQ sweep', siteId: SITE, subnets: [], methods: [], schedule: { type: 'manual' } }] });
    return reply({ data: [] });
  });
});

const open = (address: string) => {
  window.history.replaceState(null, '', address);
  return render(<DiscoveryPage />);
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('the quick view', () => {
  it('?asset= of an asset that is not on the page opens it over the list, which stays', async () => {
    open('/discovery?asset=far-away#assets');
    expect(await screen.findByRole('dialog', { name: 'host-far-away' })).toBeInTheDocument();
    expect(await screen.findByTestId('network-assets-table-row-a1')).toBeInTheDocument();
    expect(urls().filter((url) => url === '/discovery/assets/far-away')).toHaveLength(1);
  });

  it('closed, it leaves the address, so a reload and a copied link show the list', async () => {
    open('/discovery?asset=far-away&keep=1#assets');
    const dialog = await screen.findByRole('dialog', { name: 'host-far-away' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.search).toBe('?keep=1');
    expect(window.location.hash).toMatch(/^#assets/);
  });

  it('from the menu of a row reads the asset by id', async () => {
    open('/discovery#assets&assets.size=25&assets.page=2');
    const row = within(await screen.findByTestId('network-assets-table-row-a30'));
    fireEvent.click(row.getByTestId('network-row-menu-a30'));
    fireEvent.click(screen.getByTestId('network-row-details-a30'));
    expect(await screen.findByRole('dialog', { name: 'host-a30' })).toBeInTheDocument();
    expect(screen.getByTestId('network-assets-table-row-a30')).toBeInTheDocument();
  });

  it('never shows the asset looked at before while the next one is read', async () => {
    details.a2 = () => new Promise<Response>(() => {});
    open('/discovery#assets');
    const view = async (id: string) => {
      fireEvent.click(within(await screen.findByTestId(`network-assets-table-row-${id}`)).getByTestId(`network-row-menu-${id}`));
      fireEvent.click(screen.getByTestId(`network-row-details-${id}`));
    };
    await view('a1');
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'host-a1' })).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await view('a2');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Loading');
    expect(screen.queryByText('host-a1')).toBeNull();
  });

  it('says so when the asset cannot be read', async () => {
    details.gone = () => reply({ error: 'x' }, 404);
    open('/discovery?asset=gone#assets');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Details unavailable');
    expect(await screen.findByTestId('network-assets-table')).toBeInTheDocument();
  });

  it('a failed read is not a removed asset: Retry reads it again', async () => {
    details.a1 = () => reply({ error: 'x' }, 500);
    open('/discovery?asset=a1#assets');
    const failed = await screen.findByTestId('discovery-quick-view-failed');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('may have been removed');
    details = {};
    fireEvent.click(within(failed).getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByRole('dialog', { name: 'host-a1' })).toBeInTheDocument();
  });

  it('left with Back, it does not open again with the tab', async () => {
    open('/discovery#assets');
    fireEvent.click(within(await screen.findByTestId('network-assets-table-row-a1')).getByTestId('network-row-menu-a1'));
    fireEvent.click(screen.getByTestId('network-row-details-a1'));
    await screen.findByRole('dialog', { name: 'host-a1' });
    const go = (hash: string) => act(async () => {
      window.history.replaceState(null, '', `/discovery${hash}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await go('#profiles');
    expect(screen.queryByRole('dialog')).toBeNull();
    await go('#assets');
    expect(await screen.findByTestId('network-assets-table-row-a1')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('?asset= opens over the map too', async () => {
    open('/discovery?asset=far-away#topology');
    expect(await screen.findByRole('dialog', { name: 'host-far-away' })).toBeInTheDocument();
  });
});

describe('the reads', () => {
  it('a site that is not found reads no list, old or new', async () => {
    open('/discovery#assets/site/00000000-0000-4000-8000-000000000000');
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound'));
    await settle();
    expect(assetReads()).toEqual([]);
  });

  it('taking the site off starts at page 1: the page was one of the rows of that site', async () => {
    open(`/discovery#assets/site/${SITE}&assets.size=25&assets.page=2&assets.q=host`);
    await screen.findByTestId('site-scope-chip-remove');
    await settle();
    fetchMock.mockClear();
    await act(async () => { fireEvent.click(screen.getByTestId('site-scope-chip-remove')); });
    await waitFor(() => expect(assetReads().length).toBeGreaterThan(0));
    await settle();
    expect(window.location.hash).toContain('assets.q=host');
    expect(window.location.hash).not.toMatch(/assets\.page|site/);
    expect(assetReads().every((url) => !/[?&](page=2|offset=25)/.test(url))).toBe(true);
  });

  it('a site is in the first list read', async () => {
    open(`/discovery#assets/site/${SITE}`);
    await screen.findByTestId('network-assets-table');
    expect(assetReads().every((url) => url.includes(`siteId=${SITE}`))).toBe(true);
    expect(assetReads()).toHaveLength(2);
  });

  it('an API without the list: it could not be loaded, Retry reads it, and the other tabs work', async () => {
    list = () => reply({ error: 'Not found' }, 404);
    open('/discovery#assets');
    expect(await screen.findByTestId('network-assets-state-error')).toHaveTextContent('could not be loaded');
    fireEvent.click(screen.getByRole('tab', { name: 'Profiles' }));
    expect((await screen.findAllByText('HQ sweep')).length).toBeGreaterThan(0);
    // The keys of the list stay with its own tab.
    expect(window.location.hash).toMatch(/^#profiles(&profiles\.size=50)?$/);
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }));
    await screen.findByTestId('network-assets-state-error');
    list = (url) => assetPage(url, ROWS);
    fireEvent.click(screen.getByTestId('network-assets-state-retry'));
    expect(await screen.findByTestId('network-assets-table-row-a1')).toBeInTheDocument();
  });

  it('Retry of the list reads the numbers too when they had failed', async () => {
    list = () => reply({ error: 'Not found' }, 404);
    summary = () => reply({ error: 'Not found' }, 404);
    open('/discovery#assets');
    await screen.findByTestId('network-assets-state-error');
    await waitFor(() => expect(within(screen.getByTestId('network-assets-tile-pending')).getByText('Unknown')).toBeInTheDocument());
    list = (url) => assetPage(url, ROWS);
    summary = () => reply({ data: assetSummary() });
    fireEvent.click(screen.getByTestId('network-assets-state-retry'));
    await waitFor(() => expect(screen.getByTestId('network-assets-tile-pending')).toHaveTextContent('7'));
  });
});
