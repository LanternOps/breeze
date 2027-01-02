import '@/lib/i18n';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';
import { siteNetworkMonitoring } from '@/lib/siteLinks';
import { useOrgStore } from '@/stores/orgStore';
import { giveTabsRoom } from '@/testUtils/tabWidths';
import { useSiteNumbers } from '../sites/record/useSiteNumbers';
import MonitoringPage from './MonitoringPage';
import { answerNetworkAssets, FLEET, HQ, ORG } from './networkAssetTestServer';

// The real list and the real Results tab on one page and in one address.
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../monitors/NetworkCheckConversionBanner', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateList', () => ({ default: () => <div data-testid="templates-tab" /> }));
vi.mock('../snmp/SNMPTemplateEditor', () => ({
  default: ({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) => <input aria-label="Template name" onChange={() => onDirtyChange?.(true)} />,
}));

const fetchMock = vi.mocked(fetchWithAuth);
let oldApi: boolean;
let checks: Array<typeof check>;
const check = {
  id: 'c1', orgId: ORG, assetId: null as string | null, name: 'HQ ping', monitorType: 'icmp_ping', target: '10.0.0.1', config: {}, pollingInterval: 60,
  timeout: 5, isActive: true, lastChecked: null, lastStatus: 'offline', lastResponseMs: null, lastError: null,
  consecutiveFailures: 0, managedByMonitorId: null, retiredAt: null, createdAt: '', updatedAt: '',
};
const reads = (pattern: RegExp) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => pattern.test(url));
const listReads = () => reads(/^\/network\/assets(\?|$)/);
const rowIds = () => screen.queryAllByTestId(/^network-assets-table-row-/).map((tr) => tr.getAttribute('data-focus-row'));
const open = (address: string) => {
  window.history.replaceState({}, '', `/monitoring${address}`);
  return render(<MonitoringPage />);
};
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
giveTabsRoom();

beforeEach(() => {
  oldApi = false;
  checks = [check];
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Contoso' }] } as never);
  vi.mocked(navigateTo).mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => {
    const path = String(url);
    if (oldApi && path.startsWith('/network/assets')) return new Response('{}', { status: 404 });
    if (path === `/orgs/sites/${HQ}`) return new Response(JSON.stringify({ id: HQ, name: 'HQ', orgId: ORG }));
    if (path.startsWith('/monitors')) return new Response(JSON.stringify({ data: checks }));
    const { status, body } = answerNetworkAssets(FLEET, path) ?? { status: 200, body: {} };
    return new Response(JSON.stringify(body), { status });
  });
});

describe('a list writes only while its own tab is open', () => {
  it('a template with unsaved changes stays on another tab, and the list of templates does not', async () => {
    open('#templates');
    await screen.findByTestId('templates-tab');
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'Mine' } });
    tab('Results');
    await screen.findAllByText('HQ ping');
    expect(screen.queryByTestId('templates-tab')).toBeNull();
    expect(screen.getByLabelText('Template name')).toHaveValue('Mine');
  });

  it('a link to a page of the checks of one asset opens that page with one read', async () => {
    useAuthStore.setState({ preferencesUnread: false });
    checks = Array.from({ length: 60 }, (_, n) => ({ ...check, id: `c${n}`, name: `Check ${n}`, assetId: 'a-1' }));
    open('?assetId=a-1#results&checks.page=2');
    await waitFor(() => expect(screen.queryAllByTestId(/-table-row-c\d+$/)).toHaveLength(10));
    expect(window.location.hash).toContain('checks.page=2');
    expect(reads(/^\/monitors\?/).every((url) => url.includes('assetId=a-1'))).toBe(true);
  });
});

describe('Assets and Results in one address', () => {
  it('neither reads the keys of the other, and each finds its own again', async () => {
    open('#assets&all=1&type=router&q=cut&checkType=icmp_ping');
    await waitFor(() => expect(rowIds()).toEqual(['cut']));
    const assets = window.location.hash;

    tab('Results');
    expect(await screen.findAllByText('HQ ping')).not.toHaveLength(0);
    const [checks] = reads(/^\/monitors/);
    expect(checks).toContain('icmp_ping');
    expect(checks).not.toMatch(/router|cut|filter|sort|page/);

    tab('Assets');
    await waitFor(() => expect(rowIds()).toEqual(['cut']));
    // Results wrote its own keys; those of Assets are as they were.
    const withoutChecks = (hash: string) => hash.replace(/&(checkType=|checks\.)[^&]*/g, '');
    expect(withoutChecks(window.location.hash)).toBe(withoutChecks(assets));
    expect(window.location.hash).toContain('&checks.filters=');
    expect(listReads()).toHaveLength(2);
    expect(listReads()[1]).toBe(listReads()[0]);
    expect(listReads()[0]).not.toMatch(/check|icmp/);
  });

  it('an old link to Results keeps its asset keys, read once Assets opens', async () => {
    open('#checks&state=paused');
    await screen.findAllByText('HQ ping');
    tab('Assets');
    await waitFor(() => expect(rowIds()).toEqual(['off']));
    expect(listReads()).toHaveLength(1);
  });
});

describe('a link to one asset', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  it('opens its settings', async () => {
    open(`?assetId=${ID}`);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`/devices/network/${ID}#overview/settings/monitoring`, { replace: true }));
  });

  it('with #checks: its checks, and New check is prefilled', async () => {
    open(`?assetId=${ID}#checks`);
    await waitFor(() => expect(reads(/^\/monitors/).at(-1)).toContain(`assetId=${ID}`));
    // One button: the one of the list, which takes the asset with it.
    fireEvent.click(await screen.findByRole('button', { name: 'New check' }));
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith(`/alerts/monitors/new#kind=network_check&assetId=${ID}`);
  });
});

describe("the number on a site's record", () => {
  it('equals the list its link opens', async () => {
    const { result } = renderHook(() => useSiteNumbers({ id: HQ, orgId: ORG }, { tickets: false, devices: true }));
    await waitFor(() => expect(result.current.numbers.networkMonitoring).toBeGreaterThan(0));
    // Neither every asset of the site nor every monitored one of the organization.
    expect(result.current.numbers.networkMonitoring).toBe(4);
    open(siteNetworkMonitoring(HQ)!.replace('/monitoring', ''));
    await waitFor(() => expect(rowIds()).toHaveLength(4));
  });
});

describe('a server without the new reads', () => {
  it('leaves Results and Templates working', async () => {
    oldApi = true;
    open('#assets');
    expect(await screen.findByTestId('network-assets-state-error')).toBeInTheDocument();
    expect(screen.getByTestId('network-assets-state-retry')).toBeInTheDocument();
    tab('Results');
    expect(await screen.findAllByText('HQ ping')).not.toHaveLength(0);
    tab('SNMP Templates');
    expect(screen.getByTestId('templates-tab')).toBeInTheDocument();
  });
});
