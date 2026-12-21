import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';

// #13116 — Run Script is a QUEUED command: the API refuses it only for a
// decommissioned device, and a run queued against an offline device is
// delivered when it next checks in. So the device page gates it the way the
// list row menu and grid card do (isCommandQueueable), and says before the
// click that it will wait. The power actions (reboot, safe mode, shutdown) and
// Refresh deliberately stay online-only on this page: a reboot that fires hours
// later is a separate product call. They are pinned here so changing that is a
// conscious decision.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('../shared/Toast', async () => {
  const actual = await vi.importActual<typeof import('../shared/Toast')>('../shared/Toast');
  return { ...actual, showToast: vi.fn() };
});
// Grant everything, so Wake is offered for an offline device as it is for a
// technician with devices.execute.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

const baseDevice: Device = {
  id: 'device-1',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 10,
  ramPercent: 20,
  lastSeen: '2026-06-29T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  tags: [],
};

const onlineDevice: Device = { ...baseDevice, status: 'online' };
const offlineDevice: Device = { ...baseDevice, status: 'offline' };
const maintenanceDevice: Device = { ...baseDevice, status: 'maintenance' };
const decommissionedDevice: Device = { ...baseDevice, status: 'decommissioned' };

const QUEUED_HINT = 'Device is offline. The script is queued and runs when the device next checks in.';
const MAINTENANCE_QUEUED_HINT =
  'Device is in maintenance mode. The script is queued and runs when the device next checks in.';

const runScriptWhenOnline = () =>
  screen.queryByRole('menuitem', { name: 'Run script when online' }) ??
  screen.getByRole('button', { name: 'Run script when online' });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('header (md and up)', () => {
  it('offline: Run Script is enabled, says it runs when online, and starts the run', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={offlineDevice} onAction={onAction} />);
    const runScript = runScriptWhenOnline();
    expect(runScript).not.toHaveAttribute('aria-disabled');
    expect(runScript).not.toBeDisabled();
    expect(runScript).toHaveAttribute('title', QUEUED_HINT);
    await userEvent.click(runScript);
    expect(onAction).toHaveBeenCalledWith('run-script', offlineDevice);
  });

  it('a non-offline, non-online status queues too, with a status-accurate hint', () => {
    render(<DeviceActions device={maintenanceDevice} />);
    const runScript = runScriptWhenOnline();
    expect(runScript).not.toHaveAttribute('aria-disabled');
    expect(runScript).toHaveAttribute('title', MAINTENANCE_QUEUED_HINT);
  });

  it('decommissioned: Run Script is disabled with the not-queueable reason', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={decommissionedDevice} onAction={onAction} />);
    const runScript = screen.getByRole('button', { name: /^run script$/i });
    expect(runScript).toHaveAttribute('aria-disabled', 'true');
    expect(runScript).toHaveAttribute('title', 'Device is removed');
    const describedBy = runScript.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent('Device is removed');
    await userEvent.click(runScript);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('online: Run Script is unchanged (plain label, no title, the filled primary)', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={onlineDevice} onAction={onAction} />);
    expect(screen.queryByRole('button', { name: 'Run script when online' })).toBeNull();
    const runScript = screen.getByRole('button', { name: /^run script$/i });
    expect(runScript).not.toHaveAttribute('aria-disabled');
    expect(runScript).not.toHaveAttribute('title');
    expect(runScript.className).toMatch(/(^|\s)bg-primary(\s|$)/);
    await userEvent.click(runScript);
    expect(onAction).toHaveBeenCalledWith('run-script', onlineDevice);
  });

  it('offline: the Power menu (reboot, safe mode, shutdown) stays disabled', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={offlineDevice} onAction={onAction} />);
    const power = screen.getByRole('button', { name: /^power$/i });
    expect(power).toHaveAttribute('aria-disabled', 'true');
    expect(power).toHaveAttribute('title', 'Device is offline');
    await userEvent.click(power);
    expect(screen.queryByRole('menuitem', { name: /^reboot$/i })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /shut ?down/i })).toBeNull();
    expect(onAction).not.toHaveBeenCalled();
  });

  it('offline: Refresh in the overflow menu stays disabled', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={offlineDevice} onAction={onAction} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const refresh = screen.getByRole('menuitem', { name: /refresh/i });
    expect(refresh).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(refresh);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('compact menu', () => {
  it('offline: Run Script is enabled with the offline label; Refresh, Reboot and Safe Mode stay disabled', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={offlineDevice} onAction={onAction} compact />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const runScript = runScriptWhenOnline();
    expect(runScript).not.toHaveAttribute('aria-disabled');
    expect(runScript).toHaveAttribute('title', QUEUED_HINT);
    for (const name of [/refresh/i, /^reboot$/i, /reboot in safe mode/i]) {
      expect(screen.getByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
    }
    await userEvent.click(runScript);
    expect(onAction).toHaveBeenCalledWith('run-script', offlineDevice);
  });

  it('decommissioned: Run Script is disabled with the not-queueable reason', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={decommissionedDevice} onAction={onAction} compact />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const runScript = screen.getByRole('menuitem', { name: /^run script$/i });
    expect(runScript).toHaveAttribute('aria-disabled', 'true');
    expect(runScript).toHaveAttribute('title', 'Device is removed');
    await userEvent.click(runScript);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('phone width', () => {
  const originalMatchMedia = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('offline: the sheet offers Run script when online; Reboot, Safe Mode, Shutdown and Refresh stay disabled', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={offlineDevice} onAction={onAction} />);
    await userEvent.click(screen.getByTestId('device-actions-sheet-trigger'));
    const runScript = screen.getByRole('menuitem', { name: 'Run script when online' });
    expect(runScript).not.toHaveAttribute('aria-disabled');
    // A sheet item's first line is its label; a disabled one adds its reason below.
    const sheetItem = (label: string) =>
      screen.getAllByRole('menuitem').find((el) => el.querySelector('span.block')?.textContent === label);
    for (const label of ['Reboot', 'Reboot in safe mode', 'Shut down', 'Refresh']) {
      const item = sheetItem(label);
      expect(item, label).toBeDefined();
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent('Device is offline');
    }
    await userEvent.click(runScript);
    expect(onAction).toHaveBeenCalledWith('run-script', offlineDevice);
  });

  it('a queued primary says so in plain sight (no hover on touch)', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={maintenanceDevice} onAction={onAction} />);
    const runScript = screen.getByRole('button', { name: 'Run script when online' });
    expect(runScript).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('device-phone-primary-reason')).toHaveTextContent(MAINTENANCE_QUEUED_HINT);
    await userEvent.click(runScript);
    expect(onAction).toHaveBeenCalledWith('run-script', maintenanceDevice);
  });

  it('decommissioned: the primary Run Script is disabled and shows why', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={decommissionedDevice} onAction={onAction} />);
    const runScript = screen.getByRole('button', { name: /^run script$/i });
    expect(runScript).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('device-phone-primary-reason')).toHaveTextContent('Device is removed');
    await userEvent.click(runScript);
    expect(onAction).not.toHaveBeenCalled();
  });
});
