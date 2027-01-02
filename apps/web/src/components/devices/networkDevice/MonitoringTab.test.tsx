import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MonitoringTab } from './MonitoringTab';
import type { Collection } from './types';
import type { SnmpDeviceSummary } from './useAssetMonitoring';

vi.mock('./MetricHistoryCharts', () => ({ MetricHistoryCharts: () => <div data-testid="network-detail-charts" /> }));
const reload = vi.fn();
const state = { collection: null, snmpDevice: null, templateName: null, checks: [], thresholds: [], loading: false, loaded: true, error: null, loadError: null, reload, checksError: false, thresholdsError: false, templateError: false };

describe('MonitoringTab', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('shows loading then error and retries the load', async () => {
    const { rerender } = render(<MonitoringTab monitoring={{ ...state, loading: true }} assetId="asset-1" timezone="UTC" onOpenMonitoringSettings={vi.fn()} />);
    expect(screen.getByTestId('network-detail-monitoring-loading')).toHaveAttribute('aria-busy', 'true');
    rerender(<MonitoringTab monitoring={{ ...state, error: 'Failed to load monitoring' }} assetId="asset-1" timezone="UTC" onOpenMonitoringSettings={vi.fn()} />);
    expect(screen.queryByTestId('network-detail-monitoring-loading')).toBeNull();
    expect(screen.getByTestId('network-detail-monitoring-error')).toHaveTextContent('Failed to load monitoring');
    await userEvent.click(screen.getByTestId('network-detail-monitoring-retry'));
    expect(reload).toHaveBeenCalledOnce();
  });
  it('wires each failed panel to reload', async () => {
    render(<MonitoringTab monitoring={{ ...state, templateError: true, checksError: true, thresholdsError: true }} assetId="asset-1" timezone="UTC" onOpenMonitoringSettings={vi.fn()} />);
    for (const panel of ['template', 'checks', 'thresholds']) {
      expect(screen.getByTestId(`network-detail-${panel}-error`)).toBeInTheDocument();
      await userEvent.click(screen.getByTestId(`network-detail-${panel}-retry`));
    }
    expect(reload).toHaveBeenCalledTimes(3);
  });

  // What the server sends for an asset without an SNMP device: a collection, never null.
  const nothingPolled: Collection = { templateId: null, lastPolledAt: null, pollingInterval: null, status: 'never_polled', consecutiveFailures: 0, oids: [] };
  const tab = (over: Partial<Parameters<typeof MonitoringTab>[0]['monitoring']>) =>
    render(<MonitoringTab monitoring={{ ...state, ...over }} assetId="asset-1" timezone="UTC" onOpenMonitoringSettings={vi.fn()} />);

  it('says "Not configured" in the table and in the poll status when there is no SNMP device', () => {
    tab({ collection: nothingPolled });
    expect(screen.getByTestId('network-detail-oid-not-configured')).toHaveTextContent('Not configured');
    expect(screen.getByTestId('network-detail-poll-status')).toHaveTextContent('Not configured');
    expect(screen.getByTestId('network-detail-poll-status')).not.toHaveTextContent('Never polled');
  });

  it('keeps "Never polled" for an SNMP device that waits for its first poll', () => {
    const snmpDevice: SnmpDeviceSummary = { id: 's1', templateId: 't1', pollingInterval: 300, port: 161, snmpVersion: 'v2c', isActive: true, lastPolled: null, lastStatus: null };
    tab({ collection: { ...nothingPolled, templateId: 't1' }, snmpDevice });
    expect(screen.queryByTestId('network-detail-oid-not-configured')).toBeNull();
    expect(screen.getByTestId('network-detail-poll-status')).toHaveTextContent('Never polled');
  });
});
