import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import CancelRestartButton from './CancelRestartButton';
import { DeviceTimezoneProvider } from './deviceTimezone';

const state = vi.hoisted(() => ({ can: true }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => state.can }) }));
vi.mock('@/lib/defaultTimezone', () => ({ browserTimezone: () => 'America/New_York' }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const answer = (body: unknown, status = 201) => vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify(body), { status }));
const device = (over = {}) => ({ id: 'dev-1', status: 'online' as const, rebootScheduledAt: new Date(Date.now() + 600_000).toISOString(), ...over });
const button = () => screen.queryByTestId('device-cancel-restart');

beforeEach(() => { vi.clearAllMocks(); state.can = true; });

describe('CancelRestartButton (#12848)', () => {
  it('asks, sends the cancel and says that the device got it', async () => {
    answer({ id: 'cmd-1' });
    render(<CancelRestartButton device={device()} name="PC-1" />);
    fireEvent.click(button()!);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('device-cancel-restart-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('PC-1') })));
    expect(fetchWithAuth).toHaveBeenCalledWith('/devices/dev-1/cancel-restart', { method: 'POST' });
    await waitFor(() => expect(screen.queryByTestId('device-cancel-restart-confirm')).toBeNull());
  });

  it('says when the device went offline, and keeps the question open', async () => {
    answer({ error: 'x', code: 'DEVICE_OFFLINE' }, 409);
    render(<CancelRestartButton device={device()} name="PC-1" />);
    fireEvent.click(button()!);
    fireEvent.click(await screen.findByTestId('device-cancel-restart-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/not online/) })));
    expect(screen.getByTestId('device-cancel-restart-confirm')).toBeInTheDocument();
  });

  it('is there only for a restart ahead, on an online device, with the right to send commands', () => {
    for (const over of [{ rebootScheduledAt: null }, { rebootScheduledAt: '2020-01-01T00:00:00Z' }, { status: 'offline' as const }]) {
      const { unmount } = render(<CancelRestartButton device={device(over)} name="PC-1" />);
      expect(button()).toBeNull();
      unmount();
    }
    state.can = false;
    render(<CancelRestartButton device={device()} name="PC-1" />);
    expect(button()).toBeNull();
  });

  it.each([['Asia/Kolkata', true], ['Asia/Calcutta', true], ['America/New_York', false], [undefined, false]])('the question names the zone of its time where it is not the browser\'s (%s)', async (zone, named) => {
    render(<DeviceTimezoneProvider value={zone}><CancelRestartButton device={device({ rebootScheduledAt: '2099-03-03T20:59:00Z' })} name="PC-1" /></DeviceTimezoneProvider>);
    fireEvent.click(button()!);
    const question = await screen.findByText(/The restart of PC-1 at/);
    if (named) expect(question).toHaveTextContent(/2:29.*\(Asia\/Kolkata\) will not happen/);
    else expect(question).not.toHaveTextContent(/\(/);
  });
});
