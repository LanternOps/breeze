import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import DeviceActions from './DeviceActions';
import type { Device, DeviceStatus } from './deviceTypes';

// #14905: Reboot is a queued command, so the device page offers it for a device
// that is not online, as the device list does, and says before and in the
// question that it waits. Shut down, Reboot in safe mode and Force reboot stay
// refused there.

const h = vi.hoisted(() => ({ phone: false }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => new Response('{}', { status: 404 })),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => h.phone }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

const device = (status: DeviceStatus, over: Partial<Device> = {}): Device => ({
  id: 'device-1', hostname: 'edge-01', os: 'windows', osVersion: '11', status, cpuPercent: 10, ramPercent: 20,
  lastSeen: '2026-06-29T10:00:00.000Z', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'HQ',
  agentVersion: '9.0.0', tags: [], ...over,
});

const QUEUED = 'edge-01 is not online. The reboot is queued and runs when the device checks in again. '
  + "Until then, you can cancel it under Queued actions on the device's Overview tab. If the device stays away too long, the reboot does not run.";
const NORMAL = 'Are you sure you want to reboot edge-01? This will temporarily disconnect the device and any active sessions.';

const item = (id: string) => document.querySelector<HTMLElement>(`[role="menuitem"][data-device-action="${id}"]`);
const power = () => screen.getByTestId('device-power-menu');
const dialog = () => screen.getByRole('dialog');

beforeEach(() => { h.phone = false; });

describe.each([['wide', false], ['phone', true]] as const)('%s screen: a device that is not online', (_width, phone) => {
  beforeEach(() => { h.phone = phone; });
  const open = () => userEvent.click(phone ? screen.getByTestId('device-actions-menu') : power());

  it('offers Reboot, says that it waits, asks, and sends it', async () => {
    const onAction = vi.fn();
    const offline = device('offline');
    render(<DeviceActions device={offline} onAction={onAction} />);
    await open();
    const reboot = screen.getByRole('menuitem', { name: 'Reboot when online' });
    expect(reboot).not.toHaveAttribute('aria-disabled');
    expect(reboot).toHaveAccessibleDescription('Device is offline. The reboot is queued and runs when the device next checks in.');
    await userEvent.click(reboot);
    expect(dialog()).toHaveTextContent(QUEUED);
    expect(dialog()).not.toHaveTextContent(NORMAL);
    expect(onAction).not.toHaveBeenCalled();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Reboot when online' }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith('reboot', offline);
  });

  it('keeps Shut down, Reboot in safe mode and Force reboot refused, with the reason', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={device('offline')} onAction={onAction} />);
    await open();
    for (const id of ['shutdown', 'reboot-safe-mode', 'force-reboot']) {
      expect(item(id), id).toHaveAttribute('aria-disabled', 'true');
      expect(item(id), id).toHaveTextContent('Device is offline');
      await userEvent.click(item(id)!);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onAction).not.toHaveBeenCalled();
  });

  it('names the state of a device that is updating', async () => {
    render(<DeviceActions device={device('updating')} />);
    await open();
    expect(item('reboot')).toHaveAccessibleDescription('Device is updating. The reboot is queued and runs when the device next checks in.');
  });

  it('says of a connected device in maintenance that the reboot runs at its next check-in', async () => {
    render(<DeviceActions device={device('maintenance', { lastSeen: new Date().toISOString() })} />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Reboot' }));
    expect(dialog()).toHaveTextContent(`${NORMAL} The device is in maintenance: the reboot is queued and runs at its next check-in.`);
    expect(within(dialog()).getByRole('button', { name: 'Reboot' })).toBeEnabled();
  });

  it('says of a quarantined device that somebody has to approve it first', async () => {
    render(<DeviceActions device={device('quarantined')} />);
    await open();
    const reboot = screen.getByRole('menuitem', { name: 'Reboot when online' });
    expect(reboot).toHaveAccessibleDescription(
      'Device is quarantined. The reboot is queued and runs only after somebody approves the device and it checks in again.',
    );
    await userEvent.click(reboot);
    expect(dialog()).toHaveTextContent('edge-01 is quarantined. The reboot is queued and runs only after somebody approves the device and it checks in again. '
      + "Until then, you can cancel it under Queued actions on the device's Overview tab. If that takes too long, the reboot does not run.");
  });

  it('asks the waiting question for a device that has not reported yet', async () => {
    render(<DeviceActions device={device('pending')} />);
    await open();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Reboot when online' }));
    expect(dialog()).toHaveTextContent(QUEUED);
  });
});

