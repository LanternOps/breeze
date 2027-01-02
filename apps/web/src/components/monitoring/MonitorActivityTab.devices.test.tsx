import { i18n, loadLocale } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetch: vi.fn(), scriptTargets: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: h.fetch,
  registerOrgIdProvider: vi.fn(),
}));
// The dialog itself is not under test: what it is opened for is.
vi.mock('../devices/useScriptRun', () => ({ useScriptRun: () => ({ open: h.scriptTargets, dialogs: null }) }));
vi.mock('../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import MonitorActivityTab from './MonitorActivityTab';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [A, B, C] = [id(1), id(2), id(3)];
const covered = (deviceId: string, deviceName: string, extra: Record<string, unknown> = {}) => ({
  deviceId, deviceName, enabled: true, sourcePolicyId: null, lastState: 'ok', openSince: null, episodesInWindow: 0,
  escalatedAt: null, escalationAlertId: null, responsesPaused: false, ...extra,
});
const DEVICES = [
  covered(A, 'alpha'),
  covered(B, 'bravo', { lastState: 'breach', escalatedAt: '2026-09-13T09:00:00Z', responsesPaused: true, episodesInWindow: 3, sourcePolicyId: 'cp-1' }),
  covered(C, 'charlie', { lastState: 'unknown', enabled: false }),
];
const option = (deviceId: string, hostname: string, osType: string, status: string, siteName: string) => ({
  id: deviceId, hostname, displayName: null, osType, status, maintenanceUntil: null, siteId: `s-${siteName}`, siteName,
});
const OPTIONS = [
  option(A, 'alpha', 'windows', 'online', 'Main office'),
  option(B, 'bravo', 'linux', 'offline', 'Warehouse'),
  option(C, 'charlie', 'windows', 'online', 'Warehouse'),
];
const SITES = [
  { id: 's-Main office', name: 'Main office', orgId: 'o-1', orgName: 'Contoso' },
  { id: 's-Warehouse', name: 'Warehouse', orgId: 'o-1', orgName: 'Contoso' },
];
const grant = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) },
} as never);
const ALL = ['alerts:read', 'alerts:write', 'devices:read', 'devices:execute', 'scripts:execute', 'scripts:read', 'sites:read'];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let options: () => Promise<Response>;
let devices: ReturnType<typeof covered>[];
/** Undefined: an older server, which does not say whether there are more. */
let hasMore: boolean | undefined;
/** GET /orgs/sites without an organization: every site with whose it is. */
let sites: () => Response;

beforeEach(() => {
  window.history.replaceState(null, '', '/alerts/monitors/m1#activity');
  window.localStorage.clear();
  grant(...ALL);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  devices = DEVICES;
  hasMore = undefined;
  sites = () => json({ data: SITES, pagination: { total: SITES.length } });
  options = async () => json({ data: OPTIONS, page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '' } });
  h.fetch.mockReset();
  h.scriptTargets.mockReset();
  h.fetch.mockImplementation(async (url: string) => {
    if (url === '/monitor-definitions/m1/devices') return json({ data: devices, hasMore });
    if (url.startsWith('/devices/options')) return options();
    if (url.startsWith('/orgs/sites')) return sites();
    return json({ data: [] });
  });
});

const open = async () => {
  render(<MonitorActivityTab monitorId="m1" />);
  return screen.findByTestId('monitor-devices-list-table');
};
/** The list once it is known whose each device is: then it has every action of the Devices list. */
const openSettled = async () => {
  await open();
  await waitFor(() => expect(screen.getByTestId('monitor-devices-list-table')).toHaveTextContent('Contoso'));
  return screen.getByTestId('monitor-devices-list-table');
};
/** The monitor's own read, of every organization; the filter choices of the device list read the header's sites. */
const ownerReads = () => h.fetch.mock.calls.filter(([url, init]) =>
  String(url).startsWith('/orgs/sites') && (init as { skipOrgIdInjection?: boolean } | undefined)?.skipOrgIdInjection);
const names = () => ['alpha', 'bravo', 'charlie'].filter((name) => within(screen.getByTestId('monitor-devices-list')).queryAllByRole('link', { name }).length > 0);

