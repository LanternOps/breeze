import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';
const mocks = vi.hoisted(() => ({ phone: false, asks: vi.fn(), can: vi.fn(() => true), data: { episodes: [] as object[], startEligibility: { allowed: false, reason: 'feature_disabled' } } }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [mocks.can()], can: mocks.can }) }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('./networkIsolation/useDeviceIsolation', () => ({ useDeviceIsolation: (_id: string, enabled: boolean) => {
  mocks.asks(enabled);
  return { data: mocks.data, error: false, refresh: vi.fn() };
} }));
vi.mock('../remote/ConnectDesktopButton', () => ({
  // At phone width it draws the page's menu around its own item.
  default: ({ renderMenu }: { renderMenu?: (item: object) => unknown }) => renderMenu?.({ label: 'Connect Desktop', start: vi.fn() }) ?? null,
}));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => mocks.phone }));
vi.mock('../aiOperator/DelegateToOperatorButton', () => ({ DelegateToOperatorButton: () => null }));
const device = { id: 'device-1', hostname: 'control.example.test', os: 'windows', osVersion: 'Windows Server', status: 'offline', agentVersion: '0.1.0', tags: [] } as unknown as Device;
beforeEach(() => { mocks.phone = false; mocks.asks.mockClear(); mocks.can.mockReturnValue(true); mocks.data.episodes = []; });
it.each(['feature_disabled', 'partner_not_enabled', 'unsupported_platform', 'device_lifecycle', 'agent_below_gate', 'agent_not_ready', 'trust_restricted', 'isolation_already_active', 'isolation_unacknowledged', 'incident_mismatch', 'site_forbidden', 'device_not_found', 'isolation_not_found', 'relay_unavailable', 'invalid_allowlist', 'isolation_conflict', 'isolation_secret_unavailable', 'approval_mismatch', 'device_offline', 'device_decommissioned', 'device_pending_assignment', 'backup_helper_update_required'])('keeps release enabled under %s', async reason => {
  mocks.data.startEligibility = { allowed: false, reason };
  mocks.data.episodes = [{ id: 'episode-1', state: 'verified', deviceId: device.id, incidentId: null, expiresAt: '' }];
  render(<DeviceActions device={device} />);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  const release = await screen.findByTestId('device-isolation-release');
  expect(release).not.toBeDisabled();
  expect(release).not.toHaveAttribute('aria-disabled', 'true');
  expect(release).toHaveTextContent('Release (queued until the device reconnects)');
  fireEvent.click(release);
  expect(screen.getByTestId('isolation-dialog')).toBeInTheDocument();
});
it.each([[true, 1], [false, 0], [undefined, 0]])('threads startEligibility.deadManUnsupported=%s into the isolate dialog', (flag, shown) => {
  mocks.data.startEligibility = { allowed: true, reason: null, deadManUnsupported: flag } as never;
  render(<DeviceActions device={device} />);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  fireEvent.click(screen.getByTestId('device-isolation-start'));
  expect(screen.getByTestId('isolation-dialog')).toBeInTheDocument();
  expect(screen.queryAllByTestId('isolation-dead-man-unsupported')).toHaveLength(shown);
});
it('shows a reason for a blocked start and honors execute permission', () => {
  mocks.data.startEligibility = { allowed: false, reason: 'feature_disabled' };
  const view = render(<DeviceActions device={device} />);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  expect(screen.getByTestId('device-isolation-start')).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByTestId('device-isolation-start')).toHaveAccessibleName(/^Isolate from network….+/);
  mocks.can.mockReturnValue(false);
  view.rerender(<DeviceActions device={device} />);
  expect(screen.queryByTestId('device-isolation-start')).not.toBeInTheDocument();
  expect(document.querySelector('[data-device-action="isolation"]')).toBeNull();
});
it.each([false, true])('asks the server for the state only while the menu is open, also when the screen is turned (phone first: %s)', async (phone) => {
  mocks.phone = phone;
  const view = render(<DeviceActions device={device} />);
  expect(mocks.asks).toHaveBeenLastCalledWith(false);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  await waitFor(() => expect(mocks.asks).toHaveBeenLastCalledWith(true));
  fireEvent.keyDown(screen.getAllByRole('menuitem')[0]!, { key: 'Escape' });
  await waitFor(() => expect(mocks.asks).toHaveBeenLastCalledWith(false));

  fireEvent.click(screen.getByTestId('device-actions-menu'));
  await waitFor(() => expect(mocks.asks).toHaveBeenLastCalledWith(true));
  mocks.phone = !phone;
  view.rerender(<DeviceActions device={device} />);
  await waitFor(() => expect(mocks.asks).toHaveBeenLastCalledWith(false));
  expect(screen.queryByRole('menu')).toBeNull();
});
