import { act, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceBackupTab from './DeviceBackupTab';
import { fetchWithAuth } from '../../stores/auth';

// #13805: the device Backup tab misreported a running, resuming backup.

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => ['devices:execute', 'backup:read'].includes(`${resource}:${action}`) }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./BackupVerificationTab', () => ({ default: () => <div>Verification stub</div> }));
vi.mock('./DeviceVaultStatus', () => ({ default: () => <div>Vault stub</div> }));
vi.mock('../shared/AlphaBadge', () => ({ default: () => <span>Alpha</span> }));
vi.mock('./ExternalBackupCard', () => ({
  default: ({ onPresenceChange }: { onPresenceChange?: (p: boolean) => void }) => {
    onPresenceChange?.(false);
    return null;
  },
}));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const NOW = new Date('2026-12-11T12:00:00.000Z');
const GIB = 1024 ** 3;

// A run 17 hours into checking data a resumed snapshot already uploaded:
// nothing transferred yet, 120 GiB checked.
const checkPassJob = {
  id: 'job-running',
  deviceId: 'device-1',
  type: 'file',
  status: 'running',
  startedAt: '2026-12-10T19:00:00.000Z',
  completedAt: null,
  totalSize: 1.78 * 1024 * 1024 * GIB,
  transferredSize: 0,
  verifiedSize: 120 * GIB,
  verifiedFiles: 48_210,
  errorCount: 0,
  errorLog: null,
  failureCategory: null,
  failureCause: null,
  failureSummary: null,
};

const scanWarnings = [
  'walk error for C:\\Data\\locked-folder: Access is denied.',
  'walk error for C:\\Data\\other-folder: Access is denied.',
];
const failedJob = {
  id: 'job-failed',
  deviceId: 'device-1',
  type: 'file',
  status: 'failed',
  startedAt: '2026-12-09T19:00:00.000Z',
  completedAt: '2026-12-10T01:00:00.000Z',
  totalSize: null,
  errorCount: 0,
  errorLog: [...scanWarnings, 'file upload failed: storage session: renew rejected with status 410'].join('\n'),
  failureCategory: 'storage',
  failureCause: 'storage_session_expired',
  failureSummary: 'file upload failed: storage session: renew rejected with status 410',
};

const activeFromJob = (job: typeof checkPassJob) => ({
  id: job.id,
  status: job.status,
  backupMode: 'file',
  backupType: 'file',
  createdAt: job.startedAt,
  startedAt: job.startedAt,
  totalSize: job.totalSize,
  transferredSize: job.transferredSize,
  verifiedSize: job.verifiedSize,
  verifiedFiles: job.verifiedFiles,
  fileCount: 0,
  totalFiles: 900_000,
  lastProgressAt: '2026-12-11T11:59:50.000Z',
  lastKeepaliveAt: '2026-12-11T11:59:50.000Z',
  resumedAt: '2026-12-10T19:00:10.000Z',
});

function mockTab({ status, jobs }: { status: Record<string, unknown>; jobs: unknown[] }) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/backup/status/device-1') return json({ data: { protected: true, ...status } });
    if (url === '/backup/jobs?deviceId=device-1&limit=21') return json({ data: jobs });
    if (url === '/backup/snapshots?deviceId=device-1') return json({ data: [] });
    return json({}, false, 404);
  });
}

// Flush fetch → json → setState without timer-based helpers, which do not
// compose with fake timers.
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await act(async () => { await Promise.resolve(); });
};

const historyRows = () => {
  const card = screen.getByText('Job History').parentElement as HTMLElement;
  return within(card).getAllByRole('row').slice(1);
};
const rowFor = (jobId: string) => {
  const row = historyRows().find((r) => r.getAttribute('data-job-id') === jobId);
  if (!row) throw new Error(`no history row for ${jobId}`);
  return row;
};

