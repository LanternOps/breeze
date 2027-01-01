/** Monitoring with All organizations: which reads each tab starts, and whose assets an action changes. */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetworkAssetListRow } from '@breeze/shared';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useOrgStore } from '@/stores/orgStore';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import { encodeListFilter } from '../shared/list';
import { asset, DEPOT, HQ, ofB, ORG, ORG_B, signIn, startServer, type SentRequest } from './allOrgsTestServer';
import { MONITORING_TABS } from './monitoringHash';
import MonitoringPage from './MonitoringPage';
import ToastContainer from '../shared/Toast';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: navigate }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
giveTabsRoom();

const TEMPLATES = [
  { id: 'tpl-1', name: 'Cisco Core', vendor: 'Cisco', deviceClass: 'Switch', oidCount: 24, oids: [], source: 'builtin' },
  { id: 'tpl-2', name: 'Edge Custom', vendor: 'Juniper', deviceClass: 'Router', oidCount: 12, oids: [], source: 'custom' },
];
const check = (id: string, orgId: string, assetId: string) => ({
  id, orgId, assetId, name: `Check ${id}`, monitorType: 'icmp_ping', target: '192.0.2.1', config: {}, pollingInterval: 60, timeout: 5, isActive: true,
  lastChecked: null, lastStatus: 'online', lastResponseMs: 3, lastError: null, consecutiveFailures: 0, managedByMonitorId: null, retiredAt: null, createdAt: '', updatedAt: '',
});

let rows: NetworkAssetListRow[];
let more: (request: SentRequest) => { status?: number; body: unknown } | undefined;
let server: ReturnType<typeof startServer>;

