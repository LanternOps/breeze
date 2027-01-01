/** Discovery with All organizations: which reads each tab starts, and whose assets an action changes. */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetworkAssetListRow } from '@breeze/shared';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useOrgStore } from '@/stores/orgStore';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import { encodeListFilter } from '../shared/list';
import { asset, DEPOT, ofB, ORG, ORG_B, signIn, startServer, type SentRequest } from '../monitoring/allOrgsTestServer';
import { DISCOVERY_TABS } from './discoveryHash';
import DiscoveryPage from './DiscoveryPage';
import { rowAction } from './rowActionsTestKit';

vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
giveTabsRoom();

const OTHER_TABS = DISCOVERY_TABS.filter((tab) => tab !== 'assets');
const PENDING = { approvalStatus: 'pending', monitoring: 'none', collection: 'not_configured', snmp: null } as const;
let rows: NetworkAssetListRow[];
let more: (request: SentRequest) => { status?: number; body: unknown } | undefined;
let server: ReturnType<typeof startServer>;

beforeEach(() => {
  signIn(null);
  rows = [asset('a1', PENDING), asset('a2', PENDING), ofB('b1', PENDING), ofB('b2', { type: 'router' })];
  more = () => undefined;
  server = startServer(() => rows, (request) => more(request));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = (address = '/discovery#assets') => {
  window.history.replaceState(null, '', address);
  return render(<DiscoveryPage />);
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const rowOf = (id: string) => screen.findByTestId(`network-assets-table-row-${id}`);
const rowIds = () => screen.queryAllByTestId(/^network-assets-table-row-/).map((tr) => tr.getAttribute('data-focus-row'));
const choose = (orgId: string | null) => act(async () => {
  if (orgId) useOrgStore.getState().selectOrganization(orgId);
  else useOrgStore.getState().selectAllOrgs();
});
const writes = () => server.sent.filter(({ method }) => method !== 'GET').map(({ method, url, body }) => ({ method, url, body }));
/** No request may name an organization, nor be one that only answers for one. */
const readsOnlyAssets = () => {
  for (const { url, headers } of server.whileAll()) {
    expect(url).toMatch(/^\/network\/assets(\/summary)?(\?|$)/);
    expect(url).not.toMatch(/orgId/i);
    expect([...headers.keys()].filter((name) => /org/i.test(name))).toEqual([]);
  }
};
const showsTab = async (tab: string) => {
  if (tab === 'assets') {
    await rowOf('b1');
    expect(screen.queryByTestId('org-required-state')).toBeNull();
    return;
  }
  const panel = screen.getByRole('tabpanel');
  expect(within(panel).getByTestId('org-required-state')).toHaveTextContent('Choose an organization to see this tab');
  expect(screen.queryByTestId('network-assets')).toBeNull();
};

describe('the first load', () => {
  it('lists the assets of every customer, each with its organization and site', async () => {
    open();
    const row = within(await rowOf('b1'));
    for (const link of row.getAllByRole('link', { name: 'Fabrikam' })) expect(link).toHaveAttribute('href', expect.stringContaining(ORG_B));
    for (const link of row.getAllByRole('link', { name: 'Depot' })) expect(link).toHaveAttribute('href', expect.stringContaining(DEPOT));
    expect(rowIds()).toHaveLength(4);
    await settle();
    expect(server.urls().sort()).toEqual(['/network/assets', '/network/assets/summary']);
    readsOnlyAssets();
  });

  it.each(OTHER_TABS)('%s: asks for an organization in its tab, below the tabs, and reads nothing', async (tab) => {
    open(`/discovery#${tab}`);
    await screen.findByTestId('org-required-state');
    await showsTab(tab);
    expect(screen.getAllByRole('tab').length).toBeGreaterThanOrEqual(5);
    await settle();
    expect(server.sent).toEqual([]);
  });

  it('a person without any organization is asked for one in place of the page', async () => {
    signIn(null, undefined, []);
    open();
    expect(await screen.findByTestId('org-required-state')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).toBeNull();
    await settle();
    expect(server.sent).toEqual([]);
  });

  it('reads nothing before the header knows its organization', async () => {
    useOrgStore.setState({ allOrgs: false, organizations: [], organizationsLoaded: false } as never);
    open();
    await settle();
    expect(server.sent).toEqual([]);
    expect(screen.queryByTestId('org-required-state')).toBeNull();
  });
});

describe('a switch in the header, and Back and Forward', () => {
  it.each(DISCOVERY_TABS)('%s: one organization, all, and another one', async (tab) => {
    signIn(ORG);
    open(`/discovery#${tab}`);
    await settle();
    expect(screen.queryByTestId('org-required-state')).toBeNull();

    await choose(null);
    await settle();
    await showsTab(tab);
    readsOnlyAssets();

    const before = server.sent.length;
    await choose(ORG_B);
    await settle();
    expect(screen.queryByTestId('org-required-state')).toBeNull();
    const after = server.sent.slice(before);
    // Each read is of the organization that is chosen now, never of the one before.
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter(({ url }) => url.includes(ORG))).toEqual([]);
    if (tab === 'assets') expect(rowIds().sort()).toEqual(['b1', 'b2']);
  });

  it('goes through the tabs and back without a read that needs an organization', async () => {
    open();
    await rowOf('b1');
    for (const name of ['Profiles', 'Jobs', 'Network map', 'Network changes', 'Baselines']) {
      const tab = screen.queryByRole('tab', { name: new RegExp(`^${name}`) });
      if (tab) fireEvent.click(tab);
      await settle();
    }
    const go = async (step: () => void) => {
      await act(async () => {
        const moved = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
        step();
        await moved;
      });
      await settle();
    };
    for (let i = 0; i < 6 && !/^#assets/.test(window.location.hash); i++) await go(() => window.history.back());
    expect(window.location.hash).toMatch(/^#assets/);
    await showsTab('assets');
    await go(() => window.history.forward());
    await showsTab('profiles');
    readsOnlyAssets();
  });

  /** Holds the requests that `pattern` names until `release` lets the oldest one go. */
  const hold = (pattern: RegExp) => {
    const held: (() => void)[] = [];
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (pattern.test(`${init?.method ?? 'GET'} ${input}`)) await new Promise<void>((resolve) => { held.push(resolve); });
      return real(input, init);
    }));
    return { held, release: (n: number) => act(async () => { held[n]!(); await new Promise((resolve) => setTimeout(resolve, 30)); }) };
  };
  const PROFILE = (name: string) => ({ id: 'p1', name, subnets: [], methods: [] });

  it('profiles of the organization before do not replace those of the one chosen now', async () => {
    signIn(ORG);
    more = ({ url }) => (url.startsWith('/discovery/profiles')
      ? { body: { data: [PROFILE(url.includes(ORG_B) ? 'Fabrikam sweep' : 'Contoso sweep')] } } : undefined);
    const { held, release } = hold(/GET .*\/discovery\/profiles/);
    open('/discovery#profiles');
    await waitFor(() => expect(held).toHaveLength(1));
    await choose(ORG_B);
    await waitFor(() => expect(held).toHaveLength(2));
    await release(1);
    expect((await screen.findAllByText('Fabrikam sweep')).length).toBeGreaterThan(0);
    await release(0);
    expect(screen.getAllByText('Fabrikam sweep').length).toBeGreaterThan(0);
    expect(screen.queryByText('Contoso sweep')).toBeNull();
  });

  it('the profiles of the former organization are gone while those of the next one are read', async () => {
    signIn(ORG);
    more = ({ method, url }) => (method === 'GET' && url.startsWith('/discovery/profiles') ? { body: { data: [PROFILE('Contoso sweep')] } } : undefined);
    open('/discovery#profiles');
    await screen.findAllByText('Contoso sweep');
    const { held } = hold(/GET .*\/discovery\/profiles/);
    await choose(ORG_B);
    await waitFor(() => expect(held).toHaveLength(1));
    expect(screen.queryByText('Contoso sweep')).toBeNull();
    expect(screen.queryByText(/No discovery profiles yet/)).toBeNull();
  });

  it('the jobs of the former organization are gone while those of the next one are read', async () => {
    signIn(ORG);
    more = ({ method, url }) => (method === 'GET' && url.startsWith('/discovery/jobs')
      ? { body: { data: [{ id: 'j1', profileName: 'Contoso sweep', status: 'completed' }] } } : undefined);
    open('/discovery#jobs');
    await screen.findAllByText('Contoso sweep');
    const { held } = hold(/GET .*\/discovery\/jobs/);
    await choose(ORG_B);
    await waitFor(() => expect(held).toHaveLength(1));
    expect(screen.queryByText('Contoso sweep')).toBeNull();
    expect(screen.queryByText(/No discovery jobs yet/)).toBeNull();
  });

  it.each(['the page stays', 'the page is drawn anew'])('a profile deleted before the switch to all reads nothing after it: %s', async (how) => {
    signIn(ORG);
    more = ({ url, method }) => (method === 'GET' && url.startsWith('/discovery/profiles') ? { body: { data: [PROFILE('Contoso sweep')] } } : undefined);
    const view = open('/discovery#profiles');
    await screen.findAllByText('Contoso sweep');
    const { held, release } = hold(/DELETE/);
    fireEvent.click(rowAction('Delete profile'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Delete/ }));
    await waitFor(() => expect(held).toHaveLength(1));
    if (how !== 'the page stays') view.unmount();
    await choose(null);
    await release(0);
    // The held DELETE left before the switch; no read follows it.
    expect(server.whileAll().filter(({ method, url }) => method === 'GET' && !url.startsWith('/network/assets'))).toEqual([]);
  });

  it('a scan cancelled before the switch to all reads nothing after it', async () => {
    signIn(ORG);
    more = ({ url, method }) => (method === 'GET' && url.startsWith('/discovery/jobs')
      ? { body: { data: [{ id: 'j1', profileName: 'Contoso sweep', status: 'scheduled' }] } } : undefined);
    open('/discovery#jobs');
    await screen.findAllByText('Contoso sweep');
    const { held, release } = hold(/POST .*\/cancel/);
    fireEvent.click(screen.getAllByRole('button', { name: /^Cancel/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getAllByRole('button').at(-1)!);
    await waitFor(() => expect(held).toHaveLength(1));
    await choose(null);
    await release(0);
    expect(server.whileAll().filter(({ method, url }) => method === 'GET' && !url.startsWith('/network/assets'))).toEqual([]);
  });

  it('a profile that was opened before the switch to all does not open its form after it', async () => {
    signIn(ORG);
    more = ({ url }) => {
      if (url.startsWith('/discovery/profiles/p1')) return { body: { data: PROFILE('Contoso sweep') } };
      return url.startsWith('/discovery/profiles') ? { body: { data: [PROFILE('Contoso sweep')] } } : undefined;
    };
    open('/discovery#profiles');
    await screen.findAllByText('Contoso sweep');
    const { held, release } = hold(/\/discovery\/profiles\/p1/);
    fireEvent.click(rowAction('Edit profile'));
    await waitFor(() => expect(held).toHaveLength(1));
    await choose(null);
    await release(0);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the prompt of a tab leads to that tab of the organization, without the filters of the one before', () => {
    open('/discovery#jobs&jobs.profile=p1');
    expect(orgSwitchKeptHash()?.replace(/^#/, '')).toBe('jobs');
  });
});

describe('the buttons', () => {
  it('New Profile is there, disabled, and says why', async () => {
    open('/discovery#profiles');
    const button = await screen.findByRole('button', { name: 'New Profile' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Choose an organization to start a scan');
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('an open profile form is gone with All organizations: it belongs to one', async () => {
    signIn(ORG);
    open('/discovery#profiles');
    fireEvent.click(await screen.findByRole('button', { name: 'New Profile' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await choose(null);
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    readsOnlyAssets();
  });

  it('a person who may only read has neither New Profile nor checkboxes, and sees every customer', async () => {
    signIn(null, [{ resource: 'devices', action: 'read' }]);
    open();
    await rowOf('b1');
    expect(within(screen.getByTestId('network-assets')).queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Profiles' }));
    await screen.findByTestId('org-required-state');
    expect(screen.queryByRole('button', { name: 'New Profile' })).toBeNull();
  });
});

describe('links', () => {
  it('?asset= opens the quick view of an asset of another customer', async () => {
    more = ({ url }) => (url.startsWith('/discovery/assets/b9')
      ? { body: { data: { id: 'b9', hostname: 'host-b9', ipAddress: '10.0.0.9', assetType: 'printer', approvalStatus: 'pending', openPorts: [] } } } : undefined);
    open('/discovery?asset=b9#assets');
    expect(await screen.findByRole('dialog', { name: 'host-b9' })).toBeInTheDocument();
    await rowOf('b1');
    expect(server.urls(/^\/discovery/)).toEqual(['/discovery/assets/b9']);
  });

  it('?asset= with a tab that asks for an organization reads no asset', async () => {
    open('/discovery?asset=b9#topology');
    await screen.findByTestId('org-required-state');
    await settle();
    expect(server.sent).toEqual([]);
  });

  it('a site chooses its organization first: no read of all customers before', async () => {
    open(`/discovery#assets/site/${DEPOT}`);
    await waitFor(() => expect(useOrgStore.getState().currentOrgId).toBe(ORG_B));
    await rowOf('b1');
    expect(server.whileAll().map(({ url }) => url)).toEqual([`/orgs/sites/${DEPOT}`]);
    expect(server.urls(/^\/network\/assets\?/)).toEqual([expect.stringMatching(new RegExp(`orgId=${ORG_B}.*siteId=${DEPOT}|siteId=${DEPOT}.*orgId=${ORG_B}`))]);
  });
});

describe('the filter bar', () => {
  it('names the customer of each choice, and offers organizations and no profiles', async () => {
    const conditions = [
      { field: 'organization', operator: 'in', value: [ORG_B] },
      { field: 'site', operator: 'in', value: [DEPOT] },
      { field: 'network', operator: 'in', value: ['198.51.100.0/24'] },
    ] as const;
    open(`/discovery#assets&assets.filters=${encodeListFilter({ operator: 'AND', conditions: conditions.map((c) => ({ ...c, value: [...c.value] })) })}`);
    const bar = await screen.findByTestId('network-assets-filter');
    await waitFor(() => expect(bar).toHaveTextContent('Depot, Fabrikam'));
    expect(bar).toHaveTextContent('198.51.100.0/24, Fabrikam');
    expect(bar).toHaveTextContent(/Organization.*Fabrikam/);
    expect(bar).not.toHaveTextContent('Unknown');
  });
});

describe('approve and dismiss', () => {
  const tick = async (...ids: string[]) => {
    for (const id of ids) fireEvent.click(within(await rowOf(id)).getByRole('checkbox'));
  };
  const action = (id: string) => screen.getByTestId(`network-assets-bulk-action-${id}`);

  it('approve is disabled for two customers and says why: the server takes one in a request', async () => {
    open();
    await tick('a1', 'a2', 'b1');
    expect(action('approve')).toHaveAttribute('aria-disabled', 'true');
    expect(action('approve')).toHaveAccessibleDescription(/organization/);
    fireEvent.click(action('approve'));
    expect(screen.queryByTestId('network-assets-approve-several')).toBeNull();
    expect(writes()).toEqual([]);
  });

  it('dismiss is disabled for two customers and says why; for the second one alone it names that one', async () => {
    more = ({ url }) => (url.startsWith('/discovery/assets/bulk-dismiss') ? { body: { dismissedCount: 1 } } : undefined);
    open();
    await tick('a1', 'b1');
    expect(action('dismiss')).toHaveAttribute('aria-disabled', 'true');
    expect(action('dismiss')).toHaveAccessibleDescription(/organization/);
    await tick('a1');
    fireEvent.click(action('dismiss'));
    await waitFor(() => expect(writes()).toEqual([
      { method: 'POST', url: `/discovery/assets/bulk-dismiss?orgId=${ORG_B}`, body: { assetIds: ['b1'] } },
    ]));
  });

  it('approves the assets of the second customer alone in its organization, without a question', async () => {
    open();
    await tick('b1');
    fireEvent.click(action('approve'));
    await waitFor(() => expect(writes().map(({ url }) => url)).toEqual([`/discovery/assets/bulk-approve?orgId=${ORG_B}`]));
    expect(screen.queryByTestId('network-assets-approve-several')).toBeNull();
  });

  it.each(['approve', 'dismiss'])('%s in the menu of a row goes by the asset, without another organization', async (id) => {
    open();
    fireEvent.click(within(await rowOf('b1')).getByTestId('network-row-menu-b1'));
    fireEvent.click(await screen.findByTestId(`network-row-${id}-b1`));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.url).toBe(`/discovery/assets/b1/${id}`);
    readsOnlyAssetsBesidesWrites();
  });
  const readsOnlyAssetsBesidesWrites = () =>
    expect(server.sent.filter(({ method, url }) => method === 'GET' && !url.startsWith('/network/assets')).map(({ url }) => url)).toEqual([]);
});
