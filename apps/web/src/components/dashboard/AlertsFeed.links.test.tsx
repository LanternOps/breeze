import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({
  navigateTo: (...args: unknown[]) => navigateTo(...args),
}));

import AlertsFeed from './AlertsFeed';
import { parseAlertsHash } from '../alerts/alertsHash';
import { useAuthStore } from '../../stores/auth';
import { OPEN_ALERT_STATUSES } from './dashboardLinks';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertRow, AlertsFeedData, AlertsSummary, DeviceStats } from './types';

function loaded<T>(data: T): DashboardQueryState<T> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

const alertsSummary: AlertsSummary = {
  bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  openBySeverity: { critical: 2, high: 13, medium: 0, low: 0, info: 0 },
  byStatus: { active: 15, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
  total: 15,
};

const devices: DeviceStats = {
  total: 40,
  online: 25,
  offline: 15,
  byStatus: { online: 25, offline: 15 },
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};

const baseRow: AlertRow = {
  id: 'a1',
  title: '{{device}} offline',
  severity: 'high',
  status: 'active',
  deviceId: 'd1',
  deviceHostname: 'DESKTOP-8UG65K6',
  orgId: 'org-1',
  orgName: 'Example organization',
  createdAt: '2026-09-16T00:00:00.000Z',
  triggeredAt: '2026-09-16T00:00:00.000Z',
};

function renderFeed(row: AlertRow, total: number | null = 1) {
  return render(
    <AlertsFeed
      alerts={loaded<AlertsFeedData>({ rows: [row], total })}
      summary={loaded(alertsSummary)}
      devices={loaded(devices)}
      showOrg
      onRetry={() => {}}
    />,
  );
}

beforeEach(() => {
  navigateTo.mockReset();
  useAuthStore.setState({
    user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } as never,
  });
});

describe('AlertsFeed row links (ui-flow W03)', () => {
  it('links a workload subject to backup health; the row opens the alert', () => {
    const workload = { ...baseRow, title: 'Backup failed', deviceId: null, deviceHostname: null,
      ownerKind: 'backup_workload' as const, ownerLabel: 'Microsoft 365 mail backup',
      subjectName: 'Microsoft 365 mail backup · Example organization' };
    const { container } = renderFeed(workload);
    const chip = screen.getByTestId('alert-subject-chip');
    expect(chip).toHaveAttribute('href', '/backup#overview&health.source=provider');
    expect(chip).toHaveTextContent(workload.subjectName);
    expect(screen.queryByTestId('device-record-link')).toBeNull();
    expect(container.querySelector('a[href*="/devices/null"]')).toBeNull();
    fireEvent.click(screen.getByText('Backup failed'));
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/alerts/a1');
  });

  it('links a topology subject to its site instead of its provenance device', () => {
    const topology = { ...baseRow, title: 'Site changed', ownerKind: 'topology_site' as const,
      topologySiteId: 'site-1', ownerLabel: 'Primary site', subjectName: 'Primary site' };
    renderFeed(topology);
    expect(screen.getByTestId('alert-subject-chip')).toHaveAttribute('href', '/discovery#topology/site/site-1');
    expect(screen.queryByTestId('device-record-link')).toBeNull();
    fireEvent.click(screen.getByText('Site changed'));
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/alerts/a1');
  });

  it('opens the alert on row click and renders title, hostname and org as sibling links', () => {
    renderFeed(baseRow);
    fireEvent.click(screen.getByText('DESKTOP-8UG65K6 offline'));
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/alerts/a1');
    expect(screen.getByTestId('alert-record-link')).toHaveAttribute('href', '/alerts/a1');

    const device = screen.getByTestId('device-record-link');
    const org = screen.getByTestId('org-record-link');
    expect(device).toHaveAttribute('href', '/devices/d1');
    expect(org).toHaveAttribute('href', '/organizations/org-1');
    expect(device.parentElement?.closest('a')).toBeNull();
    expect(org.parentElement?.closest('a')).toBeNull();
  });

  it('an org link click goes to the org, not the device', () => {
    renderFeed(baseRow);
    fireEvent.click(screen.getByTestId('org-record-link'));
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith('/organizations/org-1');
  });

  it('a row without a deviceId still opens its alert', () => {
    renderFeed({ ...baseRow, deviceId: null });
    fireEvent.click(screen.getByText('DESKTOP-8UG65K6 offline'));
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/alerts/a1');
    expect(screen.queryByTestId('device-record-link')).toBeNull();
    expect(screen.getByText('DESKTOP-8UG65K6')).toBeInTheDocument();
  });

  it('keeps a keyboard path to the device when the alert has no hostname', () => {
    renderFeed({ ...baseRow, deviceHostname: null });
    const link = screen.getByTestId('device-record-link');
    expect(link).toHaveAttribute('href', '/devices/d1');
    expect(link).toHaveTextContent('states.unknown');
  });

  it('prints the org as text when the payload has no orgId', () => {
    const { orgId: _omit, ...noOrgId } = baseRow;
    renderFeed(noOrgId);
    expect(screen.queryByTestId('org-record-link')).toBeNull();
    expect(screen.getByText(/Example organization/)).toBeInTheDocument();
  });

  it('"View all" opens the open alerts the feed is made of, not the resolved ones', () => {
    renderFeed(baseRow);
    const url = new URL(screen.getByRole('link', { name: 'dashboard.alerts.viewAll' }).getAttribute('href')!, 'http://x');
    expect(url.pathname).toBe('/alerts');
    expect(url.search).toBe('');
    expect(parseAlertsHash(url.hash)).toEqual(parseAlertsHash(`#status=${OPEN_ALERT_STATUSES.join(',')}`));
    expect(parseAlertsHash(url.hash)).not.toEqual(parseAlertsHash(''));
  });

  // Where the number leads: countParity.alertsVulns.test.tsx.
  it('says how many more alerts there are', () => {
    renderFeed(baseRow, 41);
    expect(screen.getByText('dashboard.alerts.shownOfTotal')).toHaveAttribute('data-metric', 'alerts.shownOfTotal');
  });

  it.each([1, null])('claims no more alerts when the total is %s', (total) => {
    renderFeed(baseRow, total);
    expect(screen.queryByText('dashboard.alerts.shownOfTotal')).toBeNull();
  });
});
