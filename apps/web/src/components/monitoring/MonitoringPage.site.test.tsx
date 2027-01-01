import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitoringPage from './MonitoringPage';
import { fetchWithAuth } from '@/stores/auth';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { answerNetworkAssets, asset, BRANCH, HQ as SITE } from './networkAssetTestServer';

// #14512 — the page follows the site in its hash: resolved before any read,
// sent to both lists, kept by every tab and by the add dialog.
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(async (href: string) => {
    window.location.hash = href.slice(href.indexOf('#'));
  }),
}));
const org = vi.hoisted(() => ({
  state: {
    currentOrgId: '11111111-1111-4111-8111-111111111111', allOrgs: false, organizations: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Org One' }],
    organizationsLoaded: true, error: null, sites: [], fetchSites: () => {},
  } as Record<string, unknown>,
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(org.state) : org.state), { subscribe: () => () => undefined }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: '11111111-1111-4111-8111-111111111111', org: null, error: null }),
}));
vi.mock('../monitors/NetworkCheckConversionBanner', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateList', () => ({ default: () => <div data-testid="templates-tab" /> }));
vi.mock('../snmp/SNMPTemplateEditor', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const ASSETS = [asset('HQ switch'), asset('Branch switch', {}, { siteId: BRANCH, siteName: 'Branch' })];
const check = (id: string, name: string) => ({
  id, orgId: '11111111-1111-4111-8111-111111111111', assetId: null, name, monitorType: 'icmp_ping', target: '10.0.0.1', config: {}, pollingInterval: 60,
  timeout: 5, isActive: true, lastChecked: null, lastStatus: 'online', lastResponseMs: null, lastError: null,
  consecutiveFailures: 0, managedByMonitorId: null, retiredAt: null, createdAt: '', updatedAt: '',
});

type Answers = { site?: () => Promise<Response>; list?: (url: string) => Promise<Response> };
function wire({ site, list }: Answers = {}) {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/orgs/sites/')) return site ? site() : Promise.resolve(res({ id: SITE, name: 'HQ', orgId: '11111111-1111-4111-8111-111111111111' }));
    if (list) return list(url);
    const atSite = url.includes(`siteId=${SITE}`);
    const assets = answerNetworkAssets(ASSETS, url);
    if (assets) return Promise.resolve(res(assets.body, assets.status));
    if (url.startsWith('/monitors')) {
      return Promise.resolve(res({ data: atSite ? [check('a', 'HQ ping')] : [check('a', 'HQ ping'), check('b', 'Branch ping')] }));
    }
    return Promise.resolve(res({}));
  });
}
const listReads = () => fetchMock.mock.calls.map(([url]) => url as string).filter((url) => /^\/(network\/assets(\?|$)|monitors)/.test(url));
const open = (hash: string) => {
  window.history.replaceState({}, '', `/monitoring${hash}`);
  return render(<MonitoringPage />);
};
/** The address without the order and page size that the shared list writes into it. */
const withoutListKeys = () => window.location.hash.replace(/&(size|sort)=[^&]*/g, '');
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
giveTabsRoom();

beforeEach(() => {
  fetchMock.mockReset();
  org.state = { ...org.state, currentOrgId: '11111111-1111-4111-8111-111111111111' };
  wire();
});

