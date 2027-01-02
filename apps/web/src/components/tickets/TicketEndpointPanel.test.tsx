import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', async (orig) => ({ ...(await orig<object>()), navigateTo }));

import TicketEndpointPanel from './TicketEndpointPanel';
import { fetchWithAuth } from '../../stores/auth';

type Perm = { resource: string; action: string };
const authState = vi.hoisted(() => ({ permissions: [] as Perm[] }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: { permissions: Perm[] } }) => unknown) =>
    selector({ user: { permissions: authState.permissions } }),
}));

// The real button owns the WebRTC/viewer launch; here we only check what the
// panel hands it and when it is offered at all.
const remoteProps = vi.hoisted(() => ({ last: null as null | Record<string, unknown> }));
vi.mock('../remote/ConnectDesktopButton', () => ({
  default: (p: Record<string, unknown>) => {
    remoteProps.last = p;
    return <button type="button" data-testid="connect-desktop-mock">Remote in</button>;
  },
}));

// The device picker self-fetches /devices; the panel only has to mount it.
vi.mock('./TicketDeviceEditor', () => ({
  TicketDeviceEditor: ({ hasDevice }: { hasDevice: boolean }) => (
    <button type="button" data-testid="ticket-workbench-device-edit">{hasDevice ? 'Change device' : 'Link device'}</button>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const READ = { resource: 'devices', action: 'read' };
const ALERTS = { resource: 'alerts', action: 'read' };
const REMOTE = { resource: 'remote', action: 'access' };

const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60_000).toISOString();

function mockDevice(device: Record<string, unknown> | 403, opts: { sessions?: unknown[]; alerts?: unknown[] } = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/devices/dev-1') return device === 403 ? json({ error: 'forbidden' }, false, 403) : json(device);
    if (url === '/devices/dev-1/sessions/active') return json({ data: { activeUsers: opts.sessions ?? [] } });
    if (url === '/devices/dev-1/alerts?status=active&limit=3') return json({ data: opts.alerts ?? [] });
    return json({ error: 'unexpected' }, false, 404);
  });
}

const ONLINE = {
  id: 'dev-1',
  hostname: 'e2e-windows.local',
  displayName: null,
  status: 'online',
  osType: 'windows',
  osVersion: 'Windows 11 Pro',
  lastSeenAt: new Date().toISOString(),
  lastUser: 'ACME\\jdoe',
  uptimeSeconds: 3 * 86400 + 4 * 3600,
  pendingReboot: true,
  desktopAccess: { mode: 'available' },
  isHeadless: false,
  remoteAccessPolicy: { webrtcDesktop: true },
  helperLifecycleMode: 'always-on',
};

const baseProps = {
  deviceId: 'dev-1' as string | null,
  deviceHostname: 'e2e-windows.local' as string | null,
  orgId: 'org-1',
  hasAssignee: false,
  readOnly: false,
  onLinkDevice: vi.fn(),
  onUnlinkDevice: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  remoteProps.last = null;
  authState.permissions = [READ, REMOTE, ALERTS];
});