describe('a removed device', () => {
  it('has a Power menu that does not open, and a disabled Reboot with the reason in More actions', async () => {
    render(<DeviceActions device={device('decommissioned')} />);
    expect(power()).toHaveAttribute('aria-disabled', 'true');
    expect(power()).toHaveAccessibleDescription('Device is removed');
    await userEvent.click(power());
    expect(screen.queryByRole('menu')).toBeNull();
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    expect(item('reboot')).toHaveAttribute('aria-disabled', 'true');
    expect(item('reboot')).toHaveTextContent('Device is removed');
  });
});

describe('the status changes', () => {
  it('while the menu is open: the labels and the gates follow it', async () => {
    const view = render(<DeviceActions device={device('online')} />);
    await userEvent.click(power());
    expect(item('reboot')).toHaveTextContent(/^Reboot$/);
    expect(item('shutdown')).not.toHaveAttribute('aria-disabled');
    view.rerender(<DeviceActions device={device('offline')} />);
    expect(item('reboot')).toHaveTextContent('Reboot when online');
    expect(item('shutdown')).toHaveAttribute('aria-disabled', 'true');
    view.rerender(<DeviceActions device={device('online')} />);
    expect(item('reboot')).toHaveTextContent(/^Reboot$/);
    expect(item('shutdown')).not.toHaveAttribute('aria-disabled');
  });

  it('while the menu is open: a device that was removed can no longer be rebooted', async () => {
    const view = render(<DeviceActions device={device('offline')} />);
    await userEvent.click(power());
    view.rerender(<DeviceActions device={device('decommissioned')} />);
    expect(item('reboot')).toHaveAttribute('aria-disabled', 'true');
    expect(item('reboot')).toHaveTextContent('Device is removed');
    await userEvent.click(item('reboot')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('while the reboot question is open: it becomes the normal one, and back', async () => {
    const view = render(<DeviceActions device={device('offline')} />);
    await userEvent.click(power());
    await userEvent.click(item('reboot')!);
    expect(dialog()).toHaveTextContent(QUEUED);
    view.rerender(<DeviceActions device={device('online')} />);
    expect(dialog()).toHaveTextContent(NORMAL);
    expect(within(dialog()).getByRole('button', { name: 'Reboot' })).toBeEnabled();
    view.rerender(<DeviceActions device={device('offline')} />);
    expect(dialog()).toHaveTextContent(QUEUED);
  });

  it.each([
    ['shutdown', 'Shut down'],
    ['reboot-safe-mode', 'Reboot to Safe Mode'],
  ])('while the %s question is open: it cannot be confirmed for a device that went offline', async (id, confirm) => {
    const onAction = vi.fn();
    const view = render(<DeviceActions device={device('online')} onAction={onAction} />);
    await userEvent.click(power());
    await userEvent.click(item(id)!);
    view.rerender(<DeviceActions device={device('offline')} onAction={onAction} />);
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('Device is offline');
    const button = () => within(dialog()).getByRole('button', { name: confirm });
    await userEvent.click(button());
    expect(onAction).not.toHaveBeenCalled();
    view.rerender(<DeviceActions device={device('online')} onAction={onAction} />);
    expect(within(dialog()).queryByRole('alert')).toBeNull();
    await userEvent.click(button());
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('while the Force reboot question is open: it cannot be confirmed for a device that went offline', async () => {
    const view = render(<DeviceActions device={device('online')} />);
    await userEvent.click(power());
    await userEvent.click(item('force-reboot')!);
    await userEvent.type(within(dialog()).getByRole('textbox'), 'edge-01');
    const button = () => within(dialog()).getAllByRole('button').find((b) => /force reboot|reboot now/i.test(b.textContent ?? ''))!;
    expect(button()).toBeEnabled();
    expect(button()).not.toHaveAttribute('aria-disabled', 'true');
    view.rerender(<DeviceActions device={device('offline')} />);
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('Device is offline');
    expect(button().hasAttribute('disabled') || button().getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('while the reboot question is open: a device that was removed cannot be confirmed', async () => {
    const onAction = vi.fn();
    const view = render(<DeviceActions device={device('offline')} onAction={onAction} />);
    await userEvent.click(power());
    await userEvent.click(item('reboot')!);
    view.rerender(<DeviceActions device={device('decommissioned')} onAction={onAction} />);
    expect(within(dialog()).getByRole('alert')).toHaveTextContent('Device is removed');
    await userEvent.click(within(dialog()).getByRole('button', { name: /reboot/i }));
    expect(onAction).not.toHaveBeenCalled();
  });
});
