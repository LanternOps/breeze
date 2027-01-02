import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceBackupTab from './DeviceBackupTab';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const scrollWithinNearest = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('./BackupVerificationTab', () => ({
  default: ({ timezone }: { timezone?: string }) => <div data-testid="verification-stub" data-zone={timezone}>Verification stub</div>,
}));

vi.mock('./DeviceVaultStatus', () => ({
  default: () => <div>Vault stub</div>,
}));

vi.mock('../shared/AlphaBadge', () => ({
  default: () => <span>Alpha</span>,
}));

let externalPresent = true;
vi.mock('./ExternalBackupCard', () => ({
  default: ({ onPresenceChange }: { onPresenceChange?: (p: boolean) => void }) => {
    onPresenceChange?.(externalPresent);
    return externalPresent ? <div data-testid="stub-external-backup" /> : null;
  },
}));

/** Reads backups and runs commands; a test about less or more rights says so, and sets this back. */
const commandsToo = vi.hoisted(() => (resource: string, action: string) => ['devices:execute', 'backup:read'].includes(`${resource}:${action}`));
const can = vi.hoisted(() => vi.fn<(resource: string, action: string) => boolean>());
beforeEach(() => { can.mockImplementation(commandsToo); });
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can }) }));
vi.mock('./SeedSeriesRow', () => ({
  SeedSeriesRow: ({ series, canExecute }: { series: { id: string }; canExecute: boolean }) => (
    <div data-testid="mock-series">{series.id} {canExecute ? 'control' : 'read'}</div>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('DeviceBackupTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    externalPresent = true;

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastSuccessAt: '2026-03-30T01:00:00Z',
            nextScheduledAt: '2026-04-01T01:00:00Z',
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              deviceId: 'device-1',
              type: 'file',
              status: 'completed',
              startedAt: '2026-03-30T00:00:00Z',
              completedAt: '2026-03-30T00:10:00Z',
              totalSize: 1024,
              errorCount: 0,
            },
          ],
        });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              deviceId: 'device-1',
              label: 'Nightly Snapshot',
              createdAt: '2026-03-30T00:00:00Z',
              sizeBytes: 1024,
              fileCount: 3,
              location: 'snapshots/provider-snap-1',
              expiresAt: '2026-04-30T00:00:00Z',
              legalHold: false,
              legalHoldReason: null,
              isImmutable: false,
              immutableUntil: null,
              immutabilityEnforcement: null,
              requestedImmutabilityEnforcement: null,
              immutabilityFallbackReason: null,
            },
          ],
        });
      }

      if (url === '/backup/snapshots/snap-1/legal-hold' && method === 'POST') {
        return makeJsonResponse({
          id: 'snap-1',
          deviceId: 'device-1',
          label: 'Nightly Snapshot',
          createdAt: '2026-03-30T00:00:00Z',
          sizeBytes: 1024,
          fileCount: 3,
          location: 'snapshots/provider-snap-1',
          expiresAt: '2026-04-30T00:00:00Z',
          legalHold: true,
          legalHoldReason: 'Litigation hold',
          isImmutable: false,
          immutableUntil: null,
          immutabilityEnforcement: null,
          requestedImmutabilityEnforcement: null,
          immutabilityFallbackReason: null,
        });
      }

      return makeJsonResponse({}, false, 404);
    });
  });

  it('adds an Integrity column with a badge per restore point (#9626)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots?deviceId=device-1') {
        const payload = await (await base(input, init)).json();
        return makeJsonResponse({ data: payload.data.map((row: object) => ({ ...row, integrityStatus: 'attested', coverageKind: 'seed_checkpoint' })) });
      }
      return base(input, init);
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    await screen.findByText('Restore Points');
    const table = (await screen.findByRole('columnheader', { name: 'Integrity' })).closest('table')!;
    expect(within(table).getByText('Incomplete backup')).toBeTruthy();
    expect(within(table).getByTestId('snapshot-integrity-badge').textContent).toBe('Verified');
  });

  it('shows restore-point protection controls for the selected snapshot', async () => {
    render(<DeviceBackupTab deviceId="device-1" />);

    await screen.findByText('Restore Points');
    expect(screen.getByText('Protection Controls')).toBeTruthy();
    expect(screen.getAllByText('Nightly Snapshot').length).toBeGreaterThan(0);
    const jobHistoryHeading = screen.getByText('Job History');
    const jobHistoryCard = jobHistoryHeading.parentElement;
    const jobHistoryTable = jobHistoryCard?.querySelector('table');

    expect(jobHistoryTable).toBeTruthy();
    expect(within(jobHistoryTable as HTMLTableElement).getByText('1.00 KB')).toBeTruthy();
  });

  it('applies legal hold from the device tab', async () => {
    render(<DeviceBackupTab deviceId="device-1" />);

    await screen.findByText('Protection Controls');
    fireEvent.change(screen.getByPlaceholderText(/Reason for applying or releasing protection/i), {
      target: { value: 'Litigation hold' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Apply legal hold/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/snapshots/snap-1/legal-hold',
      expect.objectContaining({ method: 'POST' }),
    ));
    expect(await screen.findByText(/Legal hold applied to the selected restore point/i)).toBeTruthy();
  });

  describe('protection of a restore point', () => {
    const open = async (extra: object, answer: Response = makeJsonResponse({})) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/backup/snapshots?deviceId=device-1') {
          const payload = await (await base(input, init)).json();
          return makeJsonResponse({ data: payload.data.map((row: object) => ({ ...row, ...extra })) });
        }
        return init?.method ? answer : base(input, init);
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      await screen.findByText('Protection Controls');
      fireEvent.change(screen.getByPlaceholderText(/Reason for applying or releasing protection/i), { target: { value: ' Case 7 ' } });
    };
    const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method)
      .map(([url, init]) => [url, init!.method, JSON.parse(String(init!.body))]);
    const APP = { isImmutable: true, immutableUntil: '2027-04-30T00:00:00.000Z', immutabilityEnforcement: 'application' };

    it.each([
      ['Release legal hold', { legalHold: true }, ['/backup/snapshots/snap-1/legal-hold', 'DELETE', { reason: 'Case 7' }], 'Legal hold released from the selected restore point.'],
      ['Apply immutability', {}, ['/backup/snapshots/snap-1/immutability', 'POST', { reason: 'Case 7', immutableDays: 30, enforcement: 'application' }], 'Immutability applied to the selected restore point: Application immutability.'],
      ['Extend immutability', APP, ['/backup/snapshots/snap-1/immutability', 'POST', { reason: 'Case 7', extendUntil: '2027-05-30T00:00:00.000Z', enforcement: 'application' }], 'Immutability extended for the selected restore point: Application immutability.'],
      ['Release app immutability', APP, ['/backup/snapshots/snap-1/immutability/release', 'POST', { reason: 'Case 7' }], 'Application immutability released from the selected restore point.'],
    ])('asks before "%s", naming the restore point, and then sends it once', async (button, extra, request, done) => {
      await open(extra);
      fireEvent.click(screen.getByRole('button', { name: button }));
      expect(await screen.findByTestId('snapshot-protection-dialog')).toHaveTextContent('Nightly Snapshot');
      expect(sent()).toEqual([]);
      fireEvent.click(screen.getByTestId('snapshot-protection-confirm'));
      expect(await screen.findByText(done)).toBeVisible();
      expect(sent()).toEqual([request]);
    });

    it('says what the server refused, and keeps the reason', async () => {
      await open({}, makeJsonResponse({ error: 'Snapshot is being deleted' }, false, 409));
      fireEvent.click(screen.getByRole('button', { name: 'Apply legal hold' }));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Snapshot is being deleted' })));
      expect(screen.getByPlaceholderText(/Reason for applying/i)).toHaveValue(' Case 7 ');
    });
  });

  it('shows a restore point of the list when it is chosen', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) !== '/backup/snapshots?deviceId=device-1') return base(input, init);
      const payload = await (await base(input, init)).json();
      return makeJsonResponse({ data: [...payload.data, { ...payload.data[0], id: 'snap-2', label: 'Weekly Snapshot' }] });
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    const list = await screen.findByTestId('restore-points-table');
    fireEvent.click(within(list).getByRole('button', { name: 'Weekly Snapshot' }));
    expect(screen.getByTestId('restore-point-chosen')).toHaveTextContent('Weekly Snapshot');
  });

  it.each([
    { jobIds: ['other-job'], message: 'Seeding is not due to continue yet. The other backups started.' },
    { jobIds: [], message: 'Seeding is not due to continue yet.' },
  ])('explains a seeding conflict with started jobs $jobIds', async ({ jobIds, message }) => {
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => input === '/backup/jobs/run/device-1'
      ? makeJsonResponse({ code: 'seed_not_due', jobIds }, false, 409)
      : fallback(input, init));
    render(<DeviceBackupTab deviceId="device-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Run backup now/i }));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/already running/i)).toBeNull();
  });

  it('shows the stable refusal in the last run and history', async () => {
    const job = {id: 'one', status: 'failed', autoRefusal: 'series_changed', errorLog: 'Server text', failureSummary: 'Server text'};
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/status/device-1') return makeJsonResponse({data: {protected: true, lastJob: job}});
      return makeJsonResponse({data: String(input).includes('/jobs') ? [job] : []});
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    expect(await screen.findAllByText(/The backup changed before this run finished/)).toHaveLength(2);
    expect(screen.queryByText('Server text')).toBeNull();
  });

  it.each([
    [undefined, 'Part saved, continues in the next run'], [true, 'Part no longer needed'],
  ])('uses the later job status and protected date in both summaries and lists (unused %s)', async (partUnused, label) => {
    const job = {id: 'one', status: 'checkpointed', laterSeries: true, partUnused};
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/status/device-1') return makeJsonResponse({data: {protected: true, lastJob: job, lastFinishedJob: job}});
      if (input === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({data: [job]});
      if (input === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({data: [{
        id: 'point', label: 'Complete', seedProtectedSince: '2026-12-18T12:00:00Z', expiresAt: '2024-01-01T00:00:00Z',
      }]});
      return makeJsonResponse({data: []});
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    expect(await screen.findByTestId('device-backup-last-status')).toHaveTextContent(label);
    expect(screen.getByTestId('device-backup-job-status')).toHaveTextContent(label);
    // Above the list, and in the row: the table draws it, and the card of a phone.
    expect(within(screen.getByTestId('restore-points-table')).getAllByTestId('restore-point-protected')).toHaveLength(1);
    expect(screen.getAllByTestId('restore-point-protected')).toHaveLength(3);
    expect(screen.queryByText(/2024/)).toBeNull();
  });

  it('does not call an ongoing later backup the first run when history is empty', async () => {
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/status/device-1') return makeJsonResponse({data: {protected: true}});
      return makeJsonResponse({data: String(input).includes('seed-series') ? [
        {id: 'later', deviceId: 'device-1', laterSeries: true, jobPhase: 'publishing'},
      ] : []});
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    expect(await screen.findByTestId('mock-series')).toHaveTextContent('later');
    expect(screen.queryAllByText(/first backup/i)).toHaveLength(0);
  });

  it('labels checkpoints in history and the last run, translating diagnostics and failure summaries', async () => {
    const checkpoint = { id: 'one', status: 'checkpointed', errorLog: 'seed_snapshot_dropped', dataAccounting: {
      protectedBytes: null, uploadedBytes: null, reusedBytes: null, processedBytes: 1073741824, runKind: null, fullRunReason: null,
    } };
    const failure = { id: 'two', status: 'failed', errorLog: 'base_unavailable', failureSummary: 'base_unavailable' };
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/status/device-1') return makeJsonResponse({ data: { protected: true, lastJob: checkpoint } });
      if (input === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [checkpoint, failure] });
      return makeJsonResponse({ data: [] });
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    expect(await screen.findByTestId('device-backup-last-status')).toHaveTextContent('Checkpoint uploaded');
    expect(screen.getAllByTestId('device-backup-job-status')[0]).toHaveTextContent('Checkpoint uploaded');
    expect(screen.getAllByTestId('backup-job-error-summary')[0]).toHaveAttribute('data-severity', 'neutral');
    expect(screen.getAllByText('The checkpoint was discarded.')).toHaveLength(2);
    expect(screen.getByText('The previous backup is unavailable.')).toBeVisible();
    expect(screen.queryByText(/seed_snapshot_dropped|base_unavailable/)).toBeNull();
    expect(screen.getByTestId('backup-job-data-summary')).toHaveTextContent(/^1(\.00)? GB$/);
  });

  it('runs a backup now and refreshes on success', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/jobs/run/device-1' && method === 'POST') {
        return makeJsonResponse({ data: { id: 'job-2' } });
      }

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastSuccessAt: '2026-03-30T01:00:00Z',
            nextScheduledAt: '2026-04-01T01:00:00Z',
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const runButton = await screen.findByRole('button', { name: /Run backup now/i });
    expect(runButton).not.toBeDisabled();
    fireEvent.click(runButton);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/jobs/run/device-1',
      expect.objectContaining({ method: 'POST' }),
    ));
    expect(await screen.findByText(/Backup started for this device/i)).toBeTruthy();
  });

  it('says that the backup could not be started, with the words of the server', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => input === '/backup/jobs/run/device-1'
      ? makeJsonResponse({ error: 'No storage is set' }, false, 400)
      : base(input, init));
    render(<DeviceBackupTab deviceId="device-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Run backup now/i }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'No storage is set' })));
    expect(screen.queryByText(/Backup started/)).toBeNull();
  });

  it('shows a friendly message when a backup is already running (409)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/jobs/run/device-1' && method === 'POST') {
        return makeJsonResponse({ error: 'already running' }, false, 409);
      }

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastSuccessAt: '2026-03-30T01:00:00Z',
            nextScheduledAt: '2026-04-01T01:00:00Z',
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const runButton = await screen.findByRole('button', { name: /Run backup now/i });
    fireEvent.click(runButton);

    expect(await screen.findByText(/A backup is already running for this device/i)).toBeTruthy();
  });

  it('disables the run-backup button when no policy is assigned', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: false,
            lastJob: { id: 'job-1', status: 'completed' },
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({
          data: [{ id: 'job-1', deviceId: 'device-1', type: 'file', status: 'completed', startedAt: '2026-03-30T00:00:00Z' }],
        });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const runButton = await screen.findByRole('button', { name: /Run backup now/i });
    expect(runButton).toBeDisabled();
  });

  it('shows, as visible text, why Run backup now is disabled on an unprotected device (#7213)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/status/device-1') return makeJsonResponse({ data: { protected: false } });
      if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
      if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    expect(await screen.findByRole('button', { name: /Run backup now/i })).toBeDisabled();
    // A title tooltip is invisible on a disabled button — the reason must be text.
    expect(screen.getByText(/Assign a backup policy to protect this device/i, { selector: 'p,span' })).toBeTruthy();
  });

  describe('failure category (#11027)', () => {
    const baseJob = {
      id: 'job-bad',
      deviceId: 'device-1',
      type: 'file',
      startedAt: '2026-03-30T00:00:00Z',
      completedAt: '2026-03-30T00:10:00Z',
      errorCount: 0,
    };
    const mockTab = ({ lastJob, jobs }: { lastJob?: unknown; jobs?: unknown[] }) =>
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/status/device-1') {
          return makeJsonResponse({ data: { protected: true, lastJob: lastJob ?? null } });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: jobs ?? [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });
    const historyRow = async () => {
      const card = (await screen.findByText('Job History')).parentElement as HTMLElement;
      return (await within(card).findAllByRole('row'))[1] as HTMLElement;
    };

    it('job history Errors cell shows the category for failed jobs', async () => {
      const longError = `[stale-backup-reaper] ${'x'.repeat(80)}`;
      mockTab({ jobs: [{ ...baseJob, status: 'failed', errorLog: longError, failureCategory: 'timeout' }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-failure-category').getAttribute('data-category')).toBe('timeout');
      const summary = within(row).getByTestId('backup-job-error-summary');
      // BackupJobList's rule: the tag is stripped, 57 characters plus an ellipsis, full text on hover.
      expect(summary.textContent).toBe(`${'x'.repeat(57)}...`);
      expect(summary.getAttribute('title')).toBe('x'.repeat(80));
    });

    it('job history Size cell shows uploaded vs reused bytes and the Full chip (#11027)', async () => {
      mockTab({
        jobs: [{
          ...baseJob,
          status: 'completed',
          totalSize: 10_485_760,
          dataAccounting: { protectedBytes: 10_485_760, uploadedBytes: 10_485_760, reusedBytes: 0, processedBytes: null, runKind: 'full', fullRunReason: 'unrecorded' },
        }],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-job-data-summary').textContent).toContain('10.0 MB uploaded · 0 B reused');
      expect(within(row).getByTestId('backup-run-full').getAttribute('title')).toBe(
        'Reason not recorded (this backup ran before Breeze tracked it)',
      );
    });

    it.each([
      [undefined, null],
      ['uploading', 'Checking files'],
      ['publishing', 'Publishing backup'],
    ])('shows history activity when reported (%s)', async (phase, label) => {
      mockTab({ jobs: [{ ...baseJob, status: 'running', phase, transferredSize: 0, verifiedSize: 100 }] });
      render(<DeviceBackupTab deviceId="device-1" />);
      const row = within(await historyRow());
      expect(row.queryByText('Uploading')).toBeNull();
      if (label) expect(row.getByText(label)).toBeVisible();
    });

    it.each(['running', 'pending'] as const)('job history Size cell shows a dash, not the job total, while a job is %s (#11280)', async (status) => {
      mockTab({
        jobs: [{
          ...baseJob,
          status,
          totalSize: 10_485_760,
          dataAccounting: { protectedBytes: null, uploadedBytes: null, reusedBytes: null, processedBytes: 1024, runKind: 'incremental', fullRunReason: null },
        }],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).queryByTestId('backup-job-data-summary')).toBeNull();
      expect(row.textContent).not.toContain('10.0 MB');
      expect(within(row).getByTestId('backup-job-size').textContent).toBe('-');
    });

    it('keeps the recoverable index drop note out of the job history Errors cell (#11026)', async () => {
      const indexNote = 'snapshot file index omitted (17950 entries): the result exceeded the 4934464 byte server result budget, so per-file restore browsing is unavailable for this snapshot';
      mockTab({ jobs: [{ ...baseJob, status: 'failed', errorLog: `backup stopped || bounded: ${indexNote}`, failureCategory: 'cancelled' }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-job-error-summary').textContent).toBe('backup stopped');
      expect(row.textContent).not.toContain('snapshot file index');
    });

    it('keeps the failed-file count next to the category', async () => {
      mockTab({ jobs: [{ ...baseJob, status: 'partial', errorCount: 4, errorLog: 'a.txt: in use', failureCategory: 'source_access' }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-failure-category')).toBeTruthy();
      expect(within(row).getByTestId('backup-job-error-count').textContent).toBe('4');
    });

    it('still shows 0 and no badge for a clean job', async () => {
      mockTab({ jobs: [{ ...baseJob, status: 'completed', errorLog: null, failureCategory: null }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).queryByTestId('backup-failure-category')).toBeNull();
      expect(within(row).queryByTestId('backup-job-error-summary')).toBeNull();
      expect(within(row).getByText('0')).toBeTruthy();
    });

    it('last-run banner title uses the category label', async () => {
      mockTab({
        lastJob: { ...baseJob, status: 'failed', errorLog: 'backup helper exited unexpectedly', failureCategory: 'agent' },
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(within(banner).getByText('Last backup failed: Agent problem')).toBeTruthy();
      expect(within(banner).getByText('backup helper exited unexpectedly')).toBeTruthy();
      expect(within(banner).getByText(/The backup component on the device stopped unexpectedly/)).toBeTruthy();
      expect(within(banner).getByRole('link', { name: 'Troubleshooting guide' })).toBeTruthy();
    });

    it('a run that an agent restart interrupted is neutral in the banner and in its row (#14315)', async () => {
      const run = {
        ...baseJob, status: 'failed', errorLog: 'backup stopped because the agent was updated or restarted', errorCount: 0,
        failureCategory: 'cancelled', failureCause: 'agent_restarted',
      };
      mockTab({ lastJob: run, jobs: [run] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('device-backup-job-status').textContent).toBe('Interrupted');
      expect(row.innerHTML).not.toMatch(/destructive/);
      const banner = screen.getByTestId('backup-last-job-diagnostic');
      expect(within(banner).getByText('Interrupted by an agent restart')).toBeTruthy();
      expect(banner.outerHTML).not.toMatch(/destructive/);
    });

    it('says on the last job and in its row that the backup cannot finish in time', async () => {
      const run = {
        ...baseJob, status: 'failed', errorLog: 'backup stopped', errorDetail: 'backup stopped\nat file 7', errorCount: 2,
        failureCategory: 'agent', finishForecast: { needHours: 174, leftHours: 76 },
      };
      mockTab({ lastJob: run, jobs: [run] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('unfinished-backup-label').textContent).toBe('Not enough time to finish');
      const text = /needs about 7 days more, but the last run that can continue it must start within 3 days/;
      expect(screen.getByTestId('unfinished-backup-notice').textContent).toMatch(text);
      // The row opens it itself: a table has no hover on a phone or with the keyboard.
      expect(within(row).getByText(text)).not.toBeVisible();
      fireEvent.click(within(row).getByTestId('unfinished-backup-label'));
      expect(within(row).getByText(text)).toBeVisible();
      // On a line of its own after everything else, so that nothing moves when it opens.
      const notice = within(row).getByTestId('unfinished-backup-label').closest('details')!;
      expect(notice).toHaveClass('basis-full');
      expect(notice.previousElementSibling).toBe(within(row).getByTestId('backup-job-error-details'));
      expect(notice.nextElementSibling).toBeNull();
    });

    it('leaves the words about a running job to its own card', async () => {
      const run = { ...baseJob, status: 'running', completedAt: null, startedOver: true };
      mockTab({ lastJob: run, jobs: [run] });

      render(<DeviceBackupTab deviceId="device-1" />);

      expect(within(await historyRow()).getByTestId('unfinished-backup-label').textContent).toBe('Started again from the beginning');
      expect(screen.queryByTestId('unfinished-backup-notice')).toBeNull();
    });

    it('keeps the plain banner title when the API sends no category', async () => {
      mockTab({ lastJob: { ...baseJob, status: 'failed', errorLog: 'backup helper exited unexpectedly' } });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(within(banner).getByText('Last backup failed')).toBeTruthy();
      expect(within(banner).queryByRole('link')).toBeNull();
    });

    it('does not put a category on a banner for a run that did not fail', async () => {
      mockTab({
        lastJob: { ...baseJob, status: 'completed_with_errors', errorCount: 2, errorLog: 'a.txt: in use', failureCategory: 'source_access' },
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(banner.textContent).toContain('Last backup completed with errors');
      expect(within(banner).queryByTestId('backup-failure-category')).toBeNull();
      expect(within(banner).queryByRole('link')).toBeNull();
      expect(banner.textContent).not.toContain('Some files were locked');
    });

    it('shows the diagnostic instead of 0 for a job with warning text but no category', async () => {
      mockTab({
        jobs: [{ ...baseJob, status: 'completed', errorLog: 'VSS shadow copy could not be created', failureCategory: null }],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-job-error-summary').textContent).toBe('VSS shadow copy could not be created');
      expect(within(row).queryByTestId('backup-failure-category')).toBeNull();
      expect(within(row).queryByText('0')).toBeNull();
    });

    it('shows a skipped scheduled backup as Skipped with a formatted timestamp', async () => {
      mockTab({
        jobs: [{
          ...baseJob,
          status: 'cancelled',
          errorLog: 'Skipped: previous run still running (started 2026-12-08T06:02:50.069Z)',
          failureCategory: 'cancelled',
        }],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-failure-category').textContent).toBe('Skipped');
      const summary = within(row).getByTestId('backup-job-error-summary');
      expect(summary.getAttribute('title')).not.toContain('2026-12-08T06:02:50.069Z');
      expect(summary.getAttribute('title')).toContain('Skipped: previous run still running (started ');
      expect(summary.className).not.toContain('text-destructive');
    });

    it('keeps a plain cancelled job as Cancelled', async () => {
      mockTab({ jobs: [{ ...baseJob, status: 'cancelled', errorLog: 'backup stopped', failureCategory: 'cancelled' }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-failure-category').textContent).toBe('Cancelled');
    });

    it.each(['completed', 'checkpointed'])('shows warning text on a %s job in the warning style', async status => {
      mockTab({
        jobs: [{ ...baseJob, status, warning: 'VSS shadow copy could not be created', failureCategory: null }],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      const summary = within(row).getByTestId('backup-job-error-summary');
      expect(summary.getAttribute('data-severity')).toBe('warning');
      expect(summary.className).toContain('text-warning');
      expect(summary.className).not.toContain('text-destructive');
    });

    it('keeps failed job text out of the warning style', async () => {
      mockTab({ jobs: [{ ...baseJob, status: 'failed', errorLog: 'backup helper exited unexpectedly', failureCategory: 'agent' }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).getByTestId('backup-job-error-summary').getAttribute('data-severity')).toBe('error');
    });

    it('still shows 0 for a job whose only note is skipped reparse points', async () => {
      const reparseOnly =
        '1 reparse point(s) were not backed up (junctions and mount points are skipped, not followed; 1 other): ' +
        'C:\\a.exe (other reparse point, tag 0x8000001B)';
      mockTab({ jobs: [{ ...baseJob, status: 'completed', errorLog: reparseOnly, failureCategory: null }] });

      render(<DeviceBackupTab deviceId="device-1" />);

      const row = await historyRow();
      expect(within(row).queryByTestId('backup-job-error-summary')).toBeNull();
      expect(within(row).getByText('0')).toBeTruthy();
    });
  });

  it('keeps line breaks in the completed-with-errors file list (#7213)', async () => {
    const errorLog = '2 file(s) could not be read:\nC:\\a.txt: permission denied\nC:\\b.txt: in use';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastJob: { id: 'j', deviceId: 'device-1', type: 'file', status: 'completed_with_errors', startedAt: '2026-03-30T00:00:00Z', errorCount: 2, errorLog },
          },
        });
      }
      if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
      if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const banner = await screen.findByTestId('backup-last-job-diagnostic');
    const body = banner.querySelector('p.mt-1');
    expect(body?.textContent).toContain('C:\\a.txt: permission denied\nC:\\b.txt: in use');
    expect(body?.className).toContain('whitespace-pre-line');
  });

  describe('skipped reparse points (#9543)', () => {
    const reparseNote =
      '2 reparse point(s) were not backed up (junctions and mount points are skipped, not followed; 2 other): ' +
      'C:\\a.exe (other reparse point, tag 0x8000001B); C:\\b.exe (other reparse point, tag 0x8000001B)';

    const mockLastJob = (status: string, errorLog: string) => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/status/device-1') {
          return makeJsonResponse({
            data: {
              protected: true,
              lastJob: { id: 'j', deviceId: 'device-1', type: 'file', status, startedAt: '2026-03-30T00:00:00Z', errorCount: 0, errorLog },
            },
          });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });
    };

    it('shows a completed run that only skipped reparse points as info, not a warning banner', async () => {
      mockLastJob('completed', reparseNote);

      render(<DeviceBackupTab deviceId="device-1" />);

      expect((await screen.findByTestId('backup-job-reparse-skipped')).textContent).toContain('2 reparse points skipped');
      expect(screen.queryByTestId('backup-last-job-diagnostic')).toBeNull();
    });

    it('keeps the failure banner to the real reason when the run also skipped reparse points', async () => {
      mockLastJob('failed', `backup stopped; ${reparseNote}`);

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(banner.querySelector('p.mt-1')?.textContent).toBe('backup stopped');
      expect(screen.getByTestId('backup-job-reparse-skipped')).toBeTruthy();
    });
  });

  it('shows the provider fallback warning on a restore point', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              deviceId: 'device-1',
              label: 'Nightly Snapshot',
              createdAt: '2026-03-30T00:00:00Z',
              sizeBytes: 1024,
              fileCount: 3,
              location: 'snapshots/provider-snap-1',
              expiresAt: '2026-04-30T00:00:00Z',
              legalHold: false,
              legalHoldReason: null,
              isImmutable: true,
              immutableUntil: '2026-04-30T00:00:00Z',
              immutabilityEnforcement: 'application',
              requestedImmutabilityEnforcement: 'provider',
              immutabilityFallbackReason: 'Bucket object lock no longer enabled',
            },
          ],
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    expect(await screen.findByText(/Provider immutability was requested by policy/i)).toBeTruthy();
    expect(screen.getByText(/Bucket object lock no longer enabled/i)).toBeTruthy();
  });

  it('formats status times in the timezone passed via prop', async () => {
    // Default mock has no status.timezone, so the prop zone is used.
    render(<DeviceBackupTab deviceId="device-1" timezone="America/New_York" />);

    await screen.findByText('Job History');
    // 2026-03-30T01:00:00Z renders in US Eastern (EDT during DST).
    const easternLabels = await screen.findAllByText(/EDT/);
    expect(easternLabels.length).toBeGreaterThan(0);
    expect(screen.getByTestId('verification-stub')).toHaveAttribute('data-zone', 'America/New_York');
  });

  it('prefers status.timezone over the prop when both are present', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastSuccessAt: '2026-03-30T01:00:00Z',
            nextScheduledAt: '2026-04-01T01:00:00Z',
            timezone: 'America/Los_Angeles',
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" timezone="America/New_York" />);

    await screen.findByText('Job History');
    // status.timezone (Pacific) wins over the Eastern prop.
    const pacificLabels = await screen.findAllByText(/PDT/);
    expect(pacificLabels.length).toBeGreaterThan(0);
    expect(screen.getByTestId('verification-stub')).toHaveAttribute('data-zone', 'America/Los_Angeles');
    expect(screen.queryByText(/EDT/)).toBeNull();
  });

  it('renders without crashing when the timezone is an invalid IANA id', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastSuccessAt: '2026-03-30T01:00:00Z',
            nextScheduledAt: '2026-04-01T01:00:00Z',
            // Windows OS zone id — not a valid IANA zone, would throw RangeError.
            timezone: 'Pacific Standard Time',
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" timezone="America/New_York" />);

    // Tab still renders (falls back to browser-local instead of blanking).
    await screen.findByText('Job History');
    expect(screen.getByText(/Last success:/)).toBeTruthy();
    expect(screen.getByText(/Next:/)).toBeTruthy();
  });

  it('disables the run-backup button when the device is offline', async () => {
    // Default mock: protected policy assigned, but the device is offline.
    render(<DeviceBackupTab deviceId="device-1" deviceStatus="offline" />);

    const runButton = await screen.findByRole('button', { name: /Run backup now/i });
    expect(runButton).toBeDisabled();
  });

  it('shows the "already running" 409 message in the neutral (non-success) banner', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/jobs/run/device-1' && method === 'POST') {
        return makeJsonResponse({ error: 'already running' }, false, 409);
      }

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({ data: { protected: true } });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const runButton = await screen.findByRole('button', { name: /Run backup now/i });
    fireEvent.click(runButton);

    const banner = await screen.findByText(/A backup is already running for this device/i);
    // Not styled as the emerald/success banner.
    expect(banner.className).not.toMatch(/emerald/);
  });

  it('labels a partial job "Partial", never "Pending"', async () => {
    // The `?? jobStatusConfig.pending` fallback silently mislabels any status
    // missing from the map — a finished-but-degraded run read as still queued.
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({ data: { protected: true } });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-partial',
              deviceId: 'device-1',
              type: 'file',
              status: 'partial',
              startedAt: '2026-03-30T00:00:00Z',
              completedAt: '2026-03-30T00:10:00Z',
              totalSize: 1024,
              errorCount: 21,
            },
          ],
        });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const jobHistoryTable = (await screen.findByText('Job History')).parentElement?.querySelector('table');
    expect(jobHistoryTable).toBeTruthy();
    expect(within(jobHistoryTable as HTMLTableElement).getByText('Partial')).toBeTruthy();
    expect(within(jobHistoryTable as HTMLTableElement).queryByText('Pending')).toBeNull();
  });

  it('labels a completed_with_errors job "Completed with errors", never "Pending" or "Completed", and surfaces the failed-file summary (#5396)', async () => {
    // completed_with_errors contains "complete", so a naive `.includes('complete')`
    // check (or the `?? jobStatusConfig.pending` fallback) would launder it into
    // a clean green "Completed" or an unlabelled "Pending".
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/status/device-1') {
        return makeJsonResponse({
          data: {
            protected: true,
            lastJob: {
              id: 'job-cwe',
              deviceId: 'device-1',
              type: 'file',
              status: 'completed_with_errors',
              startedAt: '2026-03-30T00:00:00Z',
              completedAt: '2026-03-30T00:10:00Z',
              totalSize: 1024,
              errorCount: 3,
              errorLog: "3 file(s) could not be read during collection: C:\\x: permission denied",
            },
          },
        });
      }

      if (url === '/backup/jobs?deviceId=device-1&limit=21') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-cwe',
              deviceId: 'device-1',
              type: 'file',
              status: 'completed_with_errors',
              startedAt: '2026-03-30T00:00:00Z',
              completedAt: '2026-03-30T00:10:00Z',
              totalSize: 1024,
              errorCount: 3,
            },
          ],
        });
      }

      if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceBackupTab deviceId="device-1" />);

    const jobHistoryTable = (await screen.findByText('Job History')).parentElement?.querySelector('table');
    expect(jobHistoryTable).toBeTruthy();
    expect(within(jobHistoryTable as HTMLTableElement).getByText('Completed with errors')).toBeTruthy();
    expect(within(jobHistoryTable as HTMLTableElement).queryByText('Pending')).toBeNull();
    expect(within(jobHistoryTable as HTMLTableElement).queryByText('Completed')).toBeNull();
    expect(within(jobHistoryTable as HTMLTableElement).getByText('3')).toBeTruthy();

    const diagnostic = await screen.findByTestId('backup-last-job-diagnostic');
    expect(diagnostic.textContent).toContain('Last backup completed with errors');
    expect(diagnostic.textContent).toContain('permission denied');
  });

  describe('VSS status panel (#3027)', () => {
    function mockStatusWithVss(vssMetadata: unknown, lastJobExtra: Record<string, unknown> = {}) {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';

        if (url === '/backup/status/device-1') {
          return makeJsonResponse({
            data: {
              protected: true,
              lastJob: {
                id: 'job-vss',
                status: 'completed',
                createdAt: '2026-03-30T00:00:00Z',
                completedAt: '2026-03-30T00:10:00Z',
                vssMetadata,
                ...lastJobExtra,
              },
            },
          });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1' && method === 'GET') {
          return makeJsonResponse({ data: [] });
        }
        return makeJsonResponse({}, false, 404);
      });
    }

    it('renders the writer table once the API actually returns vssMetadata', async () => {
      // The panel existed but was unreachable: lastJob's projection omitted
      // vssMetadata, so showVssStatus was permanently false and this whole
      // branch was dead code.
      mockStatusWithVss({
        shadowCopyId: 'set-1',
        writers: [
          { name: 'SqlServerWriter', state: 'stable' },
          { name: 'NTDS', state: 'failed' },
        ],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      expect(await screen.findByText('SqlServerWriter')).toBeTruthy();
      expect(screen.getByText('NTDS')).toBeTruthy();
      // A non-stable writer still raises the existing writer banner.
      expect(screen.getByText(/writers are not stable/i)).toBeTruthy();
    });

    it('flags unprotected volumes on a SUCCESSFUL run — "backed up" vs "backed up but read live"', async () => {
      // The signal that motivated the issue: every writer stable, job green,
      // and yet a whole volume was read off the live filesystem.
      mockStatusWithVss({
        shadowCopyId: 'set-1',
        writers: [{ name: 'SqlServerWriter', state: 'stable' }],
        unprotectedVolumes: ['D:\\'],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-vss-unprotected-volumes');
      expect(banner.textContent).toContain('D:\\');
      // Not merely the writer banner, which stays silent here.
      expect(screen.queryByText(/writers are not stable/i)).toBeNull();
    });

    it('lists provider warnings carried on the metadata', async () => {
      mockStatusWithVss({
        shadowCopyId: 'set-1',
        writers: [{ name: 'SqlServerWriter', state: 'stable' }],
        warnings: ['volume D:\\ has no shadow copy (0x80042308)'],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const warnings = await screen.findByTestId('backup-vss-warnings');
      expect(warnings.textContent).toContain('0x80042308');
    });

    it('shows the space for shadow copies in one line per drive', async () => {
      const gb = 1024 ** 3;
      mockStatusWithVss({
        shadowCopyId: 'set-1',
        writers: [{ name: 'SqlServerWriter', state: 'stable' }],
        shadowStorage: [
          { volume: 'C:', storageVolume: 'C:', limitBytes: 9.25 * gb, usedBytes: 2 * gb, highestUsedBytes: 8.5 * gb },
          { volume: 'D:', storageVolume: 'E:', usedBytes: 0, highestUsedBytes: 3 * gb },
        ],
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const lines = within(await screen.findByTestId('backup-vss-shadow-space')).getAllByRole('listitem');
      expect(lines.map((line) => line.textContent)).toEqual([
        'C: limit 9.25 GB, last used 2.00 GB, highest 8.50 GB',
        'D: (kept on E:) no limit, last used 0 B, highest 3.00 GB',
      ]);
    });

    it.each([
      ['an older agent', undefined],
      ['an older server, which stored the text as it came', '[{"volume":"C:"}]'],
      ['entries without numbers', [{ volume: 'C:' }, null, { usedBytes: 1, highestUsedBytes: 1 }]],
    ])('shows no space for shadow copies from %s', async (_name, shadowStorage) => {
      mockStatusWithVss({ shadowCopyId: 'set-1', writers: [{ name: 'SqlServerWriter', state: 'stable' }], shadowStorage });

      render(<DeviceBackupTab deviceId="device-1" />);

      expect(await screen.findByText('SqlServerWriter')).toBeTruthy();
      expect(screen.queryByTestId('backup-vss-shadow-space')).toBeNull();
    });

    it('hides the panel entirely when the run reported no VSS metadata (non-Windows / VSS off)', async () => {
      mockStatusWithVss(null);

      render(<DeviceBackupTab deviceId="device-1" />);

      await screen.findByText('Job History');
      expect(screen.queryByText('VSS Status')).toBeNull();
      expect(screen.queryByTestId('backup-vss-unprotected-volumes')).toBeNull();
    });

    it('surfaces a total VSS failure, which has NO vssMetadata and so no panel', async () => {
      // The worst outcome and previously the most invisible: the shadow copy
      // never started, so there is nothing for the VSS panel to render, and
      // this tab used to ignore errorLog entirely — a run that read every file
      // off the live volume displayed as a clean, green backup.
      mockStatusWithVss(null, {
        status: 'completed',
        errorLog: 'VSS shadow copy could not be created, so every path was read from the live volume',
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(banner.textContent).toContain('read from the live volume');
      // A successful-but-degraded run is a WARNING, not an error.
      expect(banner.textContent).toContain('completed with warnings');
      expect(banner.className).not.toMatch(/destructive/);
    });

    it.each([
      ['Cancelled by user', 'Last backup was cancelled'],
      ['Skipped: previous run still running (started 2026-12-08T06:02:50.069Z)', 'The last scheduled backup was skipped'],
    ])('says a run that ended with "%s" did not complete, without a warning colour', async (errorLog, title) => {
      mockStatusWithVss(null, { status: 'cancelled', errorLog });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(banner.textContent).toContain(title);
      expect(banner.textContent).not.toMatch(/completed|2026-12-08T/);
      expect(banner.className).not.toMatch(/warning|destructive/);
    });

    it('does not frame a historic run as "completed with warnings" over the recoverable index drop note (#11026)', async () => {
      mockStatusWithVss(null, {
        status: 'completed',
        errorLog: 'bounded: snapshot file index omitted (17950 entries): the result exceeded the 4934464 byte server result budget, so per-file restore browsing is unavailable for this snapshot',
      });

      render(<DeviceBackupTab deviceId="device-1" />);

      await screen.findByText('Job History');
      expect(screen.queryByTestId('backup-last-job-diagnostic')).toBeNull();
      expect(document.body.textContent).not.toContain('snapshot file index');
    });

    it('styles the diagnostic as an error when the run actually failed', async () => {
      mockStatusWithVss(null, { status: 'failed', errorLog: 'upload destination unreachable' });

      render(<DeviceBackupTab deviceId="device-1" />);

      const banner = await screen.findByTestId('backup-last-job-diagnostic');
      expect(banner.textContent).toContain('Last backup failed');
      expect(banner.className).toMatch(/destructive/);
    });

    it('renders no diagnostic banner for a clean run', async () => {
      mockStatusWithVss(null, { errorLog: null });

      render(<DeviceBackupTab deviceId="device-1" />);

      await screen.findByText('Job History');
      expect(screen.queryByTestId('backup-last-job-diagnostic')).toBeNull();
    });
  });

  it('renders the external backup card above the first-party sections', async () => {
    externalPresent = true;
    render(<DeviceBackupTab deviceId="device-1" />);
    expect(await screen.findByTestId('stub-external-backup')).toBeInTheDocument();
  });

  it('points at third-party connections from the empty state when neither source has anything', async () => {
    externalPresent = false;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/status/device-1') return makeJsonResponse({ data: { protected: false } });
      return makeJsonResponse({ data: [] });
    });
    render(<DeviceBackupTab deviceId="device-1" />);
    expect(await screen.findByTestId('device-backup-empty-external-hint')).toBeInTheDocument();
  });

  describe('backup in progress (#11027)', () => {
    const activeJob = (overrides: Record<string, unknown> = {}) => ({
      id: 'job-live',
      status: 'running',
      backupMode: 'file',
      backupType: 'file',
      createdAt: '2026-11-05T11:00:00.000Z',
      startedAt: '2026-11-05T11:00:30.000Z',
      totalSize: 4000,
      transferredSize: 1000,
      fileCount: 1,
      totalFiles: 4,
      lastProgressAt: '2026-11-05T11:59:50.000Z',
      lastKeepaliveAt: '2026-11-05T11:59:50.000Z',
      resumedAt: null,
      ...overrides,
    });

    // Flush fetch → json → setState without timer-based helpers, which do not
    // compose with fake timers.
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    const mockStatus = (activeJobsFor: (call: number) => unknown[]) => {
      const calls = { status: 0 };
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (url === '/backup/status/device-1') {
          calls.status += 1;
          return makeJsonResponse({ data: { protected: true, lastJob: null, activeJobs: activeJobsFor(calls.status) } });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        if (url === '/backup/jobs/job-live/cancel' && method === 'POST') {
          return makeJsonResponse({ id: 'job-live', status: 'cancelled' });
        }
        return makeJsonResponse({}, false, 404);
      });
      return calls;
    };

    beforeEach(() => {
      can.mockReturnValue(true);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([true, false])('polls open selections between jobs and forwards execute permission %s', async allowed => {
      vi.useFakeTimers();
      externalPresent = false;
      can.mockImplementation((resource) => allowed || resource === 'backup');
      let reads = 0;
      fetchMock.mockImplementation(async input => {
        if (input === '/backup/status/device-1') return makeJsonResponse({ data: { protected: false } });
        if (input === '/backup/seed-series?deviceId=device-1') {
          reads++;
          return makeJsonResponse({ data: reads === 1
            ? [
              ...['first', 'second'].map(id => ({ id, deviceId: 'device-1', backupMode: 'file' })),
              { id: 'foreign', deviceId: 'device-2' },
            ]
            : [] });
        }
        return makeJsonResponse({ data: [] });
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => { await flush(); });
      expect(screen.getAllByTestId('mock-series')).toHaveLength(2);
      expect(can).toHaveBeenCalledWith('devices', 'execute');
      expect(screen.getByText(allowed ? 'first control' : 'first read')).toBeVisible();
      await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
      expect(reads).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.queryByTestId('mock-series')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(reads).toBe(2);
    });

    it('suspends idle polling while hidden and refreshes when visible', async () => {
      vi.useFakeTimers();
      const visibility = vi.spyOn(document, 'visibilityState', 'get');
      try {
        fetchMock.mockImplementation(async url => makeJsonResponse({
          data: String(url).includes('seed-series') ? [{ id: 'one', deviceId: 'device-1' }] : [],
        }));
        render(<DeviceBackupTab deviceId="device-1" />);
        await act(flush);
        fetchMock.mockClear();
        visibility.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
        expect(fetchMock).not.toHaveBeenCalled();
        visibility.mockReturnValue('visible');
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await flush(); });
        expect(fetchMock).toHaveBeenCalledWith('/backup/seed-series?deviceId=device-1');
      } finally {
        visibility.mockRestore();
      }
    });

    it('keeps ordinary progress beside a seed job of the same mode', async () => {
      fetchMock.mockImplementation(async url => {
        if (url === '/backup/status/device-1') return makeJsonResponse({ data: {
          activeJobs: [activeJob({ seedSeriesId: 'one' }), activeJob({ id: 'other', seedSeriesId: null })],
        } });
        return makeJsonResponse({ data: String(url).includes('seed-series')
          ? [{ id: 'one', deviceId: 'device-1', backupMode: 'file' }] : [] });
      });
      render(<DeviceBackupTab deviceId="device-1" />);
      const cards = await screen.findAllByTestId('device-backup-active-job');
      expect(cards[0]).toHaveTextContent('Uploading');
      expect(cards[1]).toHaveTextContent('25%');
    });

    it('polls while activeJobs is non-empty and stops when it empties', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
      const calls = mockStatus((call) => (call < 3 ? [activeJob()] : []));

      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => {
        await flush();
      });
      expect(calls.status).toBe(1);
      expect(screen.getAllByTestId('device-backup-active-job')).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(calls.status).toBe(2);

      // The third fetch reports nothing in flight: the card goes and polling stops.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(calls.status).toBe(3);
      expect(screen.queryByTestId('device-backup-active-job')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
        await flush();
      });
      expect(calls.status).toBe(3);
    });

    it('does not stack polls while one is still in flight', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
      const calls = { status: 0 };
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/status/device-1') {
          calls.status += 1;
          // First answer starts the polling; the poll's own request never returns.
          if (calls.status > 1) return new Promise<Response>(() => {});
          return makeJsonResponse({ data: { protected: true, lastJob: null, activeJobs: [activeJob()] } });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });

      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
        await flush();
      });
      expect(calls.status).toBe(2);
    });

    it('keeps the error banner steady across failing polls, so the page does not scroll every tick', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
      let statusCalls = 0;
      let releasePoll: (res: Response) => void = () => {};
      const failed = () => makeJsonResponse({ error: 'boom' }, false, 500);
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/status/device-1') {
          statusCalls += 1;
          if (statusCalls === 1) {
            return makeJsonResponse({ data: { protected: true, lastJob: null, activeJobs: [activeJob()] } });
          }
          if (statusCalls === 2) return failed();
          // Held open across a commit, as a real network gap is. act() would
          // otherwise batch a clear and a re-set into one render.
          return new Promise<Response>((resolve) => { releasePoll = resolve; });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });

      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(screen.getByTestId('device-backup-status-failed')).toBeTruthy();
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
      expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByTestId('device-backup-status-failed').parentElement, { block: 'center', behavior: 'smooth' });

      // The next poll is in flight: the banner must not blink off.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(statusCalls).toBe(3);
      expect(screen.getByTestId('device-backup-status-failed')).toBeTruthy();

      await act(async () => {
        releasePoll(failed());
        await flush();
        await flush();
      });
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    });

    it('clears the error banner once a later poll succeeds', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
      let statusCalls = 0;
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/status/device-1') {
          statusCalls += 1;
          if (statusCalls === 2) return makeJsonResponse({ error: 'boom' }, false, 500);
          return makeJsonResponse({ data: { protected: true, lastJob: null, activeJobs: [activeJob()] } });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });

      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(screen.getByTestId('device-backup-status-failed')).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(screen.queryByTestId('device-backup-status-failed')).toBeNull();
    });

    it('does not let an older poll response bring back a job that Stop already removed', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
      let statusCalls = 0;
      let releasePoll: (res: Response) => void = () => {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (url === '/backup/status/device-1') {
          statusCalls += 1;
          // Call 2 is the poll, held open across the whole stop.
          if (statusCalls === 2) return new Promise<Response>((resolve) => { releasePoll = resolve; });
          return makeJsonResponse({
            data: { protected: true, lastJob: null, activeJobs: statusCalls === 1 ? [activeJob()] : [] },
          });
        }
        if (url === '/backup/jobs?deviceId=device-1&limit=21') return makeJsonResponse({ data: [] });
        if (url === '/backup/snapshots?deviceId=device-1') return makeJsonResponse({ data: [] });
        if (url === '/backup/jobs/job-live/cancel' && method === 'POST') {
          return makeJsonResponse({ id: 'job-live', status: 'cancelled' });
        }
        return makeJsonResponse({}, false, 404);
      });

      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
      });
      expect(statusCalls).toBe(2);

      await act(async () => {
        fireEvent.click(screen.getByTestId('device-backup-active-job-stop'));
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('device-backup-stop-confirm'));
        await vi.advanceTimersByTimeAsync(0);
        await flush();
        await flush();
      });
      expect(statusCalls).toBe(3);
      expect(screen.queryByTestId('device-backup-active-job')).toBeNull();

      await act(async () => {
        releasePoll(makeJsonResponse({ data: { protected: true, lastJob: null, activeJobs: [activeJob()] } }));
        await flush();
        await flush();
      });
      expect(screen.queryByTestId('device-backup-active-job')).toBeNull();
    });

    it('surfaces the partial-delivery warning from a cancel that could not reach the agent', async () => {
      mockStatus(() => [activeJob()]);
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/backup/jobs/job-live/cancel') {
          return makeJsonResponse({ id: 'job-live', status: 'cancelled', warning: 'Stop signal not delivered' });
        }
        return base(input, init);
      });

      render(<DeviceBackupTab deviceId="device-1" />);
      fireEvent.click(await screen.findByTestId('device-backup-active-job-stop'));
      fireEvent.click(await screen.findByTestId('device-backup-stop-confirm'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith({
          type: 'warning', message: '1 stopped', detail: '1 stopped without reaching the device, which may still be uploading',
        });
      });
    });

    it('re-enables Stop and refetches nothing when the cancel fails', async () => {
      const calls = mockStatus(() => [activeJob()]);
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/backup/jobs/job-live/cancel') {
          return makeJsonResponse({ error: 'Nope' }, false, 500);
        }
        return base(input, init);
      });

      render(<DeviceBackupTab deviceId="device-1" />);
      const stop = (await screen.findByTestId('device-backup-active-job-stop')) as HTMLButtonElement;
      fireEvent.click(stop);
      fireEvent.click(await screen.findByTestId('device-backup-stop-confirm'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      });
      await waitFor(() => {
        expect((screen.getByTestId('device-backup-active-job-stop') as HTMLButtonElement).disabled).toBe(false);
      });
      expect(calls.status).toBe(1);
    });

    it('refreshes after a successful stop', async () => {
      const calls = mockStatus((call) => (call === 1 ? [activeJob()] : []));

      render(<DeviceBackupTab deviceId="device-1" />);
      fireEvent.click(await screen.findByTestId('device-backup-active-job-stop'));
      fireEvent.click(await screen.findByTestId('device-backup-stop-confirm'));

      await waitFor(() => {
        expect(screen.queryByTestId('device-backup-active-job')).toBeNull();
      });
      expect(calls.status).toBe(2);
    });

    it('does not poll when nothing is in flight', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-05T12:00:00.000Z'));
      const calls = mockStatus(() => []);

      render(<DeviceBackupTab deviceId="device-1" />);
      await act(async () => {
        await flush();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
        await flush();
      });
      expect(calls.status).toBe(1);
      expect(screen.queryByTestId('device-backup-active-jobs')).toBeNull();
    });

    it('renders the in-progress cards above Job History and stops a job through the cancel route', async () => {
      mockStatus(() => [activeJob()]);

      render(<DeviceBackupTab deviceId="device-1" />);
      const section = await screen.findByTestId('device-backup-active-jobs');
      const history = screen.getByText('Job History');
      expect(section.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      fireEvent.click(within(section).getByTestId('device-backup-active-job-stop'));
      fireEvent.click(await screen.findByTestId('device-backup-stop-confirm'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/backup/jobs/job-live/cancel', { method: 'POST' });
      });
    });
  });
});
