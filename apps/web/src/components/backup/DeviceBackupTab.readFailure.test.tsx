import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn(() => true) }));
vi.mock('./BackupVerificationTab', () => ({ default: () => null }));
vi.mock('./DeviceVaultStatus', () => ({ default: () => null }));
vi.mock('../shared/AlphaBadge', () => ({ default: () => null }));
vi.mock('./ExternalBackupCard', () => ({ default: () => null }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => ['devices:execute', 'backup:read'].includes(`${resource}:${action}`) }) }));

import DeviceBackupTab from './DeviceBackupTab';

type Name = 'status' | 'jobs' | 'snapshots' | 'series';
const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const nameOf = (url: string): Name =>
  url.startsWith('/backup/status') ? 'status' : url.startsWith('/backup/jobs') ? 'jobs' : url.startsWith('/backup/snapshots') ? 'snapshots' : 'series';
const job = { id: 'job-1', deviceId: 'd1', type: 'file', status: 'completed', startedAt: '2026-03-30T00:00:00Z', completedAt: '2026-03-30T00:10:00Z', totalSize: 1, errorCount: 0 };
const snapshot = { id: 's-1', deviceId: 'd1', label: 'Nightly', createdAt: '2026-03-30T00:00:00Z', legalHold: false, isImmutable: false };
const GOOD: Record<Name, unknown> = {
  status: { data: { protected: true, lastJob: job, lastFinishedJob: job, activeJobs: [] } },
  jobs: { data: [job] },
  snapshots: { data: [snapshot] },
  series: { data: [] },
};
const ASSIGN = /assign a backup policy/i;
const NO_JOBS = /No jobs (recorded|yet)/;

let failing: Partial<Record<Name, () => Promise<Response>>>;
const readsOf = (name: Name) => fetchMock.mock.calls.filter(([url]) => nameOf(url as string) === name).length;

const FAILURES = [
  ['a 500', () => Promise.resolve(respond(500))],
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
] as const;

describe('DeviceBackupTab, failed read', () => {
  beforeEach(() => {
    failing = {};
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => failing[nameOf(url)]?.() ?? Promise.resolve(respond(200, GOOD[nameOf(url)])));
  });

  it.each(FAILURES)('%s of the status: says it, never "assign a policy", and the other reads are shown', async (_name, fail) => {
    failing = { status: fail };
    render(<DeviceBackupTab deviceId="d1" />);
    expect(await screen.findByTestId('device-backup-status-failed')).toHaveTextContent('The backup status of this device could not be read.');
    expect(screen.queryByText(ASSIGN)).toBeNull();
    expect(screen.getByText(/The backup status is unknown/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run backup now' })).toBeDisabled();
    expect(screen.getAllByTestId('device-backup-job-status')).toHaveLength(1);
    expect(screen.getAllByText('Nightly').length).toBeGreaterThan(0);

    failing = {};
    fireEvent.click(screen.getByTestId('device-backup-status-failed-retry'));
    await waitFor(() => expect(screen.queryByTestId('device-backup-status-failed')).toBeNull());
    expect(screen.getByRole('button', { name: 'Run backup now' })).toBeEnabled();
    expect([readsOf('status'), readsOf('jobs'), readsOf('snapshots'), readsOf('series')]).toEqual([2, 1, 1, 1]);
  });

  it('a failed status and only skipped jobs in the history: the last backup is unknown, never "none finished"', async () => {
    const skipped = { ...job, status: 'cancelled', startedAt: null, errorLog: 'Skipped: the previous backup of this selection was still running' };
    const history = [...Array.from({ length: 21 }, (_, i) => ({ ...skipped, id: `skipped-${i}` })), job];
    fetchMock.mockImplementation((url: string) => {
      if (nameOf(url) === 'status') return Promise.resolve(respond(500));
      if (nameOf(url) !== 'jobs') return Promise.resolve(respond(200, GOOD[nameOf(url)]));
      const limit = Number(new URL(url, 'http://localhost').searchParams.get('limit') ?? history.length);
      return Promise.resolve(respond(200, { data: history.slice(0, limit) }));
    });
    render(<DeviceBackupTab deviceId="d1" />);
    const chip = await screen.findByTestId('device-backup-last-backup');
    expect(chip).toHaveTextContent('Unknown');
    expect(chip).not.toHaveTextContent('No finished backup yet');
    expect(screen.getAllByTestId('device-backup-job-status')).toHaveLength(20);
    expect(fetchMock).toHaveBeenCalledWith('/backup/jobs?deviceId=d1&limit=21');
  });

  it.each(FAILURES)('%s of the jobs: the error stands in place of "no jobs", and Retry reads only the jobs', async (_name, fail) => {
    failing = { jobs: fail };
    render(<DeviceBackupTab deviceId="d1" />);
    expect(await screen.findByTestId('device-backup-jobs-failed')).toHaveTextContent('The job history could not be read.');
    expect(screen.queryByText(NO_JOBS)).toBeNull();

    let answer: (res: Response) => void = () => {};
    failing = { jobs: () => new Promise<Response>((resolve) => { answer = resolve; }) };
    const retry = screen.getByTestId('device-backup-jobs-failed-retry');
    retry.focus();
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(readsOf('jobs')).toBe(2);
    await act(async () => { answer(respond(200, GOOD.jobs)); });
    expect(await screen.findAllByTestId('device-backup-job-status')).toHaveLength(1);
    expect(screen.queryByTestId('device-backup-jobs-failed')).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(readsOf('status')).toBe(1);
  });

  it('says that the restore points could not be read', async () => {
    failing = { snapshots: () => Promise.resolve(respond(500)) };
    render(<DeviceBackupTab deviceId="d1" />);
    expect(await screen.findByTestId('device-backup-snapshots-failed')).toHaveTextContent('The restore points could not be read.');
    failing = {};
    fireEvent.click(screen.getByTestId('device-backup-snapshots-failed-retry'));
    expect((await screen.findAllByText('Nightly')).length).toBeGreaterThan(0);
    expect(readsOf('jobs')).toBe(1);
  });

  it('says a refused tab once, without Retry', async () => {
    const refuse = () => Promise.resolve(respond(403));
    failing = { status: refuse, jobs: refuse, snapshots: refuse, series: refuse };
    render(<DeviceBackupTab deviceId="d1" />);
    expect(await screen.findByTestId('device-backup-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText(ASSIGN)).toBeNull();
    expect(screen.queryByText(NO_JOBS)).toBeNull();
  });

  it('a refusal on a refresh takes the rows off the screen', async () => {
    render(<DeviceBackupTab deviceId="d1" />);
    await screen.findByTestId('device-backup-job-status');
    failing = { jobs: () => Promise.resolve(respond(403)) };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByTestId('device-backup-job-status')).toBeNull());
    expect(screen.queryByText(NO_JOBS)).toBeNull();
  });

  it('keeps the rows under a notice when a refresh fails, and drops them for another device', async () => {
    const { rerender } = render(<DeviceBackupTab deviceId="d1" />);
    await screen.findByTestId('device-backup-job-status');
    failing = { jobs: () => Promise.resolve(respond(500)) };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByTestId('device-backup-jobs-failed');
    expect(screen.getByTestId('device-backup-job-status')).toBeInTheDocument();

    rerender(<DeviceBackupTab deviceId="d2" />);
    await screen.findByTestId('device-backup-jobs-failed');
    expect(screen.queryByTestId('device-backup-job-status')).toBeNull();
  });
});
