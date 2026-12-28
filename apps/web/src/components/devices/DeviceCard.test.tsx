import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceCard from './DeviceCard';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn()
}));

// This file pins the metrics request lifecycle by counting fetchWithAuth
// calls; the attention pills' batched request (#9038) is covered in
// DeviceCard.attention.test.tsx, so keep it out of these counts.
vi.mock('./deviceAttentionCounts', () => ({
  useDeviceAttentionCounts: () => () => ({ status: 'loading' }),
  DeviceAttentionPills: () => null,
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const baseDevice: Device = {
  id: 'device-1',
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

describe('DeviceCard sparkline history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders CPU/RAM sparklines from metrics API data', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({
        metrics: [
          { timestamp: '2026-02-09T10:00:00.000Z', cpu: 40, ram: 50 },
          { timestamp: '2026-02-09T10:05:00.000Z', cpu: 45, ram: 55 },
          { timestamp: '2026-02-09T10:10:00.000Z', cpu: 52, ram: 63 }
        ]
      })
    );

    render(<DeviceCard device={baseDevice} />);

    await screen.findByTestId('cpu-sparkline-device-1');
    expect(screen.queryByText('Loading trend...')).toBeNull();
    expect(screen.queryByText('No trend data')).toBeNull();

    await screen.findByTestId('ram-sparkline-device-1');

    expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/device-1/metrics?range=1h', { signal: expect.any(AbortSignal) });
  });

  it('shows a dash, not 0%, for an online device with no CPU or RAM sample (#14306)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ metrics: [] }));
    render(<DeviceCard device={{ ...baseDevice, cpuPercent: null, ramPercent: null }} />);
    expect(screen.getByTestId('device-card-cpu-device-1')).toHaveTextContent('—');
    expect(screen.getByTestId('device-card-ram-device-1')).toHaveTextContent('—');
    expect(screen.queryByText('0%')).toBeNull();
    await screen.findByText('No trend data');
  });

  it('rounds a raw float percent before printing it', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ metrics: [] }));

    render(<DeviceCard device={{ ...baseDevice, cpuPercent: 37.456789012 }} />);

    expect(screen.getByText('37.5%')).toBeTruthy();
    expect(screen.queryByText('37.456789012%')).toBeNull();
    await screen.findAllByText('No trend data');
  });

  it('shows an explicit empty state when no metric history exists', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ metrics: [] }));

    render(<DeviceCard device={baseDevice} />);

    // #9037: one placeholder for the card, not one per metric.
    await waitFor(() => {
      expect(screen.getAllByText('No trend data').length).toBe(1);
    });
  });
});

// The sr-only status text previously fell back to a raw Title-Case of the
// enum value ("Decommissioned"), so a screen reader announced a different
// word than every visible "Removed" string on the same card. Assert it goes
// through the same i18n label source as the visible text.
describe('DeviceCard sr-only status text', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
  });

  it('announces "Removed" (not the raw enum) for a decommissioned device', () => {
    render(<DeviceCard device={{ ...baseDevice, status: 'decommissioned' }} />);

    expect(screen.getByText('Removed')).toBeInTheDocument();
    expect(screen.queryByText('Decommissioned')).not.toBeInTheDocument();
  });
});

