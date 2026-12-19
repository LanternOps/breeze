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
    await screen.findByTestId('record-jump-off-devicesAgent-count');
    expect(fetchMock).toHaveBeenCalledWith(`/orgs/sites/${SITE_ID}/summary`, { orgIdOverride: ORG_ID });
  });

  it('shows agent, network and manual device counts, each linking to the Devices tab on that class', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-devicesAgent-count')).toHaveTextContent('12');
    expect(screen.getByTestId('record-jump-off-devicesNetwork-count')).toHaveTextContent('3');
    for (const [id, cls] of [['devicesAgent', 'agent'], ['devicesNetwork', 'network'], ['devicesManual', 'manual']] as const) {
      const hash = hashOf(link(id));
      expect(tabFromHash(hash)).toBe('devices');
      expect(listClassFromHash(hash, 'devices')).toBe(cls);
      const state = parseListHash(hash, { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS });
      expect(state.filter?.conditions).toEqual([{ field: 'siteId', operator: 'equals', value: SITE_ID }]);
    }
  });

  it('shows open, critical and high alert counts, each linking with status and severity', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-alerts-count')).toHaveTextContent('7');
    expect(screen.getByTestId('record-jump-off-alertsCritical-count')).toHaveTextContent('2');
    expect(parseAlertsHash(hashOf(link('alerts')))).toMatchObject({ status: ['active', 'acknowledged'], severity: [], site: SITE_ID });
    expect(parseAlertsHash(hashOf(link('alertsCritical')))).toMatchObject({ status: ['active', 'acknowledged'], severity: ['critical'], site: SITE_ID });
    expect(parseAlertsHash(hashOf(link('alertsHigh')))).toMatchObject({ status: ['active', 'acknowledged'], severity: ['high'], site: SITE_ID });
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
    await screen.findByTestId('record-jump-off-devicesAgent-count');
    for (const id of ['alerts', 'alertsCritical', 'alertsHigh', 'policies']) {
      expect(screen.queryByTestId(`record-jump-off-${id}-count`)).toBeNull();
      expect(screen.queryByTestId(`record-jump-off-${id}-retry`)).toBeNull();
    }
    expect(screen.getByTestId('record-jump-off-alerts')).toBeInTheDocument();
  });

  it('a failed summary shows Could not load with Retry on each count and leaves every link working', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    render(<SiteOverviewTab site={site} />);
    const ids = ['devicesAgent', 'devicesNetwork', 'devicesManual', 'alerts', 'alertsCritical', 'alertsHigh', 'networkAssets', 'policies'];
    for (const id of ids) {
      expect(await screen.findByTestId(`record-jump-off-${id}-retry`)).toBeInTheDocument();
      expect(screen.queryByTestId(`record-jump-off-${id}-count`)).toBeNull();
      expect(link(id)).toBeTruthy();
    }
    expect(screen.getAllByText('Could not load')).toHaveLength(ids.length);
  });

  it('a thrown read is a failed read, not a zero', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    render(<SiteOverviewTab site={site} />);
    expect(await screen.findByTestId('record-jump-off-alerts-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('record-jump-off-alerts-count')).toBeNull();
  });

  it('Retry re-reads the summary and draws the counts', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) }).mockResolvedValueOnce(ok(full));
    render(<SiteOverviewTab site={site} />);
    fireEvent.click(await screen.findByTestId('record-jump-off-alerts-retry'));
    expect(await screen.findByTestId('record-jump-off-alerts-count')).toHaveTextContent('7');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('record-jump-off-alerts-retry')).toBeNull();
  });

  it('a zero reads in words, not as a number', async () => {
    fetchMock.mockResolvedValue(ok(full));
    render(<SiteOverviewTab site={site} />);
    await waitFor(() => expect(screen.getByTestId('record-jump-off-devicesManual-count')).toHaveTextContent('No manual devices'));
    expect(screen.getByTestId('record-jump-off-alertsHigh-count')).toHaveTextContent('No high alerts');
    expect(screen.getByTestId('record-jump-off-alertsHigh-count').textContent).not.toMatch(/^0$/);
  });

  it('draws no count before the read answers', () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-alerts-count')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-alerts-retry')).toBeNull();
  });
});
