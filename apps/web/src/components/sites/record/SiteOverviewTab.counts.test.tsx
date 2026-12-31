import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteOverviewTab from './SiteOverviewTab';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import { parseDiscoveryHash } from '@/components/discovery/discoveryHash';
import { listClassFromHash } from '@/components/devices/list/DeviceListView';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { SITE_RECORD_TABS, tabFromHash } from './siteRecordTabs';
import { useOrgStore } from '@/stores/orgStore';

const granted = vi.hoisted(() => new Set<string>());
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC', address: null, contact: null };

const full = {
  siteId: SITE_ID,
  orgId: ORG_ID,
  devices: { agent: 12, network: 3, manual: 0 },
  alerts: { open: 7, critical: 2, high: 0 },
  discoveredAssets: { total: 9 },
  policies: { assignedHere: 4 },
};
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const hashOf = (href: string | null) => (href ? href.slice(href.indexOf('#')) : '');
const link = (id: string) => screen.getByTestId(`record-jump-off-${id}`).getAttribute('href');

describe('SiteOverviewTab: counts (#14524)', () => {
  beforeEach(() => {
    granted.clear();
    for (const p of ['devices:read', 'alerts:read', 'tickets:read', 'topology:read']) granted.add(p);
    fetchMock.mockReset();
    useOrgStore.setState({ organizations: [{ id: ORG_ID, name: 'Org One' }] as never });
  });

  it('reads the summary pinned to the site organization', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    await screen.findByTestId('record-jump-off-devices-count');
    expect(fetchMock).toHaveBeenCalledWith(`/orgs/sites/${SITE_ID}/summary`, { orgIdOverride: ORG_ID });
  });

  it('the Devices tile counts all classes and opens the tab on class all; sub-counts link to their class', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-devices-count')).toHaveTextContent('15');
    const all = hashOf(link('devices'));
    expect(listClassFromHash(all, 'devices')).toBe('all');
    for (const id of ['agent', 'network'] as const) {
      const hash = hashOf(link(`devices-${id}`));
      expect(tabFromHash(hash)).toBe('devices');
      expect(listClassFromHash(hash, 'devices')).toBe(id);
      const state = parseListHash(hash, { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS });
      expect(state.filter?.conditions).toEqual([{ field: 'siteId', operator: 'equals', value: SITE_ID }]);
    }
    expect(screen.getByTestId('record-jump-off-devices-agent')).toHaveTextContent('12');
    expect(screen.getByTestId('record-jump-off-devices-network')).toHaveTextContent('3');
    // A zero part is not drawn ("0 manual" would be noise).
    expect(screen.queryByTestId('record-jump-off-devices-manual')).toBeNull();
  });

  it('the Open alerts tile counts open; critical and high link with status and severity; a zero part is not drawn', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-alerts-count')).toHaveTextContent('7');
    expect(screen.getByTestId('record-jump-off-alerts-critical')).toHaveTextContent('2');
    expect(screen.queryByTestId('record-jump-off-alerts-high')).toBeNull();
    expect(parseAlertsHash(hashOf(link('alerts')))).toMatchObject({ filter: { conditions: [{ field: 'status', operator: 'in', value: ['active', 'acknowledged'] }] }, site: SITE_ID });
    expect(parseAlertsHash(hashOf(link('alerts-critical')))).toMatchObject({ filter: { conditions: [{ field: 'status', operator: 'in', value: ['active', 'acknowledged'] }, { field: 'severity', operator: 'equals', value: 'critical' }] }, site: SITE_ID });
  });

  it('the high alerts sub-count links with severity high', async () => {
    fetchMock.mockResolvedValue(ok({ ...full, alerts: { open: 7, critical: 0, high: 5 } }));
    render(<SiteOverviewTab site={site} />);
    await screen.findByTestId('record-jump-off-alerts-high');
    expect(parseAlertsHash(hashOf(link('alerts-high')))).toMatchObject({ filter: { conditions: [{ field: 'status', operator: 'in', value: ['active', 'acknowledged'] }, { field: 'severity', operator: 'equals', value: 'high' }] }, site: SITE_ID });
  });

  it('counts discovered assets and policies on their own links', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-networkAssets-count')).toHaveTextContent('9');
    expect(parseDiscoveryHash(hashOf(link('networkAssets')))).toEqual({ tab: 'assets', siteId: SITE_ID });
    expect(screen.getByTestId('record-jump-off-policies-count')).toHaveTextContent('4');
    expect(tabFromHash(hashOf(link('policies')))).toBe('policies');
  });

  it('draws no count for a section the caller lacks, and keeps the links its own gate allows', async () => {
    const { alerts: _a, policies: _p, ...rest } = full;
    fetchMock.mockResolvedValue(ok(rest));
    render(<SiteOverviewTab site={site} />);
    await screen.findByTestId('record-jump-off-devices-count');
    for (const id of ['alerts', 'policies']) {
      expect(screen.queryByTestId(`record-jump-off-${id}-count`)).toBeNull();
      expect(screen.queryByTestId(`record-jump-off-${id}-retry`)).toBeNull();
    }
    expect(screen.queryByTestId('record-jump-off-alerts-critical')).toBeNull();
    expect(screen.getByTestId('record-jump-off-alerts')).toBeInTheDocument();
  });

  it('a failed summary shows Could not load with Retry on each count, draws no sub-counts, and leaves every link working', async () => {
    // The other tiles have reads of their own.
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/summary') ? { ok: false, status: 503, json: async () => ({}) } : ok({})));
    render(<SiteOverviewTab site={site} />);
    const ids = ['devices', 'alerts', 'networkAssets', 'policies'];
    for (const id of ids) {
      expect(await screen.findByTestId(`record-jump-off-${id}-retry`)).toBeInTheDocument();
      expect(screen.queryByTestId(`record-jump-off-${id}-count`)).toBeNull();
      expect(link(id)).toBeTruthy();
    }
    expect(screen.getAllByText('Could not load')).toHaveLength(ids.length);
    expect(screen.queryByTestId('record-jump-off-devices-agent')).toBeNull();
  });

  it('a thrown read is a failed read, not a zero', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-alerts-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('record-jump-off-alerts-count')).toBeNull();
  });

  it('Retry re-reads the summary and draws the counts', async () => {
    let summary: unknown = { ok: false, status: 500, json: async () => ({}) };
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/summary') ? summary : ok({})));
    render(<SiteOverviewTab site={site} />);
    const retry = await screen.findByTestId('record-jump-off-alerts-retry');
    summary = ok(full);
    fireEvent.click(retry);
    expect(await screen.findByTestId('record-jump-off-alerts-count')).toHaveTextContent('7');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/summary'))).toHaveLength(2);
    expect(screen.queryByTestId('record-jump-off-alerts-retry')).toBeNull();
  });

  it('a zero reads in words, not as a number', async () => {
    fetchMock.mockResolvedValue(ok({ ...full, devices: { agent: 0, network: 0, manual: 0 }, alerts: { open: 0, critical: 0, high: 0 } }));
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(screen.getByTestId('record-jump-off-devices-count')).toHaveTextContent('No devices'));
    expect(screen.getByTestId('record-jump-off-alerts-count')).toHaveTextContent('No open alerts');
    expect(screen.queryByTestId('record-jump-off-alerts-critical')).toBeNull();
  });

  it('draws no count before the read answers', () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-alerts-count')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-alerts-retry')).toBeNull();
  });
});
