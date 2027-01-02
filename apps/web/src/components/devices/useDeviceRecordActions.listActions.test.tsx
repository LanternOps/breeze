/** The record offers what the list offers for one device: lock, a message, a group (#14905). */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceActions from './DeviceActions';
import type { Device } from './deviceTypes';
import { useDeviceRecordActions } from './useDeviceRecordActions';

vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => null }));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const device = {
  id: 'dev-1', hostname: 'edge-01', os: 'windows', status: 'online', orgId: 'org-1', orgName: 'Org', siteId: 's', siteName: 'HQ',
  agentVersion: '99.0.0', deviceRole: 'workstation', tags: [],
} as unknown as Device;

let actions: ReturnType<typeof useDeviceRecordActions>;
function Host() {
  actions = useDeviceRecordActions({ deviceId: 'dev-1', device, reload: vi.fn(), onRemoved: vi.fn() });
  return <>{actions.dialogs}</>;
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
});
afterEach(cleanup);

describe('actions of the list on the record page', () => {
  it('lists the groups of the device’s organization, for this one device', async () => {
    render(<Host />);
    await act(async () => { await actions.handleAction('add-to-group', device); });
    expect(await screen.findByRole('dialog', { name: 'Add to group' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/device-groups?') && String(url).includes('orgId=org-1'))).toBe(true);
  });

  it('opens the message for this device', async () => {
    render(<Host />);
    await act(async () => { await actions.handleAction('send-message', device); });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  const openMenu = () => fireEvent.click(screen.getByTestId('device-actions-menu'));
  const item = (id: string) => document.querySelector(`[data-device-action="${id}"]`) as HTMLElement;

  it('asks before it locks the device, by name', async () => {
    const onAction = vi.fn();
    render(<DeviceActions device={device} onAction={onAction} />);
    openMenu();
    fireEvent.click(item('lock'));
    expect(onAction).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog')).toHaveTextContent('Lock the screen of edge-01?');
    fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
    expect(onAction).toHaveBeenCalledWith('lock', device);
  });

  it('says that the lock of an offline device expires', async () => {
    render(<DeviceActions device={{ ...device, status: 'offline' }} onAction={vi.fn()} />);
    openMenu();
    fireEvent.click(item('lock'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('after that the lock expires and never runs');
  });

  it('gives the reason when the agent cannot lock the device', () => {
    const onAction = vi.fn();
    render(<DeviceActions device={{ ...device, os: 'macos' }} onAction={onAction} />);
    openMenu();
    expect(item('lock')).toHaveAttribute('aria-disabled', 'true');
    expect(item('lock').closest('[role="menu"]')).toHaveTextContent('Cannot be locked');
  });
});
