import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FleetTimeSyncReport from './FleetTimeSyncReport';
import { useAuthStore } from '../../../stores/auth';
import type { FleetTimeDomainSummary, FleetTimeResult, FleetTimeRow } from './fleetTypes';
const m = vi.hoisted(() => ({
  fetch: vi.fn(),
  download: vi.fn(),
  toast: vi.fn(),
  sites: vi.fn(),
  currentOrgId: null as string | null,
  can: vi.fn((_resource: string, _action: string) => true),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: m.can }) }));
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: m.fetch,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => true }));
vi.mock('../../shared/Toast', () => ({ showToast: m.toast }));
vi.mock('../../../lib/downloadBlob', () => ({ downloadBlob: m.download }));
vi.mock('../../../lib/fetchAllSites', () => ({ fetchAllSites: m.sites }));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (selector: any) =>
    selector({
      currentOrgId: m.currentOrgId,
      organizations: [
        { id: '11111111-1111-4111-8111-111111111111', name: 'Customer', status: 'active' },
        { id: '99999999-9999-4999-8999-999999999999', name: 'Other customer', status: 'active' },
      ],
      fetchOrganizations: async () => undefined,
    }),
}));
const org = '11111111-1111-4111-8111-111111111111';
function row(
  id: string,
  role: 'member' | 'pdc_emulator' = 'member',
): FleetTimeRow {
  return {
    deviceId: id,
    hostname: id,
    displayName: null,
    status: 'online',
    orgId: org,
    orgName: 'Customer',
    siteId: null,
    siteName: null,
    view: {
      deviceId: id,
      state: 'reported',
      stale: false,
      receivedAt: '2026-09-28T12:00:00Z',
      collectedAt: '2026-09-28T12:00:00Z',
      health: 'healthy',
      findings: [],
      config: null,
      status: null,
      domain: {
        joinType: 'on_prem_ad',
        role,
        domainDns: 'example.com',
        forestDns: 'example.com',
        pdcName: 'PDC',
      },
      timezone: null,
      recentEvents: [],
      enforcement: null,
    },
  };
}
const signIn = (scope: 'partner' | 'organization') => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.test', name: 'U' },
  tokens: { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x` },
} as never);
const result = (data: FleetTimeRow[] = []): FleetTimeResult => ({
  data,
  total: data.length,
  page: 1,
  limit: 50,
  domains: [],
});
const response = (value: unknown, ok = true) =>
  ({
    ok,
    status: ok ? 200 : 500,
    json: async () => value,
    blob: async () => new Blob(['csv']),
  }) as Response;
beforeEach(() => {
  window.location.hash = '';
  m.currentOrgId = null;
  m.can.mockReset().mockReturnValue(true);
  m.fetch.mockReset().mockResolvedValue(response(result([row('Member')])));
  m.download.mockReset();
  m.toast.mockReset();
  m.sites.mockReset().mockResolvedValue([]);
  window.localStorage.clear();
  signIn('partner');
});
it('keeps filters and view in the hash and sends scoped transport filters', async () => {
  render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-row-Member');
  fireEvent.change(screen.getByTestId('time-filter-health'), {
    target: { value: 'warning' },
  });
  m.fetch.mockResolvedValue(response({ data: [], total: 0, page: 1, limit: 50 }));
  fireEvent.change(screen.getByTestId('time-view'), {
    target: { value: 'domain' },
  });
  await waitFor(() => expect(window.location.hash).toContain('view=domain'));
  expect(window.location.search).toBe('');
  await waitFor(() =>
    expect(
      m.fetch.mock.calls.some(([url]) =>
        String(url).includes('health=warning'),
      ),
    ).toBe(true),
  );
});
it('shows no-data and stale observations explicitly', async () => {
  const empty = row('NoData');
  empty.view = {
    ...empty.view,
    state: 'not_reported',
    health: 'unknown',
    receivedAt: null,
  };
  const old = row('Old');
  old.view.stale = true;
  m.fetch.mockResolvedValue(response(result([empty, old])));
  render(<FleetTimeSyncReport />);
  expect(within(await screen.findByTestId('time-row-NoData')).getByText('No time data yet')).toBeTruthy();
  expect(within(screen.getByTestId('time-row-Old')).getByText('Stale')).toBeTruthy();
});
it('does not let an older response replace a new filter result', async () => {
  let finish!: (value: Response) => void;
  m.fetch
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(response(result([row('New')])));
  render(<FleetTimeSyncReport />);
  fireEvent.change(screen.getByTestId('time-filter-health'), {
    target: { value: 'critical' },
  });
  await screen.findByTestId('time-row-New');
  finish(response(result([row('Old')])));
  await waitFor(() => expect(screen.queryByTestId('time-row-Old')).toBeNull());
});
it('downloads complete authenticated CSV and reports HTTP failures without a download', async () => {
  render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-row-Member');
  fireEvent.click(screen.getByTestId('time-export-current'));
  await waitFor(() =>
    expect(m.download).toHaveBeenCalledWith(
      expect.any(Blob),
      'time-status.csv',
    ),
  );
  m.download.mockClear();
  m.fetch.mockResolvedValueOnce(response({}, false));
  fireEvent.click(screen.getByTestId('time-export-current'));
  await screen.findByTestId('time-export-error');
  expect(m.download).not.toHaveBeenCalled();
});
it('exports daily history for the active filters and requested range only', async () => {
  m.currentOrgId = org;
  render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-row-Member');
  fireEvent.change(screen.getByTestId('time-filter-health'), {
    target: { value: 'warning' },
  });
  await waitFor(() =>
    expect(
      m.fetch.mock.calls.some(([url]) =>
        String(url).includes('health=warning'),
      ),
    ).toBe(true),
  );
  fireEvent.change(screen.getByTestId('time-from'), {
    target: { value: '2026-09-01' },
  });
  fireEvent.change(screen.getByTestId('time-to'), {
    target: { value: '2026-09-28' },
  });
  m.fetch.mockClear();
  fireEvent.click(screen.getByTestId('time-export-history'));
  await waitFor(() =>
    expect(m.download).toHaveBeenCalledWith(
      expect.any(Blob),
      'time-status-history.csv',
    ),
  );
  expect(m.fetch).toHaveBeenCalledTimes(1);
  const [path, rawQuery] = String(m.fetch.mock.calls[0]![0]).split('?');
  expect(path).toBe('/time-status/history/export');
  const params = new URLSearchParams(rawQuery);
  expect(params.get('from')).toBe('2026-09-01');
  expect(params.get('to')).toBe('2026-09-28');
  expect(params.get('health')).toBe('warning');
  expect(params.get('orgId')).toBe(org);
  expect(params.has('page')).toBe(false);
  expect(params.has('limit')).toBe(false);
});
it.each([
  ['from after to', '2026-09-28', '2026-09-27'],
  ['over 400 days', '2025-08-01', '2026-09-28'],
])(
  'disables the history export for an invalid range (%s)',
  async (_name, from, to) => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    fireEvent.change(screen.getByTestId('time-from'), {
      target: { value: from },
    });
    fireEvent.change(screen.getByTestId('time-to'), {
      target: { value: to },
    });
    const button = screen.getByTestId(
      'time-export-history',
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    m.fetch.mockClear();
    fireEvent.click(button);
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
  },
);
it('reports 401 and network failures without a successful download', async () => {
  render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-row-Member');
  m.fetch.mockResolvedValueOnce({ ...response({}, false), status: 401 });
  fireEvent.click(screen.getByTestId('time-export-current'));
  await screen.findByTestId('time-export-error');
  expect(m.download).not.toHaveBeenCalled();
  m.fetch.mockRejectedValueOnce(new Error('network unavailable'));
  fireEvent.click(screen.getByTestId('time-export-current'));
  await screen.findByTestId('time-export-error');
  expect(m.download).not.toHaveBeenCalled();
});
it('does not download a partial body when the CSV stream fails', async () => {
  render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-row-Member');
  m.fetch.mockResolvedValueOnce({
    ...response({}),
    blob: async () => {
      throw new Error('stream interrupted');
    },
  });
  fireEvent.click(screen.getByTestId('time-export-current'));
  await screen.findByTestId('time-export-error');
  expect(m.download).not.toHaveBeenCalled();
});
it('clears hidden site and page filters when the global organization changes', async () => {
  window.location.hash = 'siteId=22222222-2222-4222-8222-222222222222&page=3';
  m.currentOrgId = '44444444-4444-4444-8444-444444444444';
  const { rerender } = render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-row-Member');
  m.currentOrgId = org;
  rerender(<FleetTimeSyncReport />);
  await waitFor(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    expect(hash.get('siteId')).toBeNull();
    expect(hash.get('page')).toBe('1');
    expect(hash.get('orgId')).toBe(org);
  });
  await waitFor(() => {
    const url = String(m.fetch.mock.calls.at(-1)![0]);
    expect(url).not.toContain('siteId=');
    expect(url).toContain('page=1');
  });
});
it('offers retry after load failure and distinguishes an empty report', async () => {
  m.fetch
    .mockResolvedValueOnce(response({}, false))
    .mockResolvedValue(response(result()));
  render(<FleetTimeSyncReport />);
  await screen.findByTestId('time-load-error');
  fireEvent.click(screen.getByTestId('time-retry'));
  await screen.findByTestId('time-empty');
});

describe('By domain', () => {
  const domain = (over: Partial<FleetTimeDomainSummary> = {}): FleetTimeDomainSummary => ({
    orgId: org,
    orgName: 'Customer',
    domainDns: 'example.com',
    devices: 57,
    health: { healthy: 50, warning: 0, critical: 7, unknown: 0 },
    pdcExpected: true,
    pdcEnrolled: false,
    pdc: null,
    ...over,
  });
  const none = domain({
    domainDns: null, devices: 3, pdcExpected: false,
    health: { healthy: 1, warning: 0, critical: 0, unknown: 2 },
  });
  const domains = (data: FleetTimeDomainSummary[], total = data.length, page = 1) =>
    response({ data, total, page, limit: 50 });
  const lastRequest = () => {
    const [path, query] = String(m.fetch.mock.calls.at(-1)![0]).split('?');
    return { path, ...Object.fromEntries(new URLSearchParams(query)) };
  };
  const answer = (value: Response) =>
    m.fetch.mockImplementation(async (url: string) =>
      url.startsWith('/time-status/domains?') ? value : response(result([row('Member')])));

  it('asks the server for the domains and lists each with its numbers over all pages', async () => {
    window.location.hash = 'view=domain&health=&role=member&page=2';
    answer(domains([domain(), none], 120, 2));
    render(<FleetTimeSyncReport />);
    const rows = await screen.findAllByTestId('time-domain-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('example.com');
    expect(within(rows[0]!).getByRole('link', { name: 'Customer' })).toHaveAttribute('href', `/organizations/${org}`);
    expect(rows[1]).toHaveTextContent('No reported AD domain');
    expect(lastRequest()).toEqual({ path: '/time-status/domains', page: '2', limit: '50', role: 'member', includeDecommissioned: 'false' });
    expect(screen.queryByTestId('time-domain-page-note')).toBeNull();
    expect(screen.getByTestId('time-count')).toHaveTextContent('120');
    // The pages are pages of domains: 100 of 120 are read.
    expect(screen.getByTestId('time-next')).toBeEnabled();
  });

  it('opens exactly the counted devices from each number, and back', async () => {
    window.location.hash = 'view=domain&role=member&page=2';
    answer(domains([domain(), none]));
    render(<FleetTimeSyncReport />);
    const [first, second] = await screen.findAllByTestId('time-domain-row');
    const link = (rowElement: HTMLElement, key: string) =>
      rowElement.querySelector<HTMLAnchorElement>(`[data-testid="time-domain-${key}"]`);
    expect(link(first!, 'devices')).toHaveTextContent('57');
    expect(link(first!, 'critical')).toHaveTextContent('7');
    // Nothing to open.
    expect(link(first!, 'warning')).toBeNull();
    window.location.hash = link(first!, 'critical')!.getAttribute('href')!;
    await waitFor(() => expect(lastRequest()).toEqual({
      path: '/time-status', page: '1', limit: '50', role: 'member', health: 'critical', domain: 'example.com', orgId: org, includeDecommissioned: 'false',
    }));
    expect(screen.getByTestId('time-view')).toHaveValue('list');
    expect(screen.getByTestId('time-filter-domain')).toHaveTextContent('example.com');
    window.location.hash = link(second!, 'devices')!.getAttribute('href')!;
    await waitFor(() => expect(lastRequest()).toEqual({
      path: '/time-status', page: '1', limit: '50', role: 'member', noDomain: 'true', orgId: org, includeDecommissioned: 'false',
    }));
    expect(screen.getByTestId('time-filter-domain')).toHaveTextContent('No reported AD domain');
    fireEvent.click(await screen.findByTestId('time-clear-domain'));
    await waitFor(() => expect(lastRequest()).not.toHaveProperty('noDomain'));
    expect(screen.queryByTestId('time-filter-domain')).toBeNull();
  });

  it('names the time source of a domain where it is known', async () => {
    window.location.hash = 'view=domain';
    const pdc = row('PDC', 'pdc_emulator');
    pdc.view.status = {
      method: 'provider_api', source: 'time.example.net', sourceKind: 'ntp_peer',
      lastSuccessfulSyncAt: null, lastSyncError: null, stratum: null, pollIntervalSeconds: null,
    };
    answer(domains([domain({ pdc, pdcEnrolled: true }), domain({ domainDns: 'other.example' }), none]));
    render(<FleetTimeSyncReport />);
    const [known, missing, noDomain] = await screen.findAllByTestId('time-domain-source');
    expect(known).toHaveTextContent('time.example.net');
    expect(known!.querySelector('a')).toHaveAttribute('href', '/devices/PDC');
    expect(missing!.querySelector('[data-testid="time-pdc-warning"]')).not.toBeNull();
    expect(noDomain!.querySelector('[data-testid="time-pdc-warning"]')).toBeNull();
  });

  it('does not draw the rows of one view in the other', async () => {
    let finish!: (value: Response) => void;
    m.fetch.mockImplementation((url: string) =>
      url.startsWith('/time-status/domains?')
        ? new Promise<Response>((resolve) => { finish = resolve; })
        : Promise.resolve(response(result([row('Member')]))));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    fireEvent.change(screen.getByTestId('time-view'), { target: { value: 'domain' } });
    expect(screen.queryByTestId('time-row-Member')).toBeNull();
    fireEvent.change(screen.getByTestId('time-view'), { target: { value: 'list' } });
    await screen.findByTestId('time-row-Member');
    finish(domains([domain()]));
    await waitFor(() => expect(screen.queryByTestId('time-domain-row')).toBeNull());
    expect(screen.getByTestId('time-row-Member')).toBeTruthy();
  });

  it('drops the domain with the organization it belongs to', async () => {
    for (const filter of ['domain=example.com', 'noDomain=1']) {
      window.location.hash = `${filter}&orgId=${org}`;
      const { unmount } = render(<FleetTimeSyncReport />);
      await screen.findByTestId('time-row-Member');
      expect(screen.getByTestId('time-filter-domain')).toBeTruthy();
      fireEvent.click(screen.getByTestId('time-clear-org'));
      await waitFor(() => expect(String(m.fetch.mock.calls.at(-1)![0])).not.toMatch(/domain=/i));
      unmount();
    }
  });

  it('leaves out a domain that is longer than the API takes', async () => {
    window.location.hash = `domain=${'a'.repeat(256)}`;
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(String(m.fetch.mock.calls.at(-1)![0])).not.toContain('domain=');
    expect(screen.queryByTestId('time-filter-domain')).toBeNull();
  });
});

describe('the list of devices', () => {
  const site = '33333333-3333-4333-8333-333333333333';
  const page = (data: FleetTimeRow[], over: Partial<FleetTimeResult> = {}) => response({ ...result(data), ...over });
  const tick = (id: string) => fireEvent.click(screen.getByTestId(`time-select-${id}`));
  const posts = () => m.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url);

  it('links the device, its organization and its site', async () => {
    m.fetch.mockResolvedValue(page([{ ...row('Member'), siteId: site, siteName: 'Main office' }]));
    render(<FleetTimeSyncReport />);
    const line = within(await screen.findByTestId('time-row-Member'));
    expect(line.getByRole('link', { name: 'Member' })).toHaveAttribute('href', '/devices/Member');
    expect(line.getByRole('link', { name: 'Customer' })).toHaveAttribute('href', `/organizations/${org}`);
    expect(line.getByRole('link', { name: 'Main office' })).toHaveAttribute('href', `/sites/${site}`);
  });

  it('names the organization and the site as text for a reader who may not open them', async () => {
    signIn('organization');
    m.can.mockImplementation((resource) => resource !== 'sites');
    m.fetch.mockResolvedValue(page([{ ...row('Member'), siteId: site, siteName: 'Main office' }]));
    render(<FleetTimeSyncReport />);
    const line = within(await screen.findByTestId('time-row-Member'));
    expect(line.getByText('Customer')).toBeInTheDocument();
    expect(line.getByText('Main office')).toBeInTheDocument();
    expect(line.getAllByRole('link').map((link) => link.textContent)).toEqual(['Member']);
  });

  it('ticks devices in their own rows, over more than one page, and sends the command to all of them', async () => {
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return response({ command: { id: 'c', delivery: 'delivered' } });
      return String(url).includes('page=2') ? page([row('Third')], { total: 51, page: 2 }) : page([row('First'), row('Second')], { total: 51 });
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-First');
    fireEvent.click(screen.getByTestId('time-select-page'));
    tick('Second');
    fireEvent.click(screen.getByTestId('time-next'));
    await screen.findByTestId('time-row-Third');
    tick('Third');
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('2 selected');
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    await screen.findByTestId('time-sync-outcome-Third');
    expect(posts()).toEqual(['/devices/First/commands', '/devices/Third/commands']);
    // What became of the commands stays when the list is read again.
    fireEvent.click(screen.getByTestId('time-refresh'));
    expect(screen.getByTestId('time-sync-outcome-First')).toBeInTheDocument();
  });

  it('forgets the ticked devices when a filter shows other ones', async () => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    tick('Member');
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected');
    fireEvent.change(screen.getByTestId('time-filter-health'), { target: { value: 'critical' } });
    await waitFor(() => expect(screen.queryByTestId('time-selected-count')).toBeNull());
    expect(await screen.findByTestId('time-select-Member')).not.toBeChecked();
  });

  it('keeps the ticks over Refresh, also those of another page, and drops only what left the filter', async () => {
    let gone = '';
    const all = ['First', 'Second', 'Third'];
    m.fetch.mockImplementation(async (url: string) => {
      const q = new URL(String(url), 'https://example.com').searchParams;
      const listed = all.filter((id) => id !== gone);
      if (q.has('deviceIds') || q.has('deviceId')) {
        const asked = (q.get('deviceIds') ?? q.get('deviceId'))!.split(',');
        return page(listed.filter((id) => asked.includes(id)).map((id) => row(id)));
      }
      return q.get('page') === '2' ? page([row('Third')], { total: 51, page: 2 })
        : page(listed.filter((id) => id !== 'Third').map((id) => row(id)), { total: 51 });
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-First');
    tick('First');
    tick('Second');
    fireEvent.click(screen.getByTestId('time-next'));
    await screen.findByTestId('time-row-Third');
    tick('Third');
    const sites = m.sites.mock.calls.length;
    const reads = () => m.fetch.mock.calls.filter(([url]) => String(url).startsWith('/time-status')).length;
    let before = reads();
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(reads()).toBe(before + 2));
    await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('3 selected');
    expect(screen.getByTestId('time-select-Third')).toBeChecked();

    // On a page that is not on screen, one leaves the filter.
    gone = 'Second';
    before = reads();
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(reads()).toBe(before + 2));
    await waitFor(() => expect(screen.getByTestId('time-selected-count')).toHaveTextContent('2 selected'));
    expect(m.sites).toHaveBeenCalledTimes(sites);
  });

  it('unticks a device that has no data about its clock any more', async () => {
    let silent = false;
    m.fetch.mockImplementation(async () => page([
      silent ? { ...row('First'), view: { ...row('First').view, state: 'not_reported' } } : row('First'),
      row('Second'),
    ]));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-First');
    tick('First');
    tick('Second');
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('2 selected');
    silent = true;
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected'));
    expect(screen.getByTestId('time-select-First')).not.toBeChecked();
    expect(screen.getByTestId('time-select-Second')).toBeChecked();
  });

  it('keeps rows and ticks when Refresh fails, and the next one still looks for every ticked device', async () => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    tick('Member');
    m.fetch.mockResolvedValue(response({}, false));
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(m.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('time-select-Member')).toBeChecked();
    m.fetch.mockResolvedValue(page([]));
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(screen.queryByTestId('time-selected-count')).toBeNull());
  });

  it('keeps the ticks over Retry when another page could not be read', async () => {
    m.fetch.mockResolvedValue(page([row('Member')], { total: 51 }));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    tick('Member');
    const sites = m.sites.mock.calls.length;
    m.fetch.mockResolvedValue(response({}, false));
    fireEvent.click(screen.getByTestId('time-next'));
    await screen.findByTestId('time-load-error');
    m.fetch.mockResolvedValue(page([row('Member')], { total: 51 }));
    fireEvent.click(screen.getByTestId('time-retry'));
    expect(await screen.findByTestId('time-select-Member')).toBeChecked();
    expect(m.sites).toHaveBeenCalledTimes(sites);
  });

  it('reads the sites again with Refresh after they could not be read', async () => {
    m.sites.mockRejectedValueOnce(new Error('down')).mockResolvedValue([{ id: 's1', name: 'Harbour' }]);
    render(<FleetTimeSyncReport />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(await within(screen.getByTestId('time-filter-site')).findByRole('option', { name: 'Harbour' })).toBeInTheDocument();
  });

  it('sends nothing to a device that a refresh took off the list, and keeps what became of the commands', async () => {
    let listed = [row('Recovered'), row('Critical')];
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return response({ command: { id: 'c', delivery: 'delivered' } });
      if (/^\/devices\/.*time-status$/.test(String(url))) return response({ timezone: { expected: { windowsId: 'UTC' } } });
      return page(listed);
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Recovered');
    tick('Recovered');
    tick('Critical');
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    await screen.findByTestId('time-sync-outcome-Critical');

    listed = [row('Critical')];
    fireEvent.click(screen.getByTestId('time-refresh'));
    await waitFor(() => expect(screen.queryByTestId('time-row-Recovered')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected'));
    expect(screen.getByTestId('time-select-Critical')).toBeChecked();
    expect(screen.getByTestId('time-sync-outcome-Recovered')).toBeInTheDocument();

    await waitFor(() => expect(screen.getByTestId('time-sync-set-timezone')).toBeEnabled());
    m.fetch.mockClear();
    fireEvent.click(screen.getByTestId('time-sync-set-timezone'));
    fireEvent.click(await screen.findByTestId('time-sync-confirm-timezone'));
    await screen.findByTestId('time-sync-outcome-Critical');
    await waitFor(() => expect(posts()).toEqual(['/devices/Critical/commands']));
  });

  it('says why a device cannot be ticked and why a command cannot be used', async () => {
    const silent = row('Silent');
    silent.view.state = 'not_reported';
    m.fetch.mockResolvedValue(page([silent]));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Silent');
    expect(screen.getByTestId('time-select-Silent')).toBeDisabled();
    expect(screen.getByTestId('time-select-Silent')).toHaveAttribute('title', 'No time data yet');
    for (const id of ['time-sync-resync', 'time-sync-set-timezone']) {
      expect(screen.getByTestId(id)).toBeDisabled();
      expect(screen.getByTestId(id)).toHaveAttribute('title', 'Tick devices in the list first.');
    }
  });

  it('offers no commands and no ticks to a reader who may not run commands', async () => {
    m.can.mockImplementation((resource, action) => !(resource === 'devices' && action === 'execute'));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(screen.queryByTestId('time-sync-resync')).toBeNull();
    expect(screen.queryByTestId('time-select-page')).toBeNull();
    expect(screen.queryByTestId('time-select-Member')).toBeNull();
  });
});

describe('the menu of a device in the list', () => {
  const read = (id: string, over: Record<string, unknown> = {}) =>
    response({ id, hostname: id, displayName: null, osType: 'windows', status: 'online', orgId: org, siteId: null, ...over });
  /** The list, and the device that its menu reads. */
  const serve = (list: () => FleetTimeRow[], device: () => Response) =>
    m.fetch.mockImplementation(async (url: string) =>
      /^\/devices\/[^/]+$/.test(url) ? device() : url.startsWith('/time-status?') ? response(result(list())) : response({ data: [] }));
  const openMenu = async (id: string) => fireEvent.click(await screen.findByTestId(`time-menu-${id}`));
  const listReads = () => m.fetch.mock.calls.filter(([url]) => String(url).startsWith('/time-status?')).length;

  it('offers the actions of that device, named after it', async () => {
    serve(() => [{ ...row('pc-7'), displayName: 'Front desk' }, row('pc-8')], () => read('pc-7', { displayName: 'Front desk' }));
    render(<FleetTimeSyncReport />);
    const line = within(await screen.findByTestId('time-row-pc-7'));
    expect(line.getByRole('button', { name: 'Actions for Front desk' })).toBeInTheDocument();
    await openMenu('pc-7');
    expect(await screen.findByRole('menuitem', { name: /Run script/i })).toBeInTheDocument();
    expect(m.fetch.mock.calls.filter(([url]) => String(url).startsWith('/devices/')).map(([url]) => url)).toContain('/devices/pc-7');
  });

  it('is not there for a reader who may do nothing with a device', async () => {
    m.can.mockImplementation((_resource, action) => action === 'read');
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(screen.queryByTestId('time-menu-Member')).toBeNull();
  });

  it('reads the list again when the device turns out to be removed, and unticks only that one', async () => {
    let gone = false;
    serve(
      () => (gone ? [row('Stays')] : [row('Gone'), row('Stays')]),
      () => { gone = true; return read('Gone', { status: 'decommissioned' }); },
    );
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Gone');
    fireEvent.click(screen.getByTestId('time-select-page'));
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('2 selected');
    const before = listReads();
    await openMenu('Gone');
    await waitFor(() => expect(screen.queryByTestId('time-row-Gone')).toBeNull());
    expect(listReads()).toBe(before + 1);
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected');
    expect(screen.getByTestId('time-select-Stays')).toBeChecked();
  });

  it.each([
    ['moved to another organization', { orgId: '99999999-9999-4999-8999-999999999999' }],
    ['renamed, so that the search does not find it', { displayName: 'Something else' }],
  ])('unticks a device that left the list because it was %s', async (_what, over) => {
    let gone = false;
    serve(() => (gone ? [row('Stays')] : [row('Moved'), row('Stays')]), () => { gone = true; return read('Moved', over); });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Moved');
    fireEvent.click(screen.getByTestId('time-select-page'));
    await openMenu('Moved');
    await waitFor(() => expect(screen.queryByTestId('time-row-Moved')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected'));
    expect(screen.getByTestId('time-select-Stays')).toBeChecked();
  });

  it('shows the new site of a device that was moved', async () => {
    const site = '33333333-3333-4333-8333-333333333333';
    let moved = false;
    serve(
      () => [{ ...row('Member'), siteId: moved ? site : null, siteName: moved ? 'New office' : null }],
      () => { moved = true; return read('Member', { siteId: site }); },
    );
    render(<FleetTimeSyncReport />);
    await openMenu('Member');
    expect(await within(await screen.findByTestId('time-row-Member')).findByRole('link', { name: 'New office' })).toBeInTheDocument();
  });

  it('keeps the rows and the ticks when the list cannot be read again, and says so', async () => {
    let fails = false;
    m.fetch.mockImplementation(async (url: string) => {
      if (/^\/devices\/[^/]+$/.test(url)) { fails = true; return read('Gone', { status: 'decommissioned' }); }
      return url.startsWith('/time-status?') ? response(result([row('Gone'), row('Stays')]), !fails) : response({ data: [] });
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Gone');
    fireEvent.click(screen.getByTestId('time-select-page'));
    await openMenu('Gone');
    await waitFor(() => expect(m.toast).toHaveBeenCalledWith({ type: 'error', message: 'Time synchronization data could not be loaded.' }));
    expect(screen.getByTestId('time-row-Stays')).toBeInTheDocument();
    expect(screen.queryByTestId('time-load-error')).toBeNull();
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected');
    expect(screen.getByTestId('time-results')).toHaveAttribute('aria-busy', 'false');
  });

  it('goes to the last page that there is when its page has no device any more', async () => {
    window.location.hash = 'page=2';
    let gone = false;
    m.fetch.mockImplementation(async (url: string) => {
      if (/^\/devices\/[^/]+$/.test(url)) { gone = true; return read('Last', { status: 'decommissioned' }); }
      if (!url.startsWith('/time-status?')) return response({ data: [] });
      if (!url.includes('page=2')) return response({ ...result([row('First')]), total: 50 });
      return response({ ...result(gone ? [] : [row('Last')]), total: gone ? 50 : 51, page: 2 });
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Last');
    const steps = window.history.length;
    await openMenu('Last');
    expect(await screen.findByTestId('time-row-First')).toBeInTheDocument();
    expect(new URLSearchParams(window.location.hash.slice(1)).get('page')).toBe('1');
    expect(window.history.length).toBe(steps);
  });

  it('leaves the list alone while the device is as the list says', async () => {
    serve(() => [row('Member')], () => read('Member'));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    const before = listReads();
    await openMenu('Member');
    await screen.findByRole('menuitem', { name: /Run script/i });
    expect(listReads()).toBe(before);
  });
});

describe('a device that changes while it is ticked', () => {
  const other = '99999999-9999-4999-8999-999999999999';
  const newSite = '33333333-3333-4333-8333-333333333333';
  const read = (id: string, over: Record<string, unknown> = {}) =>
    response({ id, hostname: id, displayName: null, osType: 'windows', status: 'online', orgId: org, siteId: null, ...over });
  type Server = {
    /** The list; `deviceId`: the page asks about one device. */
    list: (params: URLSearchParams) => Response | Promise<Response>;
    device?: (id: string) => Response;
    moved?: () => void;
    command?: (id: string) => void;
  };
  const serve = ({ list, device = (id) => read(id), moved, command }: Server) =>
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/time-status?')) return list(new URLSearchParams(url.split('?')[1]));
      const one = /^\/devices\/([^/?]+)$/.exec(url);
      if (one && init?.method === 'PATCH') { moved?.(); return response({}); }
      if (one) return device(one[1]!);
      if (/\/move-org$/.test(url)) { moved?.(); return response({ data: {} }); }
      const sent = /^\/devices\/([^/]+)\/commands$/.exec(url);
      if (sent) { command?.(sent[1]!); return response({ command: { id: 'c', delivery: 'delivered' } }); }
      return response({ data: [] });
    });
  const page = (rows: FleetTimeRow[], n = 1, total = rows.length) => response({ ...result(rows), page: n, total });
  const commanded = () => m.fetch.mock.calls.flatMap(([url]) => /^\/devices\/([^/]+)\/commands$/.exec(String(url))?.[1] ?? []);
  const askedAbout = () => m.fetch.mock.calls.flatMap(([url]) =>
    String(url).startsWith('/time-status?') ? new URLSearchParams(String(url).split('?')[1]).get('deviceId') ?? [] : []);
  const openMenu = async (id: string) => fireEvent.click(await screen.findByTestId(`time-menu-${id}`));
  const pick = async (name: RegExp) => fireEvent.click(await screen.findByRole('menuitem', { name }));
  const count = (n: number) => waitFor(() => expect(screen.getByTestId('time-selected-count')).toHaveTextContent(`${n} selected`));
  const noTicks = () => waitFor(() => expect(screen.queryByTestId('time-selected-count')).toBeNull());
  /** Moves the device with its menu to the other organization, as a person does. */
  async function moveAway(id: string) {
    m.sites.mockResolvedValue([{ id: newSite, name: 'New office' }]);
    await openMenu(id);
    await pick(/Move to organization/i);
    fireEvent.change(await screen.findByTestId('move-org-target-org'), { target: { value: other } });
    await screen.findByRole('option', { name: 'New office' });
    fireEvent.change(screen.getByTestId('move-org-target-site'), { target: { value: newSite } });
    fireEvent.click(screen.getByTestId('move-org-submit'));
  }

  it('moved from its menu, alone on page 2: no command goes to it, although the page is corrected', async () => {
    m.currentOrgId = org;
    window.location.hash = 'page=2';
    let gone = false;
    serve({
      moved: () => { gone = true; },
      device: (id) => read(id, gone ? { orgId: other } : {}),
      list: (q) => q.get('page') === '2'
        ? page(gone ? [] : [row('Mover')], 2, gone ? 50 : 51)
        : page([row('First')], 1, gone ? 50 : 51),
    });
    render(<FleetTimeSyncReport />);
    fireEvent.click(await screen.findByTestId('time-select-Mover'));
    await count(1);
    await moveAway('Mover');
    fireEvent.click(await screen.findByTestId('time-select-First'));
    await count(1);
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    await screen.findByTestId('time-sync-outcome-First');
    expect(commanded()).toEqual(['First']);
  });

  it.each([['only the list', false], ['the list and the device', true]])(
    'moved from its menu, and %s cannot be read afterwards: it is unticked and cannot be ticked again',
    async (_what, deviceFails) => {
      let moved = false;
      serve({
        moved: () => { moved = true; },
        device: (id) => (moved && deviceFails ? response({}, false) : read(id, moved ? { orgId: other } : {})),
        list: () => (moved ? response({}, false) : page([row('Mover'), row('Stays')])),
      });
      render(<FleetTimeSyncReport />);
      await screen.findByTestId('time-row-Mover');
      fireEvent.click(screen.getByTestId('time-select-page'));
      await count(2);
      await moveAway('Mover');
      await count(1);
      const box = screen.getByTestId('time-select-Mover');
      await waitFor(() => expect(box).toHaveAttribute('title', 'Not sent: the device is no longer in the organization of this report.'));
      expect(box).toBeDisabled();
      expect(box).not.toBeChecked();
      expect(m.toast).toHaveBeenCalledWith({ type: 'error', message: 'Time synchronization data could not be loaded.' });
      await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
      fireEvent.click(screen.getByTestId('time-sync-resync'));
      await screen.findByTestId('time-sync-outcome-Stays');
      expect(commanded()).toEqual(['Stays']);
    },
  );

  it('moved from its menu, and only the device cannot be read afterwards: the list shows where it is', async () => {
    let moved = false;
    serve({
      moved: () => { moved = true; },
      device: (id) => (moved ? response({}, false) : read(id)),
      list: () => page([moved ? { ...row('Mover'), orgId: other, orgName: 'Other customer' } : row('Mover')]),
    });
    render(<FleetTimeSyncReport />);
    fireEvent.click(await screen.findByTestId('time-select-Mover'));
    await moveAway('Mover');
    expect(await within(await screen.findByTestId('time-row-Mover')).findByRole('link', { name: 'Other customer' })).toBeInTheDocument();
    await noTicks();
  });

  it('moved to another site from its menu, and the device cannot be read afterwards: the list shows the new site', async () => {
    let moved = false;
    m.sites.mockResolvedValue([{ id: 'old', name: 'Old office' }, { id: newSite, name: 'New office' }]);
    serve({
      moved: () => { moved = true; },
      device: (id) => (moved ? response({}, false) : read(id)),
      list: () => page([moved ? { ...row('Mover'), siteId: newSite, siteName: 'New office' } : row('Mover')]),
    });
    render(<FleetTimeSyncReport />);
    fireEvent.click(await screen.findByTestId('time-select-Mover'));
    await openMenu('Mover');
    await pick(/Move to site/i);
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByRole('option', { name: 'New office' });
    fireEvent.change(dialog.getByRole('combobox'), { target: { value: newSite } });
    fireEvent.click(dialog.getByRole('button', { name: 'Move device' }));
    expect(await within(await screen.findByTestId('time-row-Mover')).findByRole('link', { name: 'New office' })).toBeInTheDocument();
    // The same customer: it stays ticked.
    await count(1);
  });

  it('moved while the commands are being sent: the rest goes out without it, and the result says so', async () => {
    let moved = false;
    let answer!: () => void;
    const first = new Promise<void>((resolve) => { answer = resolve; });
    serve({
      device: (id) => read(id, id === 'Second' && moved ? { orgId: other } : {}),
      list: () => page([row('First'), moved ? { ...row('Second'), orgId: other } : row('Second'), row('Third')]),
    });
    const served = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/devices/First/commands') await first;
      return served(url, init);
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-First');
    fireEvent.click(screen.getByTestId('time-select-page'));
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    await waitFor(() => expect(m.fetch.mock.calls.some(([url]) => url === '/devices/First/commands')).toBe(true));
    moved = true;
    await openMenu('Second');
    await count(2);
    await act(async () => answer());
    expect(await screen.findByTestId('time-sync-outcome-Second')).toHaveTextContent('no longer in the organization of this report');
    await screen.findByTestId('time-sync-outcome-Third');
    expect(commanded()).toEqual(['First', 'Third']);
  });

  it('sends nothing more once the header names another organization than that of the devices', async () => {
    m.currentOrgId = org;
    let answer!: () => void;
    const first = new Promise<void>((resolve) => { answer = resolve; });
    serve({ list: () => page([row('First'), row('Second')]) });
    const served = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/devices/First/commands') await first;
      return served(url, init);
    });
    const { rerender } = render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-First');
    fireEvent.click(screen.getByTestId('time-select-page'));
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    await waitFor(() => expect(m.fetch.mock.calls.some(([url]) => url === '/devices/First/commands')).toBe(true));
    m.currentOrgId = other;
    rerender(<FleetTimeSyncReport />);
    await act(async () => answer());
    expect(await screen.findByTestId('time-sync-outcome-Second')).toHaveTextContent('no longer in the organization of this report');
    expect(commanded()).toEqual(['First']);
  });

  it('keeps the tick of a device that is on another page now, and sends the command to it', async () => {
    window.location.hash = 'sort=device.asc&health=healthy';
    let renamed = false;
    serve({
      device: (id) => read(id, renamed ? { displayName: 'Zulu' } : {}),
      list: (q) => q.get('deviceId')
        ? page([{ ...row(q.get('deviceId')!), displayName: 'Zulu' }])
        : q.get('page') === '2'
          ? page([renamed ? { ...row('Alpha'), displayName: 'Zulu' } : row('Tail')], 2, 51)
          : page(renamed ? [row('Bravo'), row('Tail')] : [row('Alpha'), row('Bravo')], 1, 51),
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Alpha');
    fireEvent.click(screen.getByTestId('time-select-page'));
    await count(2);
    renamed = true;
    await openMenu('Alpha');
    await waitFor(() => expect(screen.queryByTestId('time-row-Alpha')).toBeNull());
    await waitFor(() => expect(askedAbout()).toEqual(['Alpha']));
    const asked = m.fetch.mock.calls.map(([url]) => String(url)).find((url) => url.includes('deviceId='))!;
    expect(asked).toContain('health=healthy');
    expect(asked).not.toContain('page=2');
    await count(2);
    fireEvent.click(screen.getByTestId('time-next'));
    expect(await screen.findByTestId('time-select-Alpha')).toBeChecked();
    await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    await screen.findByTestId('time-sync-outcome-Bravo');
    expect(commanded()).toEqual(['Alpha', 'Bravo']);
  });

  it('unticks a device that left the page when nobody can say whether it is still in the list, and says so', async () => {
    let renamed = false;
    serve({
      device: (id) => read(id, renamed ? { displayName: 'Zulu' } : {}),
      list: (q) => q.get('deviceId') ? response({}, false) : page(renamed ? [row('Bravo')] : [row('Alpha'), row('Bravo')]),
    });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Alpha');
    fireEvent.click(screen.getByTestId('time-select-page'));
    renamed = true;
    await openMenu('Alpha');
    await count(1);
    expect(screen.getByTestId('time-select-Bravo')).toBeChecked();
    expect(m.toast).toHaveBeenCalledWith({ type: 'error', message: 'Time synchronization data could not be loaded.' });
  });

  describe('several ticked devices that left the page', () => {
    const names = ['Alpha', 'Bravo', 'Carol'];
    /** Every question about single devices, as `one:<id>` or `several:<ids>`. */
    const questions = () => m.fetch.mock.calls.flatMap(([url]) => {
      if (!String(url).startsWith('/time-status?')) return [];
      const q = new URLSearchParams(String(url).split('?')[1]);
      return q.has('deviceIds') ? [`several:${q.get('deviceIds')}`] : q.has('deviceId') ? [`one:${q.get('deviceId')}`] : [];
    });
    /** All `names` are ticked beside Stays; then the page holds Stays only, and `answer` is asked about the rest. */
    async function leave(answer: (q: URLSearchParams) => Response | Promise<Response>, leaving = names) {
      const left = { now: false, back: [] as string[] };
      serve({
        device: (id) => read(id, left.now ? { displayName: 'Zulu' } : {}),
        list: (q) => (q.has('deviceId') || q.has('deviceIds')
          ? answer(q)
          : page(left.now ? [...left.back.map((id) => row(id)), row('Stays')] : [...leaving.map((id) => row(id)), row('Stays')], 1, 400)),
      });
      const view = render(<FleetTimeSyncReport />);
      await screen.findByTestId(`time-row-${leaving[0]}`);
      fireEvent.click(screen.getByTestId('time-select-page'));
      await count(new Set(leaving).size + 1);
      left.now = true;
      await openMenu(leaving[0]!);
      await waitFor(() => expect(screen.queryByTestId(`time-row-${leaving[0]}`)).toBeNull());
      return { ...view, left };
    }
    const asked = (q: URLSearchParams) => (q.get('deviceIds') ?? q.get('deviceId'))!.split(',');
    const refused = () => ({ ...response({ error: 'Unrecognized key: "deviceIds"' }, false), status: 400 }) as Response;

    it('are asked about at once, with the filters of the list; those that are nowhere in it are unticked', async () => {
      window.location.hash = 'sort=device.asc&health=healthy';
      await leave((q) => page(asked(q).filter((id) => id !== 'Bravo').map((id) => row(id))));
      await count(3);
      expect(questions()).toEqual(['several:Alpha,Bravo,Carol']);
      const url = m.fetch.mock.calls.map(([u]) => String(u)).find((u) => u.includes('deviceIds='))!;
      const q = Object.fromEntries(new URLSearchParams(url.split('?')[1]));
      expect(q).toEqual({ deviceIds: 'Alpha,Bravo,Carol', limit: '100', health: 'healthy', includeDecommissioned: 'false' });
      await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
      fireEvent.click(screen.getByTestId('time-sync-resync'));
      await screen.findByTestId('time-sync-outcome-Stays');
      expect(commanded().sort()).toEqual(['Alpha', 'Carol', 'Stays']);
    });

    it('are unticked when they are in another organization now', async () => {
      await leave((q) => page(asked(q).map((id) => (id === 'Carol' ? { ...row(id), orgId: other } : row(id)))));
      await count(3);
    });

    it('lose the tick both when they are gone and when they moved, in one answer', async () => {
      await leave((q) => page(asked(q).filter((id) => id !== 'Bravo').map((id) => (id === 'Carol' ? { ...row(id), orgId: other } : row(id)))));
      await count(2);
      await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
      fireEvent.click(screen.getByTestId('time-sync-resync'));
      await screen.findByTestId('time-sync-outcome-Stays');
      expect(commanded().sort()).toEqual(['Alpha', 'Stays']);
    });

    it('are asked about in groups of 100', async () => {
      const many = Array.from({ length: 205 }, (_, i) => `D${i}`);
      await leave((q) => page(asked(q).map((id) => row(id))), many);
      await waitFor(() => expect(questions()).toHaveLength(3));
      expect(questions().map((question) => question.split(',').length)).toEqual([100, 100, 5]);
      await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
      await count(206);
    }, 20_000);

    it('are all unticked when the question fails, which is said once', async () => {
      await leave(() => response({}, false));
      await count(1);
      expect(screen.getByTestId('time-select-Stays')).toBeChecked();
      expect(questions()).toEqual(['several:Alpha,Bravo,Carol']);
      expect(m.toast.mock.calls).toEqual([[{ type: 'error', message: 'Time synchronization data could not be loaded.' }]]);
    });

    it.each([
      ['in which they are missing', () => page([]), 0],
      ['that failed', () => response({}, false), 1],
    ])('a late answer %s leaves the tick of one that a newer page shows again', async (_which, late, messages) => {
      let arrive = (_answer: Response) => {};
      const { left } = await leave(() => new Promise<Response>((resolve) => { arrive = resolve; }));
      await waitFor(() => expect(questions()).toHaveLength(1));
      left.back = ['Alpha'];
      fireEvent.click(screen.getByTestId('time-sort-device'));
      await screen.findByTestId('time-row-Alpha');
      await count(4);
      arrive(late());
      await count(2);
      expect(screen.getByTestId('time-select-Alpha')).toBeChecked();
      expect(screen.getByTestId('time-select-Stays')).toBeChecked();
      expect(m.toast).toHaveBeenCalledTimes(messages);
    });

    it('a late failure says nothing when a newer page shows them all', async () => {
      let arrive = (_answer: Response) => {};
      const { left } = await leave(() => new Promise<Response>((resolve) => { arrive = resolve; }));
      await waitFor(() => expect(questions()).toHaveLength(1));
      left.back = names;
      fireEvent.click(screen.getByTestId('time-sort-device'));
      await screen.findByTestId('time-row-Alpha');
      arrive(response({}, false));
      await waitFor(() => expect(screen.getByTestId('time-sync-resync')).toBeEnabled());
      await count(4);
      expect(m.toast).not.toHaveBeenCalled();
    });

    it('are named once each, also when the page held one of them twice', async () => {
      await leave((q) => (new Set(asked(q)).size < asked(q).length ? refused() : page(asked(q).map((id) => row(id)))), ['Bravo', 'Alpha', 'Alpha']);
      await waitFor(() => expect(questions()).toEqual(['several:Bravo,Alpha']));
      await count(3);
    });

    it('are asked about one by one on an older server, which is asked for several only once', async () => {
      const { left } = await leave((q) => (q.has('deviceIds') ? refused() : page([row(q.get('deviceId')!)])));
      await waitFor(() => expect(questions()).toHaveLength(4));
      expect(questions().sort()).toEqual(['one:Alpha', 'one:Bravo', 'one:Carol', 'several:Alpha,Bravo,Carol']);
      await count(4);
      expect(m.toast).not.toHaveBeenCalled();

      // They come back to the page, and leave it again.
      left.now = false;
      fireEvent.click(screen.getByTestId('time-sort-device'));
      await screen.findByTestId('time-row-Alpha');
      left.now = true;
      await openMenu('Alpha');
      await waitFor(() => expect(questions()).toHaveLength(7));
      expect(questions().filter((question) => question.startsWith('several:'))).toHaveLength(1);
      await count(4);
    });
  });

  it('takes the tick from a device that the next answer of the list shows in another organization', async () => {
    let moved = false;
    serve({ list: () => page([moved ? { ...row('Mover'), orgId: other } : row('Mover'), row('Stays')]) });
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Mover');
    fireEvent.click(screen.getByTestId('time-select-page'));
    moved = true;
    fireEvent.click(screen.getByTestId('time-sort-device'));
    await count(1);
    expect(screen.getByTestId('time-select-Stays')).toBeChecked();
  });

  it('shows at once that it is offline when its menu says so', async () => {
    serve({ list: () => page([row('Member')]), device: (id) => read(id, { status: 'offline' }) });
    render(<FleetTimeSyncReport />);
    const line = within(await screen.findByTestId('time-row-Member'));
    expect(line.getByText('Online')).toBeInTheDocument();
    await openMenu('Member');
    expect(await line.findByText('Offline')).toBeInTheDocument();
    expect(line.queryByText('Online')).toBeNull();
  });
});

describe('the columns of the list', () => {
  const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((th) => th.textContent?.trim()).filter(Boolean);
  const all = ['Device', 'Health', 'Findings', 'Organization', 'Site', 'Last received', 'Row actions'];
  const box = (name: string) => within(screen.getByTestId('time-columns')).getByRole('checkbox', { name: new RegExp(name) });

  it('puts health and findings behind the device', async () => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(headers().slice(0, 3)).toEqual(['Device', 'Health', 'Findings']);
  });

  it('has the role and the time source to choose, so that the last column fits at first', async () => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(headers()).toEqual(all);
    fireEvent.click(screen.getByTestId('time-columns-trigger'));
    for (const name of ['Role', 'Source']) {
      expect(box(name)).not.toBeChecked();
      fireEvent.click(box(name));
      expect(headers()).toContain(name);
    }
  });

  it('cuts a long organization and site, and keeps the whole name for hover and screen readers', async () => {
    const long = { ...row('Member'), orgName: 'Northwind Harbour Logistics Partners', siteId: 's1', siteName: 'Harbour office, second floor, west wing' };
    m.fetch.mockResolvedValue(response(result([long])));
    render(<FleetTimeSyncReport />);
    const cells = within(await screen.findByTestId('time-row-Member'));
    for (const name of [long.orgName, long.siteName]) {
      const text = cells.getByText(name);
      expect(text.closest('.sm\\:max-w-28')).not.toBeNull();
      Object.defineProperty(text, 'scrollWidth', { value: 300, configurable: true });
      fireEvent.pointerEnter(text);
      expect(text).toHaveAttribute('title', name);
    }
  });

  it('can be chosen; the choice is saved with the account and is there after a reload', async () => {
    const { unmount } = render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(headers()).toEqual(all);
    fireEvent.click(screen.getByTestId('time-columns-trigger'));
    expect(box('Device')).toBeDisabled();
    fireEvent.click(box('Site'));
    expect(headers()).toEqual(all.filter((name) => name !== 'Site'));
    await waitFor(() => expect(m.fetch.mock.calls.some(([url, init]) =>
      url === '/users/me/preferences/lists/devices.time-sync' && init?.method === 'PATCH')).toBe(true), { timeout: 3_000 });
    unmount();
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(headers()).toEqual(all.filter((name) => name !== 'Site'));
  });

  it('are not offered beside the domains', async () => {
    window.location.hash = 'view=domain';
    m.fetch.mockResolvedValue(response({ data: [], total: 0, page: 1, limit: 50 }));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-count');
    expect(screen.queryByTestId('time-columns-trigger')).toBeNull();
  });
});

describe('on a phone', () => {
  it('each device is a card with its values, its tick box and its menu, and the order can be chosen', async () => {
    const old = row('Old');
    old.view.health = 'critical';
    m.fetch.mockResolvedValue(response(result([old])));
    render(<FleetTimeSyncReport />);
    const card = within(await screen.findByTestId('time-cards-card-Old'));
    expect(card.getByRole('link', { name: 'Old' })).toHaveAttribute('href', '/devices/Old');
    expect(card.getByText('Critical')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Actions for Old' })).toBeInTheDocument();
    fireEvent.click(card.getByRole('checkbox', { name: /Old/ }));
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('1 selected');
    fireEvent.change(screen.getByTestId('time-cards-sort'), { target: { value: 'health:desc' } });
    await waitFor(() => expect(String(m.fetch.mock.calls.at(-1)![0])).toContain('sort=health&sortDir=desc'));
  });
});

describe('the order and the page above the cards', () => {
  it('ticks every device of the page with one box, and unticks them', async () => {
    m.fetch.mockResolvedValue(response(result([row('One'), row('Two')])));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-cards-card-One');
    const box = screen.getByTestId('time-cards-select-page') as HTMLInputElement;
    expect(box).toHaveAccessibleName('Select all on this page');
    fireEvent.click(screen.getByTestId('time-cards-card-select-One'));
    expect(box.indeterminate).toBe(true);
    fireEvent.click(box);
    expect(screen.getByTestId('time-selected-count')).toHaveTextContent('2 selected');
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(screen.queryByTestId('time-selected-count')).toBeNull();
  });

  it('has no such box for a reader who may not run commands', async () => {
    m.can.mockImplementation((_resource, action) => action === 'read');
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-cards-card-Member');
    expect(screen.queryByTestId('time-cards-select-page')).toBeNull();
  });

  it('names the order also when its column is hidden, and offers every order', async () => {
    window.location.hash = 'sort=role.desc';
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-cards-card-Member');
    expect(screen.queryByRole('columnheader', { name: /Role/ })).toBeNull();
    const order = screen.getByTestId('time-cards-sort') as HTMLSelectElement;
    expect(order.value).toBe('role:desc');
    expect(order.selectedOptions[0]).toHaveTextContent('Role');
  });
});

describe('the organization', () => {
  it('is chosen in the header only; one that the address names is shown and can be left', async () => {
    window.location.hash = `orgId=${org}`;
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(screen.queryByRole('combobox', { name: /Organization/ })).toBeNull();
    expect(within(screen.getByTestId('time-filter-org')).getByRole('link', { name: 'Customer' })).toHaveAttribute('href', `/organizations/${org}`);
    fireEvent.click(screen.getByTestId('time-clear-org'));
    await waitFor(() => expect(String(m.fetch.mock.calls.at(-1)![0])).not.toContain('orgId='));
    expect(screen.queryByTestId('time-filter-org')).toBeNull();
  });

  it('is text in the filter for a person who may not open it', async () => {
    m.can.mockImplementation((resource) => resource !== 'organizations');
    window.location.hash = `orgId=${org}`;
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    const filter = screen.getByTestId('time-filter-org');
    expect(filter).toHaveTextContent('Customer');
    expect(within(filter).queryByRole('link')).toBeNull();
  });

  it('stands beside each site to choose from, unless one organization is in view', async () => {
    m.sites.mockResolvedValue([{ id: 's1', name: 'Main office', orgId: org }, { id: 's2', name: 'Main office', orgId: '99999999-9999-4999-8999-999999999999' }]);
    const options = () => within(screen.getByTestId('time-filter-site')).getAllByRole('option').map((option) => option.textContent);
    const { unmount } = render(<FleetTimeSyncReport />);
    await waitFor(() => expect(options().slice(1)).toEqual(['Main office (Customer)', 'Main office (Other customer)']));
    unmount();
    m.currentOrgId = org;
    render(<FleetTimeSyncReport />);
    await waitFor(() => expect(options().slice(1)).toEqual(['Main office', 'Main office']));
  });

  it('finds a site among many by the words of its organization', async () => {
    const other = '99999999-9999-4999-8999-999999999999';
    const wanted = '88888888-8888-4888-8888-888888888888';
    m.sites.mockResolvedValue([
      ...Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, name: 'Archive', orgId: org })),
      { id: wanted, name: 'Archive', orgId: other },
    ]);
    render(<FleetTimeSyncReport />);
    fireEvent.click(await screen.findByTestId('time-filter-site-trigger'));
    expect(screen.getByRole('combobox', { name: 'Search by site or organization…' })).toHaveFocus();
    fireEvent.change(screen.getByTestId('time-filter-site-search'), { target: { value: 'archive other' } });
    expect(within(screen.getByTestId('time-filter-site-list')).getAllByRole('option').map((option) => option.textContent)).toEqual(['Archive Other customer']);
    fireEvent.click(screen.getByTestId(`time-filter-site-option-${wanted}`));
    await waitFor(() => expect(window.location.hash).toContain(`siteId=${wanted}`));
    await waitFor(() => expect(screen.getByTestId('time-filter-site-trigger')).toHaveTextContent('Archive (Other customer)'));

    fireEvent.click(screen.getByTestId('time-filter-site-trigger'));
    fireEvent.change(screen.getByTestId('time-filter-site-search'), { target: { value: 'nowhere' } });
    expect(screen.getByText('No matching sites.')).toBeInTheDocument();
  });

  it('is not repeated when the header names one', async () => {
    m.currentOrgId = org;
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(screen.queryByTestId('time-filter-org')).toBeNull();
  });
});

describe('names, removed devices, search and order', () => {
  const lastRequest = () => {
    const [path, query] = String(m.fetch.mock.calls.at(-1)![0]).split('?');
    return { path, ...Object.fromEntries(new URLSearchParams(query)) } as Record<string, string>;
  };
  const hash = () => new URLSearchParams(window.location.hash.slice(1));
  const search = (text: string) => {
    fireEvent.change(screen.getByTestId('time-search'), { target: { value: text } });
    fireEvent.keyDown(screen.getByTestId('time-search'), { key: 'Enter' });
  };
  const column = (name: string) => screen.getByRole('columnheader', { name: new RegExp(name) });

  it('names a device by its display name, with the hostname under it, also in the result of a command', async () => {
    m.fetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? response({ command: { id: 'c', delivery: 'delivered' } })
        : response(result([{ ...row('pc-7'), displayName: 'Front desk' }])));
    render(<FleetTimeSyncReport />);
    const line = within(await screen.findByTestId('time-row-pc-7'));
    expect(line.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/pc-7');
    expect(line.getByText('pc-7')).toBeInTheDocument();
    fireEvent.click(line.getByRole('checkbox', { name: /Front desk/ }));
    fireEvent.click(screen.getByTestId('time-sync-resync'));
    expect(await screen.findByTestId('time-sync-outcome-pc-7')).toHaveTextContent('Front desk:');
  });

  it('names the PDC of a domain by both names', async () => {
    window.location.hash = 'view=domain';
    const domain: FleetTimeDomainSummary = {
      orgId: org, orgName: 'Customer', domainDns: 'example.com', devices: 1, pdcExpected: true, pdcEnrolled: true,
      health: { healthy: 1, warning: 0, critical: 0, unknown: 0 },
      pdc: { ...row('dc-1', 'pdc_emulator'), displayName: 'Main server' },
    };
    m.fetch.mockResolvedValue(response({ data: [domain], total: 1, page: 1, limit: 50 }));
    render(<FleetTimeSyncReport />);
    expect(await screen.findByRole('link', { name: 'Main server (dc-1)' })).toHaveAttribute('href', '/devices/dc-1');
  });

  it('leaves removed devices out, in the list, the domains and the exports, until they are asked for', async () => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(lastRequest()).toMatchObject({ path: '/time-status', includeDecommissioned: 'false' });
    fireEvent.click(screen.getByTestId('time-export-current'));
    await waitFor(() => expect(m.download).toHaveBeenCalled());
    expect(lastRequest()).toMatchObject({ path: '/time-status/export', includeDecommissioned: 'false' });

    m.fetch.mockResolvedValue(response(result([{ ...row('Gone'), status: 'decommissioned' }, row('Member')])));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show removed devices' }));
    const gone = within(await screen.findByTestId('time-row-Gone'));
    expect(lastRequest()).not.toHaveProperty('includeDecommissioned');
    expect(hash().get('removed')).toBe('1');
    // Marked, and no command is offered for it.
    expect(gone.getByTestId('time-removed-Gone')).toHaveTextContent('Removed');
    expect(gone.getByRole('checkbox')).toBeDisabled();
    expect(gone.getByRole('checkbox')).toHaveAttribute('title', 'A removed device takes no commands.');
    expect(screen.getByTestId('time-select-Member')).toBeEnabled();
    expect(screen.queryByTestId('time-removed-Member')).toBeNull();

    m.fetch.mockResolvedValue(response({ data: [], total: 0, page: 1, limit: 50 }));
    fireEvent.change(screen.getByTestId('time-view'), { target: { value: 'domain' } });
    await waitFor(() => expect(lastRequest().path).toBe('/time-status/domains'));
    expect(lastRequest()).not.toHaveProperty('includeDecommissioned');
  });

  it('searches on the server from the first page, and keeps the search in the address and in both views', async () => {
    window.location.hash = 'page=3';
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    search('Front %');
    await waitFor(() => expect(lastRequest()).toMatchObject({ search: 'Front %', page: '1' }));
    expect(hash().get('q')).toBe('Front %');
    // The box keeps its text while the list is read again.
    fireEvent.click(screen.getByTestId('time-refresh'));
    expect(screen.getByTestId('time-search')).toHaveValue('Front %');
    m.fetch.mockResolvedValue(response({ data: [], total: 0, page: 1, limit: 50 }));
    fireEvent.change(screen.getByTestId('time-view'), { target: { value: 'domain' } });
    await waitFor(() => expect(lastRequest()).toMatchObject({ path: '/time-status/domains', search: 'Front %' }));
  });

  it('keeps a filter that was chosen while the search still waited to be sent', async () => {
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    fireEvent.change(screen.getByTestId('time-search'), { target: { value: 'desk' } });
    fireEvent.change(screen.getByTestId('time-filter-role'), { target: { value: 'dc' } });
    await waitFor(() => expect(lastRequest()).toMatchObject({ search: 'desk', role: 'dc' }));
    expect(screen.getByTestId('time-filter-role')).toHaveValue('dc');
  });

  it('keeps the list and the focus on the column while the new order is read, and takes no ticks meanwhile', async () => {
    render(<FleetTimeSyncReport />);
    const header = await screen.findByTestId('time-sort-device');
    header.focus();
    let answer!: (value: unknown) => void;
    m.fetch.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(header);
    await waitFor(() => expect(lastRequest()).toMatchObject({ sort: 'device' }));
    expect(screen.getByTestId('time-sort-device')).toHaveFocus();
    expect(screen.getByTestId('time-results')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('time-select-Member')).toBeDisabled();
    fireEvent.click(screen.getByTestId('time-select-page'));
    expect(screen.queryByTestId('time-selected-count')).toBeNull();
    await act(async () => answer(response(result([row('Newer')]))));
    expect(await screen.findByTestId('time-row-Newer')).toBeInTheDocument();
    expect(screen.queryByTestId('time-row-Member')).toBeNull();
    expect(screen.getByTestId('time-results')).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByTestId('time-sort-device')).toHaveFocus();

    // A read that fails leaves no old rows under the new order.
    m.fetch.mockRejectedValue(new Error('offline'));
    fireEvent.click(screen.getByTestId('time-sort-device'));
    expect(await screen.findByTestId('time-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('time-row-Newer')).toBeNull();
  });

  it('goes back to the former order with Back', async () => {
    window.location.hash = 'sort=source.desc';
    render(<FleetTimeSyncReport />);
    fireEvent.click(await screen.findByTestId('time-sort-device'));
    await waitFor(() => expect(lastRequest()).toMatchObject({ sort: 'device' }));
    window.history.back();
    await waitFor(() => expect(lastRequest()).toMatchObject({ sort: 'source', sortDir: 'desc' }));
    expect(hash().get('sort')).toBe('source.desc');
  });

  it('adds no Back step for a search, and one for each filter, order and page', async () => {
    m.fetch.mockResolvedValue(response({ ...result([row('Member')]), total: 200 }));
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    const steps = window.history.length;
    search('des');
    search('desk');
    await waitFor(() => expect(lastRequest()).toMatchObject({ search: 'desk' }));
    expect(hash().get('q')).toBe('desk');
    expect(window.history.length).toBe(steps);
    fireEvent.change(screen.getByTestId('time-filter-role'), { target: { value: 'dc' } });
    fireEvent.click(await screen.findByTestId('time-sort-device'));
    await waitFor(() => expect(screen.getByTestId('time-results')).toHaveAttribute('aria-busy', 'false'));
    fireEvent.click(screen.getByTestId('time-next'));
    expect(hash().get('page')).toBe('2');
    expect(window.history.length).toBe(steps + 3);
    window.history.back();
    await waitFor(() => expect(lastRequest()).toMatchObject({ page: '1', search: 'desk', role: 'dc', sort: 'device' }));
  });

  it('keeps the focus on Next and Previous while the page is read, and does nothing at a second press', async () => {
    const page = (number: number) => response({ ...result([row(`Page${number}`)]), page: number, total: 120 });
    m.fetch.mockResolvedValue(page(1));
    render(<FleetTimeSyncReport />);
    const next = await screen.findByTestId('time-next');
    expect(screen.getByTestId('time-previous')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('time-previous'));
    expect(hash().get('page') ?? '1').toBe('1');
    let answer!: (value: unknown) => void;
    m.fetch.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(lastRequest()).toMatchObject({ page: '2' }));
    // A `disabled` button would drop the focus in a browser; jsdom does not.
    expect(next).not.toBeDisabled();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(next);
    expect(hash().get('page')).toBe('2');
    await act(async () => answer(page(2)));
    await screen.findByTestId('time-row-Page2');
    expect(screen.getByTestId('time-next')).toHaveFocus();
    expect(screen.getByTestId('time-next')).toHaveAttribute('aria-disabled', 'false');

    m.fetch.mockResolvedValue(page(3));
    fireEvent.click(screen.getByTestId('time-next'));
    await screen.findByTestId('time-row-Page3');
    expect(screen.getByTestId('time-next')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('time-next'));
    expect(hash().get('page')).toBe('3');
    expect(screen.getByTestId('time-next')).toHaveFocus();
  });

  it.each(['list', 'domain'])('fades the old rows of the view "%s" while the next ones are read', async (view) => {
    window.location.hash = `view=${view}`;
    const domain: FleetTimeDomainSummary = {
      orgId: org, orgName: 'Customer', domainDns: 'example.com', devices: 1, pdcExpected: false, pdcEnrolled: false, pdc: null,
      health: { healthy: 1, warning: 0, critical: 0, unknown: 0 },
    };
    const answer = () => response(view === 'list' ? result([row('Member')]) : { data: [domain], total: 1, page: 1, limit: 50 });
    m.fetch.mockResolvedValue(answer());
    render(<FleetTimeSyncReport />);
    const table = await screen.findByRole('table');
    const rows = () => screen.getByRole('table').querySelector('tbody');
    expect(rows()).not.toHaveClass('opacity-60');
    expect(table).not.toHaveAttribute('aria-busy');
    let done!: (value: unknown) => void;
    m.fetch.mockReturnValue(new Promise((resolve) => { done = resolve; }));
    search('desk');
    await waitFor(() => expect(rows()).toHaveClass('opacity-60'));
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    await act(async () => done(answer()));
    expect(rows()).not.toHaveClass('opacity-60');
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-busy');
  });

  it('says beside the exports when removed devices are in the files', async () => {
    render(<FleetTimeSyncReport />);
    expect(await screen.findByText(/Removed devices are in the files only while “Show removed devices” is on\./)).toBeInTheDocument();
  });

  it('sorts on the server by a click on a column, the other way at the next one, and keeps the ticks', async () => {
    window.location.hash = 'page=2';
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(lastRequest()).not.toHaveProperty('sort');
    fireEvent.click(screen.getByTestId('time-select-Member'));
    fireEvent.click(screen.getByTestId('time-sort-device'));
    await waitFor(() => expect(lastRequest()).toMatchObject({ sort: 'device', sortDir: 'asc', page: '1' }));
    await screen.findByTestId('time-row-Member');
    expect(column('Device')).toHaveAttribute('aria-sort', 'ascending');
    expect(column('Health')).toHaveAttribute('aria-sort', 'none');
    expect(screen.getByTestId('time-select-Member')).toBeChecked();
    fireEvent.click(screen.getByTestId('time-sort-device'));
    await waitFor(() => expect(lastRequest()).toMatchObject({ sort: 'device', sortDir: 'desc' }));
    expect(hash().get('sort')).toBe('device.desc');
    // The worst health and the newest report come first.
    for (const key of ['health', 'received']) {
      fireEvent.click(await screen.findByTestId(`time-sort-${key}`));
      await waitFor(() => expect(lastRequest()).toMatchObject({ sort: key, sortDir: 'desc' }));
    }
    fireEvent.click(screen.getByTestId('time-columns-trigger'));
    for (const name of [/Role/, /Source/])
      fireEvent.click(within(screen.getByTestId('time-columns')).getByRole('checkbox', { name }));
    for (const key of ['organization', 'role', 'source'])
      expect(await screen.findByTestId(`time-sort-${key}`)).toBeInTheDocument();
    // Findings are a set of things: they have no order.
    expect(screen.queryByTestId('time-sort-findings')).toBeNull();
  });

  it('reads the search and the order from the address, and drops an order it does not know', async () => {
    window.location.hash = 'q=desk&sort=source.desc&removed=1';
    const { unmount } = render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    expect(lastRequest()).toEqual({ path: '/time-status', page: '1', limit: '50', search: 'desk', sort: 'source', sortDir: 'desc' });
    unmount();
    for (const sort of ['hostname.asc', 'device', 'device.up', 'toString.asc']) {
      window.location.hash = `sort=${sort}`;
      const view = render(<FleetTimeSyncReport />);
      await screen.findByTestId('time-row-Member');
      expect(lastRequest(), sort).not.toHaveProperty('sort');
      view.unmount();
    }
  });

  it('exports the devices of the search in the order of the list, from either view', async () => {
    window.location.hash = 'q=desk&sort=source.desc';
    render(<FleetTimeSyncReport />);
    await screen.findByTestId('time-row-Member');
    for (const [button, path] of [['time-export-current', '/time-status/export'], ['time-export-history', '/time-status/history/export']] as const) {
      m.download.mockClear();
      fireEvent.click(screen.getByTestId(button));
      await waitFor(() => expect(m.download).toHaveBeenCalled());
      expect(lastRequest()).toMatchObject({ path, search: 'desk', sort: 'source', sortDir: 'desc' });
    }
    m.fetch.mockResolvedValue(response({ data: [], total: 0, page: 1, limit: 50 }));
    fireEvent.change(screen.getByTestId('time-view'), { target: { value: 'domain' } });
    await waitFor(() => expect(lastRequest().path).toBe('/time-status/domains'));
    // The domains have an order of their own.
    expect(lastRequest()).not.toHaveProperty('sort');
    m.download.mockClear();
    fireEvent.click(screen.getByTestId('time-export-current'));
    await waitFor(() => expect(m.download).toHaveBeenCalled());
    expect(lastRequest()).toMatchObject({ path: '/time-status/export', search: 'desk', sort: 'source' });
  });

  it('opens from the number of a domain exactly the devices that the search and the choice counted', async () => {
    window.location.hash = 'view=domain&q=desk&removed=1';
    const domain: FleetTimeDomainSummary = {
      orgId: org, orgName: 'Customer', domainDns: 'example.com', devices: 2, pdcExpected: false, pdcEnrolled: false, pdc: null,
      health: { healthy: 2, warning: 0, critical: 0, unknown: 0 },
    };
    m.fetch.mockImplementation(async (url: string) =>
      response(url.startsWith('/time-status/domains?') ? { data: [domain], total: 1, page: 1, limit: 50 } : result([row('Member')])));
    render(<FleetTimeSyncReport />);
    fireEvent.click(await screen.findByTestId('time-domain-devices'));
    await waitFor(() => expect(lastRequest()).toEqual({
      path: '/time-status', page: '1', limit: '50', search: 'desk', domain: 'example.com', orgId: org,
    }));
  });
});
