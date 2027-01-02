import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkChecksSection } from './NetworkChecksSection';
import type { NetworkCheckSummary } from './useAssetMonitoring';

let granted: string[] = [];
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => granted.includes(`${resource}:${action}`) }),
}));

const check: NetworkCheckSummary = {
  id: 'ping', name: 'Ping', monitorType: 'icmp_ping', target: '192.0.2.1', isActive: true,
  lastStatus: 'online', lastChecked: new Date(Date.now() - 4 * 60_000).toISOString(), lastResponseMs: 12,
  lastError: null, consecutiveFailures: 0,
};

describe('NetworkChecksSection', () => {
  beforeEach(() => { granted = ['alerts:read', 'alerts:write']; });
  it('shows status, ping and age on one line', () => {
    render(<NetworkChecksSection assetId="asset 1" checks={[check]} timezone="UTC" />);
    expect(screen.getByTestId('network-detail-check-ping').textContent).toMatch(/Online · 12\.0\s?ms · 4 min/);
  });
  it.each([
    ['icmp_ping', 'ICMP ping'], ['tcp_port', 'TCP port'], ['http_check', 'HTTP check'], ['dns_check', 'DNS check'],
  ])('names the check %s in words', (monitorType, label) => {
    render(<NetworkChecksSection assetId="asset 1" checks={[{ ...check, monitorType }]} timezone="UTC" />);
    expect(screen.getByTestId('network-detail-check-ping')).toHaveTextContent(`${label} · 192.0.2.1`);
    expect(screen.queryByText(new RegExp(monitorType))).toBeNull();
  });
  it('shows paused and the last error', () => {
    render(<NetworkChecksSection assetId="asset 1" checks={[{ ...check, isActive: false, lastError: 'Timed out' }]} timezone="UTC" />);
    expect(screen.getByTestId('network-detail-check-ping')).toHaveTextContent('Paused');
    expect(screen.getByTestId('network-detail-check-error-ping')).toHaveTextContent('Timed out');
  });
  it('opens the form of a new check for this device, not the settings dialog (F9)', () => {
    render(<NetworkChecksSection assetId="asset 1" checks={[]} timezone="UTC" />);
    expect(screen.getByRole('link', { name: 'Add a check' }))
      .toHaveAttribute('href', '/alerts/monitors/new#kind=network_check&assetId=asset%201');
  });
  it('offers no new check to a person who may not create one (F9)', () => {
    granted = ['alerts:read'];
    render(<NetworkChecksSection assetId="asset 1" checks={[]} timezone="UTC" />);
    expect(screen.getByTestId('network-detail-checks-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('network-detail-add-check')).toBeNull();
  });
  it('links a check to the monitor that runs it (F7)', () => {
    render(<NetworkChecksSection assetId="asset 1" checks={[{ ...check, managedByMonitorId: 'mon-9' }]} timezone="UTC" />);
    expect(screen.getByRole('link', { name: 'Ping' })).toHaveAttribute('href', '/alerts/monitors/mon-9');
  });
  it('names a check without a link when there is no monitor, or the person may not open it (F7)', () => {
    const { rerender } = render(<NetworkChecksSection assetId="asset 1" checks={[{ ...check, managedByMonitorId: null }]} timezone="UTC" />);
    expect(screen.getByTestId('network-detail-check-ping')).toHaveTextContent('Ping');
    expect(screen.queryByRole('link')).toBeNull();
    granted = [];
    rerender(<NetworkChecksSection assetId="asset 1" checks={[{ ...check, managedByMonitorId: 'mon-9' }]} timezone="UTC" />);
    expect(screen.getByTestId('network-detail-check-ping')).toHaveTextContent('Ping');
    expect(screen.queryByRole('link')).toBeNull();
  });
  it('shows failure and retry instead of the empty state', async () => {
    const onRetry = vi.fn();
    render(<NetworkChecksSection assetId="asset 1" checks={[]} timezone="UTC" checksError onRetry={onRetry} />);
    expect(screen.queryByTestId('network-detail-checks-empty')).toBeNull();
    expect(screen.getByTestId('network-detail-checks-error')).toHaveClass('text-destructive');
    await userEvent.click(screen.getByTestId('network-detail-checks-retry'));
    expect(onRetry).toHaveBeenCalledOnce();
  });
  it('shows the never-checked label instead of the raw i18n key for an unknown status', () => {
    render(
      <NetworkChecksSection
        assetId="asset 1"
        checks={[{ ...check, lastStatus: 'unknown', lastChecked: null, lastResponseMs: null }]}
        timezone="UTC"
       
      />,
    );
    const text = screen.getByTestId('network-detail-check-ping').textContent ?? '';
    expect(text).not.toMatch(/networkDeviceDetailPage\.checks\.status\.unknown/);
    expect(text).toMatch(/Never checked/);
  });
});
