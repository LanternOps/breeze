import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/i18n/format', () => ({ formatNumber: (n: number) => String(n) }));

const viewerRef = vi.hoisted(() => ({
  current: {
    isPlatformAdmin: false,
    permissions: [{ resource: '*', action: '*' }],
    getScope: () => 'partner',
    toolSourcesEnabled: false,
    aiForOfficeEnabled: false,
    serviceManagementMode: 'native',
  } as unknown as import('../../lib/navVisibility').NavViewer,
}));
vi.mock('../../lib/navVisibility', async (orig) => ({
  ...(await orig<typeof import('../../lib/navVisibility')>()),
  useNavViewer: () => viewerRef.current,
}));

import KpiStrip from './KpiStrip';
import { useAuthStore } from '../../stores/auth';
import { parseListHash } from '../shared/list/useListHashState';
const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
const readDeviceClassFromHash = (hash: string) => parseListHash(hash).cls;
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertsSummary, DeviceStats, PatchCompliance, TicketStats } from './types';

function loaded<T>(data: T): DashboardQueryState<T> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

function unavailable<T>(): DashboardQueryState<T> {
  return { data: null, error: null, isLoading: false, isFetching: false, unavailable: true, staleScope: false };
}

function failed<T>(): DashboardQueryState<T> {
  return { data: null, error: new Error('boom'), isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

const deviceStats: DeviceStats = {
  total: 42,
  online: 40,
  offline: 2,
  byStatus: { online: 40, offline: 2 },
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};
const alertsSummary: AlertsSummary = {
  bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  openBySeverity: { critical: 1, high: 2, medium: 4, low: 0, info: 0 },
  byStatus: { active: 7, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
  total: 7,
};
const ticketStats: TicketStats = { open: 12, unassigned: 3, mine: 2, breached: 0, atRisk: 1 };
const patchData: PatchCompliance = {
  summary: { total: 100, pending: 8, installed: 90, failed: 2, missing: 0, skipped: 0 },
  compliancePercent: 91.8,
  totalDevices: 42,
  compliantDevices: 38,
  devicePercent: 90,
  failedDevices: 1,
  criticalSummary: { total: 5, patched: 4, pending: 1 },
  importantSummary: { total: 0, patched: 0, pending: 0 },
  unratedSummary: { total: 0, patched: 0, pending: 0 },
};

describe('KpiStrip', () => {
  it('omits alert links and load-failure copy when alert summary is denied', () => {
    render(<KpiStrip devices={loaded(deviceStats)} alerts={{ ...unavailable<AlertsSummary>(), refusedStatus: 403 }} tickets={unavailable<TicketStats>()} patch={unavailable<PatchCompliance>()} onRetry={() => {}} />);
    for (const id of ['dashboard-critical-card', 'dashboard-high-card', 'dashboard-medium-card']) {
      const tile = screen.getByTestId(id);
      expect(tile).toHaveTextContent('—');
      expect(tile).not.toHaveAttribute('href');
      expect(tile).not.toHaveTextContent('dashboard.stats.loadFailed');
    }
  });
  it('leaves the alert tiles out when the summary was not asked for', () => {
    render(<KpiStrip devices={loaded(deviceStats)} alerts={unavailable<AlertsSummary>()} tickets={unavailable<TicketStats>()} patch={unavailable<PatchCompliance>()} onRetry={() => {}} />);
    expect(screen.getAllByTestId(/-card$/).map((tile) => tile.getAttribute('data-testid'))).toEqual(['dashboard-total-devices-card', 'dashboard-online-card']);
  });
  it('renders every tile with accurate values when every source is available', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={loaded(ticketStats)}
        patch={loaded(patchData)}
        onRetry={() => {}}
      />
    );

    expect(screen.getByTestId('dashboard-total-devices-card')).toHaveTextContent('42');
    // online tile: count and percentage
    expect(screen.getByTestId('dashboard-online-card')).toHaveTextContent('40');
    expect(screen.getByTestId('dashboard-online-card')).toHaveTextContent('95%');
    // One tile and one word per severity; critical never includes high.
    expect(screen.getByTestId('dashboard-critical-card')).toHaveTextContent(/^dashboard\.stats\.critical1$/);
    expect(screen.getByTestId('dashboard-high-card')).toHaveTextContent(/^dashboard\.stats\.high2$/);
    expect(screen.getByTestId('dashboard-medium-card')).toHaveTextContent(/^dashboard\.stats\.medium4$/);
    expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('12');
    // The device % (38 of 42), not the 91.8 item %.
    expect(screen.getByTestId('dashboard-patch-card')).toHaveTextContent('90%');
  });

  it('drops the tickets and patch tiles when those endpoints are unavailable', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={unavailable<TicketStats>()}
        patch={unavailable<PatchCompliance>()}
        onRetry={() => {}}
      />
    );

    expect(screen.getByTestId('dashboard-total-devices-card')).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-tickets-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-patch-card')).not.toBeInTheDocument();
  });

  it('shows "—" instead of fabricating zeros when the alerts summary failed', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={failed<AlertsSummary>()}
        tickets={unavailable<TicketStats>()}
        patch={unavailable<PatchCompliance>()}
        onRetry={() => {}}
      />
    );

    expect(screen.getByTestId('dashboard-critical-card')).toHaveTextContent('—');
    expect(screen.getByTestId('dashboard-critical-card')).not.toHaveTextContent('0');
    expect(screen.getByTestId('dashboard-medium-card')).toHaveTextContent('—');
  });

  it('degrades the tickets tile on a load failure instead of dropping it', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={failed<TicketStats>()}
        patch={unavailable<PatchCompliance>()}
        onRetry={() => {}}
      />
    );

    expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('—');
    expect(screen.queryByTestId('dashboard-patch-card')).not.toBeInTheDocument();
  });

  it('shows the enrollment empty state for a zero-device fleet', () => {
    render(
      <KpiStrip
        devices={loaded({ total: 0, online: 0, offline: 0, byStatus: {}, migrationRequiredCount: 0, logShippingFailingCount: 0 })}
        alerts={loaded(alertsSummary)}
        tickets={unavailable<TicketStats>()}
        patch={unavailable<PatchCompliance>()}
        onRetry={() => {}}
      />
    );

    expect(screen.getByText('dashboard.emptyDevices.title')).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-total-devices-card')).not.toBeInTheDocument();
  });
});

