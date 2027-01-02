import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const held = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('../../stores/auth', async (importActual) => ({
  ...(await importActual<typeof import('../../stores/auth')>()),
  fetchWithAuth: held.fetch,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import { showToast } from '../shared/Toast';
import MaintenanceModeDialog from './MaintenanceModeDialog';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const ONE = [{ id: 'd1', hostname: 'host-a' }];
const TWO = [...ONE, { id: 'd2', hostname: 'host-b' }];

/** When the maintenance of each device ends, as the server holds it. */
let until: Record<string, string | null>;
let readFails: boolean;
let start: () => Promise<Response>;
const posts = () => held.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const onCompleted = vi.fn();
const onClose = vi.fn();
const onUnknown = vi.fn();
const press = () => fireEvent.click(screen.getByTestId('maintenance-submit'));

async function send(devices = ONE) {
  const props = { devices, onClose, onCompleted, onUnknown };
  const view = render(<MaintenanceModeDialog open {...props} />);
  fireEvent.change(screen.getByTestId('maintenance-reason'), { target: { value: 'Replacing the disks' } });
  press();
  await waitFor(() => expect(posts()).toBe(1));
  return { close: () => view.rerender(<MaintenanceModeDialog open={false} {...props} />), unmount: view.unmount };
}

describe('MaintenanceModeDialog: a start without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    until = { d1: null, d2: null };
    readFails = false;
    held.fetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return start();
      if (path.startsWith('/devices/options?')) return readFails ? json({}, 503) : json({ data: Object.entries(until).map(([id, maintenanceUntil]) => ({ id, maintenanceUntil })) });
      return json({});
    });
  });

  it('lost after the server: goes on as after an answer', async () => {
    start = async () => { until.d1 = inHours(4); throw new TypeError('Failed to fetch'); };
    await send();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ success: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('several devices: all of them count, and the page behind gets a result it can read', async () => {
    start = async () => { until = { d1: inHours(4), d2: null }; throw new TypeError('Failed to fetch'); };
    await send(TWO);
    expect(await screen.findByText(/not every device shows this maintenance window/)).toBeInTheDocument();
    until.d2 = inHours(4);
    fireEvent.click(screen.getByTestId('maintenance-lost-retry'));
    await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ succeeded: [{ deviceId: 'd1' }, { deviceId: 'd2' }], failed: [] }));
  });

  it.each([['none', null], ['a shorter one', 1], ['a longer one', 24]])('lost before the server, with %s from before: says so in words, and the person decides', async (_, hours) => {
    until.d1 = hours === null ? null : inHours(hours);
    start = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    expect(await screen.findByText(/the device does not show this maintenance window/)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
    expect(screen.queryByTestId('maintenance-error')).toBeNull();
    expect(screen.getByTestId('maintenance-reason')).toHaveValue('Replacing the disks');
    start = async () => json({ success: true });
    press();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
  });

  it('a window that began after the look is found by the next press, which starts no second one', async () => {
    start = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the device does not show this maintenance window yet/);
    until.d1 = inHours(4);
    press();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(posts()).toBe(1);
  });

  it('found after the form was changed: it stays with the change, and the next start applies it', async () => {
    start = async () => { throw new TypeError('Failed to fetch'); };
    await send();
    await screen.findByText(/the device does not show this maintenance window yet/);
    until.d1 = inHours(4);
    fireEvent.change(screen.getByTestId('maintenance-reason'), { target: { value: 'Replacing the fans' } });
    press();
    expect(await screen.findByText(/Maintenance was started as you sent it before/)).toBeInTheDocument();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(onUnknown).toHaveBeenCalledTimes(1);
    start = async () => json({ success: true });
    press();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(posts()).toBe(2);
  });

  it('devices that may not be read any more end the check: the button is free, and it says that nobody knows', async () => {
    start = async () => { throw new TypeError('Failed to fetch'); };
    const read = held.fetch.getMockImplementation()!;
    held.fetch.mockImplementation(async (path: string, init?: RequestInit) => (path.startsWith('/devices/options?') ? json({}, 403) : read(path, init)));
    await send();
    expect(await screen.findByText(/may not be read with your access/)).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('maintenance-submit')).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('maintenance-reason')).toBeEnabled();
  });

  it('holds the button, with the reason, until the device could be read', async () => {
    start = async () => { until.d1 = inHours(4); readFails = true; return new Response('<html>', { status: 504 }); };
    await send();
    expect(await screen.findByText(/the devices could not be read/)).toBeInTheDocument();
    expect(screen.getByTestId('maintenance-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('maintenance-submit')).toHaveAccessibleDescription(/No answer came back/);
    expect(screen.getByTestId('maintenance-reason')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    press();
    await act(async () => {});
    expect(posts()).toBe(1);
    readFails = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
  });

  it.each(['close', 'unmount'] as const)('gone while it is not known (%s): says so once, and has the devices read again', async (leave) => {
    start = async () => { readFails = true; throw new TypeError('Failed to fetch'); };
    const view = await send();
    await screen.findByText(/the devices could not be read/);
    view[leave]();
    expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether maintenance was started/) }]]);
    expect(onUnknown).toHaveBeenCalledTimes(1);
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it('a refusal stays as it was', async () => {
    start = async () => json({ error: 'The device is decommissioned', code: 'DECOMMISSIONED' }, 400);
    await send();
    expect(await screen.findByTestId('maintenance-error')).toHaveTextContent('The device is decommissioned');
    expect(screen.queryByTestId('maintenance-lost')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    start = () => new Promise((resolve) => { answer = resolve; });
    await send();
    expect(screen.getByTestId('maintenance-submit')).toBeDisabled();
    expect(screen.queryByTestId('maintenance-lost')).toBeNull();
    await act(async () => answer(json({ success: true })));
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
  });
});
