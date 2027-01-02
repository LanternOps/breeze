import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { NetworkAssetFacts, NetworkAssetListRow, PrinterFleetRow } from '@breeze/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { sortPrinters } from '../monitoring/printers/oldPrinterRules';
import { row as printerRow, supply } from '../monitoring/printers/printerTestFixtures';
import { ObjectList } from '../shared/list/ObjectList';
import type { ListContext } from '../shared/list/types';
import { assetRowLabel, DEFAULT_ASSET_COLUMNS, networkAssetColumns, type NetworkAssetPage } from './networkAssetColumns';

vi.mock('../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

const NOW = new Date('2026-12-28T12:00:00Z');
const t = i18n.t.bind(i18n) as typeof i18n.t;

const facts = (over: Partial<NetworkAssetFacts> = {}): NetworkAssetFacts => ({
  label: null, hostname: 'sw-core', macAddress: '00:11:22:33:44:55', nicVendor: null, type: 'access_point',
  approvalStatus: 'approved', linkedDevice: { id: 'dev-1', name: 'NAS-01' }, profile: { id: 'prof-1', name: 'Nightly' },
  tags: ['lab', 'rack 2'], webPages: { pages: [], checked: false } as never,
  firstSeenAt: '2026-12-20T12:00:00Z', lastSeenAt: '2026-12-28T09:00:00Z',
  reachability: { state: 'responding', source: 'scan', observedAt: '2026-12-28T09:00:00Z' },
  monitoring: 'active', collection: 'collecting',
  snmp: { version: 'v2c', intervalSeconds: 300, lastPolledAt: '2026-12-28T11:00:00Z', isActive: true },
  checks: { total: 3, active: 2 },
  ...over,
});

const asset = (over: Partial<NetworkAssetListRow> = {}, factsOver: Partial<NetworkAssetFacts> = {}): NetworkAssetListRow => ({
  id: 'asset-1', name: 'Core switch', orgId: 'org-1', orgName: 'Contoso', siteId: 'site-1', siteName: 'HQ',
  ipAddress: '10.0.0.5', manufacturer: 'Cisco', model: 'C9200', facts: facts(factsOver), ...over,
});

const NOTHING: Partial<NetworkAssetFacts> = {
  hostname: null, macAddress: null, linkedDevice: null, profile: null, tags: [], lastSeenAt: null, reachability: null,
  monitoring: 'none', collection: 'not_configured', snmp: null, checks: { total: 0, active: 0 },
};

/** A printers row as wave 13 makes it. */
const printer = (over: Partial<PrinterFleetRow> = {}): NetworkAssetListRow => {
  const { assetId, name, orgId, orgName, siteId, siteName, ipAddress, manufacturer, model, ...facts } = printerRow(over);
  return { id: assetId, name, orgId, orgName, siteId, siteName, ipAddress, manufacturer, model, facts: null, printer: facts };
};

const column = (page: NetworkAssetPage, id: string, o?: Parameters<typeof networkAssetColumns>[2]) => {
  const found = networkAssetColumns(t, page, o).find((c) => c.id === id);
  if (!found) throw new Error(`${page} offers no column "${id}"`);
  return found;
};
const cell = (row: NetworkAssetListRow, id: string, page: NetworkAssetPage = 'monitoring', o?: Parameters<typeof networkAssetColumns>[2]) => {
  cleanup();
  return render(<div data-testid="cell">{column(page, id, o).cell(row)}</div>).getByTestId('cell');
};
/** A coloured chip: only a state that needs attention has one. */
const chip = (el: HTMLElement) => el.querySelector('.rounded-full');

const ASSET_COLUMNS = [
  'name', 'organization', 'site', 'type', 'ip', 'mac', 'manufacturer', 'model', 'approval', 'monitoring', 'collection',
  'reachability', 'snmp', 'checks', 'lastSeen', 'linkedDevice', 'profile', 'tags',
];
const NO_PERMISSIONS: ReadonlySet<string> = new Set();
const ALL: ListContext = { scope: 'all', orgId: null, permissions: NO_PERMISSIONS };
const ONE: ListContext = { scope: 'org', orgId: 'org-1', permissions: NO_PERMISSIONS };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('which columns a page has', () => {
  it.each(['discovery', 'monitoring'] as const)('%s offers every column of an asset and none of a printer', (page) => {
    expect(networkAssetColumns(t, page).map((c) => c.id)).toEqual(ASSET_COLUMNS);
  });

  it('Printers offers what the printers answer holds', () => {
    expect(networkAssetColumns(t, 'printers').map((c) => c.id).sort()).toEqual([
      'ip', 'lastReading', 'lowest', 'manufacturer', 'model', 'name', 'organization', 'pages', 'runsOut', 'site', 'supplies',
    ]);
  });

  it('starts each page with its own columns, Organization right after the name', () => {
    expect(DEFAULT_ASSET_COLUMNS).toEqual({
      discovery: ['name', 'organization', 'site', 'type', 'approval', 'reachability', 'lastSeen'],
      monitoring: ['name', 'organization', 'site', 'type', 'ip', 'monitoring', 'collection', 'reachability', 'snmp', 'checks'],
      printers: ['name', 'organization', 'site', 'supplies', 'lowest', 'runsOut', 'pages', 'lastReading'],
    });
  });

  it.each(['discovery', 'monitoring', 'printers'] as const)('%s: Organization only with All organizations, the name always', (page) => {
    const columns = networkAssetColumns(t, page);
    const absent = (ctx: ListContext) => columns.filter((c) => c.available?.(ctx) === false).map((c) => c.id);
    expect(absent(ALL)).toEqual([]);
    expect(absent(ONE)).toEqual(['organization']);
    expect(columns.filter((c) => c.locked).map((c) => c.id)).toEqual(['name']);
  });

  it('sorts by the keys of the contract; Reachability says why it does not', () => {
    const columns = networkAssetColumns(t, 'monitoring');
    const unsorted = columns.filter((c) => !c.sortKey);
    expect(unsorted.map((c) => c.id)).toEqual(['reachability', 'tags']);
    expect(columns.filter((c) => c.sortKey).every((c) => c.sortKey === c.id)).toBe(true);
    expect(column('discovery', 'reachability').sortDisabledReason).toBe(
      'Reachability is worked out when the list is read, so it cannot be sorted or filtered',
    );
  });

  it('names every column in words', () => {
    for (const page of ['discovery', 'printers'] as const) {
      for (const c of networkAssetColumns(t, page)) expect(c.label).not.toMatch(/columns\.|:/);
    }
  });
});

describe('the cells every page has', () => {
  it('Name links to the record, with the address below it', () => {
    const el = cell(asset(), 'name');
    expect(within(el).getByRole('link', { name: 'Core switch' })).toHaveAttribute('href', '/devices/network/asset-1');
    expect(el).toHaveTextContent('Core switch10.0.0.5');
  });

  it('Name does not repeat an address that is the name, and leaves out one that is not there', () => {
    expect(cell(asset({ name: '10.0.0.5' }), 'name')).toHaveTextContent(/^10\.0\.0\.5$/);
    expect(cell(asset({ ipAddress: null }), 'name')).toHaveTextContent(/^Core switch$/);
  });

  it('Organization and Site link to their records', () => {
    expect(within(cell(asset(), 'organization')).getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
    expect(within(cell(asset(), 'site')).getByRole('link', { name: 'HQ' })).toHaveAttribute('href', '/sites/site-1');
    expect(cell(asset({ siteName: null }), 'site')).toHaveTextContent('Not reported');
  });

  it('IP address, manufacturer and model show their value, or that none was reported', () => {
    for (const page of ['discovery', 'printers'] as const) {
      const full = page === 'printers' ? printer({ ipAddress: '10.0.0.5', manufacturer: 'Cisco', model: 'C9200' }) : asset();
      expect(cell(full, 'ip', page)).toHaveTextContent('10.0.0.5');
      expect(cell(full, 'manufacturer', page)).toHaveTextContent('Cisco');
      expect(cell(full, 'model', page)).toHaveTextContent('C9200');
      for (const id of ['ip', 'manufacturer', 'model']) {
        expect(cell({ ...full, ipAddress: null, manufacturer: null, model: '' }, id, page)).toHaveTextContent('Not reported');
      }
    }
  });
});

describe('the cells of an asset', () => {
  const bare = asset({}, NOTHING);

  it('Type in words, also one this version does not know', () => {
    expect(cell(asset(), 'type')).toHaveTextContent('Access Point');
    expect(cell(asset({}, { type: 'toaster' as never }), 'type')).toHaveTextContent('Unknown');
  });

  it('MAC address', () => {
    expect(cell(asset(), 'mac')).toHaveTextContent('00:11:22:33:44:55');
    expect(cell(bare, 'mac')).toHaveTextContent('Not reported');
  });

  it('Approval: a chip only while it waits', () => {
    const pending = cell(asset({}, { approvalStatus: 'pending' }), 'approval');
    expect(chip(pending)).toHaveTextContent('Pending');
    for (const [approvalStatus, words] of [['approved', 'Approved'], ['dismissed', 'Dismissed']] as const) {
      const el = cell(asset({}, { approvalStatus }), 'approval');
      expect(el).toHaveTextContent(words);
      expect(chip(el)).toBeNull();
    }
  });

  it('Monitoring in plain text', () => {
    for (const [monitoring, words] of [['active', 'Active'], ['paused', 'Paused'], ['none', 'Not monitored']] as const) {
      const el = cell(asset({}, { monitoring }), 'monitoring');
      expect(el).toHaveTextContent(words);
      expect(chip(el)).toBeNull();
    }
  });

  it.each([
    ['failing', 'Failing', 'destructive'], ['no_agent', 'No agent at the site', 'warning'], ['no_template', 'No template', 'warning'],
    ['partial', 'Partial', 'warning'], ['never_polled', 'Not polled yet', null], ['paused', 'Paused', null],
    ['collecting', 'Collecting', null], ['not_configured', 'Not configured', null],
  ] as const)('Collection %s reads "%s"', (collection, words, tone) => {
    const el = cell(asset({}, { collection }), 'collection');
    expect(el).toHaveTextContent(words);
    if (tone) expect(chip(el)!.className).toContain(tone);
    else expect(chip(el)).toBeNull();
  });

  it.each([
    ['network_check', 'network check'], ['probe', 'check now'], ['scan', 'scan'], ['unifi', 'UniFi'], ['snmp', 'SNMP'],
  ] as const)('Reachability by %s says state, source and age', (source, words) => {
    const el = cell(asset({}, { reachability: { state: 'not_responding', source, observedAt: '2026-12-28T09:00:00Z' } }), 'reachability');
    expect(el).toHaveTextContent(`Not responding · ${words} · 3 hours ago`);
  });

  it('Reachability that is unverified adds what was last known', () => {
    const lastKnown = { state: 'responding' as const, source: 'unifi', observedAt: '2026-12-25T12:00:00Z' };
    const el = cell(asset({}, { reachability: { state: 'unverified', source: null, observedAt: null, lastKnown } }), 'reachability');
    expect(el).toHaveTextContent('UnverifiedResponding · UniFi · 3 days ago');
  });

  it('Reachability without an observation claims none', () => {
    expect(cell(asset({}, { reachability: { state: 'unverified', source: null, observedAt: null } }), 'reachability')).toHaveTextContent(/^Unverified$/);
    expect(cell(bare, 'reachability')).toHaveTextContent('Not reported');
  });

  it('SNMP: version, interval and last poll; a paused enrollment says so; none is none', () => {
    expect(cell(asset(), 'snmp')).toHaveTextContent('SNMP v2c, every 5mLast poll 1 hour ago');
    const paused = cell(asset({}, { snmp: { version: 'v3', intervalSeconds: 90, lastPolledAt: null, isActive: false } }), 'snmp');
    expect(paused).toHaveTextContent('SNMP v3, every 1m 30s');
    expect(paused).toHaveTextContent('Paused');
    expect(paused).toHaveTextContent('Not polled yet');
    expect(cell(asset({}, { snmp: { version: null, intervalSeconds: null, lastPolledAt: null, isActive: true } }), 'snmp'))
      .toHaveTextContent('SNMP Not reported, every Not reported');
    expect(cell(bare, 'snmp')).toHaveTextContent(/^None$/);
  });

  it('Network checks: active of total', () => {
    expect(cell(asset(), 'checks')).toHaveTextContent('2 of 3 active');
    expect(cell(bare, 'checks')).toHaveTextContent(/^None$/);
  });

  it('Last seen; an asset never seen shows when it was added', () => {
    expect(cell(asset(), 'lastSeen')).toHaveTextContent(/^3 hours ago$/);
    expect(cell(bare, 'lastSeen')).toHaveTextContent(/^Never seen\. Added 8 days ago$/);
  });

  it('Linked device is a link, Profile and Tags are text', () => {
    expect(within(cell(asset(), 'linkedDevice')).getByRole('link', { name: 'NAS-01' })).toHaveAttribute('href', '/devices/dev-1');
    expect(cell(asset(), 'profile')).toHaveTextContent('Nightly');
    expect(cell(asset(), 'tags')).toHaveTextContent('labrack 2');
    for (const id of ['linkedDevice', 'profile', 'tags']) expect(cell(bare, id)).toHaveTextContent(/^None$/);
  });
});

describe('the cells of a printer', () => {
  const show = (over: Partial<PrinterFleetRow>, id: string, o?: { supplyHistoryMissing?: boolean }) => cell(printer(over), id, 'printers', o);

  it('Supplies draws a bar for each supply', () => {
    const el = show({ supplies: [supply({ instance: '1' }), supply({ instance: '2', label: 'Cyan', colorant: 'cyan' })] }, 'supplies');
    expect(within(el).getAllByTestId('mini-supply-bar')).toHaveLength(2);
  });

  it('Supplies says why there is nothing to read', () => {
    expect(show({ state: 'no_supply_data', supplies: [] }, 'supplies')).toHaveTextContent('No supply data');
    const silent = show({ state: 'not_reporting', stateReason: 'failing' }, 'supplies');
    expect(silent).toHaveTextContent('Not reporting since');
    expect(silent).toHaveTextContent('Polling is failing');
    expect(silent.innerHTML).not.toContain('printers.reason');
    expect(show({ state: 'not_reporting', stateReason: 'paused' }, 'supplies')).toHaveTextContent('Monitoring paused');
    const odd = show({ state: 'not_reporting', stateReason: 'brand_new_reason', lastPolledAt: null }, 'supplies');
    expect(odd).toHaveTextContent('Not reporting');
    expect(odd).not.toHaveTextContent('brand_new_reason');
    expect(show({ state: 'ok', supplies: [] }, 'supplies')).toHaveTextContent('Not reported');
  });

  it('Supplies of a printer that is not monitored offers to set it up, with no old bars', () => {
    const el = show({ assetId: 'p1', state: 'not_monitored' }, 'supplies');
    expect(within(el).getByTestId('printer-setup-p1')).toHaveAttribute('href', '/devices/network/p1#overview/settings/monitoring');
    expect(within(el).queryByTestId('mini-supply-bar')).toBeNull();
  });

  it('Supplies of a printer paused before it ever reported says so, and does not offer to set it up', () => {
    const el = show({ assetId: 'p1', state: 'not_monitored', stateReason: 'paused', supplies: [] }, 'supplies');
    expect(el).toHaveTextContent('Monitoring paused');
    expect(el).not.toHaveTextContent('Not monitored');
    expect(within(el).queryByTestId('printer-setup-p1')).toBeNull();
  });

  it('Lowest supply: the level, else what the printer says of its toner', () => {
    expect(show({ supplies: [supply({ percent: 60 }), supply({ instance: '2', label: 'Cyan', percent: 8 })] }, 'lowest')).toHaveTextContent('Cyan: 8 % left');
    const none = [supply({ percent: null, levelState: 'unknown' as never })];
    expect(show({ supplies: none, errors: ['noToner', 'lowToner'] }, 'lowest')).toHaveTextContent('Out of toner');
    expect(show({ supplies: none, errors: ['lowToner'] }, 'lowest')).toHaveTextContent('Low toner');
    expect(show({ supplies: none }, 'lowest')).toHaveTextContent('Not reported');
  });

  it('A printer that stopped reporting says which day its values are from', () => {
    const silent = { state: 'not_reporting' as const, lastPolledAt: '2025-11-03T12:00:00Z', supplies: [supply({ percent: 8, runsOutInDays: 4 })] };
    expect(show(silent, 'lowest')).toHaveTextContent(/As of .*2025/);
    expect(show(silent, 'runsOut')).toHaveTextContent(/~4 days.*As of .*2025/);
  });

  it('Runs out: the days with what they rest on, or why there are none', () => {
    const soon = show({ supplies: [supply({ runsOutInDays: 12, estimateBasis: { fromPercent: 40, toPercent: 20, spanDays: 20 } })] }, 'runsOut');
    expect(soon).toHaveTextContent('~12 days');
    expect(within(soon).getByTitle('40 % to 20 % over 20 days')).toBeInTheDocument();
    expect(show({ supplies: [supply({ runsOutInDays: 180, runsOutCapped: true })] }, 'runsOut')).toHaveTextContent('180+ days');
    expect(show({}, 'runsOut')).toHaveTextContent('Not reported (Needs at least 7 days of readings)');
    expect(show({ state: 'not_monitored', supplies: [] }, 'runsOut')).toHaveTextContent(/Not reported$/);
  });

  it('Runs out without the supply history says so, but only where a level could have given a date', () => {
    const missing = { supplyHistoryMissing: true };
    const words = 'The supply history is too long to read, so no run-out date is known';
    expect(show({}, 'runsOut', missing)).toHaveTextContent(words);
    expect(show({}, 'runsOut')).not.toHaveTextContent(words);
    expect(show({ state: 'not_monitored' }, 'runsOut', missing)).not.toHaveTextContent(words);
    expect(show({ supplies: [supply({ percent: null })] }, 'runsOut', missing)).not.toHaveTextContent(words);
    // Such a supply never gets a date, however many readings there are.
    expect(show({ supplies: [supply({ percent: null })] }, 'runsOut')).toHaveTextContent(/Not reported$/);
    expect(show({ supplies: [supply({ runsOutInDays: 3 })] }, 'runsOut', missing)).toHaveTextContent('~3 days');
  });

  it('Pages in 30 days: a count, at least a count, or none', () => {
    expect(show({ pages30d: 3214 }, 'pages')).toHaveTextContent(/^3,214$/);
    expect(show({ pages30d: 3214, pages30dPartial: true }, 'pages')).toHaveTextContent('≥ Readings do not cover the full 30 days: 3,214');
    expect(show({ pages30d: null }, 'pages')).toHaveTextContent('Not reported');
  });

  it('Last reading: its age, or never', () => {
    expect(show({ lastPolledAt: '2026-12-28T09:00:00Z' }, 'lastReading')).toHaveTextContent('3 hours ago');
    expect(show({ lastPolledAt: null }, 'lastReading')).toHaveTextContent('Never');
  });
});

describe('ordering printers in the browser', () => {
  const NAMES = ['Lobby', 'Annex', 'Shop', 'Vault', 'Bar', 'Dock', 'Hall'];
  const fleet = [
    printerRow({ name: 'Lobby', state: 'ok', supplies: [supply({ percent: 70 })] }),
    printerRow({ name: 'Annex', state: 'ok', supplies: [supply({ percent: 9 }), supply({ instance: '2', percent: 100 })] }),
    printerRow({ name: 'Shop', state: 'critical', supplies: [supply({ percent: null })] }),
    printerRow({ name: 'Vault', state: 'critical', supplies: [supply({ percent: 100 })] }),
    printerRow({ name: 'Bar', state: 'low', supplies: [supply({ percent: 12 })] }),
    printerRow({ name: 'Dock', state: 'not_monitored', supplies: [], lastPolledAt: null, pages30d: null, manufacturer: null }),
    printerRow({ name: 'Hall', state: 'ok', supplies: [supply({ percent: 9, runsOutInDays: 3 })] }),
  ];
  /** As wave 13 hands them over: by name, so that equal values stay in that order. */
  const rows = [...fleet].sort((a, b) => a.name.localeCompare(b.name)).map((r) => printer(r));

  /** The names as the list draws them, sorted by its own code. */
  async function drawn(sort: string) {
    cleanup();
    window.localStorage.clear();
    window.history.replaceState(null, '', `/printers#sort=${sort}`);
    render(<Printers rows={rows} />);
    const table = screen.getByRole('table', { name: 'Printers' });
    await waitFor(() => expect(within(table).getAllByTestId('networkDevice-record-link')).toHaveLength(NAMES.length));
    return within(table).getAllByTestId('networkDevice-record-link').map((a) => a.textContent);
  }

  it('gives every printer column a value to sort by', () => {
    for (const c of networkAssetColumns(t, 'printers')) {
      expect(c.exportValue, c.id).toBeTypeOf('function');
      expect(c.exportValue!(rows[0]!), c.id).not.toBeUndefined();
    }
  });

  it('Supplies gives the order of sortPrinters: what needs attention first', async () => {
    const before = sortPrinters(fleet).map((r) => r.name);
    expect(before).toEqual(['Vault', 'Shop', 'Bar', 'Annex', 'Hall', 'Lobby', 'Dock']);
    expect(await drawn('supplies.asc')).toEqual(before);
  });

  it.each([['lowest', 'lowest'], ['runsOut', 'runsOut'], ['pages', 'pages'], ['lastReading', 'lastReading'], ['name', 'printer']] as const)(
    '%s sorts as today, both ways, blanks last',
    async (key, old) => {
      const byName = [...fleet].sort((a, b) => a.name.localeCompare(b.name));
      for (const direction of ['asc', 'desc'] as const) {
        const today = sortPrinters(byName, { key: old, direction }).map((r) => ({ name: r.name }));
        const now = await drawn(`${key}.${direction}`);
        const value = networkAssetColumns(t, 'printers').find((c) => c.id === key)!.exportValue!;
        const valuesOf = (names: Array<string | null>) => names.map((n) => value(rows.find((r) => r.name === n)!));
        // Equal values stand by name now and by attention before: the values are what must agree.
        expect(valuesOf(now)).toEqual(valuesOf(today.map((r) => r.name)));
      }
    },
  );

  it('IP address sorts as an address', () => {
    const value = column('printers', 'ip').exportValue!;
    const ips = ['10.0.0.10', '9.1.1.1', '10.0.0.9'].map((ipAddress) => value(printer({ ipAddress })) as string);
    expect(ips.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))).toEqual(['9.1.1.1', '10.0.0.9', '10.0.0.10']);
    expect(value(printer({ ipAddress: null }))).toBeNull();
  });
});

