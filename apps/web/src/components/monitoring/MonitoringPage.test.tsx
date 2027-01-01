import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import MonitoringPage from './MonitoringPage';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { giveTabsRoom } from '@/testUtils/tabWidths';

const navigateToMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

vi.mock('./MonitoringAssetsDashboard', () => ({
  default: ({ initialAssetId }: { initialAssetId: string | null }) => <div data-testid="assets-tab" data-asset-id={initialAssetId}>Assets tab</div>
}));

vi.mock('../monitors/NetworkMonitorList', () => ({
  default: ({ assetId }: { assetId: string | null }) => <div data-testid="checks-tab" data-asset-id={assetId}>Checks tab</div>
}));

vi.mock('../snmp/SNMPTemplateList', () => ({
  default: () => <div>Templates list</div>
}));

vi.mock('../snmp/SNMPTemplateEditor', () => ({
  default: ({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) => <input aria-label="Template name" onChange={() => onDirtyChange?.(true)} />
}));

giveTabsRoom();

describe('MonitoringPage', () => {
  beforeEach(() => {
    navigateToMock.mockClear();
    useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
    window.history.pushState({}, '', '/monitoring');
  });

  it('renders Assets · Templates · Results and maps the legacy #checks hash to Results', () => {
    window.history.pushState({}, '', '/monitoring#checks');

    render(<MonitoringPage />);

    expect(screen.getByText('Checks tab')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Assets', 'SNMP Templates', 'Results']);
  });

  it('New check opens the monitor editor with kind network_check', () => {
    window.history.pushState({}, '', '/monitoring#results');
    render(<MonitoringPage />);
    fireEvent.click(screen.getByTestId('monitoring-page-new-check'));
    expect(navigateToMock).toHaveBeenCalledWith('/alerts/monitors/new#kind=network_check');
  });

  it('offers New check only to a person who may create a monitor', () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }] } as never });
    window.history.pushState({}, '', '/monitoring#results');
    render(<MonitoringPage />);
    expect(screen.getByText('Checks tab')).toBeInTheDocument();
    expect(screen.queryByTestId('monitoring-page-new-check')).toBeNull();
  });

  it('preserves the initial asset when opening the monitor editor', () => {
    const assetId = '11111111-1111-4111-8111-111111111111';
    window.history.pushState({}, '', '/monitoring?assetId=' + assetId + '#results');
    render(<MonitoringPage />);
    fireEvent.click(screen.getByTestId('monitoring-page-new-check'));
    expect(navigateToMock).toHaveBeenCalledWith('/alerts/monitors/new#kind=network_check&assetId=' + assetId);
  });

  it('defaults to the Assets tab when there is no hash', () => {
    window.history.pushState({}, '', '/monitoring');

    render(<MonitoringPage />);

    expect(screen.getByText('Assets tab')).toBeInTheDocument();
    expect(screen.queryByTestId('monitoring-page-new-check')).toBeNull();
  });

  it.each(['results', 'checks', 'assets'])('clears the initial asset on hash-driven tab changes from #%s', initialTab => {
    const assetId = '11111111-1111-4111-8111-111111111111';
    const baseUrl = `/monitoring?assetId=${assetId}`;
    window.history.pushState({}, '', `${baseUrl}#${initialTab}`);
    render(<MonitoringPage />);
    const initialPanel = initialTab === 'assets' ? 'assets-tab' : 'checks-tab';
    expect(screen.getByTestId(initialPanel)).toHaveAttribute('data-asset-id', assetId);

    // Back/forward changes the hash without calling the tab button handler.
    window.history.replaceState({}, '', `${baseUrl}#templates`);
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByText('Templates list')).toBeInTheDocument();
    window.history.replaceState({}, '', `${baseUrl}#results`);
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('checks-tab')).not.toHaveAttribute('data-asset-id');
    fireEvent.click(screen.getByTestId('monitoring-page-new-check'));
    expect(navigateToMock).toHaveBeenCalledWith('/alerts/monitors/new#kind=network_check');
  });

  it('updates the hash and switches tabs when a tab is clicked', () => {
    window.history.pushState({}, '', '/monitoring');

    render(<MonitoringPage />);
    expect(screen.getByText('Assets tab')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'SNMP Templates' }));

    expect(window.location.hash).toBe('#templates');
    expect(screen.getByText('Templates list')).toBeInTheDocument();
  });

  it('keeps what was typed into a template while another tab is open', () => {
    window.history.pushState({}, '', '/monitoring#templates');
    render(<MonitoringPage />);
    fireEvent.change(screen.getByLabelText('Template name'), { target: { value: 'Half typed' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Results' }));
    expect(screen.getByText('Checks tab')).toBeVisible();
    expect(screen.queryByText('Templates list')).toBeNull();
    expect(screen.getByLabelText('Template name')).not.toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: 'SNMP Templates' }));
    expect(screen.getByLabelText('Template name')).toHaveValue('Half typed');
  });

  it('keeps the filters of a tab when another one is opened', () => {
    window.history.pushState({}, '', '/monitoring#results&checkStatus=offline');
    render(<MonitoringPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }));
    expect(window.location.hash).toBe('#assets&checkStatus=offline');
  });

  // #5213 W02 — the second "Add network asset" entry point.
  describe('add network asset entry point (#5213)', () => {
    it('shows the button only on the Assets tab', () => {
      window.history.pushState({}, '', '/monitoring');
      render(<MonitoringPage />);

      expect(screen.getByTestId('monitoring-page-add-network-asset')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: 'Results' }));
      expect(screen.queryByTestId('monitoring-page-add-network-asset')).toBeNull();
    });

    it('sets the hash and opens the modal on click', () => {
      useOrgStore.setState({ currentOrgId: 'org-1' });
      window.history.pushState({}, '', '/monitoring');
      render(<MonitoringPage />);

      fireEvent.click(screen.getByTestId('monitoring-page-add-network-asset'));

      expect(window.location.hash).toBe('#add-network-asset');
      // The real AddNetworkAssetModal (not stubbed in this file) is now open.
      expect(screen.getByTestId('asset-label')).toBeInTheDocument();
    });
  });
});
