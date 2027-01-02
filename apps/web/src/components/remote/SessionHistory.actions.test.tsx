import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionHistory from './SessionHistory';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { navigateTo } from '@/lib/navigation';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const SESSION = {
  id: 'session-1',
  deviceId: 'device-1',
  userId: 'user/1',
  type: 'desktop',
  status: 'disconnected',
  startedAt: '2026-02-08T10:00:00.000Z',
  createdAt: '2026-02-08T10:00:00.000Z',
  device: { hostname: 'host-1', displayName: 'Front desk', osType: 'windows' },
  user: { name: 'Alex', email: 'alex@example.com' },
};
const DEVICE = {
  id: 'device-1', hostname: 'host-1', displayName: 'Front desk', status: 'online', orgId: 'org-1', orgName: 'Contoso',
};

function answer({ session = {}, device = {}, deviceStatus = 200 }: { session?: object; device?: object; deviceStatus?: number } = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/remote/sessions/history')) {
      return json({
        data: [{ ...SESSION, ...session }],
        pagination: { page: 1, limit: 25, total: 1 },
        stats: { totalSessions: 1, totalDurationSeconds: 0, avgDurationSeconds: 0, totalBytesTransferred: null },
      });
    }
    if (url === '/devices/device-1') return json(deviceStatus === 200 ? { ...DEVICE, ...device } : { error: 'Gone away' }, deviceStatus);
    throw new Error(`unexpected request ${url}`);
  });
}

