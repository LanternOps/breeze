/** "…" and Power menus follow the menu-button pattern (#9025). */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ phone: false }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => h.phone }));

import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
// A technician with every grant: the record actions are offered by permission
// (the device list's registry), and these tests exercise the menus they fill.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../shared/Toast', async () => {
  const actual = await vi.importActual<typeof import('../shared/Toast')>('../shared/Toast');
  return { ...actual, showToast: vi.fn() };
});

const device = {
  id: 'device-1', hostname: 'edge-01', os: 'windows', osVersion: '11', status: 'online',
  cpuPercent: 1, ramPercent: 1, lastSeen: '2026-06-29T10:00:00.000Z', orgId: 'o', orgName: 'O',
  siteId: 's', siteName: 'S', agentVersion: '1', tags: [],
} as Device;

describe.each([
  ['full "…" menu', false, () => screen.getByTestId('device-actions-menu')],
  ['"…" menu at phone width', true, () => screen.getByTestId('device-actions-menu')],
  ['Power menu', false, () => screen.getByTestId('device-power-menu')],
])('%s', (_name, phone, getTrigger) => {
  beforeEach(() => { h.phone = phone; });
  const setup = () => render(<div><DeviceActions device={device} onAction={vi.fn()} /><button data-testid="outside">x</button></div>);

  it('exposes menu ARIA on the trigger and popup', async () => {
    const user = userEvent.setup();
    setup();
    const trigger = getTrigger();
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-label') || trigger.textContent).toBeTruthy();
    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0);
  });

  it('moves focus into the menu and supports arrow keys', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(getTrigger());
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(items[1]);
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    setup();
    const trigger = getTrigger();
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on an outside click', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(getTrigger());
    await user.click(screen.getByTestId('outside'));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

beforeEach(() => { h.phone = false; });

describe('unavailable menu items (#9025)', () => {
  it('stay keyboard-focusable with aria-disabled, and do not fire', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<DeviceActions device={{ ...device, status: 'offline' } as Device} onAction={onAction} />);
    await user.click(screen.getByTestId('device-actions-menu'));
    const refresh = screen.getByRole('menuitem', { name: /^refresh\s*device is offline$/i });
    expect(refresh.getAttribute('aria-disabled')).toBe('true');
    expect(refresh.hasAttribute('disabled')).toBe(false);
    refresh.focus();
    expect(document.activeElement).toBe(refresh);
    await user.click(refresh);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('focus after choosing an item (#9025)', () => {
  it('stays on the "…" trigger (not body) when an action starts loading', async () => {
    const user = userEvent.setup();
    render(<DeviceActions device={device} onAction={() => new Promise(() => {})} />);
    const trigger = screen.getByTestId('device-actions-menu');
    await user.click(trigger);
    await user.click(screen.getByRole('menuitem', { name: /refresh/i }));
    expect(document.activeElement).toBe(trigger);
  });
});

describe('More actions is the shared menu (#14902)', () => {
  const reasonOf = (name: RegExp) => screen.getByRole('menuitem', { name });

  it.each([['wide', false], ['phone', true]] as const)('a disabled action shows its reason as text (%s)', async (_width, phone) => {
    h.phone = phone;
    render(<DeviceActions device={{ ...device, status: 'offline' } as Device} onAction={vi.fn()} />);
    await userEvent.click(screen.getByTestId('device-actions-menu'));
    const disabled = screen.getAllByRole('menuitem').filter((el) => el.getAttribute('aria-disabled') === 'true');
    expect(disabled).toContain(reasonOf(/^refresh/i));
    for (const el of disabled) {
      // These two are refused for the agent, not for the connection.
      if (!['isolation', 'lock'].includes(el.dataset.deviceAction ?? '')) expect(el).toHaveTextContent(/Device is offline$/);
      expect(el).not.toHaveAttribute('title');
    }
  });

  it.each([
    ['wide More actions', false, 'device-actions-menu', ['decommission']],
    ['Power', false, 'device-power-menu', ['force-reboot', 'shutdown']],
    ['phone More actions', true, 'device-actions-menu', ['force-reboot', 'shutdown', 'decommission']],
  ] as const)('%s: destructive actions are last, after a separator, and confirmed', async (_name, phone, trigger, destructive) => {
    h.phone = phone;
    const onAction = vi.fn();
    render(<DeviceActions device={{ ...device, agentVersion: '9.0.0' }} onAction={onAction} />);
    await userEvent.click(screen.getByTestId(trigger));
    const entries = [...screen.getByRole('menu').children].map((el) =>
      el.getAttribute('role') === 'separator' ? '---' : (el as HTMLElement).dataset.deviceAction);
    expect(entries.slice(-destructive.length - 1)).toEqual(['---', ...destructive]);
    expect(entries.filter((id) => id === '---')).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    for (const id of destructive) {
      await userEvent.click(screen.getByTestId(trigger));
      await userEvent.click(document.querySelector<HTMLElement>(`[role="menuitem"][data-device-action="${id}"]`)!);
      const dialog = await screen.findByRole('dialog');
      expect(onAction).not.toHaveBeenCalled();
      await userEvent.click(within(dialog).getByRole('button', { name: /cancel/i }));
    }
  });

  it('a trigger is busy while an action runs: it keeps focus and opens nothing', async () => {
    let finish = () => {};
    render(<DeviceActions device={device} onAction={() => new Promise<void>((resolve) => { finish = resolve; })} />);
    const trigger = screen.getByTestId('device-actions-menu');
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('menuitem', { name: /^refresh/i }));
    await userEvent.click(trigger);
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.closest('[aria-busy="true"]')).not.toBeNull();
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    await act(async () => finish());
    expect(trigger).not.toHaveAttribute('aria-disabled');
    await userEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('Power stays the same button, with focus, when the device is removed and restored', () => {
    const view = render(<DeviceActions device={device} />);
    const power = screen.getByTestId('device-power-menu');
    power.focus();
    view.rerender(<DeviceActions device={{ ...device, status: 'decommissioned' } as Device} />);
    expect(screen.getByTestId('device-power-menu')).toBe(power);
    expect(power).toHaveFocus();
    expect(power).toHaveAttribute('aria-disabled', 'true');
    expect(power).toHaveAttribute('title', 'Device is removed');
    expect(power).toHaveAccessibleDescription('Device is removed');
    view.rerender(<DeviceActions device={device} />);
    expect(power).not.toHaveAttribute('aria-disabled');
    expect(power).not.toHaveAttribute('aria-describedby');
    expect(power).toHaveAttribute('title', 'Power');
  });

  it('at phone width the trigger is named by the word on it', () => {
    h.phone = true;
    render(<DeviceActions device={device} />);
    const trigger = screen.getByTestId('device-actions-menu');
    expect(trigger).toHaveAccessibleName(trigger.textContent!.trim());
  });
});
