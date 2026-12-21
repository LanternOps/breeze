import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceCard from './DeviceCard';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

const device: Device = {
  id: 'device-1',
  hostname: 'ws-quar-01',
  displayName: 'Quarantined Laptop',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 10,
  ramPercent: 20,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  tags: [],
};

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, status: 200, json: async () => ({ metrics: [] }) } as Response);
});

// #14316: the grid card drew its own menu (no roles, a fixed width that wrapped
// "Enable maintenance"); it now uses the table row menu's part.
describe('DeviceCard actions menu (#14316)', () => {
  it('is a menu button whose items are menuitems, like the table row menu', () => {
    render(<DeviceCard device={device} onAction={vi.fn()} />);
    const trigger = screen.getByTestId(`device-${device.id}-actions-menu`);
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(3);
    expect(screen.getByRole('menuitem', { name: /enable maintenance/i })).toBeInTheDocument();
    expect(menu).toContainElement(document.activeElement as HTMLElement);
  });

  it('arrow keys move between items; Escape closes and returns focus to the trigger', () => {
    render(<DeviceCard device={device} onAction={vi.fn()} />);
    const trigger = screen.getByTestId(`device-${device.id}-actions-menu`);
    fireEvent.click(trigger);
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('names its button by the display name, as the table does', () => {
    render(<DeviceCard device={device} onAction={vi.fn()} />);
    expect(screen.getByTestId(`device-${device.id}-actions-menu`)).toHaveAccessibleName('Actions for Quarantined Laptop');
  });

  it('falls back to the hostname without a display name', () => {
    render(<DeviceCard device={{ ...device, displayName: undefined }} onAction={vi.fn()} />);
    expect(screen.getByTestId(`device-${device.id}-actions-menu`)).toHaveAccessibleName('Actions for ws-quar-01');
  });

  it('choosing an item dispatches it without opening the card', () => {
    const onAction = vi.fn();
    const onClick = vi.fn();
    render(<DeviceCard device={device} onAction={onAction} onClick={onClick} />);
    fireEvent.click(screen.getByTestId(`device-${device.id}-actions-menu`));
    fireEvent.click(screen.getByRole('menuitem', { name: /^reboot/i }));
    expect(onAction).toHaveBeenCalledWith('reboot', device);
    expect(onClick).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
