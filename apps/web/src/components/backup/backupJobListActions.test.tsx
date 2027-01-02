import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BackupJobList from './BackupJobList';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const job = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'file',
  deviceId: `device-${id}`,
  configId: 'config-1',
  deviceName: `Device ${id}`,
  configName: 'Nightly',
  status: 'queued',
  startedAt: null,
  completedAt: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  errorCount: 0,
  errorLog: null,
  ...overrides,
});

const JOBS = [
  job('q1'),
  job('r1', { status: 'running', startedAt: '2026-04-01T00:00:00.000Z' }),
  job('c1', { status: 'completed', completedAt: '2026-04-01T00:05:00.000Z', configName: 'Weekly' }),
  job('f1', { status: 'failed', errorLog: 'boom' }),
];

const bulkBody = (calls: unknown[][]) => {
  const call = calls.find((c) => String(c[0]) === '/backup/jobs/bulk');
  return call ? JSON.parse((call[1] as { body: string }).body) : null;
};

function mockApi(bulkResponse?: unknown) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/backup/jobs') return json({ data: JOBS });
    if (url === '/backup/jobs/bulk') return json(bulkResponse);
    if (url.endsWith('/cancel')) return json({ success: true });
    return json({ error: 'Not found' }, false, 404);
  });
}

describe('BackupJobList on the shared list (#7947 W8b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'execute' }] },
    } as never);
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('loads every job with one GET and no paging parameters (static source)', async () => {
    mockApi();
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    const gets = fetchMock.mock.calls.filter((c) => String(c[0]).startsWith('/backup/jobs'));
    expect(gets.map((c) => String(c[0]))).toEqual(['/backup/jobs']);
  });

  it('narrows the rows from search, status and config in the hash', async () => {
    window.location.hash = '#search=device&class=completed&config=Weekly';
    mockApi();
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-c1');
    for (const id of ['q1', 'r1', 'f1']) expect(screen.queryByTestId(`backup-jobs-table-row-${id}`)).toBeNull();
  });

  it('writes the status filter to the hash', async () => {
    mockApi();
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    fireEvent.click(screen.getByTestId('backup-job-filter-quick-failed'));
    expect(window.location.hash).toContain('filters=');
    await waitFor(() => expect(screen.queryByTestId('backup-jobs-table-row-q1')).toBeNull());
    expect(screen.getByTestId('backup-jobs-table-row-f1')).toBeTruthy();
  });

  it('bulk Stop applies only to queued and running jobs', async () => {
    mockApi();
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    for (const id of ['q1', 'r1', 'c1']) fireEvent.click(screen.getByTestId(`backup-jobs-table-select-${id}`));
    const stop = await screen.findByTestId('backup-jobs-bulk-action-stop');
    expect(stop.textContent).toContain('Stop');
    fireEvent.click(stop);
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(bulkBody(fetchMock.mock.calls)).not.toBeNull());
    expect(bulkBody(fetchMock.mock.calls)).toEqual({ action: 'cancel', ids: ['q1', 'r1'] });
  });

  it('shows a skipped job and a stop signal that was not sent as a warning, not a failure', async () => {
    mockApi({
      batchId: 'b1',
      total: 3,
      succeeded: 2,
      unchanged: 0,
      skipped: 1,
      failed: 0,
      skippedReasons: { NOT_CANCELABLE: 1 },
      results: [
        { id: 'q1', outcome: 'succeeded' },
        { id: 'r1', outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' },
        { id: 'c1', outcome: 'skipped', code: 'NOT_CANCELABLE' },
      ],
    });
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    for (const id of ['q1', 'r1']) fireEvent.click(screen.getByTestId(`backup-jobs-table-select-${id}`));
    fireEvent.click(await screen.findByTestId('backup-jobs-bulk-action-stop'));
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    const toast = showToastMock.mock.calls.at(-1)![0];
    expect(toast.type).toBe('warning');
    expect(toast.detail).toMatch(/without reaching the device/i);
  });

  it('a stop signal that was not sent alone is a warning with the line, never an error', async () => {
    mockApi({
      batchId: 'b2',
      total: 2,
      succeeded: 2,
      unchanged: 0,
      skipped: 0,
      failed: 0,
      skippedReasons: {},
      results: [
        { id: 'q1', outcome: 'succeeded' },
        { id: 'r1', outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' },
      ],
    });
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    for (const id of ['q1', 'r1']) fireEvent.click(screen.getByTestId(`backup-jobs-table-select-${id}`));
    fireEvent.click(await screen.findByTestId('backup-jobs-bulk-action-stop'));
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    const toast = showToastMock.mock.calls.at(-1)![0];
    expect(toast.type).toBe('warning');
    expect(toast.detail).toMatch(/without reaching the device/i);
  });

  it('asks before a row Stop too, then stops on the row route and says so', async () => {
    mockApi();
    render(<BackupJobList />);
    const row = await screen.findByTestId('backup-jobs-table-row-q1');
    fireEvent.click(within(row).getByRole('button', { name: /stop/i }));
    expect((await screen.findByTestId('backup-jobs-stop-dialog')).textContent).toContain('Stop 1 backup job?');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/cancel'))).toBe(false);
    fireEvent.click(screen.getByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '1 stopped' })));
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/backup/jobs/q1/cancel')).toBe(true);
    expect(bulkBody(fetchMock.mock.calls)).toBeNull();
  });

  it('keeps the ticks of other rows after a row Stop', async () => {
    mockApi();
    render(<BackupJobList />);
    const row = await screen.findByTestId('backup-jobs-table-row-q1');
    fireEvent.click(screen.getByTestId('backup-jobs-table-select-r1'));
    fireEvent.click(within(row).getByRole('button', { name: /stop/i }));
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    expect((screen.getByTestId('backup-jobs-table-select-r1') as HTMLInputElement).checked).toBe(true);
  });

  it('a bulk Stop says how many stopped, and clears the ticks', async () => {
    mockApi({
      batchId: 'b3', total: 2, succeeded: 2, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {},
      results: [{ id: 'q1', outcome: 'succeeded' }, { id: 'r1', outcome: 'succeeded' }],
    });
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    for (const id of ['q1', 'r1']) fireEvent.click(screen.getByTestId(`backup-jobs-table-select-${id}`));
    fireEvent.click(await screen.findByTestId('backup-jobs-bulk-action-stop'));
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '2 stopped' })));
    await waitFor(() => expect(screen.queryByTestId('backup-jobs-bulk')).toBeNull());
    expect((screen.getByTestId('backup-jobs-table-select-q1') as HTMLInputElement).checked).toBe(false);
  });

  it('names the job that was refused, and leaves the ticks of the jobs that were not sent', async () => {
    mockApi({
      batchId: 'b4', total: 2, succeeded: 1, unchanged: 0, skipped: 1, failed: 0, skippedReasons: { NOT_CANCELABLE: 1 },
      results: [{ id: 'q1', outcome: 'succeeded' }, { id: 'r1', outcome: 'skipped', code: 'NOT_CANCELABLE' }],
    });
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    for (const id of ['q1', 'r1', 'c1']) fireEvent.click(screen.getByTestId(`backup-jobs-table-select-${id}`));
    fireEvent.click(await screen.findByTestId('backup-jobs-bulk-action-stop'));
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', detail: expect.stringContaining('(Device r1)') })));
    await waitFor(() => expect(screen.getByTestId('backup-jobs-table-select-q1')).not.toBeChecked());
    // No second try stops a job that has ended.
    expect(screen.getByTestId('backup-jobs-table-select-r1')).not.toBeChecked();
    expect(screen.getByTestId('backup-jobs-table-select-c1')).toBeChecked();
  });

  it('a job that failed to stop stays ticked, and the message says so', async () => {
    mockApi({
      batchId: 'b5', total: 2, succeeded: 1, unchanged: 0, skipped: 0, failed: 1, skippedReasons: {},
      results: [{ id: 'q1', outcome: 'succeeded' }, { id: 'r1', outcome: 'failed' }],
    });
    render(<BackupJobList />);
    await screen.findByTestId('backup-jobs-table-row-q1');
    for (const id of ['q1', 'r1']) fireEvent.click(screen.getByTestId(`backup-jobs-table-select-${id}`));
    fireEvent.click(await screen.findByTestId('backup-jobs-bulk-action-stop'));
    fireEvent.click(await screen.findByTestId('backup-jobs-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: '1 of 2 stopped', detail: '1 could not be changed (Device r1) · The one not done is still selected.',
    })));
    expect(screen.getByTestId('backup-jobs-table-select-r1')).toBeChecked();
    expect(screen.getByTestId('backup-jobs-table-select-q1')).not.toBeChecked();
  });
});