// #4622 W04: this card had no `deviceClass` handling for 'manual' at all when
// the class was first introduced, so the grid offered the FULL agent kebab
// (Terminal/Run Script/Reboot/Decommission/Permanent Delete) on a manual
// asset's foreign `manual_assets.id` — the same #4014 failure class the
// network arm was already fixed for. Locks in the fix: Edit/Delete only, no
// metrics fetch.
describe('DeviceCard manual asset class (#4622 W04)', () => {
  const manualDevice: Device = {
    ...baseDevice,
    id: 'manual-1',
    hostname: 'spare-laptop',
    deviceClass: 'manual',
    assetType: 'workstation',
    status: 'unknown',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('never fires the agent metrics-history request for a manual row', async () => {
    render(<DeviceCard device={manualDevice} />);
    // Give any accidental effect a tick to fire before asserting its absence.
    await Promise.resolve();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('offers Edit and Delete, never the agent actions menu, for a manual row', () => {
    const onClick = vi.fn();
    const onAction = vi.fn();
    render(<DeviceCard device={manualDevice} onClick={onClick} onAction={onAction} />);

    expect(screen.getByTestId('device-manual-1-edit-manual')).toBeInTheDocument();
    expect(screen.getByTestId('device-manual-1-delete-manual')).toBeInTheDocument();
    expect(screen.queryByTestId('device-manual-1-actions-menu')).not.toBeInTheDocument();
    expect(screen.queryByTestId('device-manual-1-open-network')).not.toBeInTheDocument();

    screen.getByTestId('device-manual-1-edit-manual').click();
    expect(onClick).toHaveBeenCalledWith(manualDevice);

    screen.getByTestId('device-manual-1-delete-manual').click();
    expect(onAction).toHaveBeenCalledWith('delete-manual', manualDevice);
  });

  it('renders the Unknown status chip, never Offline, and no CPU/RAM reading', () => {
    render(<DeviceCard device={manualDevice} />);
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    expect(screen.queryByText('Offline')).not.toBeInTheDocument();
  });
});

// DevicesPage conditionally mounts cards only in grid mode. Keep requests
// pending so replacing that subtree exposes leaks hidden by immediate mocks.
describe('DeviceCard request lifetime (#6044)', () => {
  const pending: Array<{ signal: AbortSignal | null | undefined }> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    pending.length = 0;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      pending.push({ signal: options?.signal });
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
  });

  afterEach(async () => {
    cleanup();
    await act(async () => { await vi.runAllTimersAsync(); });
    vi.useRealTimers();
  });

  it('cancels each old grid batch across list switches and refresh remounts', async () => {
    const devices = [baseDevice, { ...baseDevice, id: 'device-2' }];
    const grid = (generation = 0) => <div key={generation}>{devices.map(device =>
      <DeviceCard key={device.id} device={device} />)}</div>;
    const { rerender, unmount } = render(grid());
    await act(async () => {});
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);

    for (let generation = 1; generation <= 3; generation++) {
      rerender(<div data-testid="list-view" />);
      expect(screen.getByTestId('list-view')).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(pending.every(request => request.signal?.aborted)).toBe(true);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(generation * 2);
      rerender(grid(generation));
      await act(async () => {});
      expect(pending.filter(request => !request.signal?.aborted)).toHaveLength(2);
    }

    // A refresh that preserves the cards must not start another request.
    rerender(grid(3));
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(8);
    // A quick subtree replacement reuses the active batch.
    rerender(grid(4));
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(8);
    expect(pending.filter(request => !request.signal?.aborted)).toHaveLength(2);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(pending.every(request => request.signal?.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(8);
  });

  it('aborts unused requests after the remount grace period when the device changes', async () => {
    const { rerender } = render(<DeviceCard device={baseDevice} />);
    await act(async () => {});
    rerender(<DeviceCard device={{ ...baseDevice, id: 'device-2' }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(pending[0].signal?.aborted).toBe(true);
    expect(pending[1].signal?.aborted).toBe(false);
    rerender(<DeviceCard device={{ ...baseDevice, id: 'device-2', deviceClass: 'manual' }} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(pending[1].signal?.aborted).toBe(true);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });

  it('retains a bounded request timeout when supplying a caller signal', async () => {
    render(<DeviceCard device={baseDevice} />);
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(pending[0].signal?.aborted).toBe(true);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});


describe('DeviceCard shared metrics requests (#6044)', () => {
  const requests: Array<{ resolve: (response: Response) => void; signal?: AbortSignal | null }> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    requests.length = 0;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation((_url, options) => new Promise((resolve, reject) => {
      requests.push({ resolve, signal: options?.signal });
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
  });

  afterEach(async () => {
    cleanup();
    await act(async () => { await vi.runAllTimersAsync(); });
    vi.useRealTimers();
  });

  it('limits 20 cards to six pending requests and drains the queue as responses finish', async () => {
    render(<>{Array.from({ length: 20 }, (_, i) =>
      <DeviceCard key={i} device={{ ...baseDevice, id: `limited-${i}` }} />)}</>);
    await act(async () => {});
    expect(requests).toHaveLength(6);
    for (let completed = 0; completed < 20; completed++) {
      await act(async () => { requests[completed].resolve(makeJsonResponse({ metrics: [{ cpu: 12, ram: 34 }, { cpu: 56, ram: 78 }] })); });
      expect(requests).toHaveLength(Math.min(20, completed + 7));
      expect(screen.getByTestId(`cpu-sparkline-limited-${completed}`)).toBeInTheDocument();
    }
  });

  it('reuses one pending request through a remount storm and clears it on settle', async () => {
    const device = { ...baseDevice, id: 'storm' };
    let view = render(<DeviceCard device={device} />);
    await act(async () => {});
    for (let i = 0; i < 10; i++) {
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      view = render(<DeviceCard device={device} />);
      await act(async () => {});
    }
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(requests[0].signal?.aborted).toBe(false);
    await act(async () => { requests[0].resolve(makeJsonResponse({ metrics: [{ cpu: 1, ram: 2 }, { cpu: 3, ram: 4 }] })); });
    expect(screen.getByTestId('cpu-sparkline-storm')).toBeInTheDocument();
    view.unmount();
    render(<DeviceCard device={device} />);
    await act(async () => {});
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });

  it('removes unmounted queued cards before a slot opens', async () => {
    const blockers = Array.from({ length: 6 }, (_, i) =>
      <DeviceCard key={i} device={{ ...baseDevice, id: `blocker-${i}` }} />);
    const { rerender } = render(<>{blockers}<DeviceCard device={{ ...baseDevice, id: 'queued' }} /></>);
    await act(async () => {});
    expect(requests).toHaveLength(6);
    rerender(<>{blockers}</>);
    await act(async () => { requests[0].resolve(makeJsonResponse({ metrics: [] })); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(6);
  });

  it.each(['fetch', 'body'] as const)('releases the slot and clears deduplication after a %s failure', async failure => {
    if (failure === 'fetch') fetchWithAuthMock.mockRejectedValueOnce(new Error('Network failed'));
    else fetchWithAuthMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.reject(new Error('Invalid JSON')),
    } as Response);
    const failedDevice = { ...baseDevice, id: `failed-${failure}` };
    const failed = render(<DeviceCard device={failedDevice} />);
    render(<>{Array.from({ length: 6 }, (_, i) =>
      <DeviceCard key={i} device={{ ...baseDevice, id: `after-${failure}-${i}` }} />)}</>);
    await act(async () => {});
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(7);
    expect(requests).toHaveLength(6);
    failed.unmount();
    render(<DeviceCard device={failedDevice} />);
    await act(async () => { requests[0].resolve(makeJsonResponse({ metrics: [] })); });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(8);
    expect(fetchWithAuthMock).toHaveBeenLastCalledWith(`/devices/${failedDevice.id}/metrics?range=1h`, { signal: expect.any(AbortSignal) });
  });

  it('keeps a shared request alive when just one subscriber unmounts', async () => {
    const device = { ...baseDevice, id: 'shared' };
    const first = render(<DeviceCard device={device} />);
    render(<DeviceCard device={device} />);
    await act(async () => {});
    first.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(requests).toHaveLength(1);
    expect(requests[0].signal?.aborted).toBe(false);
    await act(async () => { requests[0].resolve(makeJsonResponse({ metrics: [{ cpu: 1, ram: 2 }, { cpu: 3, ram: 4 }] })); });
    expect(screen.getByTestId('cpu-sparkline-shared')).toBeInTheDocument();
  });
});

describe('DeviceCard site link (ui-flow W03)', () => {
  it('links the site name and does not trigger the card click', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
    const onClick = vi.fn();
    render(<DeviceCard device={baseDevice} onClick={onClick} />);
    await act(async () => {});
    const link = screen.getByTestId('site-record-link');
    expect(link).toHaveAttribute('href', '/settings/sites/site-1');
    fireEvent.click(link);
    expect(onClick).not.toHaveBeenCalled();
  });
});

// #9037: the grid card used to disagree with the list row it mirrors —
// hostname instead of display name, "0%" for an offline device, a bare
// version with no OS name.
describe('DeviceCard list parity (#9037)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
  });

  it('titles the card with the display name and gives both names in the tooltip', () => {
    render(<DeviceCard device={{ ...baseDevice, displayName: 'Reception PC' }} />);
    const title = screen.getByTestId('device-card-title-device-1');
    expect(title).toHaveTextContent('Reception PC');
    expect(title).toHaveAttribute('title', 'Reception PC (edge-01)');
  });

  it('the name opens the record of the device, without the click of the card', () => {
    const onClick = vi.fn();
    const { rerender } = render(<DeviceCard device={baseDevice} onClick={onClick} />);
    const link = screen.getByRole('link', { name: 'edge-01' });
    expect(link).toHaveAttribute('href', '/devices/device-1');
    fireEvent.click(link);
    expect(onClick).not.toHaveBeenCalled();
    rerender(<DeviceCard device={{ ...baseDevice, deviceClass: 'network' }} />);
    expect(screen.getByRole('link', { name: 'edge-01' })).toHaveAttribute('href', '/devices/network/device-1');
    // A manual asset has no page.
    rerender(<DeviceCard device={{ ...baseDevice, deviceClass: 'manual' }} />);
    expect(screen.queryByRole('link', { name: 'edge-01' })).toBeNull();
  });

  it('names the customer only in a list of all organizations', () => {
    const { rerender } = render(<DeviceCard device={baseDevice} showOrganization />);
    expect(screen.getByRole('link', { name: 'Org One' })).toHaveAttribute('href', '/organizations/org-1');
    rerender(<DeviceCard device={baseDevice} />);
    expect(screen.queryByText('Org One')).toBeNull();
  });

  it('falls back to the hostname when there is no display name', () => {
    render(<DeviceCard device={baseDevice} />);
    expect(screen.getByTestId('device-card-title-device-1')).toHaveTextContent('edge-01');
  });

  it('shows a dash, not 0%, for CPU and RAM on an offline device', () => {
    render(<DeviceCard device={{ ...baseDevice, status: 'offline', cpuPercent: 0, ramPercent: 0 }} />);
    expect(screen.queryByText('0%')).toBeNull();
    expect(screen.getByTestId('device-card-cpu-device-1')).toHaveTextContent('—');
    expect(screen.getByTestId('device-card-ram-device-1')).toHaveTextContent('—');
  });

  it('names the OS alongside the version, like the device header', () => {
    render(<DeviceCard device={{ ...baseDevice, os: 'macos', osVersion: '14.5' }} />);
    expect(screen.getByTestId('device-card-os-device-1')).toHaveTextContent('macOS 14.5');
  });

  it('keeps every pill at 11px or larger', () => {
    const { container } = render(<DeviceCard device={{ ...baseDevice, deviceClass: 'network' }} />);
    expect(container.innerHTML).not.toContain('text-[10px]');
  });
});

// The item that opened the retired Device Settings modal now emits
// "edit-details"; DevicesPage is tested by firing that string from a stub.
describe('DeviceCard — "Edit details" in the actions menu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
  });

  it('emits edit-details with the device and does not open the card', async () => {
    const onClick = vi.fn();
    const onAction = vi.fn();
    render(<DeviceCard device={baseDevice} onClick={onClick} onAction={onAction} />);
    await act(async () => {});

    fireEvent.click(screen.getByTestId('device-device-1-actions-menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: /^edit details$/i }));

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith('edit-details', baseDevice);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('DeviceCard trend with too few samples', () => {
  it('draws no line for a single sample and says there is no trend data', async () => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ metrics: [{ timestamp: '2026-02-09T10:00:00.000Z', cpu: 40, ram: 50 }] }));
    const { container } = render(<DeviceCard device={baseDevice} />);
    await screen.findByText('No trend data');
    expect(screen.queryByTestId('cpu-sparkline-device-1')).toBeNull();
    expect(container.innerHTML).not.toContain('NaN');
  });
});

describe('DeviceCard in maintenance', () => {
  it('shows and announces Maintenance while the lease runs, although the heartbeat says online', async () => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const { rerender } = render(<DeviceCard device={{ ...baseDevice, maintenanceUntil: at(3_600_000) }} />);
    expect(screen.getByText('Maintenance')).toBeInTheDocument();
    // Still connected: its live reading stays.
    expect(screen.getByTestId('device-card-cpu-device-1')).toHaveTextContent('58%');
    rerender(<DeviceCard device={{ ...baseDevice, maintenanceUntil: at(-1000) }} />);
    expect(screen.getByText('Online')).toBeInTheDocument();
    await screen.findByText('No trend data');
  });
});

describe('DeviceCard header', () => {
  it('lets a long name shrink and truncate, with the full name in its title, and never the actions', async () => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ metrics: [] }));
    const displayName = 'Reception desk workstation on the second floor, east wing';
    render(<DeviceCard device={{ ...baseDevice, displayName }} />);
    const title = screen.getByTestId('device-card-title-device-1');
    expect(title).toHaveClass('truncate');
    expect(title.title).toContain(displayName);
    expect(title.title).toContain('edge-01');
    for (let node = title.parentElement!; node.dataset.testid !== 'device-card-header'; node = node.parentElement!) {
      expect(node).toHaveClass('min-w-0');
    }
    expect(screen.getByTestId('device-device-1-connect').parentElement).toHaveClass('shrink-0');
    await screen.findByText('No trend data');
  });
});