describe.each([
  { hash: '#assets', path: '/network/assets', mine: 'HQ switch', other: 'Branch switch', empty: 'monitoring-assets-site-empty', failed: 'network-assets-state-error' },
  { hash: '#results', path: '/monitors', mine: 'HQ ping', other: 'Branch ping', empty: 'network-monitors-site-empty', failed: 'network-monitors-load-error' },
])('Network page on one site: $hash', ({ hash, path, mine, other, empty, failed }) => {
  it('reads nothing until the site is resolved, then sends it', async () => {
    let answer!: (r: Response) => void;
    wire({ site: () => new Promise((resolve) => { answer = resolve; }) });
    open(`${hash}&site=${SITE}`);
    expect(await screen.findByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending');
    expect(listReads()).toEqual([]);

    wire();
    await act(async () => answer(res({ id: SITE, name: 'HQ', orgId: '11111111-1111-4111-8111-111111111111' })));
    expect((await screen.findAllByText(mine)).length).toBeGreaterThan(0);
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: HQ');
    expect(listReads()).toHaveLength(1);
    expect(listReads()[0]!.startsWith(path)).toBe(true);
    expect(new URLSearchParams(listReads()[0]!.split('?')[1]).get('siteId')).toBe(SITE);
  });

  it.each([[403, 'forbidden'], [404, 'notFound'], [500, 'error']])('a %i on the site shows the state and reads nothing', async (status, state) => {
    wire({ site: () => Promise.resolve(res({}, status)) });
    open(`${hash}&site=${SITE}`);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', state));
    expect(listReads()).toEqual([]);
  });

  it('a malformed site is not found, never the unfiltered list', () => {
    open(`${hash}&site=nope`);
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound');
    expect(listReads()).toEqual([]);
  });

  it('without a site: no chip and no siteId', async () => {
    open(hash);
    expect((await screen.findAllByText(other)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('site-scope-chip')).toBeNull();
    expect(listReads().join()).not.toContain('siteId');
  });

  it('the chip removes the filter, and a late answer for the site does not replace the full list', async () => {
    open(`${hash}&site=${SITE}`);
    await screen.findAllByText(mine);
    // A refresh for the site is still in flight when the chip is removed.
    let late!: (r: Response) => void;
    wire({ list: () => new Promise((resolve) => { late = resolve; }) });
    press('Refresh');
    wire();
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect((await screen.findAllByText(other)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('site-scope-chip')).toBeNull();
    expect(withoutListKeys()).toBe(hash);
    await act(async () => late(res({ data: [] })));
    expect(screen.getAllByText(other).length).toBeGreaterThan(0);
  });

  it('a failed read after the chip is removed leaves no rows of the site behind', async () => {
    open(`${hash}&site=${SITE}`);
    await screen.findAllByText(mine);
    wire({ list: () => Promise.resolve(res({}, 500)) });
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(await screen.findByTestId(failed)).toBeInTheDocument();
    expect(screen.queryByText(mine)).toBeNull();
  });

  it('a late failure for the site shows no error over the full list', async () => {
    open(`${hash}&site=${SITE}`);
    await screen.findAllByText(mine);
    let late!: (r: Response) => void;
    wire({ list: () => new Promise((resolve) => { late = resolve; }) });
    press('Refresh');
    wire();
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    await screen.findAllByText(other);
    await act(async () => late(res({}, 500)));
    expect(screen.queryByTestId(failed)).toBeNull();
    expect(screen.getAllByText(other).length).toBeGreaterThan(0);
  });

  it('an empty site says so, and offers the way out', async () => {
    wire({ list: () => Promise.resolve(res({ data: [] })) });
    open(`${hash}&site=${SITE}`);
    const states = await screen.findAllByTestId(empty);
    expect(states[0]).toHaveTextContent(/at this site/);
    expect(screen.queryByText(/No monitored network assets|No network checks yet/)).toBeNull();
    fireEvent.click(states[0]!.querySelector('button')!);
    await waitFor(() => expect(withoutListKeys()).toBe(hash));
  });

  it('a failed read does not claim the site is empty', async () => {
    wire({ list: () => Promise.resolve(res({}, 500)) });
    open(`${hash}&site=${SITE}`);
    expect(await screen.findByTestId(failed)).toBeInTheDocument();
    expect(screen.queryByTestId(empty)).toBeNull();
    expect(screen.queryByText(/No monitored network assets|No network checks yet/)).toBeNull();
  });
});

describe('Network page: the site stays in the hash', () => {
  it('across tabs; Templates shows no chip', async () => {
    open(`#assets&site=${SITE}`);
    await screen.findAllByText('HQ switch');
    tab('Results');
    expect(withoutListKeys()).toBe(`#results&site=${SITE}`);
    expect(await screen.findAllByText('HQ ping')).not.toHaveLength(0);
    tab('SNMP Templates');
    expect(withoutListKeys()).toBe(`#templates&site=${SITE}`);
    expect(screen.getByTestId('templates-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('site-scope-chip')).toBeNull();
    tab('Assets');
    expect(withoutListKeys()).toBe(`#assets&site=${SITE}`);
    expect(screen.getByTestId('site-scope-chip')).toBeInTheDocument();
  });

  it('when Add network asset opens and closes', async () => {
    open(`#assets&site=${SITE}`);
    await screen.findAllByText('HQ switch');
    fireEvent.click(screen.getByTestId('monitoring-page-add-network-asset'));
    expect(withoutListKeys()).toBe(`#add-network-asset&site=${SITE}`);
    expect(screen.getByTestId('asset-label')).toBeInTheDocument();
    press('Cancel');
    expect(withoutListKeys()).toBe(`#assets&site=${SITE}`);
    expect(screen.queryByTestId('asset-label')).toBeNull();
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'resolved');
  });

  it('across an organization switch in the header, as on Printers', async () => {
    open(`#results&site=${SITE}`);
    await screen.findAllByText('HQ ping');
    expect(orgSwitchKeptHash()).toBe(`results&site=${SITE}`);
  });

  it('a site of another organization than the header shows holds the reads', async () => {
    org.state = { ...org.state, currentOrgId: '11111111-1111-4111-8111-111111111111' };
    wire({ site: () => Promise.resolve(res({ id: SITE, name: 'HQ', orgId: 'org-2' })) });
    open(`#assets&site=${SITE}`);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch'));
    expect(listReads()).toEqual([]);
  });

  it('a site taken away takes the page with it', async () => {
    open(`#assets&site=${SITE}&page=2`);
    fireEvent.click(await screen.findByTestId('site-scope-chip-remove'));
    expect((await screen.findAllByText('Branch switch')).length).toBeGreaterThan(0);
    expect(withoutListKeys()).toBe('#assets');
  });
});
