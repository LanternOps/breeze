import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import { encodeListFilter } from '../shared/list/useListHashState';
import PatchJobDetail from './PatchJobDetail';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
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

/** The list draws its rows as a table and as phone cards; jsdom shows both, so a test reads the table. */
const table = async () => within(await screen.findByTestId('patch-job-detail-results-table'));
const rowNames = async () => (await table()).getAllByTestId(/^patch-job-detail-results-table-row-/).map((row) => row.getAttribute('data-testid')!.replace('patch-job-detail-results-table-row-', ''));

beforeEach(() => window.history.replaceState(null, '', '/patches#jobs&job=job-1'));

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
    const results = await table();
    expect(results.getByRole('link', { name: 'WORKSTATION-1' })).toHaveAttribute('href', '/devices/device-1');
    expect(results.getByRole('link', { name: 'Security Update KB123' })).toHaveAttribute('href', '#patches/patch-1&from-job=job-1');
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

    expect((await table()).getByText('MSI 1603: install failed, insufficient disk space')).toBeInTheDocument();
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

    const results = await table();
    expect(results.getByTestId('patch-job-result-skip-reason-a')).toHaveTextContent(
      'Not sent to the device: the update ring was deleted.',
    );
    expect(results.getByTestId('patch-job-result-skip-reason-b')).toHaveTextContent(
      'Not sent to the device: the update ring was disabled. Enabling the ring does not bring this install back; run it again.',
    );
    expect(results.getByTestId('patch-job-result-skip-reason-c')).toHaveTextContent(
      'Not sent to the device: the update ring had been deleted or disabled.',
    );
    expect(results.getByTestId('patch-job-result-skip-reason-e')).toHaveTextContent(
      'Nothing to install: every pending update on this device is managed by Vendor updates, so no approval is needed.',
    );
    // #11281: no_approved_patches gets a sentence too, not a bare "skipped".
    expect(results.getByTestId('patch-job-result-skip-reason-d')).toHaveTextContent(
      'Nothing to install: no update was pending on this device, or its approvals and the rules of its ring or policy allowed none. Check its pending updates and approvals.',
    );
    // A job that names its updates (an AI-initiated install) says why on the device row.
    expect(results.getByTestId('patch-job-result-skip-reason-f')).toHaveTextContent(
      'None of the updates selected for this job could be installed: they were already installed, replaced by newer ones, or not allowed by the current approvals and rules.',
    );
    expect(results.getByTestId('patch-job-result-skip-reason-g')).toHaveTextContent(
      'The list of updates saved with this job could not be read, so nothing was installed. Create a new job.',
    );
    // #12493: a queued AI install cancelled at delivery because a patch stopped being eligible.
    expect(results.getByTestId('patch-job-result-skip-reason-h')).toHaveTextContent(
      'Not sent to the device: at least one update of this install was already installed, replaced or no longer allowed. Run the install again for the updates that are still needed.',
    );
    // Left out for a decision, which is not the same as nobody having approved it.
    expect(results.getByTestId('patch-job-result-skip-reason-i')).toHaveTextContent('This update was declined. It is not installed unless somebody approves it.');
    expect(results.getByTestId('patch-job-result-skip-reason-j')).toHaveTextContent(
      'Every update that would have been installed was declined or deferred, so nothing was installed.',
    );
    expect(results.getByTestId('patch-job-result-skip-reason-k')).toHaveTextContent('Not sent: the run did not start within 30 minutes of its time, so it was closed.');
    expect(results.getByTestId('patch-job-result-skip-reason-l')).toHaveTextContent("the run ended or was interrupted before it was this device's turn");
    expect(results.getByTestId('patch-job-result-skip-reason-m')).toHaveTextContent('The run started late, and a maintenance window was holding patches back on this device.');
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
      expect((await table()).getByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent(
        'Restart held: the agent is too old to suspend BitLocker. Update the agent, or restart the device without suspending BitLocker.',
      );
    });

    it('says BitLocker could not be suspended', async () => {
      load([patchRow(), holdOnly('bitlocker_suspend_failed')]);
      expect((await table()).getByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent(
        'Restart held: BitLocker could not be suspended, so the device was not restarted.',
      );
    });

    it('says that the install was recorded too late for its restart', async () => {
      load([patchRow(), holdOnly('install_recorded_late')]);
      expect((await table()).getByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent('so the device was not restarted late');
    });

    it('shows a generic line for a reason it does not know', async () => {
      load([patchRow(), holdOnly('something_new')]);
      expect((await table()).getByTestId('patch-job-result-restart-hold-dev-h')).toHaveTextContent(/^Restart held\.$/);
    });

    it('does not list a hold-only summary row as a completed result titled "—", and does not count it', async () => {
      load([patchRow(), holdOnly('bitlocker_suspend_failed')]);
      const results = await table();
      expect(await rowNames()).toEqual(['patch-row']);
      expect(results.getAllByTestId(/^patch-job-result-state-/)).toHaveLength(1);
      expect(screen.getByText('Results (1)')).toBeInTheDocument();
      expect(results.getAllByTestId('patch-job-result-restart-hold-dev-h')).toHaveLength(1);
    });

    it('still names a device whose only row is the hold', async () => {
      load([holdOnly('bitlocker_agent_too_old')]);
      expect((await table()).getByTestId('patch-job-result-restart-hold-dev-h')).toBeInTheDocument();
      const results = await table();
      expect(results.getByRole('link', { name: 'HELD-1' })).toBeInTheDocument();
      expect(results.getByText('No single patch')).toBeInTheDocument();
      expect(results.getByTestId('patch-job-result-state-summary-row')).toHaveTextContent(/^Restart held$/);
    });

    it('renders rows without a reason exactly as before', async () => {
      load([patchRow({ restartHoldReason: null }), patchRow({ id: 'r2', deviceId: 'dev-2', deviceHostname: 'H2' })]);
      await screen.findByText('Results (2)');
      const results = await table();
      expect(results.queryByTestId('patch-job-result-restart-hold-dev-h')).not.toBeInTheDocument();
      expect(results.queryByTestId('patch-job-result-restart-hold-dev-2')).not.toBeInTheDocument();
      expect(results.getAllByText('Security Update KB123')).toHaveLength(2);
    });

    it('keeps the hold on the device, once, whichever of its rows are listed', async () => {
      load([patchRow(), patchRow({ id: 'other', patchId: 'p2', patchTitle: 'Another update', status: 'failed' }), holdOnly('bitlocker_suspend_failed')]);
      expect((await table()).getAllByTestId('patch-job-result-restart-hold-dev-h')).toHaveLength(1);
      fireEvent.change(screen.getByTestId('patch-job-detail-results-filter-search'), { target: { value: 'KB123' } });
      await waitFor(async () => expect(await rowNames()).toEqual(['patch-row']));
      expect((await table()).getAllByTestId('patch-job-result-restart-hold-dev-h')).toHaveLength(1);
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

describe('PatchJobDetail results list', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  const result = (id: string, over: Record<string, unknown> = {}) => ({
    id, deviceId: `dev-${id}`, deviceHostname: `HOST-${id}`, patchId: `patch-${id}`, patchTitle: `Update ${id}`,
    status: 'completed', startedAt: null, completedAt: null, rebootRequired: false, rebootedAt: null, errorMessage: null, ...over,
  });
  const load = (results: unknown[]) => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: { ...JOB_DETAIL, results } }));
    return render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
  };

  it.each([
    ['pending', {}, 'Not sent yet'],
    ['queued', {}, 'Waiting for the device'],
    ['running', {}, 'Installing'],
    ['completed', {}, 'Completed'],
    ['completed', { rebootRequired: true }, 'Completed, restart needed'],
    ['completed', { rebootRequired: true, rebootedAt: '2026-09-01T10:04:00.000Z' }, 'Completed'],
    ['failed', { rebootRequired: true }, 'Failed'],
    ['skipped', { rebootRequired: true, errorMessage: 'declined' }, 'Skipped'],
    ['paused', {}, 'Unknown (paused)'],
  ])('a result that is "%s" %o reads "%s"', async (status, over, words) => {
    load([result('a', { status, ...over })]);
    expect((await table()).getByTestId('patch-job-result-state-a').textContent).toBe(words);
  });

  it('says that the list cannot tell whether a device restarted since, only where one needed a restart', async () => {
    const { unmount } = load([result('a', { rebootRequired: true })]);
    expect(await screen.findByTestId('patch-job-detail-restart-note')).toHaveTextContent('may have restarted since');
    unmount();
    load([result('a')]);
    await table();
    expect(screen.queryByTestId('patch-job-detail-restart-note')).toBeNull();
  });

  it('shows the code of a reason that has no sentence yet, the text of one that is a sentence, and says when there is none', async () => {
    load([
      result('new', { status: 'skipped', errorMessage: 'some_later_code' }),
      result('text', { status: 'skipped', errorMessage: 'Skipped (already_installed)' }),
      result('none', { status: 'skipped' }),
    ]);
    const results = await table();
    expect(results.getByTestId('patch-job-result-skip-reason-new')).toHaveTextContent('Skipped for a reason that has no text here yet: some_later_code');
    expect(results.getByTestId('patch-job-result-skip-reason-text')).toHaveTextContent('Skipped (already_installed)');
    expect(results.getByTestId('patch-job-result-skip-reason-none')).toHaveTextContent('No reason was recorded.');
  });

  it('says in words that a device could not be reached when its install was sent', async () => {
    load([result('a', { status: 'failed', patchId: null, patchTitle: null, errorMessage: 'dispatch_failed: queue closed' })]);
    expect((await table()).getByTestId('patch-job-result-error-a')).toHaveTextContent('Breeze could not start the install on this device: queue closed');
  });

  it('links a device to its patches too, and a result without a patch to none', async () => {
    load([result('a', { patchId: null, patchTitle: null, status: 'skipped', errorMessage: 'declined' })]);
    const results = await table();
    expect(results.getByRole('link', { name: 'Patches of HOST-a' })).toHaveAttribute('href', '/devices/dev-a#patches');
    expect(results.getAllByRole('link')).toHaveLength(2);
  });

  it('lists the failed ones first, whatever the server wrote last', async () => {
    load([result('done'), result('skip', { status: 'skipped' }), result('bad', { status: 'failed' }), result('wait', { status: 'queued' })]);
    expect((await rowNames())[0]).toBe('bad');
  });

  it('the number on a quick filter is of the rows that the search leaves', async () => {
    load([result('a', { status: 'failed' }), result('b', { status: 'failed', deviceHostname: 'SERVER-9' })]);
    await table();
    expect(screen.getByRole('button', { name: /^Failed\b.*2/ })).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('patch-job-detail-results-filter-search'), { target: { value: 'server-9' } });
    fireEvent.click(await screen.findByRole('button', { name: /^Failed\b.*1/ }));
    await waitFor(async () => expect(await rowNames()).toEqual(['b']));
  });

  it('finds rows by device and by patch, and keeps the search in the address', async () => {
    load([result('a'), result('b', { deviceHostname: 'SERVER-9' }), result('c', { patchTitle: 'Browser 9.1' })]);
    await table();
    fireEvent.change(screen.getByTestId('patch-job-detail-results-filter-search'), { target: { value: 'server-9' } });
    await waitFor(async () => expect(await rowNames()).toEqual(['b']));
    expect(window.location.hash).toContain('job.q=server-9');
    fireEvent.change(screen.getByTestId('patch-job-detail-results-filter-search'), { target: { value: 'browser' } });
    await waitFor(async () => expect(await rowNames()).toEqual(['c']));
  });

  it('narrows to the failed ones with one click, which says how many there are', async () => {
    load([result('a'), result('b', { status: 'failed' }), result('c', { status: 'failed' })]);
    await table();
    fireEvent.click(screen.getByRole('button', { name: /^Failed\b.*2/ }));
    await waitFor(async () => expect((await rowNames()).sort()).toEqual(['b', 'c']));
    expect(window.location.hash).toContain('job.filters=');
  });

  it('the number on a quick filter is what a press shows, also when another state is chosen', async () => {
    window.history.replaceState(null, '', `/patches#jobs&job=job-1&job.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'state', operator: 'equals', value: 'completed' }] })}`);
    load([result('a'), result('b', { status: 'failed' }), result('c', { status: 'failed' }), result('d', { status: 'skipped' })]);
    await waitFor(async () => expect(await rowNames()).toEqual(['a']));
    for (const [name, rows] of [['Failed', ['b', 'c']], ['Skipped', ['d']]] as const) {
      const chip = screen.getByRole('button', { name: new RegExp(`^${name}\\b.*${rows.length}`) });
      fireEvent.click(chip);
      await waitFor(async () => expect((await rowNames()).sort()).toEqual([...rows]));
    }
  });

  it('the number on a quick filter counts what is left beside a group of the advanced filter', async () => {
    const state = (value: string) => ({ field: 'state', operator: 'equals' as const, value });
    window.history.replaceState(null, '', `/patches#jobs&job=job-1&job.filters=${encodeListFilter({ operator: 'AND', conditions: [{ operator: 'OR', conditions: [state('completed'), state('failed')] }] })}`);
    load([result('a'), result('b', { status: 'failed' }), result('c', { status: 'skipped' }), result('d', { status: 'skipped' })]);
    await waitFor(async () => expect((await rowNames()).sort()).toEqual(['a', 'b']));
    // The group stays when a chip is pressed, so no skipped result would be listed.
    expect(screen.getByRole('button', { name: /^Skipped\b/ })).not.toHaveTextContent('2');
    fireEvent.click(screen.getByRole('button', { name: /^Failed\b.*1/ }));
    await waitFor(async () => expect(await rowNames()).toEqual(['b']));
  });

  it('"Restart held" finds a device whose hold stands beside a failed update', async () => {
    window.history.replaceState(null, '', `/patches#jobs&job=job-1&job.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'state', operator: 'equals', value: 'restartHeld' }] })}`);
    load([
      result('a', { status: 'failed', deviceId: 'dev-1' }),
      result('sum', { deviceId: 'dev-1', patchId: null, patchTitle: null, restartHoldReason: 'agent_too_old' }),
      result('only', { deviceId: 'dev-2', patchId: null, patchTitle: null, restartHoldReason: 'agent_too_old' }),
      result('free', { deviceId: 'dev-3' }),
    ]);
    await waitFor(async () => expect((await rowNames()).sort()).toEqual(['a', 'only']));
  });

  it('draws one page of a job with many results', async () => {
    load(Array.from({ length: 120 }, (_, i) => result(String(i))));
    expect(await rowNames()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('patch-job-detail-results-pager-next'));
    await waitFor(() => expect(window.location.hash).toContain('job.page=2'));
    expect(await rowNames()).toHaveLength(50);
  });

  it('opens on the page and the search of its address', async () => {
    window.history.replaceState(null, '', '/patches#jobs&job=job-1&job.q=HOST-2');
    load([result('1'), result('2')]);
    await waitFor(async () => expect(await rowNames()).toEqual(['2']));
  });
});

