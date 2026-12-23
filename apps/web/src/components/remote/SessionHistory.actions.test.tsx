import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
    fireEvent.click(await screen.findByTestId('session-action-device-session-1'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices/device-1'));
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
