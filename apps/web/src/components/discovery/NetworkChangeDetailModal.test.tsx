import { hashAsks } from '@/lib/__tests__/windowAsks';
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmLeave } from '@/lib/unsavedWork';
import NetworkChangeDetailModal from './NetworkChangeDetailModal';
import type { NetworkChangeEvent } from './networkTypes';

const { can } = vi.hoisted(() => ({ can: vi.fn((_resource: string, _action: string) => true) }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can }) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const { useDeviceOptions } = vi.hoisted(() => ({ useDeviceOptions: vi.fn() }));
vi.mock('../../hooks/useDeviceOptions', () => ({ useDeviceOptions }));
vi.mock('../filters/DeviceOptionPicker', () => ({ DeviceOptionPicker: () => null }));

const ALERT = '3f0c8d8e-1111-4222-8333-444455556666';
const change = (over: Partial<NetworkChangeEvent> = {}): NetworkChangeEvent => ({
  id: 'ev-1', orgId: 'org-1', siteId: 'site-1', baselineId: 'b-1', baselineSubnet: '10.0.0.0/24', profileId: null,
  eventType: 'device_changed', ipAddress: '10.0.0.9', macAddress: 'aa:bb:cc:dd:ee:ff', hostname: 'prn-1', assetType: 'printer',
  previousState: { macAddress: '00:00:00:00:00:01', hostname: null },
  currentState: { macAddress: 'aa:bb:cc:dd:ee:ff', hostname: 'prn-1', assetType: 'printer' },
  assetId: null, detectedAt: '2026-12-01T00:00:00.000Z', acknowledged: false, acknowledgedBy: null, acknowledgedAt: null,
  alertId: ALERT, linkedDeviceId: null, notes: null, createdAt: '2026-12-01T00:00:00.000Z', ...over,
});
const show = (over: Partial<NetworkChangeEvent> = {}, props: Partial<Parameters<typeof NetworkChangeDetailModal>[0]> = {}) =>
  render(
    <NetworkChangeDetailModal open event={change(over)} currentOrgId="org-1" canAcknowledge canLinkDevice
      onClose={vi.fn()} onAcknowledge={vi.fn()} onLinkDevice={vi.fn()} {...props} />,
  );
const row = (name: string) => within(screen.getByRole('row', { name: new RegExp(`^${name}`) })).getAllByRole('cell').map((cell) => cell.textContent);

const DEVICE = 'd0000000-1111-4222-8333-444455556666';
/** Devices the server knows; like the hook, a read that is switched off has none. */
const devices = (options: { id: string; hostname: string; displayName: string | null }[]) =>
  useDeviceOptions.mockImplementation(({ includeIds = [], enabled = true }: { includeIds?: string[]; enabled?: boolean }) =>
    ({ options: enabled ? options.filter(({ id }) => includeIds.includes(id)) : [], canSubmit: true }));

beforeEach(() => { can.mockReset().mockReturnValue(true); devices([]); });