function grant(...permissions: string[]) {
  useAuthStore.setState({
    tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x`, expiresInSeconds: 900 },
    user: {
      id: 'u', email: 'u@example.com', name: 'U',
      permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })),
    } as never,
  });
}

const openMenu = async () => fireEvent.click(await screen.findByTestId('session-menu-session-1'));
const connectAgain = async () => {
  await openMenu();
  fireEvent.click(await screen.findByTestId('session-action-connect-session-1'));
  return screen.findByRole('dialog');
};
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

describe('SessionHistory row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answer();
    grant('*:*');
  });

  it('opens the device from the row menu, and not the details', async () => {
    const onViewDetails = vi.fn();
    render(<SessionHistory onViewDetails={onViewDetails} />);
    await openMenu();
    const device = await screen.findByTestId('session-action-device-session-1');
    expect(device).toHaveAttribute('href', '/devices/device-1');
    // The router of the page listens on the document: a click that does not reach it loads the page anew.
    const reached = vi.fn();
    document.addEventListener('click', reached);
    fireEvent.click(device);
    document.removeEventListener('click', reached);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(onViewDetails).not.toHaveBeenCalled();
  });

  it('links the user to their record', async () => {
    render(<SessionHistory />);
    expect(await screen.findByRole('link', { name: 'Alex' })).toHaveAttribute('href', '/settings/users#user%2F1');
  });

  it('shows the user as text to a viewer who may not read users', async () => {
    grant('devices:read');
    render(<SessionHistory />);
    await screen.findByText('Alex');
    expect(screen.queryByRole('link', { name: 'Alex' })).toBeNull();
  });

  it('does not offer to connect again without remote access', async () => {
    grant('devices:read');
    render(<SessionHistory />);
    await openMenu();
    expect(await screen.findByTestId('session-action-device-session-1')).toBeInTheDocument();
    expect(screen.queryByTestId('session-action-connect-session-1')).toBeNull();
  });

  it('names the device and its organization, and starts nothing before the second click', async () => {
    render(<SessionHistory />);
    const dialog = await connectAgain();
    expect(await within(dialog).findByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
    expect(within(dialog).getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/device-1');
    expect(within(dialog).getByRole('button', { name: /connect desktop/i })).toBeEnabled();
    expect(posts()).toEqual([]);
  });

  it('says why a device that is not online cannot be connected to', async () => {
    answer({ device: { status: 'offline' } });
    render(<SessionHistory />);
    const dialog = await connectAgain();
    expect(await within(dialog).findByTestId('connect-again-reason')).toHaveTextContent(/offline/i);
    fireEvent.click(within(dialog).getByRole('button', { name: /connect desktop/i }));
    expect(posts()).toEqual([]);
  });

  it.each([
    ['terminal', '/remote/terminal/device-1'],
    ['file_transfer', '/remote/files/device-1'],
  ])('leads a %s session to its own tool', async (type, href) => {
    answer({ session: { type } });
    render(<SessionHistory />);
    const dialog = await connectAgain();
    fireEvent.click(await within(dialog).findByTestId('connect-again-open'));
    expect(navigateTo).toHaveBeenCalledWith(href);
  });

  it('names the policy that forbids the remote tools', async () => {
    answer({ session: { type: 'terminal' }, device: { remoteAccessPolicy: { remoteTools: false, policyName: 'Locked down' } } });
    render(<SessionHistory />);
    const dialog = await connectAgain();
    expect(await within(dialog).findByTestId('connect-again-reason')).toHaveTextContent('Locked down');
    fireEvent.click(within(dialog).getByTestId('connect-again-open'));
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('says that the device could not be read', async () => {
    answer({ deviceStatus: 500 });
    render(<SessionHistory />);
    const dialog = await connectAgain();
    expect(await within(dialog).findByTestId('connect-again-error')).toHaveTextContent('Gone away');
  });
});

type Answer = Response | Promise<Response>;

describe('Connect again while it connects', () => {
  const clickConnect = async (dialog: HTMLElement) =>
    fireEvent.click(await within(dialog).findByRole('button', { name: /connect desktop/i }));
  const requests = () => posts().map(([url]) => url);

  /** The dialog, open on a device that answers each step of a connect with what is given. */
  async function open(steps: { reread?: Answer; create?: Answer; poll?: () => Response } = {}) {
    let deviceReads = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/remote/sessions/history')) {
        return json({
          data: [SESSION],
          pagination: { page: 1, limit: 25, total: 1 },
          stats: { totalSessions: 1, totalDurationSeconds: 0, avgDurationSeconds: 0, totalBytesTransferred: null },
        });
      }
      if (url === '/devices/device-1') {
        deviceReads += 1;
        return deviceReads > 1 && steps.reread ? steps.reread : json(DEVICE);
      }
      if (url === '/remote/sessions' && init?.method === 'POST') return steps.create ?? json({ id: 'new-1' }, 201);
      if (url === '/remote/sessions/new-1/desktop-connect-code') return json({ code: 'c-1' });
      if (url === '/remote/sessions/new-1') return steps.poll?.() ?? json({ status: 'pending' });
      throw new Error(`unexpected request ${url}`);
    });
    render(<SessionHistory />);
    return connectAgain();
  }

  const ways: Array<[string, (dialog: HTMLElement, button: RegExp) => void]> = [
    ['its button', (dialog, button) => fireEvent.click(within(dialog).getByRole('button', { name: button }))],
    ['Escape', (dialog) => fireEvent.keyDown(dialog, { key: 'Escape' })],
    ['a click outside', (dialog) => fireEvent.click(dialog.parentElement!)],
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    grant('*:*');
    // The deep link is an anchor click, which jsdom does not follow.
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(ways)('%s closes it before anything was asked for, and nothing is sent', async (_way, close) => {
    const dialog = await open();
    await within(dialog).findByRole('button', { name: /connect desktop/i });
    close(dialog, /^Cancel$/);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests()).toEqual([]);
  });

  it.each(ways)('%s does not close it while the session is being created, and does afterwards', async (_way, close) => {
    const create = Promise.withResolvers<Response>();
    const dialog = await open({ create: create.promise });
    await clickConnect(dialog);
    await waitFor(() => expect(requests()).toEqual(['/remote/sessions']));

    close(dialog, /^Cancel$/);
    expect(screen.getByRole('dialog')).toBe(dialog);
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    expect(cancel).toHaveAccessibleDescription(/cannot be taken back/i);
    expect(within(dialog).getByTestId('connect-again-preparing')).toBeVisible();

    await act(async () => create.resolve(json({ id: 'new-1' }, 201)));
    const done = await within(dialog).findByRole('button', { name: 'Close' });
    expect(done).not.toHaveAttribute('aria-disabled');
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(within(dialog).queryByTestId('connect-again-preparing')).toBeNull();
    close(dialog, /^Close$/);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests()).toEqual(['/remote/sessions', '/remote/sessions/new-1/desktop-connect-code']);
  });

  it('is already held while the device is asked whether it may be connected to', async () => {
    const reread = Promise.withResolvers<Response>();
    const dialog = await open({ reread: reread.promise });
    await clickConnect(dialog);
    expect(requests()).toEqual([]);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(dialog);
    await act(async () => reread.resolve(json(DEVICE)));
    await within(dialog).findByRole('button', { name: 'Close' });
  });

  it('keeps the keyboard inside while the connect button is not available', async () => {
    const create = Promise.withResolvers<Response>();
    const dialog = await open({ create: create.promise });
    await clickConnect(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    await act(async () => create.resolve(json({ id: 'new-1' }, 201)));
  });

  it('stays usable after a refused start', async () => {
    const dialog = await open({ create: json({ error: 'Too many sessions' }, 429) });
    await clickConnect(dialog);
    await within(dialog).findByRole('button', { name: 'Close' });
    const again = within(dialog).getByRole('button', { name: /connection failed/i });
    expect(again).toBeEnabled();
    fireEvent.click(again);
    await waitFor(() => expect(requests()).toEqual(['/remote/sessions', '/remote/sessions']));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    ['the user said no', { status: 'denied' }, /denied/i],
    ['the start failed', { status: 'failed', errorMessage: 'no encoder' }, /no encoder/],
  ])('still says that %s', async (_case, poll, text) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dialog = await open({ poll: () => json(poll) });
    await clickConnect(dialog);
    await within(dialog).findByRole('button', { name: 'Close' });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(within(dialog).getAllByText(text)[0]).toBeVisible();
  });

  it('says that the viewer did not open until the person closes it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const dialog = await open();
    await clickConnect(dialog);
    await within(dialog).findByRole('button', { name: 'Close' });
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(within(dialog).getByText(/viewer didn't open/i)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(within(dialog).getByText(/viewer didn't open/i)).toBeInTheDocument();
  });
});

describe('Connect again a second time', () => {
  it('does not show the card of an earlier VNC attempt for a viewer that did not open', async () => {
    vi.clearAllMocks();
    grant('*:*');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const linked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const vncOnly = { ...DEVICE, remoteAccessPolicy: { vncRelay: true }, desktopAccess: { mode: 'unavailable', reason: 'helper_not_connected' } };
      let live: object = vncOnly;
      answer();
      const known = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) => {
        if (url === '/devices/device-1') return json(live);
        if (url === '/tunnels') return json({ id: 't-1' });
        if (url === '/tunnels/t-1/connect-code' || url.endsWith('/desktop-connect-code')) return json({ code: 'c' });
        if (url === '/tunnels/t-1' || url === '/remote/sessions/new-1') return json({ status: 'pending' });
        if (url === '/remote/sessions') return json({ id: 'new-1' }, 201);
        return known(url, init);
      });
      render(<SessionHistory />);
      const dialog = await connectAgain();
      const attempt = async () => {
        fireEvent.click(await within(dialog).findByRole('button', { name: /connect desktop/i }));
        await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
      };
      await attempt();
      expect(within(dialog).getByRole('button', { name: /open in browser/i })).toBeInTheDocument();
      live = { ...DEVICE, desktopAccess: null };
      await attempt();
      expect(within(dialog).getByText(/viewer didn't open/i)).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: /open in browser/i })).toBeNull();
    } finally {
      linked.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('Connect again hands the state of the device to the connect button', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    grant('*:*');
  });

  it.each([
    ['the remote access policy', { remoteAccessPolicy: { webrtcDesktop: false, policyName: 'Locked down' } }, /Locked down/],
    ['that it is headless', { isHeadless: true }, /no display/i],
    ['the desktop state', { desktopAccess: { mode: 'unavailable', reason: 'wayland_unsupported' } }, /wayland/i],
  ])('%s', async (_case, device, reason) => {
    answer({ device });
    render(<SessionHistory />);
    const dialog = await connectAgain();
    const button = await within(dialog).findByRole('button', { name: /desktop unavailable/i });
    expect(button).toHaveAccessibleDescription(reason);
    fireEvent.click(button);
    expect(posts()).toEqual([]);
  });

  it('asks which session of a terminal server is meant', async () => {
    answer({ device: { helperLifecycleMode: 'on-demand' } });
    const known = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      url === '/devices/device-1/sessions' || url.startsWith('/devices/device-1/') ? json({ data: { activeUsers: [], sessions: [] } }) : known(url, init));
    render(<SessionHistory />);
    const dialog = await connectAgain();
    fireEvent.click(await within(dialog).findByRole('button', { name: /connect desktop/i }));
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(2));
    expect(posts()).toEqual([]);
  });
});

describe('the permission Connect again needs', () => {
  beforeEach(() => vi.clearAllMocks());

  // The device record asks for the same: remote:access for desktop and terminal, devices:execute for files.
  it.each([
    ['file_transfer', 'devices:execute', 'remote:access'],
    ['terminal', 'remote:access', 'devices:execute'],
    ['desktop', 'remote:access', 'devices:execute'],
  ])('a %s session needs %s', async (type, needed, other) => {
    answer({ session: { type } });
    grant('devices:read', needed);
    const first = render(<SessionHistory />);
    await openMenu();
    expect(await screen.findByTestId('session-action-connect-session-1')).toBeInTheDocument();
    first.unmount();

    grant('devices:read', other);
    render(<SessionHistory />);
    await openMenu();
    await screen.findByTestId('session-action-device-session-1');
    expect(screen.queryByTestId('session-action-connect-session-1')).toBeNull();
  });
});

describe('SessionHistory export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answer();
    grant('*:*');
  });

  it('hands over the filters on screen, also a search just typed', async () => {
    const onExport = vi.fn();
    render(<SessionHistory onExport={onExport} />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Session type' }), { target: { value: 'terminal' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Date range' }), { target: { value: 'today' } });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' desk ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));

    const query = onExport.mock.calls[0]?.[0] as URLSearchParams | undefined;
    expect(query?.get('type')).toBe('terminal');
    expect(query?.get('search')).toBe('desk');
    expect(query?.get('startDate')).toBeTruthy();
  });
});