describe('KpiStrip for a role that may not read devices (#14905)', () => {
  const tiles = () => screen.queryAllByTestId(/-card$/).map((tile) => tile.getAttribute('data-testid'));
  const strip = (over: Partial<Parameters<typeof KpiStrip>[0]> = {}) => (
    <KpiStrip devices={unavailable()} alerts={unavailable()} tickets={unavailable()} patch={unavailable()} onRetry={() => {}} {...over} />
  );

  it('shows the tickets alone, as a link, when nothing else answered', () => {
    render(strip({ tickets: loaded(ticketStats) }));
    expect(tiles()).toEqual(['dashboard-tickets-card']);
    expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('12');
    expect(screen.getByTestId('dashboard-tickets-card')).toHaveAttribute('href', expect.stringContaining('/tickets'));
  });

  it('shows the alerts that answered', () => {
    render(strip({ alerts: loaded(alertsSummary), tickets: loaded(ticketStats) }));
    expect(tiles()).toEqual(['dashboard-critical-card', 'dashboard-high-card', 'dashboard-medium-card', 'dashboard-tickets-card']);
  });

  it('keeps the tickets when the alerts fail, which then say so', () => {
    render(strip({ alerts: failed(), tickets: loaded(ticketStats) }));
    expect(screen.getByTestId('dashboard-critical-card')).toHaveTextContent('dashboard.stats.loadFailed');
    expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('12');
  });

  it('holds its place until the tickets have answered', () => {
    const { rerender, container } = render(strip({ tickets: { ...unavailable<TicketStats>(), unavailable: false, isLoading: true } }));
    expect(container.querySelector('.skeleton')).not.toBeNull();
    rerender(strip({ tickets: loaded(ticketStats) }));
    expect(container.querySelector('.skeleton')).toBeNull();
    expect(tiles()).toEqual(['dashboard-tickets-card']);
  });

  it('draws nothing when nothing answered', () => {
    const { container } = render(strip());
    expect(container).toBeEmptyDOMElement();
  });

  it('says that the devices failed, with Retry, as before', () => {
    render(strip({ devices: failed(), tickets: loaded(ticketStats) }));
    expect(screen.getByRole('button', { name: 'actions.retry' })).toBeInTheDocument();
  });
});

