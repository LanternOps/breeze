import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavViewer } from '../../lib/navVisibility';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const viewerRef = vi.hoisted(() => ({ current: null as unknown as NavViewer }));
vi.mock('../../lib/navVisibility', async (orig) => ({
  ...(await orig<typeof import('../../lib/navVisibility')>()),
  useNavViewer: () => viewerRef.current,
}));

import FleetStatusCard from './FleetStatusCard';
import { parseListHash } from '../shared/list/useListHashState';
const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
const readDeviceClassFromHash = (hash: string) => parseListHash(hash).cls;
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertsSummary, DeviceStats, OfflineDevice } from './types';

function loaded<T>(data: T): DashboardQueryState<T> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

const openAlerts = (open: Partial<AlertsSummary['openBySeverity']>): AlertsSummary => ({
  bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  openBySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0, ...open },
  byStatus: { active: 0, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
  total: 0,
});

const fullViewer: NavViewer = {
  isPlatformAdmin: false,
  permissions: [{ resource: '*', action: '*' }],
  getScope: () => 'partner',
  toolSourcesEnabled: false,
  aiForOfficeEnabled: false,
  serviceManagementMode: 'native',
};

// 12 offline > 5 shown rows ⇒ the "View N offline" link renders.
const stats: DeviceStats = {
  total: 30,
  online: 15,
  offline: 12,
  byStatus: { online: 15, offline: 12, maintenance: 3 },
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};
const offlineRows: OfflineDevice[] = Array.from({ length: 6 }, (_, i) => ({
  id: `d${i}`,
  hostname: `host-${String.fromCharCode(97 + i)}`,
  lastSeenAt: '2026-10-01T00:00:00Z',
}));

const hashOf = (href: string | null) => href!.slice(href!.indexOf('#'));

beforeEach(() => {
  viewerRef.current = fullViewer;
});

describe('FleetStatusCard links', () => {
  const renderCard = () =>
    render(<FleetStatusCard devices={loaded(stats)} offline={loaded(offlineRows)} alerts={loaded(openAlerts({}))} showOrg={false} onChanged={() => {}} />);

  it('title links to agent devices with data-testid', () => {
    renderCard();
    const link = screen.getByTestId('dashboard-fleet-title-link');
    expect(link.getAttribute('href')).toBe('/devices#class=agent');
  });

  it('legend Online / Offline decode to status equals + agent', () => {
    renderCard();
    for (const [id, status] of [
      ['dashboard-fleet-legend-online-link', 'online'],
      ['dashboard-fleet-legend-offline-link', 'offline'],
    ] as const) {
      const href = screen.getByTestId(id).getAttribute('href');
      expect(href).not.toContain('?status=');
      expect(readDeviceClassFromHash(hashOf(href))).toBe('agent');
      expect(decodeFilterFromHash(hashOf(href))?.conditions).toEqual([
        { field: 'status', operator: 'equals', value: status },
      ]);
    }
  });

  it('legend Other decodes to status in the remaining byStatus keys', () => {
    renderCard();
    const href = screen.getByTestId('dashboard-fleet-legend-other-link').getAttribute('href');
    expect(decodeFilterFromHash(hashOf(href))?.conditions).toEqual([
      { field: 'status', operator: 'in', value: ['maintenance'] },
    ]);
  });

  it('leaves a device in maintenance out of the offline rows, as the Offline count does', () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    render(<FleetStatusCard
      devices={loaded(stats)}
      offline={loaded([{ id: 'm', hostname: 'in-maintenance', maintenanceUntil: at(3_600_000) }, { id: 'o', hostname: 'plain-offline', maintenanceUntil: at(-1000) }])}
      alerts={loaded(openAlerts({}))}
      showOrg={false}
      onChanged={() => {}}
    />);
    expect(screen.queryByText('in-maintenance')).toBeNull();
    expect(screen.getByText('plain-offline')).toBeInTheDocument();
  });

  it('"View N offline" decodes to status equals offline + agent (the old ?status=offline href was dead)', () => {
    renderCard();
    const href = screen.getByTestId('dashboard-fleet-view-offline-link').getAttribute('href');
    expect(href).not.toContain('?status=');
    expect(readDeviceClassFromHash(hashOf(href))).toBe('agent');
    expect(decodeFilterFromHash(hashOf(href))?.conditions).toEqual([
      { field: 'status', operator: 'equals', value: 'offline' },
    ]);
  });

  it('a viewer without devices:read gets plain text, no devices links', () => {
    viewerRef.current = { ...fullViewer, permissions: [{ resource: 'alerts', action: 'read' }] };
    renderCard();
    expect(screen.queryByTestId('dashboard-fleet-title-link')).toBeNull();
    expect(screen.queryByTestId('dashboard-fleet-legend-online-link')).toBeNull();
    expect(screen.queryByTestId('dashboard-fleet-view-offline-link')).toBeNull();
    // The legend numbers still render.
    expect(screen.getByText('15')).toBeInTheDocument();
  });

  it('links have a resting underline and a focus-visible ring', () => {
    renderCard();
    const cls = screen.getByTestId('dashboard-fleet-legend-offline-link').className;
    expect(cls).toMatch(/underline/);
    expect(cls).toMatch(/focus-visible:ring/);
  });
});

describe('"Your fleet is healthy" (all devices online)', () => {
  const allOnline: DeviceStats = { ...stats, total: 3, online: 3, offline: 0, byStatus: { online: 3 } };
  const renderCard = (alerts: DashboardQueryState<AlertsSummary>) =>
    render(<FleetStatusCard devices={loaded(allOnline)} offline={loaded<OfflineDevice[]>([])} alerts={alerts} showOrg={false} onChanged={() => {}} />);

  it('is said when no critical or high alert is open', () => {
    renderCard(loaded(openAlerts({ medium: 2, low: 1 })));
    expect(screen.getByTestId('dashboard-fleet-healthy')).toBeInTheDocument();
  });

  it.each<[string, DashboardQueryState<AlertsSummary>]>([
    ['a critical alert is open', loaded(openAlerts({ critical: 1 }))],
    ['a high alert is open', loaded(openAlerts({ high: 1 }))],
    ['the alert counts could not be read', { ...loaded(openAlerts({})), data: null, error: new Error('boom') }],
    ['the last refresh of the alert counts failed', { ...loaded(openAlerts({})), error: new Error('boom') }],
    ['the viewer may not read alerts', { ...loaded(openAlerts({})), data: null, unavailable: true }],
    ['the counts are of the organization just left', { ...loaded(openAlerts({})), staleScope: true }],
  ])('is not said when %s; the devices are still all online', (_case, alerts) => {
    renderCard(alerts);
    expect(screen.queryByTestId('dashboard-fleet-healthy')).toBeNull();
    expect(screen.getByText('dashboard.fleetStatus.allOnline')).toBeInTheDocument();
  });
});
