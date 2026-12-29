import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  handleSessionExpired: vi.fn(),
  useAuthStore: Object.assign((select: (s: object) => unknown) => select({ tokens: null, user: undefined }), { getState: () => ({ tokens: null, user: undefined }) }),
}));
const denied = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !denied.has(`${r}:${a}`) }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { IncidentAffectedDevices } from './IncidentAffectedDevices';

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const [A, B] = [id(1), id(2)];
const LIST: Record<string, object> = {
  [A]: { id: A, hostname: 'ws-01', displayName: null, status: 'online' },
  [B]: { id: B, hostname: 'ws-02', displayName: null, status: 'offline' },
};
let device: () => unknown | Promise<unknown>;
let deviceB: () => unknown | Promise<unknown>;
/** Holds the answer of the list request back. */
let holdList: Promise<unknown> | null;
const calls = (method: string) => fetchWithAuth.mock.calls
  .filter(([, init]) => (init?.method ?? 'GET') === method)
  .map(([url]) => String(url));

beforeEach(() => {
  denied.clear();
  device = () => ({ id: A, hostname: 'ws-01', status: 'online', osType: 'windows', orgId: 'org-b', agentVersion: '9.9.9' });
  deviceB = () => ({ id: B, hostname: 'ws-02', status: 'online', osType: 'windows', orgId: 'org-b', agentVersion: '9.9.9' });
  holdList = null;
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/devices/options')) {
      const answer = { data: new URL(url, 'http://x').searchParams.get('includeIds')!.split(',').map((d) => LIST[d]).filter(Boolean) };
      await holdList;
      return Response.json(answer);
    }
    if (url === `/devices/${B}` && !init?.method) return Response.json(await deviceB());
    if (url === `/devices/${A}` && !init?.method) {
      const body = await device();
      return body instanceof Response ? body : Response.json(body);
    }
    if (url === `/devices/${A}/commands`) return Response.json({ data: { id: 'c1' }, delivery: 'delivered' });
    return Response.json({ error: 'unexpected' }, { status: 404 });
  });
  showToast.mockReset();
});
const show = async (ids = [A, B]) => {
  render(<IncidentAffectedDevices deviceIds={ids} orgId="org-b" read={null} />);
  await screen.findByText('ws-01');
};
const menuOf = (deviceId: string) => screen.getByTestId(`incident-device-menu-${deviceId}`);
const openMenu = async () => {
  fireEvent.click(menuOf(A));
  return screen.findByRole('menu');
};
const pick = (menu: HTMLElement, action: string) => fireEvent.click(menu.querySelector(`[data-device-action="${action}"]`)!);
/** A request whose answer the test gives. */
const held = <T,>() => {
  let give!: (value: T) => void;
  const answer = new Promise<T>((resolve) => { give = resolve; });
  return { answer, give };
};
const DEVICE_A = { id: A, hostname: 'ws-01', status: 'online', osType: 'windows', orgId: 'org-b', agentVersion: '9.9.9' };
const readsOf = (deviceId: string) => calls('GET').filter((u) => u === `/devices/${deviceId}`).length;

