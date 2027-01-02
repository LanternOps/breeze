import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import AlertsFeed from './AlertsFeed';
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

describe('AlertsFeed title placeholders', () => {
  it('shows the device hostname instead of a leftover {{device}} token', () => {
    render(
      <AlertsFeed
        alerts={loaded<AlertsFeedData>({ total: 1, rows: [
          {
            id: 'a1',
            title: '{{device}} offline',
            severity: 'high',
            status: 'active',
            deviceId: 'd1',
            deviceHostname: 'DESKTOP-8UG65K6',
            orgName: 'A1 Quality Transmission',
            createdAt: '2026-09-16T00:00:00.000Z',
            triggeredAt: '2026-09-16T00:00:00.000Z',
          },
        ] })}
        summary={loaded(alertsSummary)}
        devices={loaded(devices)}
        showOrg
        onRetry={() => {}}
      />,
    );

    expect(screen.getByText('DESKTOP-8UG65K6 offline')).toBeInTheDocument();
    expect(screen.queryByText('{{device}} offline')).toBeNull();
  });

  it('names the device as the alert list does: by its display name, in the title and below it', () => {
    const row: AlertRow = {
      id: 'a1', title: '{{device}} offline', severity: 'high', status: 'active', deviceId: 'd1',
      deviceName: 'Front desk', deviceHostname: 'WS-0001', createdAt: '2026-09-16T00:00:00.000Z',
    };
    const feed = (rows: AlertRow[]) => (
      <AlertsFeed alerts={loaded<AlertsFeedData>({ total: 1, rows })} summary={loaded(alertsSummary)} devices={loaded(devices)} showOrg={false} onRetry={() => {}} />
    );
    const { rerender } = render(feed([row]));
    expect(screen.getByText('Front desk offline')).toBeInTheDocument();
    expect(screen.getByText('Front desk')).toBeInTheDocument();
    expect(screen.queryByText('WS-0001')).toBeNull();
    rerender(feed([{ ...row, deviceName: null }]));
    expect(screen.getByText('WS-0001')).toBeInTheDocument();
  });
});
