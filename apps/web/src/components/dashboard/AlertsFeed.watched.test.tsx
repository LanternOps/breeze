import '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ write: true }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => state.write }) }));

import AlertsFeed from './AlertsFeed';
import { fetchWithAuth } from '../../stores/auth';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertRow, AlertsFeedData, AlertsSummary, DeviceStats } from './types';

const fetchMock = vi.mocked(fetchWithAuth);
const loaded = <T,>(data: T): DashboardQueryState<T> =>
  ({ data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false });
const devices = (total: number) =>
  loaded<DeviceStats>({ total, online: total, offline: 0, byStatus: {}, migrationRequiredCount: 0, logShippingFailingCount: 0 });
const summary = { ...loaded<AlertsSummary>(null as never), data: null };
const answer = (...watched: string[]) =>
  ({ ok: true, status: 200, json: async () => ({ data: watched.map((w, i) => ({ orgId: `o${i}`, watched: w })) }) }) as unknown as Response;
const feed = (rows: AlertRow[] = [], total = 3) => (
  <AlertsFeed alerts={loaded<AlertsFeedData>({ rows, total: rows.length })} summary={summary} devices={devices(total)} showOrg={false} onRetry={() => {}} />
);

beforeEach(() => { fetchMock.mockReset(); state.write = true; });

describe('the empty alert card says what is watched', () => {
  it('a monitor for all: all clear', async () => {
    fetchMock.mockResolvedValue(answer('yes'));
    render(feed());
    expect(await screen.findByTestId('dashboard-alerts-all-clear')).toBeInTheDocument();
  });

  it('no monitor: says so, with the way to the monitors', async () => {
    fetchMock.mockResolvedValue(answer('no'));
    render(feed());
    expect(await screen.findByText('No monitor is watching these devices yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Set up monitors' })).toHaveAttribute('href', '/alerts/monitors');
    expect(screen.queryByTestId('dashboard-alerts-all-clear')).toBeNull();
  });

  it('a person who may not change monitors gets no link', async () => {
    state.write = false;
    fetchMock.mockResolvedValue(answer('no'));
    render(feed());
    expect(await screen.findByText(/Ask an administrator to set up monitors/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Set up monitors' })).toBeNull();
  });

  it('a part: names how many organizations have none', async () => {
    fetchMock.mockResolvedValue(answer('no', 'yes', 'yes'));
    render(feed());
    expect(await screen.findByText('1 of 3 organizations has no monitor')).toBeInTheDocument();
  });

  it('claims neither while it is read, nor when the read fails', async () => {
    let fail!: () => void;
    fetchMock.mockReturnValue(new Promise((_, reject) => { fail = () => reject(new Error('offline')); }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(feed());
    expect(screen.getByTestId('dashboard-alerts-empty-pending')).toBeInTheDocument();
    await act(async () => fail());
    expect(await screen.findByTestId('dashboard-alerts-empty-coverage-unknown')).toHaveTextContent('No active alerts');
    expect(screen.queryByTestId('dashboard-alerts-all-clear')).toBeNull();
    expect(screen.queryByText('No monitor is watching these devices yet')).toBeNull();
  });

  it('asks nothing while there is an alert to show or no device', async () => {
    render(feed([{ id: 'a1', title: 'Disk full', severity: 'high', status: 'active', createdAt: '2026-08-17T00:00:00.000Z' } as AlertRow]));
    render(feed([], 0));
    await waitFor(() => expect(screen.getByText('Disk full')).toBeInTheDocument());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('coverage'))).toHaveLength(0);
  });
});
