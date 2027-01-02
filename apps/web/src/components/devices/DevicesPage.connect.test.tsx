import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import DeviceCard from './DeviceCard';
import { HostedDeviceList } from './DevicesPage';
import type { DeviceAction } from './list/deviceActions';
import { deviceRowToLegacyDevice } from './list/deviceRowToLegacyDevice';

/**
 * Connect in a row and on a card of the device list: the record's own launcher,
 * in a dialog, with the real button and the requests it makes.
 */
const state = vi.hoisted(() => ({ denied: '' }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => `${r}:${a}` !== state.denied }),
}));
vi.mock('./DeviceFilterToolbar', () => ({ DeviceFilterToolbar: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const summary = (n: number, patch: object = {}) => ({
  id: id(n), rowId: `agent:${id(n)}`, class: 'agent', hostname: `pc-${n}`, displayName: null, status: 'online',
  orgId: 'org', orgName: 'Org', siteId: 'site', siteName: 'Office', os: 'windows', osVersion: '11',
  cpuPercent: 1, ramPercent: 2, tags: [], lastSeen: new Date().toISOString(), agentVersion: '1.0.0', ...patch,
});
const NO_TOOL = { remoteAccessProviders: [], remoteAccessDefaultProviderId: null, hasRemoteAccessLauncher: false, remoteAccessLaunchSkipReason: 'no_provider_configured' };

let rows: ReturnType<typeof summary>[];
let device: object;
let sessionStatus: string;
let launchUrl: string;
let statusReads: number;
let holdStatus: Promise<string> | null;

beforeEach(() => {
  state.denied = '';
  rows = [summary(1), summary(2, { status: 'offline' })];
  device = NO_TOOL;
  sessionStatus = 'pending';
  launchUrl = 'rustdesk://1';
  statusReads = 0;
  holdStatus = null;
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [] } as never);
  fetchMock.mockReset().mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/devices/query') {
      return Response.json({ data: rows, pagination: { page: 1, pageSize: 25, total: rows.length }, appliedSort: null, evaluatedAt: new Date().toISOString() });
    }
    const one = /^\/devices\/([0-9a-f-]{36})$/.exec(path);
    if (one) return Response.json({ id: one[1], hostname: `pc-${Number(one[1]!.slice(-12))}`, status: 'online', osType: 'windows', orgId: 'org', orgName: 'Org', ...device });
    if (path.endsWith('/remote-access-launch')) return Response.json({ launchUrl, scheme: launchUrl.split(':')[0] });
    if (path === '/remote/sessions' && init?.method === 'POST') return Response.json({ id: 's-1' }, { status: 201 });
    if (path.endsWith('/desktop-connect-code')) return Response.json({ code: 'abc' });
    if (path === '/remote/sessions/s-1') {
      statusReads += 1;
      return Response.json({ id: 's-1', status: holdStatus ? await holdStatus : sessionStatus });
    }
    return Response.json({}, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.location.hash = '';
});

const list = (pageActions?: DeviceAction[]) => (
  <HostedDeviceList context={{ scope: 'all' }} list={{ listId: 'connect-test', label: 'Devices', testId: 'devices', pageActions }} />
);
// The list draws a table and, for a phone, cards; the table is enough here.
const table = async () => within(await screen.findByTestId('devices-table'));
const connectOf = async (n: number) => (await table()).findByTestId(`devices-inline-connect-agent:${id(n)}`);
const calls = (test: (path: string, method: string) => boolean) =>
  fetchMock.mock.calls.filter(([url, init]) => test(String(url), (init as RequestInit | undefined)?.method ?? 'GET'));
const forOneDevice = () => calls((path) => /^\/devices\/[0-9a-f-]{36}|^\/remote\//.test(path));
const sessions = () => calls((path, method) => path === '/remote/sessions' && method === 'POST');

describe('Connect in a row of the device list', () => {
  it('makes no request for a device before somebody presses', async () => {
    rows = Array.from({ length: 200 }, (_, i) => summary(i + 1));
    render(list());
    await connectOf(1);
    expect(forOneDevice()).toEqual([]);
  });

  it('starts one session on one press, through the launcher of the record', async () => {
    render(list());
    fireEvent.click(await connectOf(1));
    fireEvent.click(await connectOf(1));
    const dialog = within(await screen.findByRole('dialog'));
    await waitFor(() => expect(sessions()).toHaveLength(1));
    expect(JSON.parse(String((sessions()[0]![1] as RequestInit).body))).toEqual({ deviceId: id(1), type: 'desktop' });
    expect(await dialog.findByText(/launching viewer/i)).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(sessions()).toHaveLength(1);
  });

  it('closes when the viewer has connected', async () => {
    sessionStatus = 'active';
    render(list());
    fireEvent.click(await connectOf(1));
    await screen.findByRole('dialog');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 4000 });
  });

  it('shows the card of the record when the viewer did not open', async () => {
    render(list());
    const button = await connectOf(1);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(button);
    await waitFor(() => expect(sessions()).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/viewer didn/i)).toBeInTheDocument();
  });

  it('launches the default tool as the record does', async () => {
    device = { remoteAccessProviders: [{ id: 'rustdesk', label: 'RustDesk', kind: 'protocol' }], remoteAccessDefaultProviderId: 'rustdesk', hasRemoteAccessLauncher: true, remoteAccessLaunchSkipReason: null };
    render(list());
    fireEvent.click(await connectOf(1));
    await waitFor(() => expect(calls((p, m) => p === `/devices/${id(1)}/remote-access-launch` && m === 'POST')).toHaveLength(1));
    expect(sessions()).toEqual([]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('stays open for a tool that opens in a new tab, which a browser may block', async () => {
    device = { remoteAccessProviders: [{ id: 'web', label: 'Web tool', kind: 'web' }], remoteAccessDefaultProviderId: 'web', hasRemoteAccessLauncher: true, remoteAccessLaunchSkipReason: null };
    launchUrl = 'https://tool.example.com/x';
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    render(list());
    fireEvent.click(await connectOf(1));
    expect(await screen.findByTestId('connect-device-tab-hint')).toHaveTextContent(/new tab/i);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    opened.mockRestore();
  });

  it('leaves the dialog of another device open when a connection given up on comes through', async () => {
    rows = [summary(1), summary(2)];
    render(list());
    fireEvent.click(await connectOf(1));
    let late!: () => void;
    holdStatus = new Promise((resolve) => { late = () => resolve('active'); });
    await screen.findByText(/launching viewer/i);
    await waitFor(() => expect(statusReads).toBeGreaterThan(0), { timeout: 4000 });
    fireEvent.click(screen.getByTestId('connect-device-close'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await connectOf(2));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('pc-2'));
    await act(async () => { late(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByRole('dialog')).toHaveTextContent('pc-2');
  });

  it('offers the other tools without starting one', async () => {
    device = { remoteAccessProviders: [{ id: 'rustdesk', label: 'RustDesk', kind: 'protocol' }], remoteAccessDefaultProviderId: null, hasRemoteAccessLauncher: false, remoteAccessLaunchSkipReason: 'no_provider_configured' };
    render(list());
    await connectOf(1);
    fireEvent.click((await table()).getByTestId(`devices-menu-agent:${id(1)}`));
    fireEvent.click(screen.getByTestId(`devices-action-connect-with-agent:${id(1)}`));
    fireEvent.click(await screen.findByTestId('connect-desktop-tool-menu'));
    expect(sessions()).toEqual([]);
    fireEvent.click(screen.getByTestId('connect-desktop-tool-rustdesk'));
    await waitFor(() => expect(calls((p) => p.endsWith('/remote-access-launch'))).toHaveLength(1));
    expect(JSON.parse(String((calls((p) => p.endsWith('/remote-access-launch'))[0]![1] as RequestInit).body))).toEqual({ providerId: 'rustdesk' });
  });

  // As long as a device that can have a session needs to start one.
  const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  it.each([
    ['has no display', { isHeadless: true }, /no display|headless/i],
    ['is barred by a policy', { remoteAccessPolicy: { webrtcDesktop: false, vncRelay: false, remoteTools: true, policyName: 'Kiosk' } }, /policy/i],
  ])('says in words why a device that %s gets no session, and starts none', async (_why, patch, text) => {
    device = { ...NO_TOOL, ...patch };
    render(list());
    fireEvent.click(await connectOf(1));
    const dialog = within(await screen.findByRole('dialog'));
    const reason = await dialog.findByText(text);
    expect(reason).not.toHaveClass('sr-only');
    await settled();
    expect(sessions()).toEqual([]);
    expect(calls((path) => path.startsWith('/remote/') || path.endsWith('/remote-access-launch'))).toEqual([]);
  });

  it('keeps the connection being prepared when another row is pressed', async () => {
    rows = [summary(1), summary(2)];
    render(list());
    const [first, second] = [await connectOf(1), await connectOf(2)];
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => expect(sessions()).toHaveLength(1));
    await settled();
    expect(screen.getByRole('dialog')).toHaveTextContent('pc-1');
    expect(sessions().map(([, init]) => JSON.parse(String((init as RequestInit).body)).deviceId)).toEqual([id(1)]);
    expect(calls((path) => path === `/devices/${id(2)}`)).toEqual([]);
  });

  it('is disabled with the reason on an offline device', async () => {
    render(list());
    const button = await connectOf(2);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button.getAttribute('title')).toMatch(/offline/i);
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(forOneDevice()).toEqual([]);
  });

  it('is absent without the permission', async () => {
    state.denied = 'remote:access';
    render(list());
    expect((await screen.findAllByText('pc-1')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId(`devices-inline-connect-agent:${id(1)}`)).toBeNull();
  });

  it('leaves the one inline place to the action of the page and stands first in the menu', async () => {
    const own: DeviceAction = { id: 'open-own', label: 'Open own', appliesTo: () => true, run: async () => {}, surfaces: ['row'], primary: true };
    render(list([own]));
    await (await table()).findByTestId(`devices-inline-open-own-agent:${id(1)}`);
    expect(screen.queryByTestId(`devices-inline-connect-agent:${id(1)}`)).toBeNull();
    fireEvent.click((await table()).getByTestId(`devices-menu-agent:${id(1)}`));
    expect(screen.getAllByRole('menuitem')[0]).toHaveAccessibleName('Connect');
  });
});

describe('Connect on a card', () => {
  const card = (n: number, onAction = vi.fn(), onClick = vi.fn()) => {
    render(<DeviceCard device={deviceRowToLegacyDevice(rows[n - 1] as never)} onAction={onAction} onClick={onClick} />);
    return { onAction, onClick, button: screen.getByTestId(`device-${id(n)}-connect`) };
  };

  it('asks the page to connect and does not open the card', () => {
    const { onAction, onClick, button } = card(1);
    fireEvent.click(button);
    expect(onAction).toHaveBeenCalledWith('connect', expect.objectContaining({ id: id(1) }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('is disabled with the reason on an offline device', () => {
    const { onAction, button } = card(2);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button.getAttribute('title')).toMatch(/offline/i);
    fireEvent.click(button);
    expect(onAction).not.toHaveBeenCalled();
  });
});
