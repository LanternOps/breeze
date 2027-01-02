import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import DeviceDetailPage from './DeviceDetailPage';
import DeviceDetails from './DeviceDetails';
import { toRecordDevice } from './deviceRecordRead';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../extensions/ExtensionSlotHost', () => ({ useExtensionSlotDescriptors: () => [], default: () => null }));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: () => () => undefined }) }));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ setPageContext: () => undefined }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const ID = '11111111-1111-4111-8111-111111111111';
const AT = '2026-12-30T10:30:00.000Z';
const fetchMock = vi.mocked(fetchWithAuth);
const toast = vi.mocked(showToast);

/** What the server has stored, and how it answers a decision. */
let stored: Record<string, unknown>;
let readFails: boolean;
let decide: (action: 'approve' | 'deny') => Response | Promise<Response>;

const answer = () => ({
  id: ID, hostname: 'edge-01', osType: 'windows', status: 'quarantined', orgId: 'org-1', orgName: 'Org One',
  siteId: 'site-1', siteName: 'HQ', lastSeenAt: AT, ...stored,
});
const posts = (action: string) => fetchMock.mock.calls.filter(([url]) => url === `/agents/${ID}/${action}`);
const reads = () => fetchMock.mock.calls.filter(([url]) => url === `/devices/${ID}`).length;
const notice = () => screen.findByTestId('device-quarantine-notice');

function grant(...actions: string[]) {
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: actions.map((action) => ({ resource: 'devices', action })) },
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  stored = {};
  readFails = false;
  grant('read', 'write');
  decide = (action) => {
    stored = { status: action === 'approve' ? 'online' : 'decommissioned' };
    return Response.json({ success: true });
  };
  fetchMock.mockImplementation(async (url) => {
    if (url === `/devices/${ID}`) return readFails ? Response.json({}, { status: 503 }) : Response.json(answer());
    const action = /^\/agents\/[^/]+\/(approve|deny)$/.exec(String(url))?.[1];
    if (action) return decide(action as 'approve' | 'deny');
    return Response.json({}, { status: 404 });
  });
});