describe('the devices of a monitor are the shared device list (#14958)', () => {
  it('each device opens its record and carries the state of the monitor, its own status and its site', async () => {
    const table = within(await openSettled());
    expect(table.getByRole('link', { name: 'bravo' })).toHaveAttribute('href', `/devices/${B}`);
    expect(table.getByTestId(`monitor-activity-state-${B}`)).toHaveTextContent('Breach');
    expect(table.getByTestId(`monitor-activity-state-${C}`)).toHaveTextContent('Disabled');
    expect(table.getByText('Offline')).toBeInTheDocument();
    expect(table.getAllByText('Warehouse')).toHaveLength(2);
    expect(table.getByRole('link', { name: 'Open policy' })).toHaveAttribute('href', '/configuration-policies/cp-1');
  });

  it('the status of the device stands beside the state of the monitor, before what the action of the row may cover', async () => {
    const table = within(await openSettled());
    const heads = table.getAllByRole('columnheader').map((th) => th.textContent!.trim());
    expect(heads.slice(heads.indexOf('State'), heads.indexOf('State') + 3)).toEqual(['State', 'Status', 'Open since']);
    expect(heads.filter((head) => head === 'Status')).toHaveLength(1);
  });

  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const)('names the two states apart in %s', async (locale) => {
    await loadLocale(locale);
    const t = i18n.getFixedT(locale);
    expect(t('monitoring:activity.columns.state')).not.toBe(t('devices:deviceList.tableColumns.status'));
  });

  it('devices in breach come first', async () => {
    const table = within(await open());
    const links = table.getAllByRole('link').map((el) => el.textContent).filter((name) => ['alpha', 'bravo', 'charlie'].includes(name!));
    expect(links).toEqual(['bravo', 'alpha', 'charlie']);
  });

  it('a one-click filter leaves the devices in breach, and the link keeps it', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Breach' }));
    await waitFor(() => expect(names()).toEqual(['bravo']));
    expect(window.location.hash).toMatch(/^#activity&/);
    expect(window.location.hash).toContain('filters');
  });

  it('the search finds a device by its name or its site', async () => {
    await open();
    const box = screen.getByRole('textbox', { name: 'Search devices by name or site' });
    fireEvent.change(box, { target: { value: 'ware' } });
    await waitFor(() => expect(names()).toEqual(['bravo', 'charlie']));
    fireEvent.change(box, { target: { value: 'nothing-like-it' } });
    await waitFor(() => expect(names()).toEqual([]));
    expect(screen.getAllByRole('button', { name: /clear/i }).length).toBeGreaterThan(0);
    expect(screen.queryByText('No devices are covered by this monitor yet.')).toBeNull();
  });

  it('a filter set on a later page shows what matches, from the first page on', async () => {
    window.history.replaceState(null, '', '/alerts/monitors/m1#activity&devices-list.page=2');
    const many = Array.from({ length: 60 }, (_, i) => covered(`00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, `host-${String(i).padStart(2, '0')}`));
    grant('alerts:read');
    h.fetch.mockImplementation(async () => json({ data: [...many, DEVICES[1]] }));
    const table = within(await open());
    expect(table.getByRole('link', { name: 'host-59' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Breach' }));
    await waitFor(() => expect(names()).toEqual(['bravo']));
    expect(window.location.hash).not.toContain('page');
  });

  /** The device ids that Run script hands to its dialog. */
  const runScriptOnAll = async () => {
    // Ticks come once it is known whose the devices are.
    const all = await within(screen.getByTestId('monitor-devices-list-table')).findByRole('checkbox', { name: 'Select all on this page' });
    if (!(all as HTMLInputElement).checked) fireEvent.click(all);
    fireEvent.click(await screen.findByRole('button', { name: /run script/i }));
    await waitFor(() => expect(h.scriptTargets).toHaveBeenCalled());
    return (h.scriptTargets.mock.calls.at(-1)![0] as { id: string }[]).map((device) => device.id);
  };

  it('Run script gets the ticked devices, and after filtering only those that match', async () => {
    await open();
    expect((await runScriptOnAll()).sort()).toEqual([A, B, C]);
    fireEvent.click(screen.getByRole('button', { name: 'Breach' }));
    await waitFor(() => expect(names()).toEqual(['bravo']));
    expect(await runScriptOnAll()).toEqual([B]);
  });

  describe('two customers that each have a site "HQ"', () => {
    const HQ = [
      { id: 's-hq1', name: 'HQ', orgId: 'o-1', orgName: 'Contoso' },
      { id: 's-hq2', name: 'HQ', orgId: 'o-2', orgName: 'Fabrikam' },
    ];
    const siteFilter = (id: string) => `devices.filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field: 'site', operator: 'in', value: [id] }] })!)}`;
    beforeEach(() => {
      sites = () => json({ data: HQ, pagination: { total: 2 } });
      options = async () => json({
        data: [
          { ...OPTIONS[0], siteId: 's-hq1', siteName: 'HQ' }, { ...OPTIONS[1], siteId: 's-hq2', siteName: 'HQ' }, { ...OPTIONS[2], siteId: 's-hq2', siteName: 'HQ' },
        ],
        page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '' },
      });
    });

    it('one of them is chosen by its id: only its devices are listed, and only they get the script', async () => {
      window.history.replaceState(null, '', `/alerts/monitors/m1#activity&${siteFilter('s-hq2')}`);
      await open();
      expect(names()).toEqual(['bravo', 'charlie']);
      await waitFor(() => expect(screen.getByTestId('monitor-devices-filter')).toHaveTextContent('HQ (Fabrikam)'));
      expect((await runScriptOnAll()).sort()).toEqual([B, C]);
    });

    it('each device says whose it is', async () => {
      const table = within(await openSettled());
      expect(table.getByRole('columnheader', { name: /^Organization/ })).toBeInTheDocument();
      expect(table.getAllByText('Contoso')).toHaveLength(1);
      expect(table.getAllByText('Fabrikam')).toHaveLength(2);
      // Of every organization, whichever the header shows.
      expect(ownerReads()).toHaveLength(1);
    });

    it('when the organizations cannot be read, that is said, and software is not offered across them', async () => {
      sites = () => json({}, 500);
      await open();
      expect(await screen.findByTestId('monitor-devices-orgs-failed')).toBeInTheDocument();
      fireEvent.click(within(screen.getByTestId('monitor-devices-list-table')).getByRole('checkbox', { name: 'Select all on this page' }));
      expect(await screen.findByRole('button', { name: /run script/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /deploy software/i })).toBeNull();
      sites = () => json({ data: HQ, pagination: { total: 2 } });
      fireEvent.click(screen.getByTestId('monitor-devices-orgs-retry'));
      expect((await screen.findAllByText('Contoso')).length).toBeGreaterThan(0);
      // What was ticked before does not stand for devices of one organization.
      expect(within(screen.getByTestId('monitor-devices-list-table')).getByRole('checkbox', { name: 'Select all on this page' })).not.toBeChecked();
    });
  });

  it('a monitor of one organization asks for no organizations', async () => {
    render(<MonitorActivityTab monitorId="m1" orgId="o-1" />);
    const table = within(await screen.findByTestId('monitor-devices-list-table'));
    expect(table.queryByRole('columnheader', { name: /^Organization/ })).toBeNull();
    expect(ownerReads()).toHaveLength(0);
  });

  describe('a device that was removed', () => {
    beforeEach(() => {
      options = async () => json({ data: OPTIONS.slice(0, 2), page: { nextCursor: null, returned: 2, total: 2, hasMore: false, observedAt: '' } });
    });

    it('is listed apart as removed or not available, without a tick and without device actions', async () => {
      const table = within(await open());
      expect(table.queryByRole('link', { name: 'charlie' })).toBeNull();
      const apart = within(screen.getByTestId('monitor-devices-unavailable'));
      expect(apart.getByRole('heading', { name: 'Removed or not available (1)' })).toBeInTheDocument();
      expect(apart.getAllByRole('link', { name: 'charlie' }).length).toBeGreaterThan(0);
      expect(apart.queryByRole('checkbox')).toBeNull();
      expect(apart.getAllByRole('button', { name: 'Show episodes' }).length).toBeGreaterThan(0);
      // Its one action is of the monitor: there is no menu with those of a device.
      expect(apart.queryByRole('button', { name: 'Actions for charlie' })).toBeNull();
    });

    it('is never handed to Run script', async () => {
      await open();
      expect((await runScriptOnAll()).sort()).toEqual([A, B]);
    });

    it('follows the filter as the others do', async () => {
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Breach' }));
      await waitFor(() => expect(names()).toEqual(['bravo']));
      expect(screen.queryByTestId('monitor-devices-unavailable')).toBeNull();
    });
  });

  it('while it is not known which devices are still there, none can be ticked', async () => {
    options = async () => json({}, 500);
    const table = within(await open());
    expect(table.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByTestId('monitor-devices-unavailable')).toBeNull();
    expect(screen.getByTestId('monitor-devices-facts-failed')).toHaveTextContent('No action can be run on them until then.');
  });

  it('says that the list may not be complete when the answer is as long as it can be (1,001 devices)', async () => {
    grant('alerts:read');
    devices = Array.from({ length: 1001 }, (_, i) => covered(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, `host-${i}`)).slice(0, 1000);
    await open();
    expect(screen.getByTestId('monitor-devices-limit')).toHaveTextContent('This list may not be complete');
  }, 20_000);

  it('says so as well for a short answer when the server has more devices than it looked at', async () => {
    hasMore = true;
    await open();
    expect(screen.getByTestId('monitor-devices-limit')).toHaveTextContent('at most 1,000 devices');
  });

  it('says nothing of the kind when the server has no more, however long the answer is', async () => {
    grant('alerts:read');
    hasMore = false;
    devices = Array.from({ length: 1000 }, (_, i) => covered(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, `host-${i}`));
    await open();
    expect(screen.queryByTestId('monitor-devices-limit')).toBeNull();
  }, 20_000);

  it('does not say that no device is covered while there are devices that were not looked at', async () => {
    hasMore = true;
    devices = [];
    render(<MonitorActivityTab monitorId="m1" />);
    expect(await screen.findByTestId('monitor-activity-empty')).toHaveTextContent('None of the first 1,000 devices');
    expect(screen.queryByText('No devices are covered by this monitor yet.')).toBeNull();
  });

  describe('when the server says whose device it is', () => {
    beforeEach(() => {
      devices = [covered(A, 'alpha', { orgId: 'o-1' }), covered(B, 'bravo', { orgId: 'o-2' }), covered(C, 'charlie', { orgId: 'o-2' })];
      hasMore = false;
      useOrgStore.setState({ organizations: [{ id: 'o-1', name: 'Contoso' }, { id: 'o-2', name: 'Fabrikam' }] } as never);
    });
    const askedForSites = () => ownerReads().length > 0;

    it('each device names its organization without a read of all sites, also for a person who may not read sites', async () => {
      grant(...ALL.filter((p) => p !== 'sites:read'));
      const table = within(await open());
      expect(table.getByRole('columnheader', { name: /^Organization/ })).toBeInTheDocument();
      expect(table.getAllByText('Contoso')).toHaveLength(1);
      expect(table.getAllByText('Fabrikam')).toHaveLength(2);
      expect(askedForSites()).toBe(false);
    });

    it('asks for the sites only when a name is missing, and a failure does not take the organization from the devices', async () => {
      useOrgStore.setState({ organizations: [{ id: 'o-1', name: 'Contoso' }] } as never);
      sites = () => json({}, 500);
      const table = within(await open());
      expect(await screen.findByTestId('monitor-devices-orgs-failed')).toBeInTheDocument();
      expect(askedForSites()).toBe(true);
      // Of one organization, and that is known without its name: software is offered.
      fireEvent.click(table.getByRole('checkbox', { name: /bravo/ }));
      expect(await screen.findByRole('button', { name: /deploy software/i })).toBeInTheDocument();
    });

    it('does not ask for them while the organizations are still being read', async () => {
      useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: null } as never);
      await open();
      expect(askedForSites()).toBe(false);
    });
  });

  it('says nothing of the kind for a shorter answer', async () => {
    await open();
    expect(screen.queryByTestId('monitor-devices-limit')).toBeNull();
  });

  it('without alerts:write no row offers to reset the escalation', async () => {
    grant(...ALL.filter((p) => p !== 'alerts:write'));
    const table = within(await openSettled());
    fireEvent.click(table.getByTestId(`monitor-devices-list-menu-agent:${B}`));
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /reset escalation/i })).toBeNull();
    expect(table.getByTestId(`monitor-activity-escalated-${B}`)).toBeInTheDocument();
  });

  it('without devices:read the monitor state is still listed, and no device is asked for', async () => {
    grant(...ALL.filter((p) => p !== 'devices:read'));
    const table = within(await open());
    expect(table.getByTestId(`monitor-activity-state-${B}`)).toHaveTextContent('Breach');
    expect(table.queryByRole('columnheader', { name: /^Status/ })).toBeNull();
    expect(h.fetch.mock.calls.some(([url]) => String(url).startsWith('/devices/options'))).toBe(false);
  });

  it('a failed read of the device facts is said, keeps the list, and Retry brings them', async () => {
    options = async () => json({}, 500);
    const table = within(await open());
    expect(table.getByTestId(`monitor-activity-state-${B}`)).toBeInTheDocument();
    options = async () => json({ data: OPTIONS, page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '' } });
    fireEvent.click(screen.getByTestId('monitor-devices-facts-retry'));
    expect(await screen.findAllByText('Offline')).not.toHaveLength(0);
    expect(screen.queryByTestId('monitor-devices-facts-failed')).toBeNull();
  });
});
