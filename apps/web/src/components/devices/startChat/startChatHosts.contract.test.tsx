import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from '@/lib/__tests__/uiCoherenceGuard';
import { getAssistRecipients } from '@/lib/assistRecipients';
import { startChat as copy } from '@/locales/en/devices.json';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import DeviceActions from '../DeviceActions';
import DeviceCard from '../DeviceCard';
import { type Device } from '../deviceTypes';
import { DeviceListView } from '../list/DeviceListView';

const state = vi.hoisted(() => ({ phone: false, denied: '' }));
vi.mock('@/lib/permissions', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/permissions')>(),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r + ':' + a !== state.denied }),
}));
vi.mock('@/lib/assistRecipients', () => ({ getAssistRecipients: vi.fn() }));
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => state.phone }));
vi.mock('@/lib/moveOrgCapability', () => ({ useCanMoveDeviceOrg: () => false }));
vi.mock('@/stores/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn(),
}));
vi.mock('../DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));
vi.mock('../../remote/ConnectDesktopButton', () => ({
  // At phone width it draws the page's menu around its own item.
  default: ({ renderMenu }: { renderMenu?: (item: object) => unknown }) => renderMenu?.({ label: 'Connect Desktop', start: vi.fn() }) ?? null,
}));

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

type Host = 'card' | 'desktop' | 'phone' | 'list';
const MENU_HOSTS = ['card', 'desktop', 'phone'] as const;
const listMenu = 'devices-list-v2-menu-agent:' + device.id;

function renderHost(host: Host, d: Device = device) {
  state.phone = host === 'phone';
  if (host === 'list') {
    vi.mocked(fetchWithAuth).mockImplementation(async url => url === '/devices/query'
      ? Response.json({
        data: [{ ...d, rowId: 'agent:' + d.id, class: 'agent' }],
        pagination: { page: 1, pageSize: 25, total: 1 }, appliedSort: null, evaluatedAt: new Date().toISOString(),
      }) : Response.json({}, { status: 404 }));
    // Run script keeps the row menu drawn when Start chat is left out of it.
    render(<DeviceListView context={{ scope: 'all' }} handlers={{ 'run-script': vi.fn() }} messagingEnabled={false} />);
    return;
  }
  render(host === 'card' ? <DeviceCard device={d} /> : <DeviceActions device={d} />);
}

/** Lets any request a menu started on open come back before the item is read. */
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 0)));

/** Opens the host's menu; returns its trigger and the Start chat item (null when the menu leaves it out). */
async function openMenu(host: Host) {
  if (host === 'list') {
    const table = within(await screen.findByTestId('devices-list-v2-table'));
    const menuTrigger = await table.findByTestId(listMenu);
    fireEvent.click(menuTrigger);
    await settle();
    return { menuTrigger, chat: screen.queryByTestId('devices-list-v2-action-start-chat-agent:' + device.id) };
  }
  const menuTrigger = screen.getByTestId(host === 'card' ? trigger : 'device-actions-menu');
  fireEvent.click(menuTrigger);
  await settle();
  return { menuTrigger, chat: screen.queryByTestId(item) };
}

it.each(MENU_HOSTS)('opens Start chat from %s without onAction and without prefetching', async host => {
  renderHost(host);
  const { chat } = await openMenu(host);
  expect(chat).toHaveTextContent(copy.menuLabel);
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(chat!);
  expect(screen.queryByTestId(item)).toBeNull();
  expect(await screen.findByText(copy.noAccount)).toBeInTheDocument();
  expect(get).toHaveBeenCalledWith(device.id);
});

// #14316: one behaviour in every host, the list's. The item is enabled, the
// dialog states the refusal in text, and focus goes back to the menu trigger.
it.each([...MENU_HOSTS, 'list'] as const)('%s: a refusal is stated in the dialog, not on a disabled item', async host => {
  get.mockResolvedValue({ available: false, reason: 'messaging_off', recipients: [] });
  renderHost(host);
  const { menuTrigger, chat } = await openMenu(host);
  expect(chat).not.toBeNull();
  expect(chat).toBeEnabled();
  expect(chat).not.toHaveAttribute('aria-disabled');
  expect(chat).not.toHaveAttribute('title');
  fireEvent.click(chat!);
  const dialog = await screen.findByTestId('start-chat-dialog');
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(copy.reasons.messaging_off);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByTestId('start-chat-dialog')).toBeNull());
  await waitFor(() => expect(menuTrigger).toHaveFocus());
});

// The server's answer for an offline device: it accepts the request (it waits for the device), or refuses it.
it.each(['desktop', 'phone'] as const)('%s record page: Start chat on an offline device opens and says why', async host => {
  renderHost(host, { ...device, status: 'offline' });
  get.mockResolvedValue({ available: false, reason: 'agent_unsupported', recipients: [] });
  const refused = await openMenu(host);
  expect(refused.chat).toBeEnabled();
  expect(refused.chat).not.toHaveAttribute('aria-disabled');
  expect(refused.chat).not.toHaveAttribute('title');
  fireEvent.click(refused.chat!);
  const dialog = await screen.findByTestId('start-chat-dialog');
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(copy.reasons.agent_unsupported);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByTestId('start-chat-dialog')).toBeNull());

  get.mockResolvedValue({ available: true, recipients: [{ ref: 'r1', displayName: 'Ana', openRequests: [] }] });
  const accepted = await openMenu(host);
  fireEvent.click(accepted.chat!);
  expect(await screen.findByTestId('start-chat-explain'))
    .toHaveTextContent(copy.explainOffline.replace('{{device}}', device.hostname).replace('{{name}}', 'Ana'));
});

it.each([...MENU_HOSTS, 'list'] as const)('%s offers no Start chat for a quarantined device', async host => {
  renderHost(host, { ...device, status: 'quarantined' });
  const { chat } = await openMenu(host);
  expect(chat).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it.each(['tickets:write', 'endpoint_messages:send'])('omits the item without %s', denied => {
  state.denied = denied;
  render(<DeviceActions device={device} />);
  fireEvent.click(screen.getByTestId('device-actions-menu'));
  expect(screen.queryByTestId(item)).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it('opens Start chat directly from the preview row without prefetching', async () => {
  renderHost('list');
  const { chat } = await openMenu('list');
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(chat!);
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
    'components/devices/DeviceCard.tsx',
    'components/devices/DeviceActionMenuItems.tsx', 'components/devices/DeviceActions.tsx', 'components/devices/list/DeviceListView.tsx',
  ]));
  expect(missing).toEqual([]);
});