describe('KpiStrip without devices: who may add one (#14905)', () => {
  const renderEmpty = (permissions: Array<{ resource: string; action: string }> | undefined) => {
    useAuthStore.setState({ user: { id: 'u1', permissions } as never });
    return render(
      <KpiStrip
        devices={loaded({ ...deviceStats, total: 0, online: 0, offline: 0, byStatus: {} })}
        alerts={loaded(alertsSummary)}
        tickets={unavailable<TicketStats>()}
        patch={unavailable<PatchCompliance>()}
        onRetry={() => {}}
      />
    );
  };
  afterEach(() => useAuthStore.setState({ user: null }));

  it.each([
    ['organizations:write', [{ resource: 'organizations', action: 'write' }]],
    ['*:*', [{ resource: '*', action: '*' }]],
  ])('offers Add Device with %s, the permission that its dialog asks for', (_name, permissions) => {
    renderEmpty(permissions);
    expect(screen.getByRole('link', { name: 'dashboard.emptyDevices.add' })).toHaveAttribute('href', '/devices#add-device');
    expect(screen.queryByText('dashboard.emptyDevices.noneVisible')).toBeNull();
  });

  it('a technician reads whom to ask, and gets no button', () => {
    renderEmpty([{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }]);
    expect(screen.getByText('dashboard.emptyDevices.noneVisible')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('dashboard.emptyDevices.description')).toBeNull();
  });

  it('says neither while the permissions are not known', () => {
    renderEmpty(undefined);
    expect(screen.getByText('dashboard.emptyDevices.title')).toBeInTheDocument();
    expect(screen.queryByText('dashboard.emptyDevices.noneVisible')).toBeNull();
    expect(screen.queryByText('dashboard.emptyDevices.description')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('KpiStrip devices links (#6721)', () => {
  const hashOf = (href: string | null) => href!.slice(href!.indexOf('#'));
  const renderStrip = () =>
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={loaded(ticketStats)}
        patch={loaded(patchData)}
        onRetry={() => {}}
      />
    );

  beforeEach(() => {
    viewerRef.current = {
      isPlatformAdmin: false,
      permissions: [{ resource: '*', action: '*' }],
      getScope: () => 'partner',
      toolSourcesEnabled: false,
      aiForOfficeEnabled: false,
      serviceManagementMode: 'native',
    };
  });

  it('Total devices → /devices#class=agent', () => {
    renderStrip();
    expect(screen.getByTestId('dashboard-total-devices-card').getAttribute('href')).toBe('/devices#class=agent');
  });

  it('Online tile decodes to status equals online + agent, with no ?status=', () => {
    renderStrip();
    const href = screen.getByTestId('dashboard-online-card').getAttribute('href');
    expect(href).not.toContain('?status=');
    expect(readDeviceClassFromHash(hashOf(href))).toBe('agent');
    expect(decodeFilterFromHash(hashOf(href))).toEqual({
      operator: 'AND',
      conditions: [{ field: 'status', operator: 'equals', value: 'online' }],
    });
  });

  it('every tile link has a focus-visible ring', () => {
    renderStrip();
    for (const id of ['total-devices', 'online', 'critical', 'high', 'medium', 'tickets', 'patch']) {
      expect(screen.getByTestId(`dashboard-${id}-card`).className).toMatch(/focus-visible:ring/);
    }
  });

  it('a viewer without devices:read gets plain tiles (R4)', () => {
    viewerRef.current = { ...viewerRef.current, permissions: [{ resource: 'alerts', action: 'read' }] };
    renderStrip();
    expect(screen.getByTestId('dashboard-online-card').tagName).not.toBe('A');
    expect(screen.getByTestId('dashboard-online-card')).toHaveTextContent('40');
  });

  // #9791 C (Decision 4): the tile is the device percentage, the same figure
  // the /patches headline shows, and links to that list.
  it('Patch compliance → /patches#compliance, showing the device % (not the item %)', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={loaded(ticketStats)}
        patch={loaded({ ...patchData, compliancePercent: 70, devicePercent: 95 })}
        onRetry={() => {}}
      />
    );
    const tile = screen.getByTestId('dashboard-patch-card');
    expect(tile).toHaveTextContent('95%');
    expect(tile).not.toHaveTextContent('70%');
    expect(tile.getAttribute('href')).toBe('/patches#compliance');
  });

  it('an empty fleet shows no percentage on the patch tile', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={loaded(ticketStats)}
        patch={loaded({ ...patchData, compliancePercent: 100, totalDevices: 0, compliantDevices: 0, devicePercent: null })}
        onRetry={() => {}}
      />
    );
    const tile = screen.getByTestId('dashboard-patch-card');
    expect(tile).not.toHaveTextContent('%');
    expect(tile).toHaveTextContent('—');
  });

  it('a fleet that was never scanned shows no percentage on the patch tile', () => {
    render(
      <KpiStrip
        devices={loaded(deviceStats)}
        alerts={loaded(alertsSummary)}
        tickets={loaded(ticketStats)}
        patch={loaded({ ...patchData, compliancePercent: null, totalDevices: 9, compliantDevices: 0, notScannedDevices: 9, devicePercent: null })}
        onRetry={() => {}}
      />
    );
    const tile = screen.getByTestId('dashboard-patch-card');
    expect(tile).not.toHaveTextContent('%');
    expect(tile).toHaveTextContent('dashboard.patch.noneScanned');
  });
});