beforeEach(() => {
  navigate.mockClear();
  signIn(null);
  rows = [asset('a1'), asset('a2', { monitoring: 'none' }), ofB('b1'), ofB('b2', { approvalStatus: 'pending', monitoring: 'none' })];
  more = () => undefined;
  server = startServer(() => rows, (request) => {
    const own = more(request);
    if (own) return own;
    if (request.method !== 'GET') return { body: { success: true } };
    const path = request.url.split('?')[0]!;
    if (path === '/snmp/templates') return { body: { data: TEMPLATES } };
    if (path.startsWith('/snmp/templates/')) return { body: { data: TEMPLATES.find(({ id }) => path.endsWith(id)) } };
    if (path === '/monitor-definitions/conversion/network-checks') return { body: { items: [] } };
    if (request.url.startsWith('/snmp/dashboard')) return { body: { data: { templateUsage: [] } } };
    if (request.url.startsWith('/monitors?assetId=b1')) return { body: { data: [check('m1', ORG_B, 'b1')] } };
    return undefined;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = (address = '/monitoring#assets') => {
  window.history.replaceState(null, '', address);
  return render(<><MonitoringPage /><ToastContainer /></>);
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
const NEEDS_NONE = /^\/(network\/assets(\/summary)?(\?|$)|snmp\/templates(\/|$)|snmp\/oids|monitors\?assetId=)/;
const asksForNoOrganization = (also = /(?!)/) => {
  for (const { method, url, headers } of server.whileAll()) {
    if (method === 'GET' && !also.test(url)) expect(url).toMatch(NEEDS_NONE);
    expect(url).not.toMatch(/orgId/i);
    expect([...headers.keys()].filter((name) => /org/i.test(name))).toEqual([]);
  }
};
const showsTab = async (tab: string) => {
  if (tab === 'results') {
    expect(within(screen.getByRole('tabpanel')).getByTestId('org-required-state')).toHaveTextContent('Choose an organization to see this tab');
    return;
  }
  if (tab === 'assets') await rowOf('b1');
  else await screen.findAllByText('Edge Custom');
  expect(screen.queryByTestId('org-required-state')).toBeNull();
};
const go = async (step: () => void) => {
  await act(async () => {
    const moved = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
    step();
    await moved;
  });
  await settle();
};

/** The row of the template 'Edge Custom', and the Delete in its menu. */
const customTemplate = () => within(within(screen.getByTestId('snmp-templates-table')).getByText('Edge Custom').closest('tr')!);
const templateDelete = async () => {
  fireEvent.click(customTemplate().getByTestId(/^snmp-templates-menu-/));
  return screen.findByTestId(/^snmp-templates-action-delete-/);
};

describe('the first load', () => {
  it('lists the monitored assets of every customer, each with its organization and site', async () => {
    open();
    const row = within(await rowOf('b1'));
    for (const link of row.getAllByRole('link', { name: 'Fabrikam' })) expect(link).toHaveAttribute('href', expect.stringContaining(ORG_B));
    for (const link of row.getAllByRole('link', { name: 'Depot' })) expect(link).toHaveAttribute('href', expect.stringContaining(DEPOT));
    expect(rowIds().sort()).toEqual(['a1', 'b1']);
    await settle();
    expect(server.urls().sort()).toEqual(['/network/assets/summary', '/network/assets?monitored=true']);
    asksForNoOrganization();
  });

  it('the tiles count every customer, and press as a filter without an organization', async () => {
    open();
    await rowOf('b1');
    await waitFor(() => expect(screen.getByTestId('network-assets-tile-active')).toHaveTextContent('2'));
    press('network-assets-tile-paused');
    await waitFor(() => expect(rowIds()).toEqual([]));
    asksForNoOrganization();
  });

  it('results: asks for an organization in its tab, and reads nothing', async () => {
    open('/monitoring#results');
    await screen.findByTestId('org-required-state');
    await showsTab('results');
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    await settle();
    expect(server.sent).toEqual([]);
  });

  it('templates: lists them, and does not ask which devices use them', async () => {
    open('/monitoring#templates');
    await showsTab('templates');
    await settle();
    expect(server.urls(/dashboard/)).toEqual([]);
    asksForNoOrganization();
  });

  it.each(['assets', 'results'])('%s: a person without any organization is asked for one, and nothing is read', async (tab) => {
    signIn(null, undefined, []);
    open(`/monitoring?assetId=${tab === 'results' ? 'b1' : ''}#${tab}`);
    expect(await screen.findByTestId('org-required-state')).toBeInTheDocument();
    await settle();
    expect(server.sent).toEqual([]);
  });

  it.each(['assets', 'results'])('%s: reads nothing before the header knows its organization', async (tab) => {
    useOrgStore.setState({ allOrgs: false, organizations: [], organizationsLoaded: false } as never);
    open(`/monitoring#${tab}`);
    await settle();
    expect(server.sent).toEqual([]);
    expect(screen.queryByTestId('org-required-state')).toBeNull();
  });

  it.each(['assets', 'results'])('%s: says so when the organizations could not be read', async (tab) => {
    useOrgStore.setState({ allOrgs: false, organizations: [], organizationsLoaded: false, error: 'down' } as never);
    open(`/monitoring#${tab}`);
    await settle();
    expect(screen.getByTestId('org-load-failed-state')).toBeInTheDocument();
    expect(server.sent).toEqual([]);
  });
});

describe('a switch in the header, and Back and Forward', () => {
  it.each(MONITORING_TABS)('%s: one organization, all, and another one', async (tab) => {
    signIn(ORG);
    open(`/monitoring#${tab}`);
    await settle();
    expect(screen.queryByTestId('org-required-state')).toBeNull();

    await choose(null);
    await settle();
    await showsTab(tab);
    asksForNoOrganization();

    const before = server.sent.length;
    await choose(ORG_B);
    await settle();
    expect(screen.queryByTestId('org-required-state')).toBeNull();
    const after = server.sent.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter(({ url }) => url.includes(ORG))).toEqual([]);
    if (tab === 'assets') expect(rowIds()).toEqual(['b1']);
    if (tab === 'templates') expect(screen.getAllByText('Edge Custom').length).toBeGreaterThan(0);
  });

  it('goes through the tabs and back without a read that needs an organization', async () => {
    open();
    await rowOf('b1');
    for (const name of ['SNMP Templates', 'Results']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      await settle();
    }
    for (let i = 0; i < 6 && !/^#assets/.test(window.location.hash); i++) await go(() => window.history.back());
    expect(window.location.hash).toMatch(/^#assets/);
    await showsTab('assets');
    await go(() => window.history.forward());
    await showsTab('templates');
    asksForNoOrganization();
  });

  it('a site chooses its organization first: no read of all customers before', async () => {
    open(`/monitoring#assets&site=${DEPOT}`);
    await waitFor(() => expect(useOrgStore.getState().currentOrgId).toBe(ORG_B));
    await rowOf('b1');
    expect(server.whileAll().map(({ url }) => url)).toEqual([`/orgs/sites/${DEPOT}`]);
    for (const url of server.urls(/^\/network\/assets\?/)) {
      expect(Object.fromEntries(new URLSearchParams(url.split('?')[1]))).toMatchObject({ orgId: ORG_B, siteId: DEPOT });
    }
  });
});

describe('a switch from the header or the prompt, which draws the page anew', () => {
  /** The page as the switch leaves it: the hash it keeps on the address it has. */
  const redraw = async (view: ReturnType<typeof open>, orgId: string | null) => {
    await choose(orgId);
    const kept = orgSwitchKeptHash();
    view.unmount();
    const { pathname, search } = window.location;
    navigate.mockClear();
    return open(`${pathname}${search}${kept ? `#${kept.replace(/^#/, '')}` : ''}`);
  };
  const selected = () => screen.getByRole('tab', { selected: true }).textContent;

  it('the prompt of Results leads to the results of the organization', async () => {
    const view = open('/monitoring#results&checkStatus=offline');
    await showsTab('results');
    await redraw(view, ORG_B);
    await settle();
    expect(selected()).toBe('Results');
    expect(server.urls(/^\/monitors/).at(-1)).toBe(`/monitors?orgId=${ORG_B}`);
    asksForNoOrganization();
  });

  it('the address of the add form opens it in the organization', async () => {
    const view = open('/monitoring#add-network-asset');
    await rowOf('b1');
    await redraw(view, ORG_B);
    expect(await screen.findByTestId('asset-label')).toBeInTheDocument();
  });

  it.each(['cleared', 'not cleared'])('an asset that was %s does not come back with the organization', async (how) => {
    const view = open('/monitoring?assetId=b1#checks');
    await screen.findAllByText('Check m1');
    if (how === 'cleared') fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await redraw(view, ORG);
    await settle();
    expect(selected()).toBe('Results');
    expect(window.location.search).toBe('');
    expect(navigate).not.toHaveBeenCalled();
    expect(server.urls(/^\/monitors/).at(-1)).toBe(`/monitors?orgId=${ORG}`);
  });

  it('the asset stays while the header chooses its first organization', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false } as never);
    open('/monitoring?assetId=b1#checks');
    await settle();
    await act(async () => signIn(ORG_B));
    await settle();
    expect(window.location.search).toBe('?assetId=b1');
    expect(screen.getAllByText('Check m1')).not.toHaveLength(0);
  });

  it('a check started before the switch reads nothing after it', async () => {
    signIn(ORG);
    more = ({ url }) => (url.startsWith('/monitors?') ? { body: { data: [check('m1', ORG, 'a1')] } } : undefined);
    const view = open('/monitoring#results');
    await screen.findAllByText('Check m1');
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(screen.getAllByText('Run check now')[0]!); });
      view.unmount();
      useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    } finally {
      vi.useRealTimers();
    }
    expect(server.whileAll()).toEqual([]);
  });

  it('a template deleted before the switch reads nothing after it', async () => {
    signIn(ORG);
    open('/monitoring#templates');
    await screen.findAllByText('Edge Custom');
    await waitFor(() => expect(customTemplate().getByText('0')).toBeInTheDocument());
    let release = () => {};
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') await new Promise<void>((resolve) => { release = resolve; });
      return real(input, init);
    }));
    fireEvent.click(await templateDelete());
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Template' }));
    await choose(null);
    const before = server.sent.length;
    await act(async () => release());
    await settle();
    // Past the held DELETE only the templates, for the page that is drawn now.
    const after = server.sent.slice(before).filter(({ method }) => method === 'GET').map(({ url }) => url);
    expect(after.filter((url) => url !== '/snmp/templates' && url !== '/snmp/templates/tpl-1')).toEqual([]);
  });
});

