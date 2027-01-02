/** The numbers of a large company have the groups of the language, everywhere on the dashboard. */
import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import FleetStatusCard from './FleetStatusCard';
import KpiStrip from './KpiStrip';
import PatchComplianceCard from './PatchComplianceCard';
import type { AlertsSummary, DeviceStats, PatchCompliance, TicketStats } from './types';

vi.mock('../../lib/navVisibility', async (orig) => ({
  ...(await orig<typeof import('../../lib/navVisibility')>()),
  useNavViewer: () => ({
    isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }], getScope: () => 'partner',
    toolSourcesEnabled: false, aiForOfficeEnabled: false, serviceManagementMode: 'native',
  }),
}));

const loaded = <T,>(data: T | null): DashboardQueryState<T> =>
  ({ data, error: null, isLoading: false, isFetching: false, unavailable: data === null, staleScope: false });
const stats: DeviceStats = {
  total: 5000, online: 3622, offline: 1378, byStatus: { online: 3622, offline: 1378 }, migrationRequiredCount: 0, logShippingFailingCount: 0,
};
const patch: PatchCompliance = {
  summary: { total: 98940, pending: 12840, installed: 85000, failed: 1100, missing: 0, skipped: 0 }, compliancePercent: 86,
  totalDevices: 5000, compliantDevices: 3800, notScannedDevices: 0, devicePercent: 76, failedDevices: 0,
  criticalSummary: { total: 2000, patched: 300, pending: 1700 }, importantSummary: { total: 0, patched: 0, pending: 0 },
  unratedSummary: { total: 0, patched: 0, pending: 0 },
};

afterEach(() => act(() => applyLocale('en')));

describe('the dashboard of a large company', () => {
  it('the card of the devices writes each number in one form', async () => {
    const { container } = render(
      <FleetStatusCard devices={loaded(stats)} offline={loaded([])} alerts={loaded<AlertsSummary>(null)} showOrg={false} onChanged={vi.fn()} />,
    );
    expect(container).toHaveTextContent('3,622/5,000 online');
    expect(screen.getByLabelText('3,622/5,000 online')).toBeInTheDocument();
    expect(container).toHaveTextContent('View all 1,378 offline');
    expect(container).not.toHaveTextContent(/\d{4}/);
    await act(() => applyLocale('de-DE'));
    expect(container).toHaveTextContent('3.622/5.000');
    expect(container).toHaveTextContent('1.378');
  });

  it('the card of the patches too', () => {
    const { container } = render(<PatchComplianceCard patch={loaded(patch)} />);
    expect(container).toHaveTextContent('3,800 of 5,000');
    expect(container).toHaveTextContent('1,200 devices need patches');
    expect(container).toHaveTextContent('85,000');
    expect(container).toHaveTextContent('1,700 critical patches pending');
    expect(container).not.toHaveTextContent(/\d{4}/);
  });

  it('the name of a tile wraps and is not cut', () => {
    render(<KpiStrip devices={loaded(stats)} alerts={loaded<AlertsSummary>(null)} tickets={loaded<TicketStats>(null)} patch={loaded(patch)} onRetry={vi.fn()} />);
    const name = screen.getByText('Patch compliance');
    expect(name).not.toHaveClass('truncate');
    expect(name).toHaveClass('min-w-0', 'break-words');
  });
});
