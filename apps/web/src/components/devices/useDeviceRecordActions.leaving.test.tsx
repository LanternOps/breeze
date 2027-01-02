import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { runSignOutPressedHooks } from '../../stores/logoutHooks';
import type { UndoClock } from '@/lib/undoClock';
import { showToast } from '../shared/Toast';
import type { Device } from './deviceTypes';
import { useDeviceRecordActions } from './useDeviceRecordActions';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
let nr = 0;

function Host({ device, action }: { device: Device; action: string }) {
  const { handleAction } = useDeviceRecordActions({ deviceId: device.id, device, reload: vi.fn(), onRemoved: vi.fn() });
  return <button type="button" onClick={() => void handleAction(action, device, { uninstallAgent: false, confirmed: true })}>go</button>;
}

const deletes = () => request.mock.calls.filter(([, options]) => options?.method === 'DELETE');

describe.each([
  ['decommission', (id: string) => `/devices/${id}`],
  ['permanent-delete', (id: string) => `/devices/${id}/permanent`],
])('%s while Undo is shown', (action, path) => {
  let device: Device;
  const start = async () => {
    render(<Host device={device} action={action} />);
    await act(async () => { screen.getByRole('button').click(); });
    return vi.mocked(showToast).mock.calls[0]![0] as { type: string; onUndo: () => void; clock: UndoClock };
  };
  const leave = () => act(async () => { window.dispatchEvent(new Event('pagehide')); });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    request.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) } as Response);
    device = { id: `dev-${++nr}`, hostname: 'alpha', orgId: 'org-1', status: 'online' } as Device;
  });
  afterEach(() => vi.useRealTimers());

  it('is sent when the page goes away, in a request that outlives it, and only once', async () => {
    await start();
    expect(deletes()).toHaveLength(0);
    await leave();
    expect(deletes()).toEqual([[path(device.id), expect.objectContaining({ method: 'DELETE', keepalive: true })]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(deletes()).toHaveLength(1);
  });

  it('is sent when a sign-out is pressed: after it the server would refuse', async () => {
    await start();
    await act(async () => { runSignOutPressedHooks(); });
    expect(deletes()).toEqual([[path(device.id), expect.objectContaining({ method: 'DELETE', keepalive: true })]]);
  });

  it('waits exactly as long as its message: while that is held, nothing is sent', async () => {
    const { clock } = await start();
    const release = clock.hold();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(deletes()).toHaveLength(0);
    release();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_100); });
    expect(deletes()).toHaveLength(1);
  });

  it('is not sent after Undo', async () => {
    const undo = await start();
    act(() => undo.onUndo());
    await leave();
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(deletes()).toHaveLength(0);
  });

  it('does not say that Undo stopped it once it is on its way', async () => {
    const undo = await start();
    await leave();
    act(() => undo.onUndo());
    expect(vi.mocked(showToast)).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('is sent once after the time for Undo, and leaving later sends nothing more', async () => {
    await start();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_100); });
    expect(deletes()).toHaveLength(1);
    await leave();
    expect(deletes()).toHaveLength(1);
  });
});
