import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { readOrgIdFromHash } from '../devices/orgHash';
import { parseListHash } from '../shared/list/useListHashState';
import { parseAlertsHash } from '../alerts/alertsHash';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: vi.fn(async () => undefined),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));

import PartnerDashboard from './PartnerDashboard';

const LIST = 'partner-devices-list';
const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000001';

// The shape `GET /partner/dashboard` sends: no health of any kind.
const CUSTOMERS = [
  {
    id: ORG_A, name: 'Alpha Org', status: 'active', deviceCount: 2, alertCount: 3, compliance: 1, mrr: 0, mrrByCurrency: [],
    devices: [
      { id: uuid(1), name: 'host-1', status: 'updating', alertCount: 0, compliance: 1, lastSeen: new Date(0).toISOString() },
      { id: uuid(2), name: 'host-2', status: 'online', alertCount: 3, compliance: null, lastSeen: new Date(0).toISOString() },
    ],
  },
  { id: ORG_B, name: 'Beta Org', status: 'active', deviceCount: 0, alertCount: 0, compliance: null, mrr: 0, mrrByCurrency: [], devices: [] },
];

const grant = (permissions: Array<{ resource: string; action: string }>) =>
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions },
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` },
  } as never);

function serve() {
  return serveDeviceList(
    vi.mocked(fetchWithAuth),
    () => ({
      rows: [
        summary(1, { orgId: ORG_A, orgName: 'Alpha Org', displayName: 'Front desk', status: 'updating' }),
        summary(2, { orgId: ORG_A, orgName: 'Alpha Org' }),
      ],
      total: 2,
    }),
    (url) => (url.startsWith('/partner/dashboard') ? json({ data: CUSTOMERS }) : undefined),
  );
}

const card = (id: string) => screen.findByTestId(`partner-organization-${id}`);

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(navigateTo).mockClear();
  window.history.replaceState(null, '', '/partner');
  window.localStorage.clear();
  grant([{ resource: '*', action: '*' }]);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true } as never);
});

describe('the organizations on /partner', () => {
  it('opens the record of an organization from its card and from its billing row', async () => {
    serve();
    render(<PartnerDashboard />);
    const links = [
      within(await card(ORG_A)).getByRole('link', { name: 'Alpha Org' }),
      within(screen.getByTestId(`partner-billing-${ORG_A}`)).getByRole('link', { name: 'Alpha Org' }),
    ];
    for (const link of links) expect(link).toHaveAttribute('href', `/organizations/${ORG_A}`);
    expect(document.querySelector('a[href^="/partner/customers"]')).toBeNull();
    expect(screen.getByRole('link', { name: 'Manage organizations' })).toHaveAttribute('href', '/organizations');
  });

  it('claims no health, which the server does not send', async () => {
    serve();
    render(<PartnerDashboard />);
    await card(ORG_A);
    expect(screen.queryByText('Needs attention')).toBeNull();
    expect(screen.queryByText(/health/i)).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Health' })).toBeNull();
  });

  it('calls the score the security score and shows 1 of 100 as 1', async () => {
    serve();
    render(<PartnerDashboard />);
    const alpha = await card(ORG_A);
    expect(within(alpha).getByText('Security score')).toBeInTheDocument();
    expect(within(alpha).getByText('1/100')).toBeInTheDocument();
    expect(screen.queryByText('100%')).toBeNull();
    expect(screen.queryByText('Compliance')).toBeNull();
    expect(within(await card(ORG_B)).queryByText('0/100')).toBeNull();
  });

  it('sorts by name, or by the lowest security score with the organizations without one last', async () => {
    const scored = [
      { ...CUSTOMERS[1], id: 'o1', name: 'A none', compliance: null },
      { ...CUSTOMERS[1], id: 'o2', name: 'C low', compliance: 20 },
      { ...CUSTOMERS[1], id: 'o3', name: 'B high', compliance: 80 },
    ];
    serveDeviceList(vi.mocked(fetchWithAuth), () => ({ rows: [], total: 0 }),
      (url) => (url.startsWith('/partner/dashboard') ? json({ data: scored }) : undefined));
    render(<PartnerDashboard />);
    await card('o1');
    const order = () => screen.getAllByTestId(/^partner-organization-/).map((el) => el.dataset.testid!.slice(-2));
    expect(order()).toEqual(['o1', 'o3', 'o2']);
    // The device list below has a "Sort by" of its own (its phone layout).
    fireEvent.change(screen.getAllByRole('combobox', { name: 'Sort by' })[0]!, { target: { value: 'securityScore' } });
    expect(order()).toEqual(['o2', 'o3', 'o1']);
  });

  it('calls an organization an organization', async () => {
    serve();
    render(<PartnerDashboard />);
    await card(ORG_A);
    expect(screen.getByRole('heading', { level: 1, name: 'Partner overview' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/customer/i);
  });
});

describe('the states of /partner', () => {
  it('says that the read failed and reads again on request', async () => {
    serve();
    const answer = vi.mocked(fetchWithAuth).getMockImplementation()!;
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({}, 500));
    render(<PartnerDashboard />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch partner dashboard');
    vi.mocked(fetchWithAuth).mockImplementation(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await card(ORG_A);
  });

  it('a read that reaches no server says so in the words of the page, not of the browser', async () => {
    vi.mocked(fetchWithAuth).mockRejectedValue(new TypeError('NetworkError when attempting to fetch resource.'));
    render(<PartnerDashboard />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch partner dashboard');
    expect(screen.queryByText(/NetworkError/)).toBeNull();
  });
});

describe('the ways to the lists on /partner', () => {
  it('open the devices and the open alerts of that organization', async () => {
    serve();
    render(<PartnerDashboard />);
    const alpha = await card(ORG_A);
    const devices = new URL(within(alpha).getByRole('link', { name: 'Show the devices of Alpha Org (2)' }).getAttribute('href')!, 'http://x');
    expect(devices.pathname).toBe('/devices');
    expect(readOrgIdFromHash(devices.hash)).toBe(ORG_A);
    expect(parseListHash(devices.hash).cls).toBe('agent');
    const alerts = new URL(within(alpha).getByRole('link', { name: 'Show the open alerts of Alpha Org' }).getAttribute('href')!, 'http://x');
    expect(alerts.pathname).toBe('/alerts');
    expect(alerts.searchParams.get('orgId')).toBe(ORG_A);
    expect(parseAlertsHash(alerts.hash).filter).toMatchObject({
      conditions: [{ field: 'status', value: ['active', 'acknowledged'] }],
    });
    // The number itself opens nothing: the Alerts page also lists alerts that the number leaves out.
    expect(within(alpha).getByText('3').closest('a')).toBeNull();
    // No devices to open.
    expect(within(await card(ORG_B)).queryByRole('link', { name: /Show the devices/ })).toBeNull();
  });

  it('over all organizations are links while the header names no organization', async () => {
    serve();
    render(<PartnerDashboard />);
    await card(ORG_A);
    expect(screen.getByTestId('partner-total-organizations')).toHaveAttribute('href', '/organizations');
    expect(screen.getByTestId('partner-total-devices')).toHaveAttribute('href', '/devices#class=agent');
    expect(parseAlertsHash(new URL(screen.getByTestId('partner-total-alerts-link').getAttribute('href')!, 'http://x').hash).filter).not.toBeNull();
  });

  it.each([
    ['partner-total-devices', '/devices#class=agent'],
    ['partner-total-alerts-link', '/alerts#'],
    ['partner-view-open-alerts', '/alerts#'],
  ])('%s leaves the organization of the header and offers no address that a new tab opens with fewer rows', async (testId, address) => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    serve();
    render(<PartnerDashboard />);
    await card(ORG_A);
    const control = screen.getByTestId(testId);
    expect(control.tagName).toBe('BUTTON');
    expect(control.closest('a')).toBeNull();
    expect(control).toHaveAttribute('title', 'Leaves the organization in the header and shows all organizations.');
    fireEvent.click(control);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(expect.stringContaining(address), expect.anything()));
    expect(useOrgStore.getState()).toMatchObject({ currentOrgId: null, allOrgs: true });
  });

  it('are read for every organization, whatever the header names', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    serve();
    render(<PartnerDashboard />);
    await card(ORG_A);
    const read = vi.mocked(fetchWithAuth).mock.calls.find(([url]) => url === '/partner/dashboard');
    expect(read![1]).toMatchObject({ skipOrgIdInjection: true });
  });

  it('say that alerts are not available to a reader without that permission, and offer no way to them', async () => {
    grant([{ resource: 'organizations', action: 'read' }, { resource: 'devices', action: 'read' }]);
    serve();
    render(<PartnerDashboard />);
    const alpha = await card(ORG_A);
    expect(within(alpha).getByText('Not available')).toHaveAttribute('title', 'Your role cannot read alerts.');
    expect(screen.getByTestId('partner-total-alerts')).toHaveTextContent('Not available');
    expect(screen.queryByRole('link', { name: 'View open alerts' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open reports' })).toBeNull();
  });
});

describe('the devices on /partner', () => {
  it('are the shared device list over every organization, whatever the header names', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    const server = serve();
    render(<PartnerDashboard />);
    const table = await screen.findByTestId(`${LIST}-table`);
    expect(server.queries[0]).toMatchObject({ scope: {}, class: 'agent', page: 1 });
    // Its display name with the hostname beside it, its own state, and no invented 1970.
    expect(within(table).getByText('Front desk')).toBeInTheDocument();
    expect(within(table).getByText('host-1')).toBeInTheDocument();
    expect(within(table).getAllByText('Updating').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/1970|Unknown/);
    expect(within(table).getAllByRole('link', { name: 'Alpha Org' })[0]).toHaveAttribute('href', `/organizations/${ORG_A}`);
    // The score of the page's own read, per device.
    expect(within(table).getByText('1/100')).toBeInTheDocument();
  });

  it('can be ticked and acted on', async () => {
    serve();
    render(<PartnerDashboard />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    expect(await screen.findByTestId(`${LIST}-bulk-action-run-script`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-more`));
    expect(await screen.findByTestId(`${LIST}-bulk-action-deploy-software`)).toBeInTheDocument();
  });

  it('offers no deployment, which runs in the organization of the header, while the header names one', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    serve();
    render(<PartnerDashboard />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    expect(await screen.findByTestId(`${LIST}-bulk-action-run-script`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-more`));
    expect(await screen.findByTestId(`${LIST}-bulk-action-reboot`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-bulk-action-deploy-software`)).toBeNull();
  });

  describe('the scripts that are offered while the header names another organization', () => {
    const ORG_C = 'cccccccc-0000-4000-8000-000000000001';
    const scriptReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith('/scripts?'));
    const open = async (orgIds: string[], eligibleIds: string[] = []) => {
      useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
      const counts = { 'run-script': { eligible: eligibleIds.length, overCap: false, blockReason: null } };
      serveDeviceList(
        vi.mocked(fetchWithAuth),
        () => ({ rows: orgIds.map((orgId, i) => summary(i + 1, { orgId })), total: Math.max(orgIds.length, eligibleIds.length) }),
        (url, body) => {
          if (url !== '/devices/query/targets') return json({ data: url.startsWith('/partner/dashboard') ? CUSTOMERS : [] });
          return (body as { countOnly?: boolean }).countOnly
            ? json({ counts })
            : json({ eligibleIds, eligibleCount: eligibleIds.length, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
        },
      );
      render(<PartnerDashboard />);
      await screen.findByTestId(`${LIST}-table`);
    };
    const tick = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));
    const runTicked = async () => fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
    const runAllMatching = async () => {
      fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
      fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
      const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
      await waitFor(() => expect(run).not.toHaveAttribute('aria-disabled'));
      fireEvent.click(run);
      fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    };

    it('are those of the one organization whose devices are ticked', async () => {
      await open([ORG_A, ORG_A, ORG_C]);
      tick(1);
      tick(2);
      await runTicked();
      await waitFor(() => expect(scriptReads()).toHaveLength(1));
      expect(scriptReads()[0]![0]).toContain(`orgId=${ORG_A}`);
    });

    it('are those of every organization for ticked devices of more than one', async () => {
      await open([ORG_A, ORG_C]);
      tick(1);
      tick(2);
      await runTicked();
      await waitFor(() => expect(scriptReads()).toHaveLength(1));
      expect(scriptReads()[0]![0]).not.toContain('orgId=');
      expect(scriptReads()[0]![1]).toMatchObject({ skipOrgIdInjection: true });
    });

    it('are those of the organization of the device whose row was used', async () => {
      await open([ORG_A, ORG_C]);
      fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-menu-agent:${uuid(2)}`));
      fireEvent.click(await screen.findByTestId(`${LIST}-action-run-script-agent:${uuid(2)}`));
      await waitFor(() => expect(scriptReads()).toHaveLength(1));
      expect(scriptReads()[0]![0]).toContain(`orgId=${ORG_C}`);
    });

    it('stay those of the header for all matching devices when one of them was never shown', async () => {
      await open([ORG_A], [uuid(1), uuid(9)]);
      await runAllMatching();
      await waitFor(() => expect(scriptReads()).toHaveLength(1));
      expect(scriptReads()[0]![0]).not.toContain('orgId=');
      expect(scriptReads()[0]![1]?.skipOrgIdInjection).not.toBe(true);
    });
  });

  it('runs a script on every matching device: also one that no page showed, and not the unticked one', async () => {
    const unseen = uuid(77);
    const targetReads: Array<{ countOnly?: boolean; excluded?: string[] }> = [];
    serveDeviceList(
      vi.mocked(fetchWithAuth),
      () => ({ rows: [summary(1, { orgId: ORG_A }), summary(2, { orgId: ORG_A })], total: 60 }),
      (url, body) => {
        if (url.startsWith('/partner/dashboard')) return json({ data: CUSTOMERS });
        if (url.startsWith('/scripts?')) {
          return json({ data: [{ id: 's1', name: 'Cleanup', language: 'powershell', osTypes: ['windows'], category: 'General' }], pagination: { page: 1, limit: 100, total: 1 } });
        }
        if (url === '/scripts/s1/execute') {
          return json({ targets: (body as { deviceIds: string[] }).deviceIds.map((id) => ({ requestedDeviceId: id, admission: 'admitted', executionId: id })) }, 201);
        }
        if (url === '/devices/query/targets') {
          targetReads.push(body as (typeof targetReads)[number]);
          return (body as { countOnly?: boolean }).countOnly
            ? json({ counts: { 'run-script': { eligible: 2, overCap: false, blockReason: null } } })
            : json({ eligibleIds: [uuid(1), unseen], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
        }
        return json({ data: [] });
      },
    );
    render(<PartnerDashboard />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(2)}`));
    const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
    await waitFor(() => expect(run).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(run);
    fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    fireEvent.click(await screen.findByTestId('script-picker-row-s1'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    const sent = () => vi.mocked(fetchWithAuth).mock.calls.find(([url]) => url === '/scripts/s1/execute');
    await waitFor(() => expect(sent()).toBeDefined());
    expect(JSON.parse(String(sent()![1]!.body)).deviceIds).toEqual([uuid(1), unseen]);
    expect(targetReads.find((read) => !read.countOnly)!.excluded).toEqual([`agent:${uuid(2)}`]);
  });
});