function Printers({ rows, page = 'printers', order = DEFAULT_ASSET_COLUMNS[page] }: { rows: NetworkAssetListRow[]; page?: NetworkAssetPage; order?: string[] }) {
  const allOrgs = useOrgStore((s) => s.allOrgs);
  return (
    <ObjectList
      listId={`network-assets.${page}`} label="Printers" object="printers" testId="assets"
      columns={networkAssetColumns(t, page, { allOrgs })} defaultColumns={order}
      source={{ kind: 'static', rows, whole: true }} getRowId={(r) => r.id}
    />
  );
}

describe('mounted in the shared list', () => {
  const scope = (all: boolean) => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/x');
    useAuthStore.setState({ user: { id: 'u1', permissions: [] } } as never);
    useOrgStore.setState({ currentOrgId: all ? null : 'org-1', allOrgs: all, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
  };
  const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((th) => th.textContent).filter(Boolean);
  const card = () => screen.getByTestId('responsive-table-cards');

  it('draws the Organization column with All organizations only', () => {
    scope(true);
    render(<Printers rows={[asset()]} page="discovery" />);
    expect(headers().slice(0, 3)).toEqual(['Name', 'Organization', 'Site']);
    cleanup();
    scope(false);
    render(<Printers rows={[asset()]} page="discovery" />);
    expect(headers().slice(0, 2)).toEqual(['Name', 'Site']);
  });

  it('a phone card names the customer and the site in one line under the name, both as links', () => {
    scope(true);
    render(<Printers rows={[asset()]} page="monitoring" />);
    const line = within(card()).getByTestId('org-record-link').parentElement!;
    expect(line).toHaveTextContent(/^Contoso · HQ$/);
    expect(within(line).getByTestId('site-record-link')).toHaveAttribute('href', '/sites/site-1');
    // Once, not again as a field further down.
    expect(within(card()).getAllByTestId('site-record-link')).toHaveLength(1);
  });

  it('a phone card without a site name ends after the customer; with one organization it shows the site alone', () => {
    scope(true);
    render(<Printers rows={[asset({ siteName: null })]} page="monitoring" />);
    expect(within(card()).getByTestId('org-record-link').parentElement).toHaveTextContent(/^Contoso$/);
    cleanup();
    scope(false);
    render(<Printers rows={[asset()]} page="monitoring" />);
    expect(within(card()).queryByTestId('org-record-link')).toBeNull();
    expect(within(card()).getAllByTestId('site-record-link')).toHaveLength(1);
  });

  it('a phone card names the customer also when Site stands before Organization', () => {
    scope(true);
    render(<Printers rows={[asset()]} page="monitoring" order={['name', 'site', 'organization', 'type']} />);
    expect(within(card()).getByTestId('org-record-link').closest('.sm\\:hidden')!.parentElement).toHaveTextContent(/^Contoso · HQ$/);
    cleanup();
    render(<Printers rows={[asset({ siteName: null })]} page="monitoring" order={['name', 'site', 'organization', 'type']} />);
    expect(within(card()).getByTestId('org-record-link')).toBeInTheDocument();
  });

  it('the table shows the site in its own column: the one beside the customer is for phones', () => {
    scope(true);
    render(<Printers rows={[asset()]} page="monitoring" />);
    const seen = (testId: string) => within(screen.getByRole('table')).getAllByTestId(testId).filter((el) => !el.closest('.sm\\:hidden'));
    expect(seen('org-record-link')).toHaveLength(1);
    expect(seen('site-record-link')).toHaveLength(1);
  });
});

describe('assetRowLabel', () => {
  it('names the organization with All organizations: private addresses repeat between customers', () => {
    const row = asset({ name: '10.0.0.5' });
    expect(assetRowLabel(row, true)).toBe('10.0.0.5, Contoso');
    expect(assetRowLabel(row, false)).toBe('10.0.0.5');
  });
});