describe('DeviceBackupTab accuracy (#13805)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['scanning', 'Scanning files'],
    ['waiting_for_previous_writer', 'up to 5 min left'],
  ])('shows %s in the status header even when history is unavailable', async (phase, label) => {
    const lastJob = { ...checkPassJob, phase, writerWaitUntil: '2026-12-11T12:05:00.000Z' };
    mockTab({ status: { lastJob }, jobs: [] });
    render(<DeviceBackupTab deviceId="device-1" />);
    await flush();
    expect(screen.getByText(label, { exact: false })).toBeVisible();
  });

  describe('1. offline message', () => {
    it('does not call an updating device offline', async () => {
      mockTab({ status: { lastJob: null, activeJobs: [] }, jobs: [] });
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="updating" />);
      await flush();

      expect(screen.queryByText(/Device is offline/)).toBeNull();
      // The API still refuses to start a backup unless the device is online,
      // so the button stays disabled, with a reason that does not say offline.
      const run = screen.getByRole('button', { name: /Run backup now/i });
      expect(run).toBeDisabled();
      expect(run.getAttribute('title')).toBe(
        "Backups start only when the device's status is Online. Try again when it is.",
      );
    });

    it('still shows the offline message for an offline device', async () => {
      mockTab({ status: { lastJob: null, activeJobs: [] }, jobs: [] });
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="offline" />);
      await flush();

      expect(screen.getByText('Device is offline. Backups require a connected agent.')).toBeTruthy();
    });
  });

  describe('3. running row', () => {
    it('shows elapsed time that keeps counting, and the checked amount as its size', async () => {
      mockTab({
        status: { lastJob: checkPassJob, lastFinishedJob: null, activeJobs: [activeFromJob(checkPassJob)] },
        jobs: [checkPassJob],
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const row = rowFor('job-running');
      expect(within(row).getByTestId('backup-job-duration').textContent).toBe('17h 0m');
      expect(within(row).getByTestId('backup-job-size').textContent).toBe('120 GB checked');

      await act(async () => {
        vi.advanceTimersByTime(61_000);
      });
      expect(within(rowFor('job-running')).getByTestId('backup-job-duration').textContent).toBe('17h 1m');
    });

    it('shows 0s, not a dash, when the browser clock is a little behind the server', async () => {
      const justStarted = { ...checkPassJob, startedAt: new Date(NOW.getTime() + 5_000).toISOString() };
      mockTab({ status: { lastJob: justStarted, activeJobs: [] }, jobs: [justStarted] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      expect(within(rowFor('job-running')).getByTestId('backup-job-duration').textContent).toBe('0s');
    });

    it('shows the bytes processed so far once the run is uploading', async () => {
      const uploading = { ...checkPassJob, transferredSize: 5 * GIB };
      mockTab({ status: { lastJob: uploading, activeJobs: [] }, jobs: [uploading] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      expect(within(rowFor('job-running')).getByTestId('backup-job-size').textContent).toBe('5.00 GB');
    });

    it('keeps a dash for a pending job', async () => {
      const pending = { ...checkPassJob, status: 'pending', startedAt: null, transferredSize: null, verifiedSize: null };
      mockTab({ status: { lastJob: pending, activeJobs: [] }, jobs: [pending] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const row = rowFor('job-running');
      expect(within(row).getByTestId('backup-job-size').textContent).toBe('-');
      expect(within(row).getByTestId('backup-job-duration').textContent).toBe('-');
    });
  });

  describe('4. failure reason', () => {
    it('shows the helper detail on the failed job and its latest-run banner', async () => {
      const job = { ...failedJob, errorLog: 'Session ended', failureSummary: 'Session ended', errorDetail: 'Job detail' };
      mockTab({ status: { lastJob: job }, jobs: [job] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();
      expect(within(rowFor('job-failed')).getByTestId('backup-job-error-details').textContent).toContain('Job detail');
      expect(screen.getByTestId('backup-last-job-diagnostic').textContent).toContain('Job detail');
    });

    it('shows the failure summary after the category chip and keeps scan warnings behind details', async () => {
      mockTab({ status: { lastJob: failedJob, lastFinishedJob: failedJob }, jobs: [failedJob] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const row = rowFor('job-failed');
      const summary = within(row).getByTestId('backup-job-error-summary');
      // Whole, not cut to 57 characters like raw log text.
      expect(summary.textContent).toBe('file upload failed: storage session: renew rejected with status 410');
      expect(summary.textContent).not.toContain('walk error');

      // The chip comes first, then the reason.
      const chip = within(row).getByTestId('backup-failure-category');
      expect(chip.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const details = within(row).getByTestId('backup-job-error-details');
      expect(details.tagName).toBe('DETAILS');
      expect(details.hasAttribute('open')).toBe(false);
      expect(details.textContent).toContain(scanWarnings[0]);
    });
    it('shows a degraded run\'s reason without a details control when the log is that one line', async () => {
      const degraded = {
        ...failedJob,
        id: 'job-degraded',
        status: 'completed_with_errors',
        errorCount: 2,
        errorLog: '2 files could not be read',
        failureCategory: 'source_access',
        failureCause: null,
        failureSummary: '2 files could not be read',
      };
      mockTab({ status: { lastJob: degraded, lastFinishedJob: degraded }, jobs: [degraded] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const row = rowFor('job-degraded');
      expect(within(row).getByTestId('backup-job-error-summary').textContent).toBe('2 files could not be read');
      expect(within(row).queryByTestId('backup-job-error-details')).toBeNull();
    });

    it('keeps the raw-log fallback on an older API that sends no failureSummary', async () => {
      const legacy = { ...failedJob, failureSummary: undefined };
      mockTab({ status: { lastJob: legacy }, jobs: [legacy] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const row = rowFor('job-failed');
      expect(within(row).getByTestId('backup-job-error-summary').textContent).toMatch(/^walk error for [\s\S]*\.\.\.$/);
      expect(within(row).queryByTestId('backup-job-error-details')).toBeNull();
    });
  });

  describe('5. Run backup now', () => {
    it.each(['running', 'pending'] as const)('is disabled with a reason while a backup is %s', async (status) => {
      const active = { ...activeFromJob(checkPassJob), status };
      mockTab({ status: { lastJob: null, activeJobs: [active] }, jobs: [] });
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="online" />);
      await flush();

      const run = screen.getByRole('button', { name: /Run backup now/i });
      expect(run).toBeDisabled();
      expect(run.getAttribute('title')).toBe('A backup is already queued or running for this device.');
      // Drawn as disabled the way DESIGN.md specifies for a primary button.
      expect(run.className).toContain('disabled:opacity-50');
      expect(run.className).toContain('disabled:cursor-not-allowed');
    });

    it('is disabled from the job list when an older API sends no activeJobs', async () => {
      mockTab({ status: { lastJob: checkPassJob }, jobs: [checkPassJob] });
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="online" />);
      await flush();

      expect(screen.getByRole('button', { name: /Run backup now/i })).toBeDisabled();
    });

    it('does not call a refusal for a device that is not online "already running"', async () => {
      mockTab({ status: { lastJob: failedJob, lastFinishedJob: failedJob, activeJobs: [] }, jobs: [failedJob] });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/backup/jobs/run/device-1') {
          return json({ error: 'Device is updating, cannot execute backup' }, false, 409);
        }
        return base(input, init);
      });
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="online" />);
      await flush();

      await act(async () => {
        screen.getByRole('button', { name: /Run backup now/i }).click();
      });
      await flush();

      expect(screen.queryByText('A backup is already running for this device.')).toBeNull();
      expect(screen.getByText('Device is updating, cannot execute backup')).toBeTruthy();
    });

    it('says it in the language of the person when the refusal has the code for it', async () => {
      mockTab({ status: { lastJob: failedJob, lastFinishedJob: failedJob, activeJobs: [] }, jobs: [failedJob] });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input) === '/backup/jobs/run/device-1'
        ? json({ code: 'offline', error: 'Device is updating, cannot execute backup' }, false, 409)
        : base(input, init)));
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="online" />);
      await flush();
      await act(async () => {
        screen.getByRole('button', { name: /Run backup now/i }).click();
      });
      await flush();

      expect(screen.getByText("Backups start only when the device's status is Online. Try again when it is.")).toBeTruthy();
      expect(screen.queryByText(/cannot execute backup/)).toBeNull();
    });

    it('is enabled for an online, protected device with no backup in flight', async () => {
      mockTab({ status: { lastJob: failedJob, lastFinishedJob: failedJob, activeJobs: [] }, jobs: [failedJob] });
      render(<DeviceBackupTab deviceId="device-1" deviceStatus="online" />);
      await flush();

      expect(screen.getByRole('button', { name: /Run backup now/i })).not.toBeDisabled();
    });
  });

  describe('6. Last backup', () => {
    it('reports the newest finished run, not the running one', async () => {
      mockTab({
        status: { lastJob: checkPassJob, lastFinishedJob: failedJob, activeJobs: [activeFromJob(checkPassJob)] },
        jobs: [checkPassJob, failedJob],
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const chip = screen.getByTestId('device-backup-last-backup');
      expect(chip.textContent).toContain('Failed');
      expect(chip.textContent).not.toContain('Running');
      expect(within(chip).getByTestId('device-backup-last-backup-ended').textContent).toMatch(/^ended /);
    });

    it('says so when no run has finished yet', async () => {
      mockTab({
        status: { lastJob: checkPassJob, lastFinishedJob: null, activeJobs: [activeFromJob(checkPassJob)] },
        jobs: [checkPassJob],
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const chip = screen.getByTestId('device-backup-last-backup');
      expect(chip.textContent).toContain('No finished backup yet');
      expect(chip.textContent).not.toContain('Running');
    });

    it('on an older API, uses a finished lastJob when the job list did not load, never "none finished"', async () => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/status/device-1') return json({ data: { protected: true, lastJob: failedJob } });
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return json({}, false, 500);
        if (url === '/backup/snapshots?deviceId=device-1') return json({ data: [] });
        return json({}, false, 404);
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const chip = screen.getByTestId('device-backup-last-backup');
      expect(chip.textContent).toContain('Failed');
      expect(chip.textContent).not.toContain('No finished backup yet');
    });

    it('on an older API, passes over a skipped scheduled occurrence but keeps a run a user cancelled', async () => {
      const skipped = {
        ...failedJob,
        id: 'job-skipped',
        status: 'cancelled',
        startedAt: null,
        completedAt: '2026-12-11T03:00:00.000Z',
        errorLog: 'Skipped: the previous backup of this selection was still running (started 2026-12-10T19:00:00.000Z) when this one was scheduled. It keeps running, and the next scheduled backup runs as usual.',
        failureCategory: 'cancelled',
        failureCause: null,
        failureSummary: null,
      };
      mockTab({ status: { lastJob: skipped }, jobs: [checkPassJob, skipped, failedJob] });
      const { unmount } = render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      let chip = screen.getByTestId('device-backup-last-backup');
      expect(chip.textContent).toContain('Failed');
      expect(chip.textContent).not.toContain('Cancelled');
      unmount();

      const userCancelled = { ...skipped, id: 'job-user-cancelled', errorLog: 'Cancelled by user' };
      mockTab({ status: { lastJob: checkPassJob }, jobs: [checkPassJob, userCancelled, failedJob] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      chip = screen.getByTestId('device-backup-last-backup');
      expect(chip.textContent).toContain('Cancelled');
    });

    it('falls back to the newest finished job in the list on an older API', async () => {
      mockTab({ status: { lastJob: checkPassJob }, jobs: [checkPassJob, failedJob] });
      render(<DeviceBackupTab deviceId="device-1" />);
      await flush();

      const chip = screen.getByTestId('device-backup-last-backup');
      expect(chip.textContent).toContain('Failed');
      expect(chip.textContent).not.toContain('Running');
    });
  });
});
