import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const calls = (method: string) => fetchWithAuth.mock.calls
  .filter(([, init]) => (init?.method ?? 'GET') === method)
  .map(([url]) => String(url));

beforeEach(() => {
  denied.clear();
  device = () => ({ id: A, hostname: 'ws-01', status: 'online', osType: 'windows', orgId: 'org-b', agentVersion: '9.9.9' });
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/devices/options')) return Response.json({ data: new URL(url, 'http://x').searchParams.get('includeIds')!.split(',').map((d) => LIST[d]).filter(Boolean) });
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
const openMenu = async () => {
  fireEvent.click(screen.getByTestId(`incident-device-menu-${A}`));
  return screen.findByRole('menu');
};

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
