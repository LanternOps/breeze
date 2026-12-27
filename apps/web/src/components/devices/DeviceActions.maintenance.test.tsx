import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';

vi.mock('@/stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn(async () => new Response('{}', { status: 404 })) }));
vi.mock('../../lib/permissions', async (original) => ({ ...(await original<object>()), usePermissions: () => ({ can: () => true, ready: true }) }));

const SEEN = () => new Date(Date.now() - 20_000).toISOString();
const base = (over: Partial<Device>): Device => ({
  id: 'device-1', hostname: 'edge-01', os: 'windows', osVersion: '11', status: 'maintenance', cpuPercent: 1, ramPercent: 1,
  lastSeen: SEEN(), orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0', tags: [],
  maintenanceUntil: new Date(Date.now() + 3_600_000).toISOString(), ...over,
} as Device);

const openMore = () => userEvent.click(screen.getByTestId('device-actions-menu'));
const item = (name: RegExp) => screen.getByRole('menuitem', { name });

describe('a device in maintenance that is connected', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => { vi.useRealTimers(); });

  it('keeps Run script, Remote Tools, Power and Refresh usable in the first minute', async () => {
    render(<DeviceActions device={base({})} onAction={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^run script$/i })).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: /remote tools/i })).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: /^power$/i }));
    for (const name of [/^reboot$/i, /shut down|shutdown/i]) expect(item(name)).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Escape}');
    await openMore();
    expect(item(/refresh/i)).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('offers to end maintenance, also when the window carries no end', async () => {
    render(<DeviceActions device={base({ maintenanceUntil: null })} onAction={vi.fn()} />);
    await openMore();
    expect(item(/^end maintenance$/i)).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /^start maintenance$/i })).toBeNull();
  });

  it('offers to start it again when the window ends while the page stays open', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    render(<DeviceActions device={base({ status: 'online' })} onAction={vi.fn()} />);
    fireEvent.click(screen.getByTestId('device-actions-menu'));
    expect(item(/^end maintenance$/i)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3_600_000 + 1_000); });
    expect(item(/^start maintenance$/i)).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /^end maintenance$/i })).toBeNull();
  });

  it('gives the real reason when the device is not connected', async () => {
    render(<DeviceActions device={base({ lastSeen: '2020-01-01T00:00:00.000Z' })} onAction={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^power$/i }));
    expect(item(/^shut down/i)).toHaveAttribute('aria-disabled', 'true');
    expect(item(/^shut down/i)).toHaveTextContent(/offline/i);
  });

  it('keeps the reason of a quarantined device', async () => {
    render(<DeviceActions device={base({ status: 'quarantined' })} onAction={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^power$/i }));
    expect(item(/^shut down/i)).toHaveTextContent(/quarantine/i);
  });
});
