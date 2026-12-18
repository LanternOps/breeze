import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from '@/lib/__tests__/uiCoherenceGuard';
import { getAssistRecipients } from '@/lib/assistRecipients';
import { startChat as copy } from '@/locales/en/devices.json';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import DeviceActions from '../DeviceActions';
import DeviceCard from '../DeviceCard';
import DeviceList from '../DeviceList';
import { type Device } from '../deviceTypes';
import { DeviceListView } from '../list/DeviceListView';

const state = vi.hoisted(() => ({ phone: false, denied: '' }));
vi.mock('@/lib/permissions', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/permissions')>(),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r + ':' + a !== state.denied }),
}));
vi.mock('@/lib/assistRecipients', () => ({ getAssistRecipients: vi.fn() }));
vi.mock('@/lib/useMediaQuery', () => ({ useMediaQuery: () => state.phone }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('@/stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn(),
}));
vi.mock('../DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../../remote/ConnectDesktopButton', () => ({ default: () => null }));

const device: Device = {
  id: '00000000-0000-4000-8000-000000000001', hostname: 'desk', status: 'online',
  orgId: 'org', orgName: 'Org', siteId: 'site', siteName: 'Office',
  os: 'linux', osVersion: '1', cpuPercent: 10, ramPercent: 20, tags: [],
  lastSeen: new Date().toISOString(), agentVersion: '1.0.0',
};
const trigger = 'device-' + device.id + '-actions-menu';
const item = 'device-action-start-chat';
const get = vi.mocked(getAssistRecipients);
beforeEach(() => {
  state.phone = false;
  state.denied = '';
  get.mockReset().mockResolvedValue({ available: true, recipients: [] });
  vi.mocked(fetchWithAuth).mockImplementation(async url => url === '/devices/query'
    ? Response.json({
      data: [{ ...device, rowId: 'agent:' + device.id, class: 'agent' }],
      pagination: { page: 1, pageSize: 25, total: 1 }, appliedSort: null, evaluatedAt: new Date().toISOString(),
    }) : Response.json({}, { status: 404 }));
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [] });
});
afterEach(cleanup);

it.each(['list', 'card', 'desktop', 'compact', 'phone'])('opens Start chat from %s without onAction', async host => {
  state.phone = host === 'phone';
  render(host === 'list' ? <DeviceList devices={[device]} /> : host === 'card' ? <DeviceCard device={device} />
    : <DeviceActions device={device} compact={host === 'compact'} />);
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId(host === 'list' || host === 'card' ? trigger
    : state.phone ? 'device-actions-sheet-trigger' : 'device-actions-menu'));
  const button = screen.getByTestId(item);
  expect(button).toHaveTextContent(copy.menuLabel);
  expect(get).toHaveBeenCalledWith(device.id);
  fireEvent.click(button);
  expect(screen.queryByTestId(item)).toBeNull();
  expect(await screen.findByText(copy.noAccount)).toBeInTheDocument();
});

it('keeps keyboard focus in the menu if a refusal disables the focused action', async () => {
  get.mockResolvedValue({ available: false, reason: 'requests_off', recipients: [] });
  render(<DeviceActions device={device} />);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  const chat = screen.getByTestId(item);
  chat.focus();
  expect(chat).toHaveFocus();
  await waitFor(() => expect(chat).toBeDisabled());
  expect(chat).not.toHaveFocus();
  expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
});

it('shows the translated server refusal on a disabled item', async () => {
  get.mockResolvedValue({ available: false, reason: 'messaging_off', recipients: [] });
  render(<DeviceCard device={device} />);
  fireEvent.click(screen.getByTestId(trigger));
  await waitFor(() => expect(screen.getByTestId(item)).toBeDisabled());
  expect(screen.getByTestId(item)).toHaveAttribute('title', copy.reasons.messaging_off);
});

it.each(['tickets:write', 'endpoint_messages:send'])('omits the item without %s', denied => {
  state.denied = denied;
  render(<DeviceActions device={device} />);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  expect(screen.queryByTestId(item)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it('omits Start chat from the bulk menu for multiple devices', () => {
  render(<DeviceList devices={[device, { ...device, id: 'second', hostname: 'second' }]} onBulkAction={vi.fn()} />);
  fireEvent.click(screen.getByTestId('device-list-select-all'));
  fireEvent.click(screen.getByTestId('bulk-actions-trigger'));
  expect(within(screen.getByTestId('bulk-actions-menu')).queryByText(copy.menuLabel)).toBeNull();
});

it('opens Start chat directly from the preview row without prefetching', async () => {
  render(<DeviceListView context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} />);
  const table = within(await screen.findByTestId('devices-list-v2-table'));
  fireEvent.click(await table.findByTestId('devices-list-v2-menu-agent:' + device.id));
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('devices-list-v2-action-start-chat-agent:' + device.id));
  expect(await screen.findByText(copy.noAccount)).toBeInTheDocument();
  expect(get).toHaveBeenCalledWith(device.id);
});

it('requires every device action menu host to import Start chat', () => {
  const hosts: string[] = [];
  const missing: string[] = [];
  for (const file of listSourceFiles(['.ts', '.tsx'])) {
    if (!file.startsWith('components/') || file === 'components/devices/list/deviceActions.ts') continue;
    const src = stripComments(readFileSync(join(WEB_SRC, file), 'utf8'));
    // Cards and rows delegate the buttons but still own the chat dialog.
    if (!/<DeviceActionMenuItems\b|\b(?:onAction\?\.|onAction|handleAction)\(\s*["']run-script["']|\bbuildDeviceActions\s*\(/.test(src)) continue;
    hosts.push(file);
    if (!/\bfrom\s*['"][^'"]*startChat\//.test(src)) missing.push(file);
  }
  expect(hosts).toEqual(expect.arrayContaining([
    'components/devices/DeviceList.tsx', 'components/devices/DeviceCard.tsx',
    'components/devices/DeviceActionMenuItems.tsx', 'components/devices/DeviceActions.tsx', 'components/devices/list/DeviceListView.tsx',
  ]));
  expect(missing).toEqual([]);
});
