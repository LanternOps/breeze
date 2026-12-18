/**
 * #14082: at phone width the Devices table is wider than the screen and scrolls
 * inside its card. The Actions column stays pinned to the card's right edge, so
 * the row menu is reachable without scrolling sideways (as `ListTable` pins it
 * on the new list).
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '../../lib/i18n';
import DeviceList from './DeviceList';
import { type Device } from './deviceTypes';

vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => null }));

const device: Device = {
  id: '00000000-0000-4000-8000-000000000001',
  hostname: 'desk',
  status: 'online',
  orgId: 'org',
  orgName: 'Org',
  siteId: 'site',
  siteName: 'Office',
  os: 'linux',
  osVersion: '1',
  cpuPercent: 10,
  ramPercent: 20,
  tags: [],
  lastSeen: new Date().toISOString(),
  agentVersion: '1.0.0',
};

afterEach(cleanup);

function pinnedRight(el: HTMLElement | null) {
  expect(el).not.toBeNull();
  expect(el!.className).toMatch(/(^|\s)sticky(\s|$)/);
  expect(el!.className).toMatch(/(^|\s)right-0(\s|$)/);
  // Opaque, so the cells it covers while the table scrolls do not show through.
  expect(el!.className).toMatch(/(^|\s)bg-(card|muted|background)(\s|$)/);
}

it('pins the Actions header and each row actions cell to the right edge', () => {
  render(<DeviceList devices={[device]} onAction={vi.fn()} />);
  pinnedRight(screen.getByRole('columnheader', { name: 'Actions' }));
  pinnedRight(screen.getByTestId(`device-${device.id}-actions-menu`).closest('td'));
});

it('pins the actions cell of a manual asset row too', () => {
  render(<DeviceList devices={[{ ...device, deviceClass: 'manual' }]} onAction={vi.fn()} />);
  pinnedRight(screen.getByTestId(`device-${device.id}-delete-manual`).closest('td'));
});
