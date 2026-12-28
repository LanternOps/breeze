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
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions } } as never);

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

  it('over all organizations leave the organization of the header first', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    serve();
    render(<PartnerDashboard />);
    await card(ORG_A);
    fireEvent.click(screen.getByTestId('partner-total-devices'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices#class=agent', expect.anything()));
    expect(useOrgStore.getState()).toMatchObject({ currentOrgId: null, allOrgs: true });
    expect(screen.getByTestId('partner-total-organizations')).toHaveAttribute('href', '/organizations');
    expect(parseAlertsHash(new URL(screen.getByTestId('partner-total-alerts-link').getAttribute('href')!, 'http://x').hash).filter).not.toBeNull();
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
    expect(screen.getByTestId(`${LIST}-bulk-action-deploy-software`)).toBeInTheDocument();
  });

  it('offers no deployment, which runs in the organization of the header, while the header names one', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    serve();
    render(<PartnerDashboard />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    expect(await screen.findByTestId(`${LIST}-bulk-action-run-script`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-bulk-action-deploy-software`)).toBeNull();
  });

  it('offers the scripts of every organization for devices of more than one, not those of the header', async () => {
    useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never);
    serveDeviceList(
      vi.mocked(fetchWithAuth),
      () => ({ rows: [summary(1, { orgId: ORG_A }), summary(2, { orgId: 'cccccccc-0000-4000-8000-000000000001' })], total: 2 }),
      (url) => json({ data: url.startsWith('/partner/dashboard') ? CUSTOMERS : [] }),
    );
    render(<PartnerDashboard />);
    await screen.findByTestId(`${LIST}-table`);
    const scriptReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).startsWith('/scripts?'));
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(2)}`));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
    await waitFor(() => expect(scriptReads()).toHaveLength(1));
    expect(scriptReads()[0]![0]).not.toContain('orgId=');
    expect(scriptReads()[0]![1]).toMatchObject({ skipOrgIdInjection: true });
  });

  it('offers the scripts of the one organization whose devices are ticked', async () => {
    serve();
    render(<PartnerDashboard />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
    await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([url]) =>
      String(url).startsWith('/scripts?') && String(url).includes(`orgId=${ORG_A}`))).toBe(true));
  });
});
