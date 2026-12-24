import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import MonitorActivityTab from './MonitorActivityTab';

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const row = (deviceId: string) => ({
  deviceId, deviceName: `HOST-${deviceId}`, lastState: 'ok', lastEvaluatedAt: null, currentEpisodeId: null, openSince: null,
  episodesInWindow: 0, windowStartedAt: null, escalatedAt: null, escalationAlertId: null, responsesPaused: false, resetAt: null, resetBy: null,
});
const EPISODE = {
  id: 'ep-1', deviceId: 'd1', deviceName: 'HOST-d1', orgId: 'org-1', startedAt: '2026-09-01T00:00:00.000Z', endedAt: null,
  endReason: null, alertId: null, responseRunId: null, responseOutcome: null,
};
const FAULTS = [
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a 500', () => Promise.resolve(json({}, 500))],
] as const;
type Answer = () => Promise<Response>;
let devices: Answer;
let episodes: Answer;
const calls = (part: string) => request.mock.calls.filter(([url]) => String(url).includes(part)).length;

beforeEach(() => {
  devices = async () => json({ data: [row('d1')] });
  episodes = async () => json({ data: [EPISODE] });
  request.mockReset();
  request.mockImplementation((url) => (String(url).includes('/episodes') ? episodes() : devices()));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('MonitorActivityTab when a read fails', () => {
  it.each(FAULTS)('%s of the devices is said, never as "No activity yet"', async (_name, fail) => {
    devices = fail;
    render(<MonitorActivityTab monitorId="m1" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByRole('alert')).toHaveTextContent('The activity of this monitor could not be loaded.');
    expect(screen.queryByText('No activity yet')).toBeNull();

    devices = async () => json({ data: [row('d1')] });
    fireEvent.click(retry);
    expect(await screen.findByTestId('monitor-activity-row-d1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    devices = async () => json({ error: 'Forbidden' }, 403);
    render(<MonitorActivityTab monitorId="m1" />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('No activity yet')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('an older answer never replaces the one of the monitor on screen', async () => {
    let late!: (res: Response) => void;
    devices = () => new Promise((resolve) => { late = resolve; });
    const { rerender } = render(<MonitorActivityTab monitorId="m1" />);
    await waitFor(() => expect(calls('/devices')).toBe(1));
    devices = async () => json({ data: [row('d2')] });
    rerender(<MonitorActivityTab monitorId="m2" />);
    await screen.findByTestId('monitor-activity-row-d2');
    late(json({ data: [row('d1')] }));
    await Promise.resolve();
    expect(screen.queryByTestId('monitor-activity-row-d1')).toBeNull();
    expect(screen.getByTestId('monitor-activity-row-d2')).toBeInTheDocument();
  });

  it.each(FAULTS)('%s of the episodes is said in the opened row, and Retry reads only them', async (_name, fail) => {
    episodes = fail;
    render(<MonitorActivityTab monitorId="m1" />);
    fireEvent.click(await screen.findByTestId('monitor-activity-expand-d1'));
    const panel = await screen.findByTestId('monitor-activity-episodes-d1');
    await waitFor(() => expect(panel).toHaveTextContent('The episodes of this device could not be loaded.'));
    expect(panel).not.toHaveTextContent('No episodes on this device yet.');
    expect(panel).not.toHaveTextContent('No devices are covered by this monitor yet.');

    episodes = async () => json({ data: [EPISODE] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('monitor-activity-episode-ep-1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls('/devices')).toBe(1);
    expect(calls('/episodes')).toBe(2);
  });

  it('a failed read of the episodes is not kept: the device opened again reads again', async () => {
    episodes = async () => json({}, 500);
    render(<MonitorActivityTab monitorId="m1" />);
    const toggle = await screen.findByTestId('monitor-activity-expand-d1');
    fireEvent.click(toggle);
    await waitFor(() => expect(calls('/episodes')).toBe(1));
    fireEvent.click(toggle);
    episodes = async () => json({ data: [EPISODE] });
    fireEvent.click(toggle);
    expect(await screen.findByTestId('monitor-activity-episode-ep-1')).toBeInTheDocument();
  });
});