describe('a quarantined device on its own record', () => {
  it('says what quarantine means, why it waits and since when', async () => {
    const device = { ...toRecordDevice(answer()), quarantinedAt: AT, quarantinedReason: 'mtls_cert_expired' };
    render(<DeviceDetails device={device} />);
    const box = await notice();
    expect(box).toHaveTextContent('This device is waiting in quarantine');
    expect(box).toHaveTextContent('Breeze refuses its connection');
    expect(within(box).getByTestId('device-quarantine-since')).toHaveTextContent(formatDateTime(AT));
    expect(within(box).getByTestId('device-quarantine-reason')).toHaveTextContent('mTLS certificate expired');
  });

  it('shows a reason it has no words for as the server wrote it, and leaves out what the answer does not carry', async () => {
    const device = toRecordDevice(answer());
    const { rerender } = render(<DeviceDetails device={{ ...device, quarantinedReason: 'other_reason' } as typeof device} />);
    expect(await screen.findByTestId('device-quarantine-reason')).toHaveTextContent('other_reason');
    expect(screen.queryByTestId('device-quarantine-since')).toBeNull();
    rerender(<DeviceDetails device={device} />);
    expect(screen.queryByTestId('device-quarantine-reason')).toBeNull();
    expect(screen.getByTestId('device-quarantine-notice')).not.toHaveTextContent('undefined');
  });

  it.each(['online', 'offline', 'decommissioned', 'pending'] as const)('shows nothing for a device that is %s', async (status) => {
    const device = { ...toRecordDevice(answer()), status, quarantinedAt: AT, quarantinedReason: 'mtls_cert_expired' };
    render(<DeviceDetails device={device} />);
    await screen.findByTestId('device-status-pill');
    expect(screen.queryByTestId('device-quarantine-notice')).toBeNull();
  });

  it('Approve sends one request for two clicks and shows the new state in place', async () => {
    let finish!: () => void;
    decide = async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      stored = { status: 'online', lastSeenAt: new Date().toISOString() };
      return Response.json({ success: true });
    };
    render(<DeviceDetailPage deviceId={ID} />);
    const approve = await screen.findByTestId('device-quarantine-approve');
    const title = screen.getByRole('heading', { level: 1 });
    approve.focus();
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect(approve).toHaveAttribute('aria-disabled', 'true'));
    // Deny does not open while Approve is on its way.
    fireEvent.click(screen.getByTestId('device-quarantine-deny'));
    expect(screen.queryByTestId('quarantined-deny-confirm')).toBeNull();
    expect(approve).toHaveFocus();
    await act(async () => { finish(); });

    await waitFor(() => expect(screen.getByTestId('device-status-pill')).toHaveTextContent('Online'));
    expect(screen.queryByTestId('device-quarantine-notice')).toBeNull();
    expect(posts('approve')).toHaveLength(1);
    expect(posts('approve')[0]![1]).toMatchObject({ method: 'POST' });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Approved edge-01.' }));
    // The same page: its title was not drawn anew, and holds the focus that the button had.
    expect(screen.getByRole('heading', { level: 1 })).toBe(title);
    await waitFor(() => expect(title).toHaveFocus());
  });

  it('Deny asks the question of the list page first, and then the record says the device is removed', async () => {
    render(<DeviceDetailPage deviceId={ID} />);
    fireEvent.click(await screen.findByTestId('device-quarantine-deny'));
    expect(await screen.findByText('Deny Device')).toBeInTheDocument();
    expect(posts('deny')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('quarantined-deny-confirm'));
    await waitFor(() => expect(screen.getByTestId('device-status-pill')).toHaveTextContent('Removed'));
    expect(posts('deny')).toHaveLength(1);
    expect(screen.queryByText('Deny Device')).toBeNull();
    expect(screen.queryByTestId('device-quarantine-notice')).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Denied edge-01.' }));
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it.each([
    ['approve', 400, 'Device is not quarantined'],
    ['approve', 409, 'Device quarantine state changed'],
    ['deny', 400, 'Device is not quarantined'],
  ] as const)('says that somebody else has decided and reads the device again (%s, %s)', async (action, status, error) => {
    decide = () => {
      stored = { status: 'online', lastSeenAt: new Date().toISOString() };
      return Response.json({ error }, { status });
    };
    render(<DeviceDetailPage deviceId={ID} />);
    fireEvent.click(await screen.findByTestId(`device-quarantine-${action}`));
    if (action === 'deny') fireEvent.click(await screen.findByTestId('quarantined-deny-confirm'));
    await waitFor(() => expect(screen.getByTestId('device-status-pill')).toHaveTextContent('Online'));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('no longer in quarantine') }));
    expect(posts(action)).toHaveLength(1);
    expect(screen.queryByTestId('quarantined-deny-confirm')).toBeNull();
  });

  it('reads the device again when the server no longer finds it', async () => {
    decide = () => Response.json({ error: 'Device not found' }, { status: 404 });
    render(<DeviceDetailPage deviceId={ID} />);
    fireEvent.click(await screen.findByTestId('device-quarantine-approve'));
    await waitFor(() => expect(reads()).toBe(2));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('closes an open Deny question with a word when the device leaves quarantine meanwhile', async () => {
    const device = toRecordDevice(answer());
    const { rerender } = render(<DeviceDetails device={device} />);
    fireEvent.click(await screen.findByTestId('device-quarantine-deny'));
    await screen.findByTestId('quarantined-deny-confirm');
    rerender(<DeviceDetails device={{ ...device, status: 'online' }} />);
    await waitFor(() => expect(screen.queryByTestId('quarantined-deny-confirm')).toBeNull());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('no longer in quarantine') }));
    expect(posts('deny')).toHaveLength(0);
    // Back in quarantine, the old question does not open by itself.
    rerender(<DeviceDetails device={{ ...device }} />);
    await notice();
    expect(screen.queryByTestId('quarantined-deny-confirm')).toBeNull();
  });

  it('keeps Approve for another try after a failed answer', async () => {
    decide = () => Response.json({ error: 'Approve blew up' }, { status: 500 });
    render(<DeviceDetailPage deviceId={ID} />);
    const approve = await screen.findByTestId('device-quarantine-approve');
    fireEvent.click(approve);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Approve blew up' })));
    expect(reads()).toBe(1);
    await waitFor(() => expect(approve).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(approve);
    await waitFor(() => expect(posts('approve')).toHaveLength(2));
  });

  it('offers no second decision when the read after Approve fails, and says what to do', async () => {
    decide = () => {
      readFails = true;
      return Response.json({ success: true });
    };
    render(<DeviceDetailPage deviceId={ID} />);
    fireEvent.click(await screen.findByTestId('device-quarantine-approve'));
    expect(await screen.findByTestId('device-quarantine-decided')).toHaveTextContent('Approved');
    await waitFor(() => expect(reads()).toBe(2));
    expect(screen.queryByTestId('device-quarantine-approve')).toBeNull();
    expect(screen.queryByTestId('device-quarantine-deny')).toBeNull();
  });

  it('an answer that arrives after another device is shown changes nothing on that one', async () => {
    let finish!: () => void;
    decide = async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return Response.json({ success: true });
    };
    const first = toRecordDevice(answer());
    const onDeviceUpdated = vi.fn();
    const { rerender } = render(<DeviceDetails device={first} onDeviceUpdated={onDeviceUpdated} />);
    fireEvent.click(await screen.findByTestId('device-quarantine-approve'));
    await waitFor(() => expect(posts('approve')).toHaveLength(1));
    rerender(<DeviceDetails device={{ ...first, id: '22222222-2222-4222-8222-222222222222', hostname: 'edge-02' }} onDeviceUpdated={onDeviceUpdated} />);
    await act(async () => { finish(); });
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Approved edge-01.' })));
    expect(screen.queryByTestId('device-quarantine-decided')).toBeNull();
    expect(screen.getByTestId('device-quarantine-approve')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('tells a person who may not decide who can', async () => {
    grant('read');
    render(<DeviceDetailPage deviceId={ID} />);
    expect(await screen.findByTestId('device-quarantine-who')).toHaveTextContent('permission to edit devices');
    expect(screen.queryByTestId('device-quarantine-approve')).toBeNull();
    expect(screen.queryByTestId('device-quarantine-deny')).toBeNull();
  });

  it('offers and claims nothing while the permissions are still being read', async () => {
    useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U' } } as never);
    render(<DeviceDetails device={toRecordDevice(answer())} />);
    await notice();
    expect(screen.queryByTestId('device-quarantine-who')).toBeNull();
    expect(screen.queryByTestId('device-quarantine-approve')).toBeNull();
  });
});
