import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import PatchJobDetail from './PatchJobDetail';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const JOB_DETAIL = {
  id: 'job-1',
  name: 'AI-initiated patch install',
  status: 'completed',
  scheduledAt: '2026-09-01T10:00:00.000Z',
  startedAt: '2026-09-01T10:01:00.000Z',
  completedAt: '2026-09-01T10:05:00.000Z',
  createdByName: 'Ada Lovelace',
  results: [
    {
      id: 'result-1',
      deviceId: 'device-1',
      deviceHostname: 'WORKSTATION-1',
      patchId: 'patch-1',
      patchTitle: 'Security Update KB123',
      status: 'completed',
      startedAt: '2026-09-01T10:01:00.000Z',
      completedAt: '2026-09-01T10:03:00.000Z',
      rebootRequired: true,
      rebootedAt: '2026-09-01T10:04:00.000Z',
      errorMessage: null,
    },
  ],
};

describe('PatchJobDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches and renders job details with per-device results', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: JOB_DETAIL }));

    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/patches/jobs/job-1'));

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByTestId('patch-job-detail-results')).toBeInTheDocument();
    expect(screen.getByText('WORKSTATION-1')).toBeInTheDocument();
    expect(screen.getByText('Security Update KB123')).toBeInTheDocument();
  });

  it('surfaces the per-device error message for a failed result', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({
      data: {
        ...JOB_DETAIL,
        results: [{
          id: 'result-2',
          deviceId: 'device-2',
          deviceHostname: 'WORKSTATION-2',
          patchId: 'patch-1',
          patchTitle: 'Security Update KB123',
          status: 'failed',
          startedAt: '2026-09-01T10:01:00.000Z',
          completedAt: '2026-09-01T10:02:00.000Z',
          rebootRequired: false,
          rebootedAt: null,
          errorMessage: 'MSI 1603: install failed, insufficient disk space',
        }],
      },
    }));

    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);

    expect(await screen.findByText('MSI 1603: install failed, insufficient disk space')).toBeInTheDocument();
  });

  it('explains a device skipped because its update ring was deleted (#8909)', async () => {
    const skipped = (id: string, errorMessage: string) => ({
      id,
      deviceId: `device-${id}`,
      deviceHostname: `HOST-${id}`,
      patchId: null,
      patchTitle: null,
      status: 'skipped',
      startedAt: '2026-09-01T10:01:00.000Z',
      completedAt: '2026-09-01T10:01:00.000Z',
      rebootRequired: false,
      rebootedAt: null,
      errorMessage,
    });
    fetchMock.mockResolvedValue(makeJsonResponse({
      data: {
        ...JOB_DETAIL,
        status: 'cancelled',
        results: [
          skipped('a', 'ring_deleted'),
          skipped('b', 'ring_disabled'),
          skipped('c', 'ring_unavailable'),
          skipped('d', 'no_approved_patches'),
          skipped('e', 'all_managed_by_vendor_updates'),
          skipped('f', 'requested_patches_not_eligible'),
          skipped('g', 'invalid_patch_ids'),
          skipped('h', 'requested_patches_no_longer_eligible'),
          skipped('i', 'declined'),
          skipped('j', 'all_patches_left_out_by_decision'),
          skipped('k', 'run_not_started_in_time'),
          skipped('l', 'run_stopped_before_device'),
          skipped('m', 'maintenance_window'),
        ],
      },
    }));

    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);

    expect(await screen.findByTestId('patch-job-result-skip-reason-a')).toHaveTextContent(
      'Cancelled before dispatch: the update ring was deleted.',
    );
    expect(screen.getByTestId('patch-job-result-skip-reason-b')).toHaveTextContent(
      'Cancelled before dispatch: the update ring was disabled.',
    );
    expect(screen.getByTestId('patch-job-result-skip-reason-c')).toHaveTextContent(
      'Skipped: the update ring was deleted or disabled before this device was dispatched.',
    );
    expect(screen.getByTestId('patch-job-result-skip-reason-e')).toHaveTextContent(
      'every pending update on this device is managed by Vendor updates',
    );
    // #11281: no_approved_patches gets a sentence too, not a bare "skipped".
    expect(screen.getByTestId('patch-job-result-skip-reason-d')).toHaveTextContent(
      'Skipped: none of the pending updates on this device are approved.',
    );
    // A job that names its updates (an AI-initiated install) says why on the device row.
    expect(screen.getByTestId('patch-job-result-skip-reason-f')).toHaveTextContent(
      'Skipped: none of the updates selected for this job can be installed on this device under its current update policy.',
    );
    expect(screen.getByTestId('patch-job-result-skip-reason-g')).toHaveTextContent(
      'Skipped: the list of updates selected for this job was not valid, so nothing was installed.',
    );
    // #12493: a queued AI install cancelled at delivery because a patch stopped being eligible.
    expect(screen.getByTestId('patch-job-result-skip-reason-h')).toHaveTextContent(
      'Cancelled before delivery: at least one of the updates selected for this job is no longer eligible on this device. Run the install again to install the ones that still are.',
    );
    // Left out for a decision, which is not the same as nobody having approved it.
    expect(screen.getByTestId('patch-job-result-skip-reason-i')).toHaveTextContent('Skipped: somebody declined this patch.');
    expect(screen.getByTestId('patch-job-result-skip-reason-j')).toHaveTextContent(
      'Skipped: every update for this device was declined or deferred by somebody, so nothing was installed.',
    );
    expect(screen.getByTestId('patch-job-result-skip-reason-k')).toHaveTextContent('the run did not start within 30 minutes of its time');
    expect(screen.getByTestId('patch-job-result-skip-reason-l')).toHaveTextContent("the run ended or was interrupted before it was this device's turn");
    expect(screen.getByTestId('patch-job-result-skip-reason-m')).toHaveTextContent('a maintenance window was holding patches back');
  });

  it('shows an empty-results message when the job has no per-device results', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: { ...JOB_DETAIL, results: [] } }));

    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);

    expect(await screen.findByTestId('patch-job-detail-results-empty')).toBeInTheDocument();
  });

  it('shows a not-found message on 404', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Patch job not found' }, false, 404));

    render(<PatchJobDetail jobId="missing-job" onClose={vi.fn()} />);

    expect(await screen.findByTestId('patch-job-detail-not-found')).toBeInTheDocument();
  });

  it('shows a retryable error on a server failure', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));

    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);

    expect(await screen.findByTestId('patch-job-detail-error')).toBeInTheDocument();

    fetchMock.mockResolvedValue(makeJsonResponse({ data: JOB_DETAIL }));
    fireEvent.click(screen.getByTestId('patch-job-detail-error-retry'));

    await waitFor(() => expect(screen.queryByTestId('patch-job-detail-error')).not.toBeInTheDocument());
  });

  it('calls onClose when the drawer close button is activated', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: JOB_DETAIL }));
    const onClose = vi.fn();

    render(<PatchJobDetail jobId="job-1" onClose={onClose} />);
    await screen.findByText('Ada Lovelace');

    fireEvent.keyDown(screen.getByTestId('patch-job-detail-drawer-backdrop'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  describe('held restart (#13204)', () => {
    const patchRow = (over: Record<string, unknown> = {}) => ({
      ...JOB_DETAIL.results[0],
      id: 'patch-row',
      deviceId: 'dev-h',
      deviceHostname: 'HELD-1',
      rebootRequired: false,
      rebootedAt: null,
      ...over,
    });
    const holdOnly = (reason: unknown, over: Record<string, unknown> = {}) => ({
      id: 'summary-row',
      deviceId: 'dev-h',
      deviceHostname: 'HELD-1',
      patchId: null,
      patchTitle: null,
      status: 'completed',
      startedAt: '2026-09-01T10:04:00.000Z',
      completedAt: '2026-09-01T10:04:00.000Z',
      rebootRequired: false,
      rebootedAt: null,
      errorMessage: null,
      restartHoldReason: reason,
      ...over,
    });
    const load = (results: unknown[]) => {
      fetchMock.mockResolvedValue(makeJsonResponse({ data: { ...JOB_DETAIL, results } }));
      render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    };

    it('says the agent is too old to suspend BitLocker', async () => {
      load([patchRow(), holdOnly('bitlocker_agent_too_old')]);
      expect(await screen.findByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent(
        'Restart held: the agent is too old to suspend BitLocker. Update the agent, or restart the device without suspending BitLocker.',
      );
    });

    it('says BitLocker could not be suspended', async () => {
      load([patchRow(), holdOnly('bitlocker_suspend_failed')]);
      expect(await screen.findByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent(
        'Restart held: BitLocker could not be suspended, so the device was not restarted.',
      );
    });

    it('says that the install was recorded too late for its restart', async () => {
      load([patchRow(), holdOnly('install_recorded_late')]);
      expect(await screen.findByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent('so the device was not restarted late');
    });

    it('shows a generic line for a reason it does not know', async () => {
      load([patchRow(), holdOnly('something_new')]);
      expect(await screen.findByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent(/^Restart held\.$/);
    });

    it('does not list a hold-only summary row as a completed result titled "—", and does not count it', async () => {
      load([patchRow(), holdOnly('bitlocker_suspend_failed')]);
      await screen.findByTestId('patch-job-result-restart-hold-dev-h');
      expect(screen.queryByText('—')).not.toBeInTheDocument();
      expect(screen.getAllByText('completed')).toHaveLength(1);
      expect(screen.getByText('Device results (1)')).toBeInTheDocument();
      expect(screen.getAllByTestId('patch-job-result-restart-hold-dev-h')).toHaveLength(1);
    });

    it('still names a device whose only row is the hold', async () => {
      load([holdOnly('bitlocker_agent_too_old')]);
      expect(await screen.findByTestId('patch-job-result-restart-hold-dev-h')).toBeInTheDocument();
      expect(screen.getByText('HELD-1')).toBeInTheDocument();
      expect(screen.queryByText('—')).not.toBeInTheDocument();
      expect(screen.queryByText('completed')).not.toBeInTheDocument();
    });

    it('renders rows without a reason exactly as before', async () => {
      load([patchRow({ restartHoldReason: null }), patchRow({ id: 'r2', deviceId: 'dev-2', deviceHostname: 'H2' })]);
      await screen.findByText('Device results (2)');
      expect(screen.queryByTestId('patch-job-result-restart-hold-dev-h')).not.toBeInTheDocument();
      expect(screen.queryByTestId('patch-job-result-restart-hold-dev-2')).not.toBeInTheDocument();
      expect(screen.getAllByText('Security Update KB123')).toHaveLength(2);
    });
  });
});

describe('PatchJobDetail reads that fail', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it('no access says so, without Retry', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({}, false, 403));
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    expect(await screen.findByTestId('patch-job-detail-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('patch-job-detail-error-retry')).toBeNull();
  });

  it.each([
    ['without a job', {}],
    ['without its results', { data: { ...JOB_DETAIL, results: undefined } }],
  ])('an answer %s is a failed read, not an empty panel', async (_name, body) => {
    fetchMock.mockResolvedValue(makeJsonResponse(body));
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    expect(await screen.findByTestId('patch-job-detail-error-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-job-detail-results-empty')).toBeNull();
  });

  it('a job that does not exist offers no Retry', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({}, false, 404));
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    expect(await screen.findByTestId('patch-job-detail-not-found')).toHaveTextContent('This patch job could not be found.');
    expect(screen.queryByTestId('patch-job-detail-error')).toBeNull();
  });
});