describe('the search and the order of the organizations are in the address (SF3)', () => {
  const search = () => screen.findByRole('textbox', { name: 'Search organizations' });
  // The first one on the page: the device list below has its own.
  const order = () => screen.getAllByRole('combobox', { name: 'Sort by' })[0]!;
  // The device list writes its own page size as well.
  const address = () => {
    const keys = new URLSearchParams(window.location.hash.slice(1));
    keys.delete('devices.size');
    return Object.fromEntries(keys);
  };
  const names = () => screen.getAllByTestId(/^partner-organization-/).map((el) => within(el).getAllByRole('link')[0]!.textContent);

  it('a reload shows the same search and the same order', async () => {
    serve();
    const first = render(<PartnerDashboard />);
    fireEvent.change(await search(), { target: { value: 'org' } });
    fireEvent.change(order(), { target: { value: 'securityScore' } });
    first.unmount();

    render(<PartnerDashboard />);
    expect(await search()).toHaveValue('org');
    expect(order()).toHaveValue('securityScore');
    expect(names()).toEqual(['Alpha Org', 'Beta Org']);
  });

  it('a link narrows the cards, and Back to another address follows it', async () => {
    serve();
    window.history.replaceState(null, '', '/partner#q=beta');
    render(<PartnerDashboard />);
    expect(await search()).toHaveValue('beta');
    expect(names()).toEqual(['Beta Org']);
    window.location.hash = 'q=alpha';
    await waitFor(() => expect(names()).toEqual(['Alpha Org']));
  });

  it('leaves the address of the device list below alone, and its own defaults out', async () => {
    serve();
    window.history.replaceState(null, '', '/partner#devices.q=host&devices.sort=hostname.desc');
    render(<PartnerDashboard />);
    fireEvent.change(await search(), { target: { value: 'a, b & c' } });
    expect(await search()).toHaveValue('a, b & c');
    expect(address()).toEqual({ 'devices.q': 'host', 'devices.sort': 'hostname.desc', q: 'a, b & c' });
    fireEvent.change(await search(), { target: { value: '' } });
    fireEvent.change(order(), { target: { value: 'devices' } });
    fireEvent.change(order(), { target: { value: 'name' } });
    expect(address()).toEqual({ 'devices.q': 'host', 'devices.sort': 'hostname.desc' });
  });

  it('ignores an order the page does not have', async () => {
    serve();
    window.history.replaceState(null, '', '/partner#sort=health');
    render(<PartnerDashboard />);
    await search();
    expect(order()).toHaveValue('name');
  });

  it('keeps the view across an organization switch: the page shows every organization either way', async () => {
    serve();
    window.history.replaceState(null, '', '/partner#q=beta&sort=devices');
    render(<PartnerDashboard />);
    await search();
    expect(orgSwitchKeptHash()).toMatch(/^q=beta&sort=devices/);
  });
});