describe('the results of one asset', () => {
  it('lists its checks without an organization; clearing the asset asks for one, and New check forgets it', async () => {
    open('/monitoring?assetId=b1#checks');
    expect(await screen.findAllByText('Check m1')).not.toHaveLength(0);
    await settle();
    expect(server.urls()).toEqual(['/monitors?assetId=b1']);
    expect(screen.getAllByRole('link', { name: 'Open network asset' })[0]).toHaveAttribute('href', '/devices/network/b1');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await showsTab('results');
    expect(screen.queryByText('Check m1')).toBeNull();
    await settle();
    expect(server.sent).toHaveLength(1);
    press('monitoring-page-new-check');
    expect(navigate).toHaveBeenLastCalledWith('/alerts/monitors/new#kind=network_check');
  });

  it('a refresh that a check started before the asset was cleared reads nothing', async () => {
    open('/monitoring?assetId=b1#checks');
    await screen.findAllByText('Check m1');
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(screen.getAllByText('Run check now')[0]!); });
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    } finally {
      vi.useRealTimers();
    }
    expect(server.sent.map(({ method, url }) => `${method} ${url}`)).toEqual(['GET /monitors?assetId=b1', 'POST /monitors/m1/check']);
  });
});

describe('Add network asset', () => {
  it('is there, disabled, and says why', async () => {
    open();
    const button = await screen.findByTestId('monitoring-page-add-network-asset');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Choose an organization to add a network asset');
    fireEvent.click(button);
    expect(screen.queryByTestId('asset-label')).toBeNull();
    expect(window.location.hash).toMatch(/^#assets/);
  });

  it('its address opens the Assets tab and says the same; with an organization it opens the form', async () => {
    open('/monitoring#add-network-asset');
    await rowOf('b1');
    expect(screen.getByTestId('monitoring-add-needs-org')).toHaveTextContent('Choose an organization to add a network asset');
    expect(screen.queryByTestId('asset-label')).toBeNull();
    asksForNoOrganization();
    await choose(ORG_B);
    expect(await screen.findByTestId('asset-label')).toBeInTheDocument();
    expect(screen.queryByTestId('monitoring-add-needs-org')).toBeNull();
    expect(screen.getByTestId('monitoring-page-add-network-asset')).not.toHaveAttribute('aria-disabled');
  });
});

describe('Templates', () => {
  it('the use is unknown and says what to do; Delete stays disabled with its reason', async () => {
    open('/monitoring#templates');
    await showsTab('templates');
    expect(customTemplate().getByText('Unknown')).toBeInTheDocument();
    expect(customTemplate().getByText(/Choose an organization to see it/)).toBeInTheDocument();
    const del = await templateDelete();
    expect(del).toHaveAttribute('aria-disabled', 'true');
    expect(del).toHaveTextContent('Choose an organization to see who uses this template before you delete it');
    expect(screen.queryByTestId('snmp-templates-usage-error')).toBeNull();
  });

  it('opens a template without an organization', async () => {
    open('/monitoring#templates');
    await showsTab('templates');
    fireEvent.click(customTemplate().getByTestId(/^snmp-templates-inline-open-/));
    await waitFor(() => expect(screen.getByRole('textbox', { name: /^name/i })).toHaveValue('Edge Custom'));
    await settle();
    expect(screen.queryByTestId('org-required-state')).toBeNull();
    asksForNoOrganization();
  });

  it('with one organization the use is read again, and a refused delete says why', async () => {
    more = ({ method }) => (method === 'DELETE' ? { status: 409, body: { error: 'raw text', code: 'TEMPLATE_IN_USE' } } : undefined);
    open('/monitoring#templates');
    await showsTab('templates');
    await choose(ORG_B);
    await waitFor(() => expect(customTemplate().getByText('0')).toBeInTheDocument());
    expect(server.urls(/dashboard/)).toEqual([`/snmp/dashboard?orgId=${ORG_B}`]);
    fireEvent.click(await templateDelete());
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Template' }));
    expect(await screen.findByText(/"Edge Custom" was not deleted: SNMP devices still use it/)).toBeInTheDocument();
  });
});

describe('the filter bar', () => {
  it('names the customer of each choice', async () => {
    const conditions = [
      { field: 'organization', operator: 'in', value: [ORG_B] },
      { field: 'site', operator: 'in', value: [DEPOT] },
      { field: 'network', operator: 'in', value: ['198.51.100.0/24'] },
    ] as const;
    open(`/monitoring#assets&filters=${encodeListFilter({ operator: 'AND', conditions: conditions.map((c) => ({ ...c, value: [...c.value] })) })}`);
    const bar = await screen.findByTestId('network-assets-filter');
    await waitFor(() => expect(bar).toHaveTextContent('Depot, Fabrikam'));
    expect(bar).toHaveTextContent('198.51.100.0/24, Fabrikam');
    expect(bar).toHaveTextContent(/Organization.*Fabrikam/);
    expect(bar).not.toHaveTextContent('Unknown');
  });
});

describe('the actions of a row of the second customer', () => {
  const openMenu = async (id: string) => {
    fireEvent.click(within(await rowOf(id)).getByTestId(`network-row-menu-${id}`));
    return screen.findByTestId(`network-row-settings-${id}`);
  };

  it.each([
    ['pause', 'b1', '/monitoring/assets/b1/snmp', { isActive: false }],
    ['approve', 'b2', '/discovery/assets/b2/approve', undefined],
    ['dismiss', 'b2', '/discovery/assets/b2/dismiss', undefined],
  ])('%s goes by the asset, without an organization', async (action, id, url, body) => {
    open('/monitoring#assets&all=1');
    await openMenu(id);
    press(`network-row-${action}-${id}`);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({ method: 'PATCH', url, body });
    await settle();
    asksForNoOrganization();
  });

  it('disable asks first, and then goes by the asset', async () => {
    open();
    await openMenu('b1');
    press('network-row-disable-b1');
    expect(writes()).toEqual([]);
    fireEvent.click(await screen.findByTestId('network-row-disable-confirm'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({ method: 'PATCH', url: '/monitoring/assets/b1/snmp', body: { isActive: false } });
    await settle();
    asksForNoOrganization();
  });

  it('the settings are those of the asset', async () => {
    open();
    expect(await openMenu('b1')).toHaveAttribute('href', expect.stringMatching(/^\/devices\/network\/b1#/));
  });

  it('Open Web UI reads the asset and the agents of its site, never another customer', async () => {
    rows = [asset('a1'), ofB('b1', { webPages: [{ port: 443, scheme: 'https' }] as never })];
    more = ({ url }) => (url.startsWith('/discovery/assets/b1') ? { body: { data: {
      id: 'b1', hostname: 'host-b1', ipAddress: '192.0.2.9', assetType: 'router', approvalStatus: 'approved', openPorts: [], siteId: DEPOT, orgId: ORG_B,
      webPages: { state: 'found', pages: [{ port: 443, scheme: 'https' }] },
    } } } : undefined);
    open();
    fireEvent.click(within(await rowOf('b1')).getByTestId('network-row-open-web-ui-b1'));
    await waitFor(() => expect(server.urls(/^\/devices/).length).toBeGreaterThan(0));
    await settle();
    expect(server.urls(/^\/discovery/)).toContain('/discovery/assets/b1');
    for (const url of server.urls(/^\/devices/)) expect(new URLSearchParams(url.split('?')[1]).get('siteId')).toBe(DEPOT);
    expect(server.urls().filter((url) => url.includes(ORG) || url.includes(HQ))).toEqual([]);
    asksForNoOrganization(/^\/(devices|discovery\/assets\/b1)/);
  });

  it('a person who may only read has the settings and no action that writes', async () => {
    signIn(null, [{ resource: 'devices', action: 'read' }]);
    open();
    await openMenu('b1');
    for (const action of ['pause', 'disable']) expect(screen.queryByTestId(`network-row-${action}-b1`)).toBeNull();
  });
});
