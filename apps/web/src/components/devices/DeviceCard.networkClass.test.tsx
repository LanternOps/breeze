import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceCard from './DeviceCard';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn()
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const agentDevice: Device = {
  id: '11111111-1111-1111-1111-111111111111',
  deviceClass: 'agent',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 58,
  ramPercent: 71,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  tags: []
};

// Shaped exactly like DevicesPage's `transformedNetworkDevices` mapping: the
// `id` is a `discovered_assets.id`, os/agentVersion are blank, and cpu/ram are
// filled with a placeholder 0 that must never be presented as a reading.
const networkPrinter: Device = {
  id: '22222222-2222-2222-2222-222222222222',
  deviceClass: 'network',
  assetType: 'printer',
  hostname: 'Lobby Printer',
  os: '' as Device['os'],
  osVersion: '',
  status: 'online',
  cpuPercent: 0,
  ramPercent: 0,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '',
  tags: [],
  manufacturer: 'HP',
  model: 'LaserJet',
  monitoringEnabled: true
};

// #4014: DeviceCard had no `deviceClass` handling at all, so the grid offered
// Terminal / Run Script / Reboot / Settings / Remove for network-discovered
// assets. A network row's `id` is a `discovered_assets.id`, NOT a `devices.id`
// (#1322) — every one of those actions posts a foreign id at a /devices/:id
// endpoint. The card draws the menu every list of network assets draws.
describe('DeviceCard network-class guard (#4014)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
  });

  const menu = () => screen.getByTestId(`network-row-menu-${networkPrinter.id}`);

  it('draws the menu of a network asset, not that of an agent', () => {
    const onAction = vi.fn();
    render(<DeviceCard device={{ ...networkPrinter, lanIp: '192.0.2.7' }} onAction={onAction} />);

    expect(screen.queryByTestId(`device-${networkPrinter.id}-actions-menu`)).toBeNull();
    fireEvent.click(menu());
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual([
      'Open network asset', 'Open Web UI', 'Edit monitoring settings',
    ]);
    expect(screen.getByTestId(`network-row-open-${networkPrinter.id}`)).toHaveAttribute('href', `/devices/network/${networkPrinter.id}`);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('offers no web page for an asset without an address', () => {
    render(<DeviceCard device={{ ...networkPrinter, lanIp: null }} />);
    fireEvent.click(menu());
    expect(screen.queryByTestId(`network-row-web-ui-${networkPrinter.id}`)).toBeNull();
    expect(screen.queryByTestId(`network-row-open-web-ui-${networkPrinter.id}`)).toBeNull();
  });

  it('a press on the menu does not open the asset as a press on the card does', () => {
    const onClick = vi.fn();
    render(<DeviceCard device={networkPrinter} onClick={onClick} />);
    fireEvent.click(menu());
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not fetch /devices/:id/metrics with a discovered_assets id', async () => {
    render(<DeviceCard device={networkPrinter} />);

    // Give the mount effect a turn to fire before asserting it did not.
    await waitFor(() => {
      expect(screen.getByTestId(`network-row-menu-${networkPrinter.id}`)).toBeInTheDocument();
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('renders CPU/RAM as an em-dash for a network row instead of a fabricated 0%', () => {
    render(<DeviceCard device={networkPrinter} />);

    expect(screen.queryByText('0%')).toBeNull();
    expect(screen.getAllByText('—')).toHaveLength(2);
    expect(screen.queryByTestId(`cpu-sparkline-${networkPrinter.id}`)).toBeNull();
    expect(screen.queryByTestId(`ram-sparkline-${networkPrinter.id}`)).toBeNull();
    // No "Loading trend..." limbo either — the fetch never starts.
    expect(screen.queryByText('Loading trend...')).toBeNull();
  });

  it('leaves the agent card untouched: full kebab, no View button, metrics still fetched', async () => {
    render(<DeviceCard device={agentDevice} onAction={vi.fn()} />);

    expect(screen.queryByTestId(`network-row-menu-${agentDevice.id}`)).toBeNull();
    fireEvent.click(screen.getByLabelText(`Actions for ${agentDevice.hostname}`));

    expect(screen.getByRole('menuitem', { name: /remote terminal/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /run script/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /^reboot/i })).toBeInTheDocument();
    expect(screen.getByTestId(`device-${agentDevice.id}-action-remove`)).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${agentDevice.id}/metrics?range=1h`, { signal: expect.any(AbortSignal) });
    });
  });

  // Review finding: with the kebab and the metrics gone, nothing on the card
  // said WHY it looked different from its siblings — a printer rendered the
  // generic monitor glyph, a blank OS line and two dashes, which reads as a
  // broken agent. The list answers that with a Class badge; the grid now does
  // too, with the same copy and testid.
  it('explains itself with the list\'s own Network class badge', () => {
    render(<DeviceCard device={networkPrinter} />);

    const badge = screen.getByTestId(`device-${networkPrinter.id}-class-badge`);
    expect(badge.textContent?.trim()).toBe('Network');
    expect(badge).toHaveAttribute('title', 'Network-discovered device');
  });

  it('does not badge an agent card', () => {
    render(<DeviceCard device={agentDevice} />);

    expect(screen.queryByTestId(`device-${agentDevice.id}-class-badge`)).toBeNull();
    // The agent card keeps the OS line the badge replaces (named since #9037).
    expect(screen.getByText('Windows 11')).toBeInTheDocument();
  });

  // The metrics effect gained `isNetwork` in its dependency array. Cards are
  // keyed by device.id so this transition does not happen in the real grid,
  // but dropping the dep would leave the fetch permanently skipped for a
  // component that later becomes an agent — silent and invisible.
  it('starts fetching metrics if the same card instance becomes an agent', async () => {
    const { rerender } = render(<DeviceCard device={networkPrinter} />);
    expect(fetchWithAuthMock).not.toHaveBeenCalled();

    rerender(<DeviceCard device={{ ...networkPrinter, deviceClass: 'agent' }} />);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${networkPrinter.id}/metrics?range=1h`, { signal: expect.any(AbortSignal) });
    });
  });

  it('treats a row with no deviceClass as an agent (default), keeping the kebab', () => {
    const legacy: Device = { ...agentDevice, deviceClass: undefined };
    render(<DeviceCard device={legacy} onAction={vi.fn()} />);

    expect(screen.queryByTestId(`network-row-menu-${legacy.id}`)).toBeNull();
    expect(screen.getByTestId(`device-${legacy.id}-actions-menu`)).toBeInTheDocument();
  });

  it.each([
    ['online', 'Responding'],
    ['offline', 'Not responding'],
    ['unknown', 'Unverified'],
  ] as const)('says of a network asset whose status is %s what its own page and Discovery say: %s', (status, word) => {
    render(<DeviceCard device={{ ...networkPrinter, status }} />);
    expect(screen.getByText(word)).toBeInTheDocument();
    expect(screen.queryByText(/^(online|offline|unknown)$/i)).toBeNull();
  });

  it('keeps Online and Offline for a device with an agent', () => {
    render(<DeviceCard device={{ ...agentDevice, status: 'offline' }} />);
    expect(screen.getByText('Offline')).toBeInTheDocument();
  });
});