describe('TicketEndpointPanel', () => {
  it('online: live state, the logged-in user, active alerts with severity, pending reboot and Remote in', async () => {
    mockDevice(ONLINE, {
      sessions: [{ id: 's-1', username: 'jdoe', sessionType: 'console', osSessionId: '1', loginAt: null, idleMinutes: 0, activityState: 'active', lastActivityAt: null, updatedAt: null }],
      alerts: [
        { id: 'al-1', title: 'Disk C: below 5%', severity: 'critical' },
        { id: 'al-2', title: 'CPU pegged', severity: 'high' },
      ],
    });
    render(<TicketEndpointPanel {...baseProps} />);

    expect(await screen.findByTestId('ticket-endpoint-status')).toHaveTextContent('Online');
    const host = screen.getByTestId('ticket-workbench-device-link');
    // The name gets its own line and wraps (2 lines) instead of an ellipsis
    // beside Remote in, which sits on the status line.
    expect(host.className).toContain('line-clamp-2');
    expect(host.className).not.toContain('truncate');
    fireEvent.click(host);
    expect(navigateTo).toHaveBeenCalledWith('/devices/dev-1');
    expect(screen.getByTestId('connect-desktop-mock').closest('[data-testid="ticket-endpoint-status-row"]')).not.toBeNull();
    expect(host).toHaveAttribute('href', '/devices/dev-1');
    expect(host).toHaveTextContent('e2e-windows.local');
    expect(screen.getByTestId('ticket-endpoint-os')).toHaveTextContent('Windows 11 Pro');
    await waitFor(() => expect(screen.getByTestId('ticket-endpoint-user')).toHaveTextContent('jdoe'));
    expect(screen.getByTestId('ticket-endpoint-user')).toHaveTextContent('Active');
    expect(screen.getByTestId('ticket-endpoint-reboot')).toHaveTextContent('Reboot pending');
    const alerts = await screen.findByTestId('ticket-endpoint-alerts');
    expect(screen.getByTestId('ticket-endpoint-alert-al-1')).toHaveTextContent('Disk C: below 5%');
    expect(screen.getByTestId('ticket-endpoint-alert-al-1')).toHaveTextContent('Critical');
    expect(screen.getByTestId('ticket-endpoint-alert-al-2')).toHaveTextContent('High');
    expect(alerts.querySelector('a')).toHaveAttribute('href', '/alerts#al-1');
    expect(screen.getByTestId('connect-desktop-mock')).toBeInTheDocument();
    expect(remoteProps.last).toMatchObject({
      deviceId: 'dev-1',
      desktopAccess: { mode: 'available' },
      remoteAccessPolicy: { webrtcDesktop: true },
      isHeadless: false,
      helperLifecycleMode: 'always-on',
    });
  });

  it('names the user of the active RDP session, not the one whose console session is disconnected', async () => {
    const base = { loginAt: null, idleMinutes: 0, lastActivityAt: null, updatedAt: null };
    mockDevice(ONLINE, {
      sessions: [
        { ...base, id: 's-1', username: 'jdoe', sessionType: 'console', osSessionId: '1', activityState: 'disconnected' },
        { ...base, id: 's-2', username: 'asmith', sessionType: 'rdp', osSessionId: '2', activityState: 'active' },
      ],
    });
    render(<TicketEndpointPanel {...baseProps} />);

    await waitFor(() => expect(screen.getByTestId('ticket-endpoint-user')).toHaveTextContent('asmith'));
    expect(screen.getByTestId('ticket-endpoint-user')).not.toHaveTextContent('jdoe');
  });

  it('online with no one signed in and no alerts says so quietly', async () => {
    mockDevice({ ...ONLINE, pendingReboot: false });
    render(<TicketEndpointPanel {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId('ticket-endpoint-user')).toHaveTextContent('No one signed in'));
    expect(await screen.findByTestId('ticket-endpoint-no-alerts')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-endpoint-reboot')).toBeNull();
  });

  it('offline: "Offline · last seen …" and no Remote in', async () => {
    mockDevice({ ...ONLINE, status: 'offline', lastSeenAt: twoHoursAgo() });
    render(<TicketEndpointPanel {...baseProps} />);
    const status = await screen.findByTestId('ticket-endpoint-status');
    expect(status).toHaveTextContent('Offline');
    expect(status).toHaveTextContent(/last seen 2 hours ago/i);
    expect(screen.queryByTestId('connect-desktop-mock')).toBeNull();
  });

  it('hides Remote in without remote access, and keeps the live state', async () => {
    authState.permissions = [READ];
    mockDevice(ONLINE);
    render(<TicketEndpointPanel {...baseProps} />);
    expect(await screen.findByTestId('ticket-endpoint-status')).toHaveTextContent('Online');
    expect(screen.queryByTestId('connect-desktop-mock')).toBeNull();
  });

  it('403 on the device: hostname only, no live state and no follow-up reads', async () => {
    mockDevice(403);
    render(<TicketEndpointPanel {...baseProps} />);
    await waitFor(() => expect(screen.queryByTestId('ticket-endpoint-loading')).toBeNull());
    expect(screen.getByText('e2e-windows.local')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-endpoint-status')).toBeNull();
    expect(screen.queryByTestId('connect-desktop-mock')).toBeNull();
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/sessions/active'))).toBe(false);
    expect(urls.some((u) => u.includes('/alerts'))).toBe(false);
  });

  it('without devices:read: hostname only and no device reads at all', async () => {
    authState.permissions = [];
    mockDevice(ONLINE);
    render(<TicketEndpointPanel {...baseProps} />);
    expect(screen.getByText('e2e-windows.local')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-endpoint-loading')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no device: a quiet "No device linked" with the link action', () => {
    mockDevice(ONLINE);
    render(<TicketEndpointPanel {...baseProps} deviceId={null} deviceHostname={null} />);
    expect(screen.getByTestId('ticket-endpoint-none')).toHaveTextContent('No device linked');
    expect(screen.getByTestId('ticket-workbench-device-edit')).toHaveTextContent('Link device');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows a compact skeleton while the device loads', async () => {
    let release: (r: Response) => void = () => {};
    fetchMock.mockImplementation((input) => {
      if (String(input) === '/devices/dev-1') return new Promise<Response>((resolve) => { release = resolve; });
      return Promise.resolve(json({ data: [] }));
    });
    render(<TicketEndpointPanel {...baseProps} />);
    expect(screen.getByTestId('ticket-endpoint-loading')).toBeInTheDocument();
    release(json(ONLINE));
    await screen.findByTestId('ticket-endpoint-status');
    expect(screen.queryByTestId('ticket-endpoint-loading')).toBeNull();
  });

  it('read-only (merged) hides the link editor', async () => {
    mockDevice(ONLINE);
    render(<TicketEndpointPanel {...baseProps} readOnly />);
    await screen.findByTestId('ticket-endpoint-status');
    expect(screen.queryByTestId('ticket-workbench-device-edit')).toBeNull();
  });

  const SESSIONS = '/devices/dev-1/sessions/active';
  const ALERTS = '/devices/dev-1/alerts?status=active&limit=3';
  const failures: Array<[string, () => Promise<Response>]> = [
    ['a 500', async () => json({ error: 'x' }, false, 500)],
    ['no network', async () => { throw new Error('offline'); }],
  ];
  /** `mockDevice`, with one path answered by `answer` instead. */
  const failFor = (path: string, answer: () => Promise<Response>, device: Record<string, unknown> = ONLINE) => {
    mockDevice(device);
    const impl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (String(input) === path ? answer() : impl(input, init)));
  };
  const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

  it.each(failures)('F15: %s for the signed-in user is not "No one signed in"; Retry reads only that', async (_name, answer) => {
    const device = { ...ONLINE, lastUser: null };
    failFor(SESSIONS, answer, device);
    render(<TicketEndpointPanel {...baseProps} />);
    const user = await screen.findByTestId('ticket-endpoint-user');
    await waitFor(() => expect(user).toHaveTextContent('Unknown'));
    expect(user).toHaveTextContent('Who is signed in could not be loaded.');
    expect(user).not.toHaveTextContent('No one signed in');
    await screen.findByTestId('ticket-endpoint-no-alerts');
    fetchMock.mockClear();
    mockDevice(device);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(user).toHaveTextContent('No one signed in'));
    expect(user).not.toHaveTextContent('could not be loaded');
    expect(urls()).toEqual([SESSIONS]);
  });

  it.each(failures)('F15: %s for the alerts has a Retry that reads only them', async (_name, answer) => {
    failFor(ALERTS, answer);
    render(<TicketEndpointPanel {...baseProps} />);
    expect(await screen.findByTestId('ticket-endpoint-alerts-failed')).toHaveTextContent('Alerts could not load.');
    expect(screen.queryByTestId('ticket-endpoint-no-alerts')).toBeNull();
    fetchMock.mockClear();
    mockDevice(ONLINE, { alerts: [{ id: 'al-1', title: 'Disk full', severity: 'high' }] });
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    fireEvent.click(retry); // no second read while the first runs
    expect(await screen.findByTestId('ticket-endpoint-alert-al-1')).toBeInTheDocument();
    expect(urls()).toEqual([ALERTS]);
  });

  it('F15: refused alerts say that access is missing, without Retry', async () => {
    failFor(ALERTS, async () => json({ error: 'no' }, false, 403));
    render(<TicketEndpointPanel {...baseProps} />);
    expect(await screen.findByText("You don't have permission to view this.")).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-endpoint-no-alerts')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each(failures)('F15: %s for the device has a Retry that brings the live state', async (_name, answer) => {
    failFor('/devices/dev-1', answer);
    render(<TicketEndpointPanel {...baseProps} />);
    expect(await screen.findByTestId('ticket-endpoint-failed')).toHaveTextContent("The device's live state could not load.");
    mockDevice(ONLINE);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ticket-endpoint-status')).toHaveTextContent('Online');
    expect(screen.queryByTestId('ticket-endpoint-failed')).toBeNull();
  });
});

describe('TicketEndpointPanel for a person who may not read devices (#14905)', () => {
  beforeEach(() => { authState.permissions = []; });

  it('offers no device to link, and says that there is none', () => {
    render(<TicketEndpointPanel {...baseProps} deviceId={null} deviceHostname={null} />);
    expect(screen.getByTestId('ticket-endpoint-none')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workbench-device-edit')).toBeNull();
    expect(screen.queryByTestId('ticket-workbench-device-unlink')).toBeNull();
  });

  it('offers no other device, but the linked one can still be taken off', () => {
    render(<TicketEndpointPanel {...baseProps} />);
    expect(screen.queryByTestId('ticket-workbench-device-edit')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-workbench-device-unlink'));
    expect(baseProps.onUnlinkDevice).toHaveBeenCalledTimes(1);
  });

  it('names the device as text, without a link to a refused page', () => {
    render(<TicketEndpointPanel {...baseProps} />);
    expect(screen.getByText('e2e-windows.local')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('offers nothing on a merged ticket', () => {
    render(<TicketEndpointPanel {...baseProps} readOnly />);
    expect(screen.queryByTestId('ticket-workbench-device-unlink')).toBeNull();
  });

  it('a person who may read devices keeps the editor', () => {
    authState.permissions = [READ];
    mockDevice(ONLINE);
    render(<TicketEndpointPanel {...baseProps} />);
    expect(screen.getByTestId('ticket-workbench-device-edit')).toBeInTheDocument();
  });
});

it('TicketEndpointPanel names an alert as text for a person who may not read alerts (#14905)', async () => {
  authState.permissions = [READ];
  mockDevice(ONLINE, { alerts: [{ id: 'al-1', title: 'Disk C: below 5%', severity: 'critical' }] });
  render(<TicketEndpointPanel {...baseProps} />);
  const row = await screen.findByTestId('ticket-endpoint-alert-al-1');
  expect(row).toHaveTextContent('Disk C: below 5%');
  expect(row.querySelector('a')).toBeNull();
  // The device, which they may read, stays a link.
  expect(screen.getByTestId('ticket-workbench-device-link')).toHaveAttribute('href', '/devices/dev-1');
});

it('TicketEndpointPanel names the device as text once its page was refused', async () => {
  mockDevice(403);
  render(<TicketEndpointPanel {...baseProps} />);
  await waitFor(() => expect(screen.queryByTestId('ticket-workbench-device-link')).toBeNull());
  expect(screen.getByText('e2e-windows.local')).toBeInTheDocument();
});