describe('NetworkChangeDetailModal', () => {
  it('links the alert instead of showing its id', () => {
    show();
    expect(screen.getByRole('link', { name: 'Open alert' })).toHaveAttribute('href', `/alerts/${ALERT}`);
    expect(screen.queryByText(ALERT)).not.toBeInTheDocument();
  });

  it.each([true, false])('links the linked device by its name (may link devices: %s)', (canLinkDevice) => {
    devices([{ id: DEVICE, hostname: 'srv-01', displayName: 'File server' }]);
    show({ linkedDeviceId: DEVICE }, { canLinkDevice, currentOrgId: null });
    expect(screen.getByRole('link', { name: 'File server (srv-01)' })).toHaveAttribute('href', `/devices/${DEVICE}`);
    // In the organization of the change, also where the page shows all of them.
    expect(useDeviceOptions).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1', includeIds: [DEVICE], limit: 1, enabled: true }));
  });

  it('offers the devices of the organization of the change, not of the header', () => {
    show({}, { currentOrgId: null });
    expect(useDeviceOptions).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1', search: '' }));
  });

  it('still links a linked device whose name is not known, without showing its id', () => {
    show({ linkedDeviceId: DEVICE });
    expect(screen.getByRole('link', { name: 'Open device' })).toHaveAttribute('href', `/devices/${DEVICE}`);
    expect(screen.queryByText(DEVICE)).not.toBeInTheDocument();
  });

  it.each([['access_point', 'Access Point'], ['toaster', 'toaster'], [null, 'Unknown']])('shows the asset type %s as %s', (assetType, words) => {
    show({ assetType, previousState: null, currentState: null });
    expect(screen.getByText('Asset Type').nextElementSibling).toHaveTextContent(words);
    expect(screen.queryByText('access_point')).not.toBeInTheDocument();
  });

  it('links the network asset in its title, and is plain text when none is known', () => {
    const { unmount } = show({ assetId: 'asset-1' });
    expect(within(screen.getByRole('heading', { level: 2 })).getByRole('link', { name: 'prn-1' })).toHaveAttribute('href', '/devices/network/asset-1');
    unmount();
    show();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('prn-1');
    expect(screen.queryByRole('link', { name: 'prn-1' })).not.toBeInTheDocument();
  });

  it('starts on Close and not on the link of the asset, and gives the focus back', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const { unmount } = show({ assetId: 'asset-1' });
    // The dialog places its first focus a frame after it opens.
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus());
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it('offers no link to a person who may not open alerts', () => {
    can.mockImplementation((resource) => resource !== 'alerts');
    show();
    expect(screen.queryByRole('link', { name: 'Open alert' })).not.toBeInTheDocument();
    expect(screen.getByText('An alert was raised')).toBeInTheDocument();
    expect(screen.queryByText(ALERT)).not.toBeInTheDocument();
  });

  it('shows the state before and after in words, field by field', () => {
    show();
    expect(row('MAC address')).toEqual(['00:00:00:00:00:01', 'aa:bb:cc:dd:ee:ff']);
    expect(row('Hostname')).toEqual([expect.stringContaining('Not reported'), 'prn-1']);
    expect(row('Asset Type')[1]).toBe('Printer');
    expect(screen.queryByText(/[{}"]/)).not.toBeInTheDocument();
  });

  it('says whether the scan saw it, and the approval of a device that disappeared', () => {
    show({ eventType: 'device_disappeared', previousState: { approvalStatus: 'approved', isOnline: true }, currentState: { isOnline: false } });
    expect(row('Seen by the scan')).toEqual(['Yes', 'No']);
    expect(row('Approval')[0]).toBe('Approved');
  });

  it('shows what a baseline scan recorded: ports, last seen, and what one side does not hold', () => {
    show({
      previousState: { hostname: 'prn-1', lastSeen: '2026-11-30T10:00:00.000Z' },
      currentState: { hostname: 'prn-1', openPorts: [{ port: 80, service: 'http' }, { port: 9100, service: '' }] },
    }, { timezone: 'UTC' });
    expect(row('Open ports')).toEqual(['Not recorded', '80 (http), 9100']);
    expect(row('Last seen')[0]).toMatch(/2026/);
    expect(row('Last seen')[0]).not.toContain('T10:00');
    expect(row('Last seen')[1]).toBe('Not recorded');
    expect(screen.queryByText(/[{}"]/)).not.toBeInTheDocument();
  });

  it('says that no port was open', () => {
    show({ previousState: null, currentState: { openPorts: [] } });
    expect(row('Open ports')[1]).toContain('None');
  });

  it('keeps a field it has no name for', () => {
    show({ previousState: null, currentState: { vlan: 12 } });
    expect(row('vlan')).toEqual(['Not recorded', '12']);
  });

  it('says when nothing was recorded', () => {
    show({ previousState: null, currentState: null });
    expect(screen.getByText(/Nothing was recorded about this asset/)).toBeInTheDocument();
  });

  it('names no internal permission', () => {
    const { baseElement } = show({}, { canAcknowledge: false, canLinkDevice: false });
    expect(baseElement.textContent).not.toMatch(/\w+:(write|acknowledge|read)/);
    expect(baseElement).toHaveTextContent('Your role may not be allowed to acknowledge alerts.');
  });
});

describe('the note that was typed', () => {
  const note = () => screen.getByRole('textbox');

  it('is asked about once before Close, Escape or a link drops it', async () => {
    const onClose = vi.fn();
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    show({}, { onClose });
    fireEvent.change(note(), { target: { value: 'New card' } });
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
    leave.mockRestore();
  });

  it('holds the window until the answer is there, not until the list was read again', async () => {
    const onClose = vi.fn();
    const props = { currentOrgId: 'org-1', canAcknowledge: true, canLinkDevice: true, onClose, onLinkDevice: vi.fn(), onAcknowledge: () => new Promise<void>(() => {}) };
    const { rerender } = render(<NetworkChangeDetailModal open event={change()} {...props} />);
    fireEvent.change(note(), { target: { value: 'New card' } });
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    rerender(<NetworkChangeDetailModal open event={change({ acknowledged: true })} {...props} />);
    expect(confirmLeave()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('Back to another tab or site asks before the note is lost; another filter leaves the window open', async () => {
  show({}, {});
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New card' } });
  expect(await hashAsks('changes', 'assets')).toBe(true);
  expect(await hashAsks('changes/site/site-1', 'changes')).toBe(true);
  expect(screen.getByRole('textbox')).toHaveValue('New card');
  expect(await hashAsks('changes&changes.state=all', 'changes')).toBe(false);
});