describe('the devices of an incident', () => {
  it('shows each device\'s state from the one request that reads the names', async () => {
    await show();
    expect(screen.getByTestId(`incident-device-status-${A}`)).toHaveTextContent('Online');
    expect(screen.getByTestId(`incident-device-status-${B}`)).toHaveTextContent('Offline');
    expect(calls('GET')).toEqual([`/devices/options?limit=1&includeIds=${A},${B}`]);
  });

  it('connects with one press, and says why it cannot', async () => {
    await show();
    const offline = screen.getByTestId(`incident-device-connect-${B}`);
    expect(offline).toHaveAttribute('aria-disabled', 'true');
    expect(offline).toHaveAccessibleDescription(/offline/i);
    fireEvent.click(offline);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByTestId(`incident-device-connect-${A}`));
    expect(await screen.findByRole('dialog')).toHaveTextContent('ws-01');
    expect(calls('GET').filter((u) => u === `/devices/${A}`)).toHaveLength(1);
  });

  it('shows the state that the next read of the incident brings', async () => {
    const { rerender } = render(<IncidentAffectedDevices deviceIds={[B]} orgId="org-b" read={1} />);
    await waitFor(() => expect(screen.getByTestId(`incident-device-connect-${B}`)).toHaveAttribute('aria-disabled', 'true'));
    const before = LIST[B]!;
    LIST[B] = { ...before, status: 'online' };
    try {
      rerender(<IncidentAffectedDevices deviceIds={[B]} orgId="org-b" read={2} />);
      expect(screen.getByText('ws-02')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId(`incident-device-status-${B}`)).toHaveTextContent('Online'));
      expect(screen.getByTestId(`incident-device-connect-${B}`)).not.toHaveAttribute('aria-disabled');
    } finally { LIST[B] = before; }
  });

  it('offers no Connect without the permission', async () => {
    denied.add('remote:access');
    await show();
    expect(screen.queryByTestId(`incident-device-connect-${A}`)).toBeNull();
  });

  it('reads the device when its menu is opened; isolation stays with its own section', async () => {
    await show();
    const menu = await openMenu();
    expect(calls('GET').filter((u) => u === `/devices/${A}`)).toHaveLength(1);
    const ids = [...menu.querySelectorAll('[data-device-action]')].map((el) => el.getAttribute('data-device-action'));
    expect(ids).toEqual(expect.arrayContaining(['reboot', 'run-script', 'maintenance-on', 'decommission']));
    expect(ids).not.toContain('isolation');
    expect(ids).not.toContain('edit-details');
    expect(calls('GET').some((u) => /isolation/.test(u))).toBe(false);
  });

  it('runs an action through the record\'s question and shows the new state', async () => {
    await show();
    const menu = await openMenu();
    fireEvent.click(menu.querySelector('[data-device-action="reboot"]')!);
    const dialog = await screen.findByRole('dialog');
    device = () => ({ id: A, hostname: 'ws-01', status: 'offline', osType: 'windows' });
    fireEvent.click(within(dialog).getByRole('button', { name: /reboot/i }));
    await waitFor(() => expect(screen.getByTestId(`incident-device-status-${A}`)).toHaveTextContent('Offline'));
    expect(calls('POST')).toEqual([`/devices/${A}/commands`]);
    expect(screen.getByTestId(`incident-device-connect-${A}`)).toHaveAttribute('aria-disabled', 'true');
  });

  it('says so when the device cannot be read, and can be pressed again', async () => {
    await show();
    device = () => Response.json({ error: 'down' }, { status: 500 });
    fireEvent.click(screen.getByTestId(`incident-device-menu-${A}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByRole('menu')).toBeNull();
    device = () => ({ id: A, hostname: 'ws-01', status: 'online', osType: 'windows' });
    expect(await openMenu()).toBeInTheDocument();
  });
});

describe('a menu that is still being read', () => {
  it('leaves the menu of the next device alone', async () => {
    const user = userEvent.setup();
    await show();
    const late = held<unknown>();
    device = () => late.answer;
    await user.click(menuOf(A));
    await user.click(menuOf(B));
    const menu = await screen.findByRole('menu', { name: /ws-02/ });
    await act(async () => { late.give(DEVICE_A); });
    expect(screen.getAllByRole('menu')).toEqual([menu]);
    expect(menu).toContainElement(document.activeElement as HTMLElement);
  });

  it('leaves a question about another device alone', async () => {
    const user = userEvent.setup();
    await show();
    await user.click(menuOf(B));
    await screen.findByRole('menu', { name: /ws-02/ });
    await user.keyboard('{Escape}');
    const late = held<unknown>();
    device = () => late.answer;
    await user.click(menuOf(A));
    await user.click(menuOf(B));
    await user.click((await screen.findByRole('menu')).querySelector('[data-device-action="reboot"]')!);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await act(async () => { late.give(DEVICE_A); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('takes no focus from a field, and opens at the next press', async () => {
    const user = userEvent.setup();
    render(<><input aria-label="Note" /><IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={null} /></>);
    await screen.findByText('ws-01');
    const late = held<unknown>();
    device = () => late.answer;
    await user.click(menuOf(A));
    await user.click(screen.getByLabelText('Note'));
    await user.keyboard('x');
    await act(async () => { late.give(DEVICE_A); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByLabelText('Note')).toHaveFocus();
    device = () => DEVICE_A;
    await user.click(menuOf(A));
    expect(await screen.findByRole('menu')).toBeInTheDocument();
  });

  it('stays closed after Escape and keeps the focus on its button', async () => {
    const user = userEvent.setup();
    await show();
    const late = held<unknown>();
    device = () => late.answer;
    await user.click(menuOf(A));
    await user.keyboard('{Escape}');
    await act(async () => { late.give(DEVICE_A); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(menuOf(A)).toHaveFocus();
  });

  it('opens where a pressed button takes no focus, also after a double press', async () => {
    await show();
    const late = held<unknown>();
    device = () => late.answer;
    for (const detail of [1, 2]) {
      fireEvent.mouseDown(menuOf(A), { detail });
      fireEvent.click(menuOf(A), { detail });
    }
    expect(menuOf(A)).not.toHaveFocus();
    await act(async () => { late.give(DEVICE_A); });
    expect(screen.getByRole('menu', { name: /ws-01/ })).toBeInTheDocument();
    expect(readsOf(A)).toBe(1);
  });

  it('is the only one that is open', async () => {
    await show();
    await openMenu();
    // A press by a screen reader: a click alone.
    fireEvent.click(menuOf(B));
    await screen.findByRole('menu', { name: /ws-02/ });
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    fireEvent.click(menuOf(A));
    await waitFor(() => expect(screen.getByRole('menu')).toHaveAccessibleName(/ws-01/));
  });
});

describe('the name and the state of a device', () => {
  it('names two devices called the same apart, in the row, the menu and the question', async () => {
    const before = { ...LIST };
    LIST[A] = { ...before[A], displayName: 'Reception' };
    LIST[B] = { ...before[B], displayName: 'Reception' };
    device = () => ({ ...DEVICE_A, displayName: 'Reception' });
    try {
      render(<IncidentAffectedDevices deviceIds={[A, B]} orgId="org-b" read={null} />);
      expect(await screen.findByRole('link', { name: 'Reception (ws-01)' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Reception (ws-02)' })).toBeInTheDocument();
      expect(menuOf(A)).toHaveAccessibleName(/Reception \(ws-01\)/);
      const menu = await openMenu();
      expect(menuOf(A)).toHaveAccessibleName(/Reception \(ws-01\)/);
      pick(menu, 'reboot');
      expect(await screen.findByRole('dialog')).toHaveTextContent('Reception (ws-01)');
    } finally { Object.assign(LIST, before); }
  });

  it('keeps the state of the device\'s own read when an older list answer comes', async () => {
    const { rerender } = render(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={1} />);
    await screen.findByText('ws-01');
    const list = held<void>();
    holdList = list.answer;
    rerender(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={2} />);
    device = () => ({ ...DEVICE_A, status: 'offline' });
    await openMenu();
    const status = () => screen.getByTestId(`incident-device-status-${A}`);
    expect(status()).toHaveTextContent('Offline');
    await act(async () => { list.give(); });
    expect(status()).toHaveTextContent('Offline');
    // A list asked for after it is newer.
    holdList = null;
    rerender(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={3} />);
    await waitFor(() => expect(status()).toHaveTextContent('Online'));
  });

  it('keeps a newer list answer when the device\'s own read comes late', async () => {
    const { rerender } = render(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={1} />);
    await screen.findByText('ws-01');
    const late = held<unknown>();
    device = () => late.answer;
    fireEvent.click(menuOf(A));
    const before = LIST[A]!;
    LIST[A] = { ...before, status: 'maintenance' };
    try {
      rerender(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={2} />);
      const status = () => screen.getByTestId(`incident-device-status-${A}`);
      await waitFor(() => expect(status()).toHaveTextContent('Maintenance'));
      await act(async () => { late.give({ ...DEVICE_A, status: 'offline' }); });
      expect(status()).toHaveTextContent('Maintenance');
    } finally { LIST[A] = before; }
  });

  it('drops an older answer of the device after a newer one', async () => {
    await show();
    const answers = [held<unknown>(), held<unknown>()];
    let n = 0;
    fireEvent.keyDown(await openMenu(), { key: 'Escape' });
    device = () => answers[n++]!.answer;
    fireEvent.keyDown(await openMenu(), { key: 'Escape' });
    await openMenu();
    await waitFor(() => expect(n).toBe(2));
    await act(async () => { answers[1]!.give({ ...DEVICE_A, status: 'offline' }); });
    await act(async () => { answers[0]!.give(DEVICE_A); });
    expect(screen.getByTestId(`incident-device-status-${A}`)).toHaveTextContent('Offline');
  });

  it('takes the device\'s own answer also when an older list took the menu away', async () => {
    const { rerender } = render(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={1} />);
    await screen.findByText('ws-01');
    const before = LIST[A]!;
    const list = held<void>();
    holdList = list.answer;
    delete LIST[A];
    try {
      rerender(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={2} />);
      await waitFor(() => expect(calls('GET').filter((u) => u.startsWith('/devices/options'))).toHaveLength(2));
      const late = held<unknown>();
      device = () => late.answer;
      fireEvent.click(menuOf(A));
      await act(async () => { list.give(); });
      expect(await screen.findByTestId(`incident-device-gone-${A}`)).toBeInTheDocument();
      await act(async () => { late.give({ ...DEVICE_A, status: 'offline' }); });
      expect(screen.queryByTestId(`incident-device-gone-${A}`)).toBeNull();
      expect(screen.getByTestId(`incident-device-status-${A}`)).toHaveTextContent('Offline');
      expect(menuOf(A)).toBeInTheDocument();
    } finally { LIST[A] = before; }
  });

  it('says that a removed device is not to be had, and keeps its name', async () => {
    const { rerender } = render(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={1} />);
    await screen.findByText('ws-01');
    expect(screen.queryByTestId(`incident-device-gone-${A}`)).toBeNull();
    const before = LIST[A]!;
    delete LIST[A];
    try {
      rerender(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={2} />);
      expect(await screen.findByTestId(`incident-device-gone-${A}`)).toHaveTextContent('Removed, or cannot be shown');
      expect(screen.getByText('ws-01')).toBeInTheDocument();
      expect(screen.queryByTestId(`incident-device-status-${A}`)).toBeNull();
      expect(screen.queryByTestId(`incident-device-connect-${A}`)).toBeNull();
      expect(screen.queryByTestId(`incident-device-menu-${A}`)).toBeNull();
    } finally { LIST[A] = before; }
  });

  it('does not call a device removed when the names could not be read', async () => {
    const ok = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      url.startsWith('/devices/options') ? Response.json({}, { status: 500 }) : ok(url, init));
    render(<IncidentAffectedDevices deviceIds={[A]} orgId="org-b" read={1} />);
    expect(await screen.findByText(/name not available/)).toBeInTheDocument();
    expect(screen.queryByTestId(`incident-device-gone-${A}`)).toBeNull();
  });

  it('offers Restore after a removal, until the next read of the incident', async () => {
    await show([A]);
    device = () => ({ ...DEVICE_A, status: 'decommissioned' });
    const menu = await openMenu();
    expect(screen.getByTestId(`incident-device-status-${A}`)).toHaveTextContent('Removed');
    expect(menu.querySelector('[data-device-action="restore"]')).not.toBeNull();
    expect(menu.querySelector('[data-device-action="permanent-delete"]')).not.toBeNull();
  });

  it('takes the menu and Connect from a device that is gone', async () => {
    await show([A]);
    fireEvent.keyDown(await openMenu(), { key: 'Escape' });
    device = () => Response.json({ error: 'not found' }, { status: 404 });
    fireEvent.click(menuOf(A));
    expect(await screen.findByTestId(`incident-device-gone-${A}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`incident-device-connect-${A}`)).toBeNull();
    expect(screen.queryByTestId(`incident-device-menu-${A}`)).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('reads the device again each time its menu is opened', async () => {
    await show();
    fireEvent.keyDown(await openMenu(), { key: 'Escape' });
    expect(readsOf(A)).toBe(1);
    device = () => ({ ...DEVICE_A, status: 'offline' });
    const menu = await openMenu();
    await waitFor(() => expect(readsOf(A)).toBe(2));
    await waitFor(() => expect(menu.querySelector('[data-device-action="shutdown"]')).toHaveAttribute('aria-disabled', 'true'));
  });

  it('shows no menu to somebody who may do nothing with a device', async () => {
    for (const p of ['devices:execute', 'devices:write', 'devices:delete', 'devices:recover_agent', 'scripts:execute', 'remote:access', 'endpoint_messages:send', 'tickets:write', 'organizations:write', 'software:write', 'software:execute']) denied.add(p);
    await show();
    expect(screen.queryByTestId(`incident-device-menu-${A}`)).toBeNull();
  });
});
