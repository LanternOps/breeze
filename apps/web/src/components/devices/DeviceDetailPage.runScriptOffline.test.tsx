import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceDetailPage from './DeviceDetailPage';
import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';
import { executeScript } from '../../services/deviceActions';
import { showToast } from '../shared/Toast';

// #13116 — the device page's own action bar queues a script for a device that
// is not online, the way the Devices list row menu already does. This drives
// the REAL DeviceActions inside the page (DeviceDetails is reduced to just the
// action bar) so the gate, the page handler and the execute request are one
// path under test.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../services/deviceActions', () => ({
  sendDeviceCommand: vi.fn(),
  executeScript: vi.fn(),
  enterMaintenanceMode: vi.fn(),
  exitMaintenanceMode: vi.fn(),
  bulkEnterMaintenanceMode: vi.fn(),
  decommissionDevice: vi.fn(),
  clearDeviceSessions: vi.fn(),
  sendWakeCommand: vi.fn(),
  watchWakeOutcome: vi.fn(),
  WakeCommandError: class WakeCommandError extends Error {},
  wakeFriendlyErrorMessage: vi.fn(),
}));
vi.mock('./DeviceDetails', () => ({
  default: ({ device, onAction }: { device: Device; onAction: (action: string, device: Device) => void }) => (
    <DeviceActions device={device} onAction={onAction} />
  ),
}));
vi.mock('./ChangeSiteModal', () => ({ default: () => null }));
vi.mock('./MoveDeviceOrgDialog', () => ({ default: () => null }));
vi.mock('./ScriptPickerModal', () => ({
  default: ({ isOpen, onSelect }: { isOpen: boolean; onSelect: (script: { id: string; name: string }, runAs: 'system') => void }) => isOpen ? (
    <button type="button" onClick={() => void onSelect({ id: 'script-1', name: 'Cleanup' }, 'system')}>Choose Cleanup</button>
  ) : null,
}));

const DEVICE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function serveDevice(status: string) {
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({
    id: DEVICE_ID,
    hostname: 'alpha-01',
    // Not Windows, so the action bar does not also read vendor-update status.
    osType: 'linux',
    status,
    orgId: 'org-1',
    siteId: 'site-1',
  }), { status: 200 }));
}

describe('DeviceDetailPage — Run Script for a device that is not online (#13116)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('offline: Run script when online opens the picker and sends the execute request', async () => {
    serveDevice('offline');
    vi.mocked(executeScript).mockResolvedValue({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'queued',
      targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: 'execution-1', delivery: 'queued_offline' }],
    } as never);

    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run script when online' }));
    fireEvent.click(await screen.findByText('Choose Cleanup'));

    await waitFor(() => expect(vi.mocked(executeScript)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(executeScript).mock.calls[0]![0]).toBe('script-1');
    expect(vi.mocked(executeScript).mock.calls[0]![1]).toEqual([DEVICE_ID]);
    // The existing queued toast, and the hand-off to the Scripts tab where the
    // queued run is listed (with Stop) until the device picks it up.
    expect(vi.mocked(showToast)).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Script "Cleanup" queued for alpha-01 — runs if the device reconnects before the run expires' }),
    );
    await waitFor(() => expect(window.location.hash).toBe('#scripts/execution-1'));
  });

  it('decommissioned: Run Script is disabled and never opens the picker', async () => {
    serveDevice('decommissioned');

    render(<DeviceDetailPage deviceId={DEVICE_ID} />);
    const runScript = await screen.findByRole('button', { name: /^run script$/i });
    expect(runScript).toHaveAttribute('aria-disabled', 'true');
    expect(runScript).toHaveAttribute('title', 'Device is removed');
    fireEvent.click(runScript);

    expect(screen.queryByText('Choose Cleanup')).toBeNull();
    expect(vi.mocked(executeScript)).not.toHaveBeenCalled();
  });
});
