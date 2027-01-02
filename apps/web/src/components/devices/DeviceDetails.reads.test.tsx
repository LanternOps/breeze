/**
 * What the record asks the server for: the overview's reads only once the
 * overview is shown, and the counts on the tabs once for each time they are
 * needed (#14905).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../extensions/ExtensionSlotHost', () => ({ useExtensionSlotDescriptors: () => [], default: () => null }));
/** The Alerts tab with its one action, answered. */
vi.mock('./DeviceAlertHistory', () => ({ default: ({ onChanged }: { onChanged?: () => void }) => <button type="button" onClick={onChanged}>Acknowledged</button> }));

const device = {
  id: 'device-1', hostname: 'edge-01', displayName: 'Edge 01', os: 'windows', osVersion: '11', status: 'online',
  cpuPercent: 12, ramPercent: 34, uptimeSeconds: 3600, lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1', orgName: 'Org One', siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0', pendingReboot: false,
} as Device;

const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => body }) as unknown as Response;

let openAlerts: number;
let eventsWork: boolean;
beforeEach(() => {
  // The strip draws only the tabs that fit, and jsdom measures nothing.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(60);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(4000);
  openAlerts = 3;
  eventsWork = true;
  window.location.hash = '';
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    if (url.includes('/tab-counts')) return answer({ data: { alerts: openAlerts } });
    if (url.includes('/events?')) return eventsWork ? answer({ data: [] }) : answer({}, false);
    return answer({}, false);
  });
});
afterEach(() => { window.location.hash = ''; vi.restoreAllMocks(); });

const asked = (part: string) => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes(part)).length;
/** What only the overview shows. */
const OVERVIEW_READS = ['/devices/device-1/events?', '/devices/device-1/metrics', '/ai-activity', '/sessions/active', '/commands?', '/reliability/device-1'];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

describe('DeviceDetails: the reads of the overview', () => {
  it('asks for nothing of the overview when the address opens another tab', async () => {
    window.location.hash = '#ip-history';
    render(<DeviceDetails device={device} />);
    await settle();
    expect(asked('/ip-history')).toBe(1);
    expect(OVERVIEW_READS.filter((part) => asked(part) > 0)).toEqual([]);
  });

  it('asks for all of it when the overview is shown, also later', async () => {
    window.location.hash = '#ip-history';
    render(<DeviceDetails device={device} />);
    await settle();
    fireEvent.click(screen.getByTestId('device-tab-overview'));
    await settle();
    expect(OVERVIEW_READS.filter((part) => asked(part) === 0)).toEqual([]);
  });

  it('asks for all of it without a tab in the address', async () => {
    render(<DeviceDetails device={device} />);
    await settle();
    expect(OVERVIEW_READS.filter((part) => asked(part) === 0)).toEqual([]);
  });
});

describe('DeviceDetails: the counts on the tabs', () => {
  it.each(['', '#ip-history'])('are asked for once when the record opens at "%s"', async (hash) => {
    window.location.hash = hash;
    render(<DeviceDetails device={device} />);
    await settle();
    expect(screen.getByRole('tab', { name: /^alerts/i })).toHaveTextContent('Alerts3');
    expect(asked('/tab-counts')).toBe(1);
  });

  it('give the activity its number of open alerts, and are read again once for each change of the tab', async () => {
    render(<DeviceDetails device={device} />);
    expect(await screen.findAllByRole('link', { name: /^3 open alerts/i })).not.toHaveLength(0);
    fireEvent.click(screen.getByTestId('device-tab-details'));
    await settle();
    expect(asked('/tab-counts')).toBe(2);
    openAlerts = 1;
    fireEvent.click(screen.getByTestId('device-tab-overview'));
    await settle();
    expect(asked('/tab-counts')).toBe(3);
    const activity = screen.getByTestId('activity-rail-collapsed');
    expect(activity).toHaveAttribute('aria-label', 'Activity, 1 open alert');
  });

  it('are read again after an action on a tab, and stand on it', async () => {
    window.location.hash = '#alerts';
    render(<DeviceDetails device={device} />);
    const action = await screen.findByRole('button', { name: 'Acknowledged' });
    await settle();
    expect(asked('/tab-counts')).toBe(1);
    expect(screen.getByTestId('device-tab-alerts')).toHaveTextContent('3');
    openAlerts = 2;
    fireEvent.click(action);
    await waitFor(() => expect(screen.getByTestId('device-tab-alerts')).toHaveTextContent('2'));
    expect(asked('/tab-counts')).toBe(2);
  });

  it('are read again by the "Retry" of the activity', async () => {
    eventsWork = false;
    render(<DeviceDetails device={device} />);
    await settle();
    expect(asked('/tab-counts')).toBe(1);
    eventsWork = true;
    openAlerts = 2;
    const activity = screen.getByText(/Couldn't load activity/).closest('p')!;
    fireEvent.click(activity.querySelector('button')!);
    await waitFor(() => expect(screen.getByTestId('activity-rail-collapsed')).toHaveAttribute('aria-label', 'Activity, 2 open alerts'));
    expect(asked('/tab-counts')).toBe(2);
  });

  it('of the device before are gone when those of the next one cannot be read', async () => {
    const { rerender } = render(<DeviceDetails device={device} />);
    await settle();
    fetchWithAuthMock.mockImplementation(async (url: string) => (url.includes('/events?') ? answer({ data: [] }) : answer({}, false)));
    rerender(<DeviceDetails device={{ ...device, id: 'device-2' }} />);
    await settle();
    expect(asked('/devices/device-2/tab-counts')).toBe(1);
    expect(screen.queryByText(/\d open alert/)).toBeNull();
    expect(screen.getByTestId('activity-rail-collapsed')).toHaveAttribute('aria-label', 'Activity, No recent actions on this device.');
  });
});