describe('PatchJobDetail while the job is still going on', () => {
  const RUNNING = { ...JOB_DETAIL, status: 'running', completedAt: null, results: [{ ...JOB_DETAIL.results[0], status: 'running', rebootRequired: false }] };
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const visibility = (state: DocumentVisibilityState) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const stateText = async () => (await table()).getByTestId('patch-job-result-state-result-1').textContent;
  beforeEach(() => {
    fetchMock.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(makeJsonResponse({ data: RUNNING }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is read again until it has ended', async () => {
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    expect(await stateText()).toBe('Installing');
    fetchMock.mockResolvedValue(makeJsonResponse({ data: JOB_DETAIL }));
    await wait(30_000);
    expect(await stateText()).toBe('Completed');
    await wait(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits for a read that is on its way before the next one', async () => {
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    await table();
    let answer: (value: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await wait(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { answer(makeJsonResponse({ data: RUNNING })); });
    await wait(29_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await wait(1_500);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('is not read while the browser tab is hidden, and at once when it is back', async () => {
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    await table();
    act(() => visibility('hidden'));
    await wait(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    act(() => visibility('visible'));
    await wait(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a failed read keeps the results under a notice, and the next one takes it away', async () => {
    render(<PatchJobDetail jobId="job-1" onClose={vi.fn()} />);
    await table();
    fetchMock.mockResolvedValue(makeJsonResponse({}, false, 500));
    await wait(30_000);
    expect(await screen.findByTestId('patch-job-detail-stale')).toHaveTextContent('could not be refreshed');
    expect(await stateText()).toBe('Installing');
    fetchMock.mockResolvedValue(makeJsonResponse({ data: JOB_DETAIL }));
    await wait(30_000);
    expect(screen.queryByTestId('patch-job-detail-stale')).toBeNull();
    expect(await stateText()).toBe('Completed');
  });
});
