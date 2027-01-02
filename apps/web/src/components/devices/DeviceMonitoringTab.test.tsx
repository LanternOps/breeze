import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import DeviceMonitoringTab from './DeviceMonitoringTab';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const row = {
  monitorId: 'm1',
  name: 'CPU high',
  kind: 'cpu',
  enabled: true,
  sourcePolicyId: 'p1',
  sourcePolicyName: 'Servers',
  lastState: 'breach',
  lastEvaluatedAt: null,
  openEpisode: { id: 'ep1', alertId: 'a1', startedAt: '2026-09-19T10:00:00Z' },
  escalatedAt: '2026-09-19T11:00:00Z',
  escalationAlertId: null,
  responsesPaused: true,
};

const monitorReads = () => fetchMock.mock.calls.filter(([url]) => url === '/devices/d1/monitors');

const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { permissions: actions.map((action) => ({ resource: 'alerts', action })) } as never });
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const askReset = async () => {
  expect(await screen.findByTestId('device-monitor-reset-m1')).toHaveClass('print:hidden');
  fireEvent.click(screen.getByTestId('device-monitor-reset-m1'));
  return screen.findByRole('dialog');
};
const agree = async () => fireEvent.click(within(await askReset()).getByRole('button', { name: 'Reset escalation' }));

beforeEach(() => {
  vi.clearAllMocks();
  signIn('read', 'write');
});

describe('DeviceMonitoringTab — effective device monitors', () => {
  it('loads effective monitors and shows policy, state and episode', async () => {
    fetchMock.mockResolvedValue(json({ data: [row] }));
    render(<DeviceMonitoringTab deviceId="d1" />);
    expect(await screen.findByText('CPU high')).toHaveAttribute('href', '/alerts/monitors/m1');
    expect(fetchMock).toHaveBeenCalledWith('/devices/d1/monitors');
    expect(screen.getByText('Servers')).toHaveAttribute('href', '/configuration-policies/p1#monitors');
    expect(screen.getByTestId('device-monitoring-row')).toHaveTextContent('Breach');
    expect(screen.getByTestId('device-monitor-episode-m1')).toHaveAttribute('href', '/alerts/a1');
  });

  it('shows the monitor and when the episode began, and has no links for a person who cannot open alerts', async () => {
    signIn();
    fetchMock.mockResolvedValue(json({ data: [row, { ...row, monitorId: 'm2', openEpisode: { ...row.openEpisode, alertId: null } }] }));
    render(<DeviceMonitoringTab deviceId="d1" timezone="UTC" />);
    for (const id of ['m1', 'm2']) {
      const episode = await screen.findByTestId(`device-monitor-episode-${id}`);
      expect(episode).toHaveTextContent(/2026/);
      expect(episode.closest('a')).toBeNull();
    }
    for (const name of screen.getAllByText(row.name)) expect(name.closest('a')).toBeNull();
  });

  it('shows unknown evidence and disabled effective attachments without a reset action', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: [
          { ...row, enabled: false, lastState: 'unknown', openEpisode: null, escalatedAt: null, responsesPaused: false },
        ],
      }),
    );
    render(<DeviceMonitoringTab deviceId="d1" />);
    expect(await screen.findByTestId('device-monitoring-row')).toHaveTextContent('Unknown');
    expect(screen.getByTestId('device-monitoring-row')).toHaveTextContent('Disabled');
    expect(screen.queryByTestId('device-monitor-reset-m1')).toBeNull();
  });

  it('names the monitor and the device in the question before a reset', async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'POST' ? json({ success: true }) : json({ data: [row] }),
    );
    render(<DeviceMonitoringTab deviceId="d1" deviceName="FRONT-DESK-1" />);
    const dialog = await askReset();
    expect(dialog).toHaveTextContent('Reset the escalation of the monitor “CPU high” on FRONT-DESK-1?');
    expect(dialog).toHaveTextContent('resumes automatic responses');
    expect(posts()).toHaveLength(0);
  });

  it('does not offer the reset to a person who may only read alerts', async () => {
    signIn('read');
    fetchMock.mockResolvedValue(json({ data: [row] }));
    render(<DeviceMonitoringTab deviceId="d1" />);
    expect(await screen.findByTestId('device-monitoring-row')).toHaveTextContent('Breach');
    expect(screen.queryByTestId('device-monitor-reset-m1')).toBeNull();
  });

  it('resets a latch through runAction and reloads', async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'POST' ? json({ success: true }) : json({ data: [row] }),
    );
    render(<DeviceMonitoringTab deviceId="d1" />);
    await agree();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/monitor-definitions/m1/devices/d1/reset', { method: 'POST' }),
    );
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(monitorReads()).toHaveLength(2));
  });

  it('resets the monitor that was asked about, once, also on a double click', async () => {
    const other = { ...row, monitorId: 'm2', name: 'Disk full' };
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'POST' ? json({ success: true }) : json({ data: [row, other] }),
    );
    render(<DeviceMonitoringTab deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('device-monitor-reset-m2'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Disk full');
    const confirm = within(dialog).getByTestId('device-monitor-reset-confirm');
    // Both presses before the page draws again.
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts().map(([url]) => url)).toEqual(['/monitor-definitions/m2/devices/d1/reset']);
  });

  it('keeps the question open after a failure, and a second try works', async () => {
    let ok = false;
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method !== 'POST') return json({ data: [row] });
      return ok ? json({ success: true }) : json({ error: 'Reset refused' }, 500);
    });
    render(<DeviceMonitoringTab deviceId="d1" />);
    await agree();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    const confirm = within(screen.getByRole('dialog')).getByTestId('device-monitor-reset-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    ok = true;
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts()).toHaveLength(2);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('does nothing when the confirmation is declined', async () => {
    fetchMock.mockResolvedValue(json({ data: [row] }));
    render(<DeviceMonitoringTab deviceId="d1" />);
    fireEvent.click(within(await askReset()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts()).toHaveLength(0);
  });

  it('reports a logical failure without a false success or reload', async () => {
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'POST' ? json({ success: false, error: 'Reset refused' }) : json({ data: [row] }),
    );
    render(<DeviceMonitoringTab deviceId="d1" />);
    await agree();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(monitorReads()).toHaveLength(1);
  });

  it('distinguishes no effective monitors from a failed read', async () => {
    fetchMock.mockResolvedValue(json({ data: [] }));
    const view = render(<DeviceMonitoringTab deviceId="d1" />);
    expect(await screen.findByTestId('device-monitoring-empty')).toBeInTheDocument();
    view.unmount();
    fetchMock.mockResolvedValue(json({ error: 'Denied' }, 403));
    render(<DeviceMonitoringTab deviceId="d2" />);
    expect(await screen.findByTestId('device-monitoring-error')).toBeInTheDocument();
    expect(screen.queryByTestId('device-monitoring-empty')).toBeNull();
  });
});
