import { act, fireEvent, render, screen as globalScreen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseListHash } from '../shared/list/useListHashState';
import BackupJobList from './BackupJobList';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

// Mock the Toast singleton so we can assert what the cancel handler surfaces to
// the user (runAction and the warning path both route through showToast).
vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;


// The shared list draws every row twice, as a table and as phone cards. These
// tests read the table (and the details drawer), so the card copies are left
// out of every query.
const outsideCards = (els: HTMLElement[]) =>
  els.filter((el) => !el.closest('[data-testid="responsive-table-cards"]'));
const screen = new Proxy(globalScreen, {
  get(target, prop: string) {
    const match = /^(get|query|find)(All)?By(.+)$/.exec(prop);
    if (!match) return (target as never)[prop];
    const [, kind, all, by] = match;
    const queryAll = (target as never)[`queryAllBy${by}`] as (...a: unknown[]) => HTMLElement[];
    const pick = (args: unknown[]) => outsideCards(queryAll(...args));
    if (kind === 'query') {
      return (...args: unknown[]) => {
        const found = pick(args);
        if (all) return found;
        if (found.length > 1) throw new Error(`Found multiple elements for ${prop}`);
        return found[0] ?? null;
      };
    }
    const get = (...args: unknown[]) => {
      const found = pick(args);
      if (found.length === 0) return ((target as never)[`getBy${all ?? ''}${by}`] as (...a: unknown[]) => unknown)(...args);
      if (!all && found.length > 1) throw new Error(`Found multiple elements for ${prop}`);
      return all ? found : found[0];
    };
    if (kind === 'get') return get;
    return (...args: unknown[]) => waitFor(() => get(...args));
  },
}) as typeof globalScreen;

// Opens the details drawer of a job: the inline "View details", or the row menu
// when the row's inline slot is its Stop.
const viewDetails = async (device?: string) => {
  const row = (device ? screen.getByText(device).closest('tr') : screen.getAllByRole('row')[1]) as HTMLElement;
  const inline = within(row).queryByRole('button', { name: 'View details' });
  if (inline) {
    fireEvent.click(inline);
    return;
  }
  fireEvent.click(within(row).getByRole('button', { name: /Actions for/i }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'View details' }));
};
const stopButtonFor = (device: string) =>
  within(screen.getByText(device).closest('tr') as HTMLElement).getByRole('button', { name: 'Stop' });

const confirmStop = async (device: string) => {
  await act(async () => { fireEvent.click(stopButtonFor(device)); await flush(); });
  await act(async () => { fireEvent.click(globalScreen.getByTestId('backup-jobs-stop-confirm')); await flush(); });
};

// A running backup job with the live-progress fields the API now returns.
const runningJob = (overrides: Record<string, unknown> = {}) => ({
  id: 'job-run',
  type: 'file',
  deviceId: 'device-1',
  configId: 'config-1',
  deviceName: 'Beta Server',
  configName: 'Nightly',
  status: 'running',
  startedAt: '2026-04-01T00:00:00.000Z',
  completedAt: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  errorCount: 0,
  errorLog: null,
  ...overrides,
});

// A run the agent finished as `partial`: a restorable snapshot exists but most
// of the files failed (issue #3000 — 21 of 22 files failed, job still green).
const partialJob = (overrides: Record<string, unknown> = {}) => ({
  id: 'job-partial',
  type: 'file',
  deviceId: 'device-2',
  configId: 'config-1',
  deviceName: 'Gamma Laptop',
  configName: 'Nightly',
  status: 'partial',
  startedAt: '2026-04-01T18:00:00.000Z',
  completedAt: '2026-04-01T18:05:00.000Z',
  createdAt: '2026-04-01T17:59:00.000Z',
  totalSize: 3_355_443,
  fileCount: 1,
  totalFiles: 22,
  errorCount: 21,
  errorLog: 'access denied: C:\\Users\\a\\Documents',
  ...overrides,
});

// Flush the microtask queue (fetch → json → setState) without relying on
// timer-based async helpers, which do not compose with fake timers.
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

describe('BackupJobList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'execute' }] },
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the jobs and says that the read failed when a later answer has no list', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ data: [partialJob()] })).mockResolvedValue(makeJsonResponse({ data: null }));
    const { rerender } = render(<BackupJobList />);
    await screen.findByText('Gamma Laptop');
    rerender(<BackupJobList readAgain={1} />);
    expect(await screen.findByText('Failed to fetch backup jobs')).toBeTruthy();
    expect(screen.getByText('Gamma Laptop')).toBeTruthy();
  });

  describe('a link that names a job', () => {
    const follow = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    const listReads = () => fetchMock.mock.calls.filter(([url]) => url === '/backup/jobs').length;

    it('says that the job was not found, and Close takes it out of the address', async () => {
      window.location.hash = 'overview&job=gone&config=Nightly';
      fetchMock.mockResolvedValue(makeJsonResponse({ data: [partialJob()] }));
      render(<BackupJobList />);
      const said = await screen.findByTestId('backup-linked-job-not-found');
      expect(said).toHaveTextContent('was not found');
      expect(listReads()).toBe(1);
      fireEvent.click(within(said).getByRole('button', { name: 'Close' }));
      expect(screen.queryByTestId('backup-linked-job-not-found')).toBeNull();
      expect(window.location.hash).toMatch(/^#overview&filters=/);
      expect(parseListHash(window.location.hash).filter?.conditions).toEqual([{ field: 'config', operator: 'equals', value: 'Nightly' }]);
      expect(window.location.hash).not.toContain('job=');
    });

    it('does not say so of a job that is in the list, nor while no list was read', async () => {
      window.location.hash = 'overview&job=job-partial';
      let answer!: (r: Response) => void;
      fetchMock.mockImplementation((url) => (url === '/backup/jobs'
        ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(makeJsonResponse(partialJob()))));
      render(<BackupJobList />);
      await act(async () => {});
      expect(screen.queryByTestId('backup-linked-job-not-found')).toBeNull();
      await act(async () => answer(makeJsonResponse({ data: [partialJob()] })));
      expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Gamma Laptop');
      expect(screen.queryByTestId('backup-linked-job-not-found')).toBeNull();
    });

    it.each([
      ['the read failed', () => makeJsonResponse({ error: 'The store is away' }, false, 500), 'The store is away'],
      ['the answer had no list', () => makeJsonResponse({ data: null }), 'Failed to fetch backup jobs'],
    ])('does not say so when %s', async (_name, answer, said) => {
      window.location.hash = 'overview&job=gone';
      fetchMock.mockImplementation(async () => answer());
      render(<BackupJobList />);
      expect(await screen.findByText(said)).toBeTruthy();
      expect(screen.queryByTestId('backup-linked-job-not-found')).toBeNull();
    });

    it('reads the list again for a job that is newer than the list on screen', async () => {
      let rows: Record<string, unknown>[] = [partialJob()];
      fetchMock.mockImplementation(async (url) => makeJsonResponse(url === '/backup/jobs' ? { data: rows } : runningJob({ status: 'completed' })));
      render(<BackupJobList />);
      await screen.findByText('Gamma Laptop');
      rows = [partialJob(), runningJob({ status: 'completed' })];
      follow('overview&job=job-run');
      expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Beta Server');
      expect(listReads()).toBe(2);
      follow('overview&job=gone');
      expect(await screen.findByTestId('backup-linked-job-not-found')).toBeTruthy();
      expect(listReads()).toBe(3);
    });
  });

  it.each(['completed', 'checkpointed'])('labels a %s warning without an error', async status => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({ status, warning: 'Check the file list' })] }));
    render(<BackupJobList />);
    const row = (await screen.findByText('Beta Server')).closest('tr')!;
    expect(within(row).getByTestId('backup-job-warning-label')).toBeTruthy();
    expect(row).toHaveTextContent('Check the file list');
  });

  it.each([
    [{laterSeries: true}, 'Part saved, continues in the next run'],
    [{laterSeries: true, partUnused: true}, 'Part no longer needed'],
    [{}, 'Checkpoint uploaded'],
  ])('labels a later part without changing first backups (%s)', async (part, label) => {
    fetchMock.mockResolvedValue(makeJsonResponse({data: [runningJob({status: 'checkpointed', ...part})]}));
    render(<BackupJobList />);
    expect(await screen.findByTestId('backup-job-checkpointed')).toHaveTextContent(label);
  });

  it.each([
    ['parent_mismatch', 'The backup used a different previous restore point. Retry the backup to create a restore point.'],
    ['newer_backup', 'A newer backup finished first. Breeze kept the newer result. No action is needed.'],
    ['future_reason', 'Explanation from the server'],
  ])('shows the reason for %s in the list and details', async (autoRefusal, reason) => {
    const failed = runningJob({status: 'failed', autoRefusal, errorLog: 'Explanation from the server'});
    fetchMock.mockImplementation(async url => makeJsonResponse(url === '/backup/jobs' ? {data: [failed]} : failed));
    render(<BackupJobList />);
    expect((await screen.findByTestId('backup-job-error-summary')).title).toBe(reason);
    await viewDetails('Beta Server');
    expect(await screen.findByText(reason, {selector: 'pre'})).toBeTruthy();
  });

  it('reads the list again for another readAgain', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [partialJob()] }));
    const { rerender } = render(<BackupJobList readAgain={1} />);
    await screen.findByText('Gamma Laptop');
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [partialJob({ deviceName: 'Newly started' })] }));
    rerender(<BackupJobList readAgain={2} />);
    expect(await screen.findByText('Newly started')).toBeInTheDocument();
  });

  it('shows a checkpoint as its own terminal outcome', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({ status: 'checkpointed', errorLog: 'deferred_for_update' })] }));
    render(<BackupJobList />);
    const row = (await screen.findByText('Beta Server')).closest('tr')!;
    expect(within(row).getByText('Seeding was postponed for an update.')).toHaveAttribute('data-severity', 'neutral');
    expect(within(row).getByText('Checkpoint uploaded')).toBeTruthy();
    expect(within(row).queryByText('Stop')).toBeNull();
  });

  it('omits estimates for an identified seed upload', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [
      runningJob({ seedSeriesId: 'series', transferredSize: 1000, totalSize: 4000 }),
    ] }));
    render(<BackupJobList />);
    await screen.findByText('Beta Server');
    expect(screen.getByText('Uploading').closest('tr')).not.toHaveTextContent('%');
    expect(screen.queryByTestId('backup-job-eta')).toBeNull();
  });

  it.each([
    ['seed_snapshot_dropped', 'The checkpoint was discarded.'],
    ['seed_not_due', 'Seeding is not due to continue yet.'],
    ['seed_window_closed', 'The backup window has closed.'],
    ['helper_downgraded', 'The installed backup helper no longer supports seeding.'],
    ['seed_result_missing', 'The backup helper did not return a complete seeding report.'],
    ['seed_result_mismatch', 'The seeding report did not match this job.'],
    ['base_unavailable', 'The previous backup is unavailable.'],
    ['seed_empty_slice', 'This run made no progress.'],
    ['deferred_for_update', 'Seeding was postponed for an update.'],
    ['deferred_for_reboot', 'Seeding was postponed for a restart.'],
    ['seeding_disabled', 'Seeding is turned off.'],
    ['seed_checkpoint_mismatch', 'The uploaded checkpoint did not match this backup.'],
    ['seed_epoch_conflict', 'Seeding progress changed before the checkpoint could be confirmed.'],
    ['future_code', 'future_code'],
  ])('explains %s in the summary and details', async (errorLog, reason) => {
    const failed = runningJob({ status: 'failed', errorLog });
    fetchMock.mockImplementation(async url => makeJsonResponse(url === '/backup/jobs' ? { data: [failed] } : failed));
    render(<BackupJobList />);
    expect((await screen.findByTestId('backup-job-error-summary')).title).toBe(reason);
    await viewDetails('Beta Server');
    expect(await screen.findByText(reason, { selector: 'pre' })).toBeTruthy();
  });

  it('translates complete lines while preserving codes within paths', async () => {
    const errorLog = 'scan/seed_result_missing\nseed_result_missing\nseed_result_mismatch';
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({ status: 'failed', errorLog })] }));
    render(<BackupJobList />);
    expect((await screen.findByTestId('backup-job-error-summary')).title).toBe(
      'scan/seed_result_missing\nThe backup helper did not return a complete seeding report.\nThe seeding report did not match this job.'
    );
  });

  it('loads inline job details from the backup jobs API', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              type: 'file',
              deviceId: 'device-1',
              configId: 'config-1',
              deviceName: 'Alpha Workstation',
              configName: 'Nightly',
              status: 'failed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 1024,
              fileCount: 10,
              errorCount: 1,
              errorLog: 'dispatch failed',
            },
          ],
        });
      }

      if (url === '/backup/jobs/job-1') {
        return makeJsonResponse({
          id: 'job-1',
          type: 'file',
          deviceId: 'device-1',
          configId: 'config-1',
          deviceName: 'Alpha Workstation',
          configName: 'Nightly',
          status: 'failed',
          startedAt: '2026-04-01T18:00:00.000Z',
          completedAt: '2026-04-01T18:02:00.000Z',
          createdAt: '2026-04-01T17:59:00.000Z',
          updatedAt: '2026-04-01T18:03:00.000Z',
          totalSize: 1024,
          fileCount: 10,
          errorCount: 1,
          errorLog: 'Full restore dispatch failed: queue unavailable',
          snapshotId: 'snapshot-1',
          policyId: 'policy-1',
          featureLinkId: 'feature-link-1',
        });
      }

      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');

    expect(await screen.findByText('snapshot-1')).toBeTruthy();
    expect(screen.getByText('policy-1')).toBeTruthy();
    expect(screen.getByText(/Full restore dispatch failed: queue unavailable/i)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/backup/jobs/job-1');
    // The body scrolls inside the drawer, with the padding every details drawer has.
    const body = screen.getByText('snapshot-1').closest('.overflow-y-auto') as HTMLElement;
    expect(body).toHaveClass('flex-1', 'overflow-y-auto', 'px-5', 'py-4');
    expect(screen.getByRole('dialog')).toContainElement(body);
    expect(within(body).getByText(/Full restore dispatch failed: queue unavailable/i)).toBeTruthy();
  });

  it.each([
    ['one organization is open', { currentOrgId: 'org-1', allOrgs: false }, 'read', 'completed', true, 'file'],
    ['the backup is of a whole system', { currentOrgId: 'org-1', allOrgs: false }, 'read', 'completed', true, 'system_image'],
    ['the backup is of a database', { currentOrgId: 'org-1', allOrgs: false }, 'read', 'completed', false, 'mssql'],
    ['the backup is of a virtual machine', { currentOrgId: 'org-1', allOrgs: false }, 'read', 'completed', false, 'hyperv'],
    ['all organizations are in view', { currentOrgId: null, allOrgs: true }, 'read', 'completed', false, 'file'],
    ['the role may not read backups', { currentOrgId: 'org-1', allOrgs: false }, 'none', 'completed', false, 'file'],
    ['the backup is a part that cannot be restored yet', { currentOrgId: 'org-1', allOrgs: false }, 'read', 'checkpointed', false, 'file'],
  ])('leads from the snapshot of a job to its restore only where that works: %s (F41)', async (_name, scope, action, status, offered, kind) => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'organizations', action: 'read' }, { resource: 'backup', action }] } } as never);
    useOrgStore.setState({ ...scope, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
    const job = { id: 'job-1', type: 'manual', kind, deviceId: 'device-1', deviceName: 'Alpha Workstation', configName: 'Nightly', status, startedAt: null, completedAt: null, errorCount: 0 };
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input) === '/backup/jobs' ? { data: [job] } : { ...job, snapshotId: 'snapshot-1' }));
    render(<BackupJobList />);
    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');
    await screen.findByText('snapshot-1');
    const link = screen.queryByRole('link', { name: 'Restore from this snapshot' });
    if (offered) expect(link).toHaveAttribute('href', '#restore?snapshot=job-1');
    else expect(link).toBeNull();
  });

  describe('what a job came from, in its details', () => {
    const POLICY = { id: 'cp-1', name: 'Servers' };
    const open = async (details: object, permissions: object[], kind = 'file') => {
      useAuthStore.setState({ user: { id: 'u1', permissions } } as never);
      useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
      const job = { id: 'job-1', type: 'scheduled', kind, deviceId: 'device-1', deviceName: 'Alpha Workstation', configName: 'Nightly', status: 'completed', startedAt: null, completedAt: null, errorCount: 0 };
      fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input) === '/backup/jobs' ? { data: [job] } : { ...job, ...details }));
      render(<BackupJobList />);
      await screen.findByText('Alpha Workstation');
      await viewDetails('Alpha Workstation');
      return screen.findByTestId('backup-job-policy');
    };
    const BACKUP = { resource: 'backup', action: 'read' };
    const DEVICES = { resource: 'devices', action: 'read' };

    it('names the configuration policy and leads to it', async () => {
      const policy = await open({ configurationPolicy: POLICY, featureLinkId: 'link-1', snapshotId: 'provider-1' }, [BACKUP, DEVICES]);
      expect(within(policy).getByRole('link', { name: 'Servers' })).toHaveAttribute('href', '/configuration-policies/cp-1');
      expect(screen.getByRole('link', { name: 'Open this snapshot' })).toHaveAttribute('href', '#snapshots&snapshot=job-1');
    });

    it('names it without a link for a person who may not open it', async () => {
      const policy = await open({ configurationPolicy: POLICY }, [BACKUP]);
      expect(policy).toHaveTextContent('Servers');
      expect(within(policy).queryByRole('link')).toBeNull();
    });

    it('keeps the id where the server names no policy', async () => {
      expect(await open({ configurationPolicy: null, policyId: 'policy-9' }, [BACKUP, DEVICES])).toHaveTextContent('policy-9');
    });

    it('says that there is a policy when its name is not for this person', async () => {
      expect(await open({ configurationPolicy: null, featureLinkId: 'link-1' }, [BACKUP, DEVICES])).toHaveTextContent('A policy that was removed or that you may not see');
    });

    it('keeps the ids for support behind "Show details"', async () => {
      await open({ configurationPolicy: POLICY, featureLinkId: 'link-1', snapshotId: 'provider-1' }, [BACKUP, DEVICES]);
      expect(screen.getByText('link-1')).not.toBeVisible();
      fireEvent.click(screen.getByText('Show details'));
      expect(screen.getByText('link-1')).toBeVisible();
      expect(screen.getByText('provider-1')).toBeVisible();
    });

    it('opens the snapshot of a database, too, though it is not restored from there', async () => {
      await open({ snapshotId: 'provider-1' }, [BACKUP, DEVICES], 'mssql');
      expect(screen.getByRole('link', { name: 'Open this snapshot' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Restore from this snapshot' })).toBeNull();
    });
  });

  it('shows an error when job details cannot be loaded', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              type: 'file',
              deviceId: 'device-1',
              configId: 'config-1',
              deviceName: 'Alpha Workstation',
              configName: 'Nightly',
              status: 'completed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 1024,
              fileCount: 10,
              errorCount: 0,
              errorLog: null,
            },
          ],
        });
      }

      if (url === '/backup/jobs/job-1') {
        return makeJsonResponse({ error: 'Job details unavailable' }, false, 502);
      }

      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');

    await waitFor(() => expect(screen.getByText('Job details unavailable')).toBeTruthy());
  });

  it('renders live progress (percent, files, speed) for a running job', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:01:00.000Z')); // 60s after startedAt

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 6_000_000,
              totalSize: 10_000_000,
              fileCount: 5,
              totalFiles: 20,
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.getByText('Beta Server')).toBeTruthy();
    expect(screen.getByText('60%')).toBeTruthy();
    expect(screen.getByText('5 / 20 files')).toBeTruthy();
    // Average fallback: 6,000,000 B / 60 s = ~97.66 KB/s.
    expect(screen.getByText(/\/s$/)).toBeTruthy();
    // No stalled badge without a lastProgressAt timestamp.
    expect(screen.queryByTestId('backup-job-stalled')).toBeNull();
  });

  it('shows an ETA for a running job with a total and a speed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:01:00.000Z')); // 60s after startedAt

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              // 1 MB in 60 s → 9 MB left at ~16.7 KB/s = 540 s.
              transferredSize: 1_000_000,
              totalSize: 10_000_000,
              lastKeepaliveAt: '2026-04-01T00:00:55.000Z',
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.getByTestId('backup-job-eta').textContent).toBe('about 9m left');
  });

  it('says why a running job sits at 0 bytes while an interrupted run is released (#12693)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:10:00.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 0,
              lastKeepaliveAt: '2026-04-01T00:09:50.000Z',
              writerWaitUntil: '2026-04-01T00:20:30.000Z',
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    const note = screen.getByTestId('backup-job-writer-wait');
    expect(note.textContent).toContain('Waiting for the interrupted run to be released');
    expect(note.textContent).toContain('starts in about 10m');
    expect(screen.queryByTestId('backup-job-stalled')).toBeNull();
  });

  it.each([
    [undefined, null],
    ['inventorying', 'Counting files'],
    ['uploading', 'Checking files'],
    ['scanning', 'Files scanned: 2,000,000'],
    ['checking', 'Files checked: 2,000,000'],
  ])('shows activity in the list and expanded details when reported (%s)', async (phase, label) => {
    const counting = phase === 'scanning' || phase === 'checking';
    const run = runningJob({
      phase, phaseFiles: counting ? 2000000 : undefined, totalSize: 3000,
      seedSeriesId: phase === 'inventorying' ? 's' : null, transferredSize: 0, verifiedSize: 100,
    });
    fetchMock.mockImplementation(async input => makeJsonResponse(String(input) === '/backup/jobs' ? { data: [run] } : run));
    render(<BackupJobList />);
    await act(async () => { await flush(); });
    if (counting) expect(screen.queryByText('0%')).toBeNull();
    if (label) expect(screen.getByText(label)).toBeVisible();
    expect(screen.queryByText('Uploading')).toBeNull();
    await viewDetails();
    await act(async () => { await flush(); });
    if (label) expect(screen.getAllByText(label)).toHaveLength(2);
    expect(screen.queryByText('Uploading')).toBeNull();
  });

  it('counts the files of an earlier upload while they are checked', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({
      phase: 'recovering', transferredSize: 0, bytesProcessed: 0, totalSize: 3000, fileCount: 0, totalFiles: 2000020,
      verifiedSize: 1200, verifiedFiles: 154300,
    })] }));
    render(<BackupJobList />);
    await act(async () => { await flush(); });
    expect(screen.getByText('Checking data already uploaded · Files checked: 154,300')).toBeVisible();
    // Nothing is uploaded yet, so neither number says how far the check is.
    expect(screen.queryByText('0%')).toBeNull();
    expect(screen.queryByText(/2,?000,?020/)).toBeNull();
  });

  // Agents up to v0.133.0 count these files but report no phase.
  it('names the check of an older agent that reports no phase', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({
      transferredSize: 0, totalSize: 3000, fileCount: 0, totalFiles: 2000020, verifiedSize: 1200, verifiedFiles: 154300,
    })] }));
    render(<BackupJobList />);
    await act(async () => { await flush(); });
    expect(screen.getByText('Checking data already uploaded · Files checked: 154,300')).toBeVisible();
    expect(screen.queryByText('0%')).toBeNull();
  });

  // With a previous backup the device then compares every file with that one,
  // and that count starts at 1.
  it('does not count the checked files backwards', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({
      phase: 'checking', phaseFiles: 1, transferredSize: 0, totalSize: 3000, verifiedSize: 1200, verifiedFiles: 154300,
    })] }));
    render(<BackupJobList />);
    await act(async () => { await flush(); });
    expect(screen.getByText('Files checked: 154,300')).toBeVisible();
  });

  it('shows the reported writer wait without an estimated time', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({writerPhase:'waiting_for_previous_writer', seedSeriesId: 's'})] }));
    render(<BackupJobList />);
    await act(async () => { await flush(); });
    expect(screen.getByText("Waiting for the previous backup run's session to end")).toBeVisible();
  });

  it('shows no wait note for a running job that is not waiting', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({ data: [runningJob({ writerWaitUntil: null })] });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.queryByTestId('backup-job-writer-wait')).toBeNull();
  });

  it('shows no ETA for a stalled running job', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:10:00.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 1_000_000,
              totalSize: 10_000_000,
              lastKeepaliveAt: '2026-04-01T00:05:00.000Z',
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.getByTestId('backup-job-stalled')).toBeTruthy();
    expect(screen.queryByTestId('backup-job-eta')).toBeNull();
  });

  it('updates progress and computes speed across two poll refreshes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:10.000Z'));

    let call = 0;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        call += 1;
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: call === 1 ? 1_000_000 : 5_000_000,
              totalSize: 10_000_000,
              fileCount: call === 1 ? 2 : 8,
              totalFiles: 20,
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.getByText('10%')).toBeTruthy();
    expect(screen.getByText('2 / 20 files')).toBeTruthy();

    // Second poll refresh: 5s later, 4 MB more transferred.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flush();
    });

    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText('8 / 20 files')).toBeTruthy();
    // Delta speed = 4,000,000 B / 5 s = ~781 KB/s.
    expect(screen.getByText(/\/s$/)).toBeTruthy();
  });

  it('shows a stalled badge when a running job has no progress for over 2 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:10:00.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 1000,
              totalSize: 10_000,
              fileCount: 1,
              totalFiles: 5,
              lastProgressAt: '2026-04-01T00:05:00.000Z', // 5 min old
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    const badge = screen.getByTestId('backup-job-stalled');
    expect(badge).toBeTruthy();
    expect(badge.getAttribute('title')).toContain('5');
  });

  it('does not show a stalled badge when progress is recent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:05:30.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 1000,
              totalSize: 10_000,
              fileCount: 1,
              totalFiles: 5,
              lastProgressAt: '2026-04-01T00:05:00.000Z', // 30s old
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.queryByTestId('backup-job-stalled')).toBeNull();
  });

  it('#2798: no stalled badge while the agent is alive, even if no file has finished for minutes', async () => {
    // lastProgressAt now advances only when bytes/files move; one large file
    // legitimately holds it still. The badge is about a silent agent, so it
    // keys on lastKeepaliveAt.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:10:00.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 1000,
              totalSize: 10_000,
              fileCount: 1,
              totalFiles: 5,
              lastProgressAt: '2026-04-01T00:05:00.000Z', // 5 min without a transfer
              lastKeepaliveAt: '2026-04-01T00:09:45.000Z', // agent alive 15s ago
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.queryByTestId('backup-job-stalled')).toBeNull();
  });

  it('#2798: shows the stalled badge when the keepalive itself goes quiet', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:10:00.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: 1000,
              totalSize: 10_000,
              lastProgressAt: '2026-04-01T00:02:00.000Z',
              lastKeepaliveAt: '2026-04-01T00:06:00.000Z', // 4 min silent
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    const badge = screen.getByTestId('backup-job-stalled');
    expect(badge.getAttribute('title')).toContain('4');
  });

  it('groups the digits of the files done so far (SB21)', async () => {
    fetchMock.mockImplementation(async () => makeJsonResponse({ data: [runningJob({ fileCount: 12000, totalFiles: 1843211 })] }));
    render(<BackupJobList />);
    expect(await screen.findByText('12,000 / 1,843,211 files')).toBeTruthy();
  });

  it.each([
    ['a number, with its digits grouped', 12000, '12,000'],
    ['0 when the agent reported 0', 0, '0'],
    ['that no number was reported', null, '\u2014Not reported'],
  ])('shows in the details of a job %s (SB21)', async (_name, fileCount, text) => {
    const job = {
      id: 'job-1', type: 'file', deviceId: 'device-1', configId: 'config-1', deviceName: 'Alpha Workstation', configName: 'Nightly',
      status: 'completed', startedAt: '2026-04-01T18:00:00.000Z', completedAt: '2026-04-01T18:02:00.000Z',
      createdAt: '2026-04-01T17:59:00.000Z', updatedAt: '2026-04-01T18:03:00.000Z', totalSize: 10, fileCount, errorCount: 0, errorLog: null,
    };
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input) === '/backup/jobs' ? { data: [job] } : job));
    render(<BackupJobList />);
    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');
    expect((await screen.findByText('Files')).nextElementSibling?.textContent).toBe(text);
  });

  it('renders a legacy running job with null progress fields without NaN or Infinity', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:01:00.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            runningJob({
              transferredSize: null,
              totalSize: null,
              fileCount: null,
              totalFiles: null,
              lastProgressAt: null,
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    const { container } = render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    expect(screen.getByText('Beta Server')).toBeTruthy();
    expect(container.textContent).not.toMatch(/NaN|Infinity/);
    expect(screen.queryByTestId('backup-job-stalled')).toBeNull();
  });

  it('keeps the table rendered during a background poll refresh (no full-page spinner)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:10.000Z'));

    let call = 0;
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        call += 1;
        if (call === 1) {
          return makeJsonResponse({
            data: [runningJob({ transferredSize: 1_000_000, totalSize: 10_000_000, fileCount: 2, totalFiles: 20 })],
          });
        }
        // Poll refresh: leave the request in flight so `loading` stays true.
        return new Promise<Response>(() => {});
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });
    expect(screen.getByText('Beta Server')).toBeTruthy();

    // Poll tick fires; the in-flight refresh keeps loading=true. The table must
    // stay rendered rather than being replaced by the full-page spinner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flush();
    });
    expect(screen.getByText('Beta Server')).toBeTruthy();
  });

  it('shows no speed when a running job makes no progress between polls (stalled)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:10.000Z'));

    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [runningJob({ transferredSize: 2_000_000, totalSize: 10_000_000, fileCount: 4, totalFiles: 20 })],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });
    // First render uses the average-since-start fallback (no prior sample).
    expect(screen.getByText(/\/s$/)).toBeTruthy();

    // Second poll: identical byte count -> zero delta -> no speed shown.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flush();
    });
    expect(screen.queryByText(/\/s$/)).toBeNull();
  });

  it('does not revert an optimistic cancel when a poll GET in flight reports running', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:10.000Z'));

    let listCall = 0;
    let releasePoll: (() => void) | undefined;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        listCall += 1;
        const running = {
          data: [runningJob({ id: 'job-run', transferredSize: 1_000_000, totalSize: 10_000_000, fileCount: 2, totalFiles: 20 })],
        };
        if (listCall === 1) return makeJsonResponse(running);
        // Poll GET: resolve only when released, and it still reports "running".
        return new Promise<Response>((resolve) => {
          releasePoll = () => resolve(makeJsonResponse(running));
        });
      }
      if (url === '/backup/jobs/job-run/cancel') {
        return makeJsonResponse({ id: 'job-run', status: 'cancelled' });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    // Poll GET goes in flight (pending) before the user cancels.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flush();
    });

    // User stops the job — POST resolves, optimistic Cancelled shown.
    await confirmStop('Beta Server');
    // Scope to the job row — "Cancelled"/"Running" also appear as filter options.
    const rowAfterCancel = screen.getByText('Beta Server').closest('tr') as HTMLElement;
    expect(within(rowAfterCancel).getByText('Cancelled')).toBeTruthy();

    // The stale in-flight poll now resolves reporting "running"; it must not win.
    await act(async () => {
      releasePoll?.();
      await flush();
    });
    const rowAfterPoll = screen.getByText('Beta Server').closest('tr') as HTMLElement;
    expect(within(rowAfterPoll).getByText('Cancelled')).toBeTruthy();
    expect(within(rowAfterPoll).queryByText('Running')).toBeNull();
  });

  it.each([
    [{ waitingForDevice: true }, 'Waiting for the device to connect'],
    [{ waitingForDevice: false }, 'Waiting for its turn'],
    [{ lastKeepaliveAt: '2026-04-01T00:00:00.000Z' }, 'Waiting for another backup on this device to finish'],
  ])('says what a queued job waits for (%o)', async (state, label) => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({ status: 'pending', startedAt: null, ...state })] }));
    render(<BackupJobList />);
    const row = (await screen.findByText('Beta Server')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Queued')).toBeTruthy();
    expect(within(row).getByTestId('backup-job-queued-wait').textContent).toBe(label);
  });

  it('shows a queued job as running without a reload', async () => {
    vi.useFakeTimers();
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      return makeJsonResponse({ data: [runningJob(calls === 1 ? { status: 'pending', startedAt: null } : {})] });
    });
    render(<BackupJobList />);
    await act(async () => { await flush(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); await flush(); });
    const row = screen.getByText('Beta Server').closest('tr') as HTMLElement;
    expect(within(row).getByText('Running')).toBeTruthy();
  });

  it('says that access is missing, without Retry, when the jobs are refused', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Forbidden' }, false, 403));
    render(<BackupJobList />);
    expect(await screen.findByText(/have permission/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry|try again/i })).toBeNull();
  });

  it.each([
    ['file', 'Files'],
    ['system_image', 'System image'],
    ['system_state', 'System state'],
    ['mssql', 'SQL Server'],
    ['hyperv', 'Hyper-V'],
  ])('names the kind of backup (%s)', async (kind, label) => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [runningJob({ type: 'scheduled', kind })] }));
    render(<BackupJobList />);
    const row = (await screen.findByText('Beta Server')).closest('tr') as HTMLElement;
    expect(within(row).getByTestId('backup-job-kind').textContent).toBe(label);
    expect(within(row).getByText('Scheduled')).toBeTruthy();
  });

  it('shows what a completed job stored, with uploaded and reused bytes', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              type: 'file',
              deviceId: 'device-1',
              configId: 'config-1',
              deviceName: 'Alpha Workstation',
              configName: 'Nightly',
              status: 'completed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 10_485_760,
              fileCount: 10,
              errorCount: 0,
              errorLog: null,
            },
          ],
        });
      }
      if (url === '/backup/jobs/job-1') {
        return makeJsonResponse({
          id: 'job-1',
          type: 'file',
          deviceId: 'device-1',
          configId: 'config-1',
          deviceName: 'Alpha Workstation',
          configName: 'Nightly',
          status: 'completed',
          createdAt: '2026-04-01T17:59:00.000Z',
          updatedAt: '2026-04-01T18:03:00.000Z',
          totalSize: 10_485_760, // 10 MB protected
          referencedSize: 4_194_304, // 4 MB reused -> 6 MB uploaded
          dataAccounting: { protectedBytes: 10_485_760, uploadedBytes: 6_291_456, reusedBytes: 4_194_304, processedBytes: null, runKind: 'incremental', fullRunReason: null },
          fileCount: 10,
          errorLog: null,
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');

    const summary = (await screen.findByText('What this run stored')).closest('[data-testid="backup-job-data-summary"]') as HTMLElement;
    expect(summary.textContent).toContain('10.0 MB');
    expect(summary.textContent).toContain('6.00 MB');
    expect(summary.textContent).toContain('Uploaded this run');
    expect(summary.textContent).toContain('Reused from earlier backups');
  });

  it('shows uploaded and reused bytes, and a Full chip with its reason, in the Size cell', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              type: 'file',
              deviceId: 'device-1',
              configId: 'config-1',
              deviceName: 'Alpha Workstation',
              configName: 'Nightly',
              status: 'completed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 10_485_760,
              errorCount: 0,
              errorLog: null,
              dataAccounting: { protectedBytes: 10_485_760, uploadedBytes: 10_485_760, reusedBytes: 0, processedBytes: null, runKind: 'full', fullRunReason: 'no_prior_snapshot' },
            },
            {
              id: 'job-2',
              type: 'file',
              deviceId: 'device-2',
              configId: 'config-1',
              deviceName: 'Beta Server',
              configName: 'Nightly',
              status: 'failed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 10_485_760,
              transferredSize: 6_291_456,
              errorCount: 0,
              errorLog: 'failed to upload file to s3: SlowDown',
              dataAccounting: { protectedBytes: null, uploadedBytes: null, reusedBytes: null, processedBytes: 6_291_456, runKind: 'incremental', fullRunReason: null },
            },
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const fullRow = (await screen.findByText('Alpha Workstation')).closest('tr') as HTMLElement;
    expect(within(fullRow).getByTestId('backup-job-data-summary').textContent).toContain('10.0 MB uploaded · 0 B reused');
    expect(within(fullRow).getByTestId('backup-run-full').getAttribute('title')).toBe('First backup for this device and destination');

    const failedRow = screen.getByText('Beta Server').closest('tr') as HTMLElement;
    const failedCell = within(failedRow).getByTestId('backup-job-data-summary');
    expect(failedCell.textContent).toContain('6.00 MB processed before it stopped');
    expect(failedCell.textContent).not.toMatch(/uploaded/i);
  });

  it('renders no data summary when an older API sends no dataAccounting', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              type: 'file',
              deviceId: 'device-1',
              configId: 'config-1',
              deviceName: 'Alpha Workstation',
              configName: 'Nightly',
              status: 'completed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 10_485_760,
              fileCount: 10,
              errorCount: 0,
              errorLog: null,
            },
          ],
        });
      }
      if (url === '/backup/jobs/job-1') {
        return makeJsonResponse({
          id: 'job-1',
          type: 'file',
          deviceId: 'device-1',
          configId: 'config-1',
          status: 'completed',
          createdAt: '2026-04-01T17:59:00.000Z',
          updatedAt: '2026-04-01T18:03:00.000Z',
          totalSize: 10_485_760,
          referencedSize: null,
          fileCount: 10,
          errorLog: null,
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');

    // Detail panel opens (snapshot/error sections load) but no data summary.
    await screen.findByText(/No error log recorded/i);
    expect(screen.queryByTestId('backup-job-data-summary')).toBeNull();
  });

  it('shows zero uploaded when reused exceeds the total (no negatives)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            {
              id: 'job-1',
              type: 'file',
              deviceId: 'device-1',
              configId: 'config-1',
              deviceName: 'Alpha Workstation',
              configName: 'Nightly',
              status: 'completed',
              startedAt: '2026-04-01T18:00:00.000Z',
              completedAt: '2026-04-01T18:02:00.000Z',
              createdAt: '2026-04-01T17:59:00.000Z',
              totalSize: 1024,
              fileCount: 10,
              errorCount: 0,
              errorLog: null,
            },
          ],
        });
      }
      if (url === '/backup/jobs/job-1') {
        return makeJsonResponse({
          id: 'job-1',
          type: 'file',
          deviceId: 'device-1',
          configId: 'config-1',
          status: 'completed',
          createdAt: '2026-04-01T17:59:00.000Z',
          updatedAt: '2026-04-01T18:03:00.000Z',
          totalSize: 1024, // 1 KB protected
          referencedSize: 4096, // 4 KB referenced -> negative delta must clamp to 0
          dataAccounting: { protectedBytes: 1024, uploadedBytes: 0, reusedBytes: 4096, processedBytes: null, runKind: 'incremental', fullRunReason: null },
          fileCount: 10,
          errorLog: null,
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Alpha Workstation');
    await viewDetails('Alpha Workstation');

    const savings = (await screen.findByText('What this run stored')).closest('[data-testid="backup-job-data-summary"]') as HTMLElement;
    // No negative byte value should ever be rendered.
    expect(savings.textContent).not.toMatch(/-\d/);
    expect(savings.textContent).toContain('1.00 KB'); // protected
  });

  it('surfaces the warning when a cancel returns HTTP 200 with a partial-delivery warning', async () => {
    const warning =
      'Job marked as cancelled but the stop signal could not be delivered to the agent. The backup may still be running on the device.';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [runningJob({ transferredSize: 100, totalSize: 1000, fileCount: 1, totalFiles: 2 })],
        });
      }
      if (url === '/backup/jobs/job-run/cancel') {
        // 200 OK, no success:false — a partial success runAction treats as
        // success. The `warning` must still reach the user.
        return makeJsonResponse({ id: 'job-run', status: 'cancelled', warning });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    await screen.findByText('Beta Server');
    await confirmStop('Beta Server');

    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: '1 stopped', detail: expect.stringContaining('may still be uploading') })
    );
    // The partial failure must NOT be reported as a clean success.
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('renders a recently-cancelled job as completed when an in-flight poll reports completed', async () => {
    // Pins that the reconcile uses TERMINAL_STATUSES (not a narrowed
    // `=== "cancelled"` check): the server winning with a DIFFERENT terminal
    // status must be accepted, not stuck showing "Cancelled".
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:10.000Z'));

    let listCall = 0;
    let releasePoll: (() => void) | undefined;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        listCall += 1;
        if (listCall === 1) {
          return makeJsonResponse({
            data: [runningJob({ id: 'job-run', transferredSize: 1_000_000, totalSize: 10_000_000, fileCount: 2, totalFiles: 20 })],
          });
        }
        // Poll GET: resolve only when released, reporting a terminal "completed".
        const completed = {
          data: [
            runningJob({
              id: 'job-run',
              status: 'completed',
              completedAt: '2026-04-01T00:00:20.000Z',
              transferredSize: 10_000_000,
              totalSize: 10_000_000,
              fileCount: 20,
              totalFiles: 20,
            }),
          ],
        };
        return new Promise<Response>((resolve) => {
          releasePoll = () => resolve(makeJsonResponse(completed));
        });
      }
      if (url === '/backup/jobs/job-run/cancel') {
        return makeJsonResponse({ id: 'job-run', status: 'cancelled' });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await act(async () => {
      await flush();
    });

    // Poll GET goes in flight before the user cancels.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await flush();
    });

    // User stops the job — optimistic Cancelled shown.
    await confirmStop('Beta Server');
    const rowAfterCancel = screen.getByText('Beta Server').closest('tr') as HTMLElement;
    expect(within(rowAfterCancel).getByText('Cancelled')).toBeTruthy();

    // The in-flight poll resolves reporting "completed" — a terminal status the
    // reconcile must accept, replacing the optimistic Cancelled.
    await act(async () => {
      releasePoll?.();
      await flush();
    });
    const rowAfterPoll = screen.getByText('Beta Server').closest('tr') as HTMLElement;
    expect(within(rowAfterPoll).getByText('Completed')).toBeTruthy();
    expect(within(rowAfterPoll).queryByText('Cancelled')).toBeNull();
  });

  it('renders a partial job with its own status and never as "Queued"', async () => {
    // normalizeStatus() used to have no branch for `partial`, so it fell through
    // to "queued" — a finished backup showed a clock and looked stuck forever.
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({ data: [partialJob()] });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    // Scope to the job row — "Queued"/"Partial" also appear as filter options.
    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Partial')).toBeTruthy();
    expect(within(row).queryByText('Queued')).toBeNull();
    expect(within(row).queryByText('Completed')).toBeNull();
  });

  it('shows the failed file count on the collapsed row without expanding details', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({ data: [partialJob()] });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    const failed = within(row).getByTestId('backup-job-failed-count');
    expect(failed.textContent).toContain('21');
    // The count must come from the list payload, not a details fetch.
    expect(fetchMock).not.toHaveBeenCalledWith('/backup/jobs/job-partial');
  });

  it('shows the failed file count for a completed job that had file errors', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [partialJob({ status: 'completed', errorCount: 3 })],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Completed')).toBeTruthy();
    expect(within(row).getByTestId('backup-job-failed-count').textContent).toContain('3');
  });

  it('shows no failed-count indicator for a clean job', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [partialJob({ status: 'completed', errorCount: 0, errorLog: null })],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    await screen.findByText('Gamma Laptop');
    expect(screen.queryByTestId('backup-job-failed-count')).toBeNull();
  });

  it('shows what a partial job stored', async () => {
    // A partial run still produced a restorable snapshot, so the dedup detail is
    // as meaningful as it is for a completed one.
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({ data: [partialJob({ totalSize: 10_485_760 })] });
      }
      if (url === '/backup/jobs/job-partial') {
        return makeJsonResponse({
          id: 'job-partial',
          type: 'file',
          deviceId: 'device-2',
          configId: 'config-1',
          status: 'partial',
          createdAt: '2026-04-01T17:59:00.000Z',
          updatedAt: '2026-04-01T18:05:00.000Z',
          totalSize: 10_485_760,
          referencedSize: 4_194_304,
          dataAccounting: { protectedBytes: 10_485_760, uploadedBytes: 6_291_456, reusedBytes: 4_194_304, processedBytes: null, runKind: 'incremental', fullRunReason: null },
          fileCount: 1,
          errorLog: 'access denied',
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Gamma Laptop');
    await viewDetails('Gamma Laptop');

    const summary = (await screen.findByText('What this run stored')).closest('[data-testid="backup-job-data-summary"]') as HTMLElement;
    expect(summary.textContent).toContain('10.0 MB');
    expect(summary.textContent).toContain('6.00 MB');
    expect(summary.textContent).toContain('Uploaded this run');
    expect(summary.textContent).toContain('Reused from earlier backups');
  });

  it('renders a completed_with_errors job as its own amber status, never green Completed and never Partial', async () => {
    // Issue #5396: `completed_with_errors` contains the substring "complete", so
    // normalizeStatus() used to launder it into the green `completed` bucket.
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({ data: [partialJob({ status: 'completed_with_errors' })] });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Completed with errors')).toBeTruthy();
    expect(within(row).queryByText('Completed')).toBeNull();
    expect(within(row).queryByText('Partial')).toBeNull();
    expect(within(row).queryByText('Queued')).toBeNull();
  });

  it('shows what a completed_with_errors job stored', async () => {
    // A completed_with_errors run still produced a restorable snapshot, so the
    // dedup detail is as meaningful as it is for a completed/partial run.
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({
          data: [partialJob({ status: 'completed_with_errors', totalSize: 10_485_760 })],
        });
      }
      if (url === '/backup/jobs/job-partial') {
        return makeJsonResponse({
          id: 'job-partial',
          type: 'file',
          deviceId: 'device-2',
          configId: 'config-1',
          status: 'completed_with_errors',
          createdAt: '2026-04-01T17:59:00.000Z',
          updatedAt: '2026-04-01T18:05:00.000Z',
          totalSize: 10_485_760,
          referencedSize: 4_194_304,
          dataAccounting: { protectedBytes: 10_485_760, uploadedBytes: 6_291_456, reusedBytes: 4_194_304, processedBytes: null, runKind: 'incremental', fullRunReason: null },
          fileCount: 1,
          errorLog: 'access denied',
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Gamma Laptop');
    await viewDetails('Gamma Laptop');

    const summary = (await screen.findByText('What this run stored')).closest('[data-testid="backup-job-data-summary"]') as HTMLElement;
    expect(summary.textContent).toContain('10.0 MB');
    expect(summary.textContent).toContain('6.00 MB');
    expect(summary.textContent).toContain('Uploaded this run');
    expect(summary.textContent).toContain('Reused from earlier backups');
  });

  it('shows a prominent "files not backed up" block for a completed_with_errors job with the failed count and error log', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({ data: [partialJob({ status: 'completed_with_errors', errorCount: 3 })] });
      }
      if (url === '/backup/jobs/job-partial') {
        return makeJsonResponse({
          id: 'job-partial',
          type: 'file',
          deviceId: 'device-2',
          configId: 'config-1',
          status: 'completed_with_errors',
          createdAt: '2026-04-01T17:59:00.000Z',
          errorCount: 3,
          errorLog: '3 file(s) could not be read during collection: C:\\x: permission denied',
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Gamma Laptop');
    await viewDetails('Gamma Laptop');

    const block = await screen.findByTestId('backup-job-files-not-backed-up');
    expect(block.textContent).toContain('3');
    expect(block.textContent).toContain('permission denied');
  });

  it('shows the same prominent "files not backed up" block for a partial job', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') {
        return makeJsonResponse({ data: [partialJob()] });
      }
      if (url === '/backup/jobs/job-partial') {
        return makeJsonResponse({
          id: 'job-partial',
          type: 'file',
          deviceId: 'device-2',
          configId: 'config-1',
          status: 'partial',
          createdAt: '2026-04-01T17:59:00.000Z',
          errorCount: 21,
          errorLog: 'access denied: C:\\Users\\a\\Documents',
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);
    await screen.findByText('Gamma Laptop');
    await viewDetails('Gamma Laptop');

    const block = await screen.findByTestId('backup-job-files-not-backed-up');
    expect(block.textContent).toContain('21');
  });

  it('shows the error summary in the Errors column for a failed job even when errorCount is 0', async () => {
    // The error is carried in errorLog, not errorCount, for a job that failed
    // outright (e.g. dispatch failure before any file was even attempted).
    // The Errors cell used to gate on `errorCount > 0` alone and showed "-",
    // hiding the one piece of information that explains the failure.
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            partialJob({
              status: 'failed',
              errorCount: 0,
              errorLog: 'dispatch failed: queue unavailable',
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).getByTestId('backup-job-error-summary').textContent).toContain(
      'dispatch failed: queue unavailable'
    );
    expect(within(row).queryByText('-')).toBeNull();
  });

  describe('failure category (#11027)', () => {
    const mockJobs = (...jobs: unknown[]) =>
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/jobs') return makeJsonResponse({ data: jobs });
        if (url === '/backup/jobs/job-partial') return makeJsonResponse(jobs[0]);
        return makeJsonResponse({ error: 'Not found' }, false, 404);
      });

    it('failed row shows category badge before the error summary', async () => {
      mockJobs(partialJob({
        status: 'failed',
        errorCount: 0,
        errorLog: 'failed to upload file to s3: SlowDown',
        failureCategory: 'storage',
      }));

      render(<BackupJobList />);

      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      const badge = within(row).getByTestId('backup-failure-category');
      const summary = within(row).getByTestId('backup-job-error-summary');
      expect(badge.getAttribute('data-category')).toBe('storage');
      expect(badge.textContent).toBe('Storage problem');
      expect(summary.textContent).toContain('failed to upload file to s3: SlowDown');
      expect(badge.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('a run that an agent restart interrupted is neutral in the whole row (#14315)', async () => {
      const text = 'backup stopped because the agent was updated or restarted';
      mockJobs(partialJob({ status: 'failed', errorCount: 0, errorLog: text, failureCategory: 'cancelled', failureCause: 'agent_restarted' }));

      render(<BackupJobList />);

      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      const chip = within(row).getByTestId('backup-job-status');
      expect(chip.textContent).toBe('Interrupted');
      expect(within(row).getByTestId('backup-job-error-summary').getAttribute('data-severity')).toBe('neutral');
      expect(row.innerHTML).not.toMatch(/destructive/);
    });

    it('any other failure keeps the red chip', async () => {
      mockJobs(partialJob({ status: 'failed', errorCount: 0, errorLog: 'x', failureCategory: 'agent', failureCause: 'helper_stopped' }));
      render(<BackupJobList />);
      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      expect(within(row).getByTestId('backup-job-status').textContent).toBe('Failed');
      expect(within(row).getByTestId('backup-job-status').className).toMatch(/destructive/);
    });

    it('shows the badge on a cancelled row that has no error text', async () => {
      mockJobs(partialJob({ status: 'cancelled', errorCount: 0, errorLog: null, failureCategory: 'cancelled' }));

      render(<BackupJobList />);

      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      expect(within(row).getByTestId('backup-failure-category').getAttribute('data-category')).toBe('cancelled');
      expect(within(row).queryByTestId('backup-job-error-summary')).toBeNull();
    });

    it('renders no badge when the API sends no category', async () => {
      mockJobs(partialJob({ status: 'completed', errorCount: 0, errorLog: null, failureCategory: null }));

      render(<BackupJobList />);

      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      expect(within(row).queryByTestId('backup-failure-category')).toBeNull();
      expect(within(row).getByText('-')).toBeTruthy();
    });

    it('shows the helper summary with the raw text in expanded details', async () => {
      mockJobs(partialJob({
        status: 'failed', errorCount: 0, failureCause: 'helper_stopped',
        errorLog: 'Session closed while waiting', failureSummary: 'Session ended',
      }));
      render(<BackupJobList />);
      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      expect(within(row).getByText('Session ended')).toBeTruthy();
      fireEvent.click(within(row).getByRole('button', { name: /details/i }));
      expect(await screen.findByText('Session closed while waiting')).toBeTruthy();
    });

    it('explains the category with its hint in the expanded details', async () => {
      mockJobs(partialJob({
        status: 'failed',
        errorCount: 0,
        errorLog: 'backup helper exited unexpectedly',
        failureCategory: 'agent',
      }));

      render(<BackupJobList />);

      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      expect(screen.queryByText(/stopped unexpectedly/)).toBeNull();
      fireEvent.click(within(row).getByRole('button', { name: /details/i }));

      await screen.findByText(/The backup component on the device stopped unexpectedly/);
      expect(screen.getByRole('link', { name: 'Troubleshooting guide' })).toBeTruthy();
    });

    it('explains the category inside the files-not-backed-up block of a partial run', async () => {
      mockJobs(partialJob({ failureCategory: 'source_access' }));

      render(<BackupJobList />);

      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      fireEvent.click(within(row).getByRole('button', { name: /details/i }));

      const block = await screen.findByTestId('backup-job-files-not-backed-up');
      expect(within(block).getByTestId('backup-failure-category').getAttribute('data-category')).toBe('source_access');
      expect(within(block).getByText(/Some files were locked/)).toBeTruthy();
    });
  });

  const mockJobs = (job: Record<string, unknown>) =>
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') return makeJsonResponse({ data: [job] });
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

  it('shows a skipped scheduled backup as Skipped, neutral, with a formatted timestamp', async () => {
    mockJobs(
      partialJob({
        status: 'cancelled',
        failureCategory: 'cancelled',
        errorCount: 0,
        errorLog: 'Skipped: previous run still running (started 2026-12-08T06:02:50.069Z)',
      }),
    );
    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).getByTestId('backup-failure-category').textContent).toBe('Skipped');
    const summary = within(row).getByTestId('backup-job-error-summary');
    expect(summary.className).not.toContain('text-destructive');
    expect(summary.getAttribute('title')).not.toContain('2026-12-08T06:02:50.069Z');
    expect(summary.getAttribute('title')).toContain('Skipped: previous run still running (started ');
    expect(within(row).getByTestId('backup-failure-category').getAttribute('title')).not.toContain('Stopped by a user');
  });

  it('keeps a plain cancelled job as Cancelled', async () => {
    mockJobs(partialJob({ status: 'cancelled', failureCategory: 'cancelled', errorCount: 0, errorLog: 'backup stopped' }));
    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).getByTestId('backup-failure-category').textContent).toBe('Cancelled');
    expect(within(row).getByTestId('backup-job-error-summary').className).toContain('text-destructive');
  });

  it('shows warning text on a completed job in the warning style, not the error style', async () => {
    mockJobs(
      partialJob({
        status: 'completed',
        errorCount: 0,
        errorLog: 'VSS shadow copy could not be created, so every path was read from the live volume',
      }),
    );
    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    const summary = within(row).getByTestId('backup-job-error-summary');
    expect(summary.getAttribute('data-severity')).toBe('warning');
    expect(summary.className).toContain('text-warning');
    expect(summary.className).not.toContain('text-destructive');
    expect(summary.textContent).toContain('Warning');
  });

  it('keeps a failed job error text in the error style', async () => {
    mockJobs(partialJob({ status: 'failed', errorCount: 0, errorLog: 'dispatch failed: queue unavailable' }));
    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    const summary = within(row).getByTestId('backup-job-error-summary');
    expect(summary.className).toContain('text-destructive');
    expect(summary.getAttribute('data-severity')).toBe('error');
  });

  it('strips the internal reaper tag prefix from the displayed error summary', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [
            partialJob({
              status: 'failed',
              errorCount: 0,
              errorLog: '[stale-backup-reaper] snapshot lease expired, job requeued',
            }),
          ],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    const summary = within(row).getByTestId('backup-job-error-summary').textContent ?? '';
    expect(summary).toContain('snapshot lease expired, job requeued');
    expect(summary).not.toContain('[stale-backup-reaper]');
  });

  it.each([
    ['a running job', { status: 'running', completedAt: null, startedOver: true }, 'Started again from the beginning', /What helps: start the next run sooner/, '-'],
    ['a failed job', { status: 'failed', errorLog: 'backup stopped', finishForecast: { needHours: 174, leftHours: 76 } },
      'Not enough time to finish', /needs about 7 days more, but the last run that can continue it must start within 3 days/, 'backup stopped'],
  ])('says in the row and in the details of %s that the backup cannot finish in time', async (_label, fields, label, text, errors) => {
    const job = runningJob(fields);
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input) === '/backup/jobs' ? { data: [job, runningJob({ id: 'job-2', deviceName: 'Other' })] } : job));

    render(<BackupJobList />);

    const row = (await screen.findByText('Beta Server')).closest('tr') as HTMLTableRowElement;
    expect(within(row).getByTestId('unfinished-backup-label').textContent).toBe(label);
    expect(within(row).getByTestId('unfinished-backup-label').title).toMatch(text);
    // Under the status, which is in view at every width. The Errors column keeps to the errors.
    const cellUnder = (header: string) => row.cells[screen.getByRole('columnheader', { name: header }).closest('th')!.cellIndex]!;
    expect(cellUnder('Status')).toContainElement(within(row).getByTestId('unfinished-backup-label'));
    expect(cellUnder('Errors').textContent).toBe(errors);
    expect(within(screen.getByText('Other').closest('tr') as HTMLElement).queryByTestId('unfinished-backup-label')).toBeNull();
    await viewDetails('Beta Server');
    expect((await screen.findByTestId('unfinished-backup-notice')).textContent).toMatch(text);
  });

  it('puts the full error text in the Errors cell tooltip, not the 60-character truncation', async () => {
    const longError =
      '[stale-backup-reaper] agent did not report within the lease window after it published the snapshot manifest; job marked failed';
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [partialJob({ status: 'failed', errorCount: 0, errorLog: longError })],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    const summary = within(row).getByTestId('backup-job-error-summary');
    // The cell stays short...
    expect(summary.textContent).toContain('...');
    // ...but hovering reveals the whole reason (tag prefix still stripped).
    expect(summary.getAttribute('title')).toBe(
      'agent did not report within the lease window after it published the snapshot manifest; job marked failed'
    );
  });

  it('shows "-" in the Errors column for a job with no error info', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [partialJob({ status: 'completed', errorCount: 0, errorLog: null })],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
    expect(within(row).queryByTestId('backup-job-error-summary')).toBeNull();
  });

  describe('skipped reparse points (#9543)', () => {
    // Verbatim shape of the agent's summarizeSkippedReparsePoints fragment.
    const reparseNote =
      '159 reparse point(s) were not backed up (junctions and mount points are skipped, not followed; 159 other): ' +
      'C:\\a.exe (other reparse point, tag 0x8000001B); C:\\b.exe (other reparse point, tag 0x8000001B); ' +
      'C:\\c.exe (other reparse point, tag 0x8000001B); C:\\d.exe (other reparse point, tag 0x8000001B); ' +
      'C:\\e.exe (other reparse point, tag 0x8000001B) (+154 more)';

    const mockJob = (status: string, errorLog: string) => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/jobs') {
          return makeJsonResponse({ data: [partialJob({ status, errorCount: 0, errorLog })] });
        }
        if (url === '/backup/jobs/job-partial') {
          return makeJsonResponse({
            id: 'job-partial',
            type: 'file',
            deviceId: 'device-2',
            configId: 'config-1',
            status,
            createdAt: '2026-04-01T17:59:00.000Z',
            errorCount: 0,
            errorLog,
          });
        }
        return makeJsonResponse({ error: 'Not found' }, false, 404);
      });
    };

    it('keeps the real failure reason in the Errors column and error log, and shows the skip as info', async () => {
      mockJob('failed', `backup stopped; ${reparseNote}`);

      render(<BackupJobList />);
      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      const summary = within(row).getByTestId('backup-job-error-summary');
      expect(summary.textContent).toContain('backup stopped');
      expect(summary.textContent).not.toContain('reparse');
      expect(summary.getAttribute('title')).toBe('backup stopped');

      await viewDetails('Gamma Laptop');
      const notice = await screen.findByTestId('backup-job-reparse-skipped');
      expect(notice.textContent).toContain('159 reparse points skipped');
      // The agent's sampled paths stay reachable behind the disclosure.
      expect(notice.textContent).toContain('C:\\a.exe (other reparse point, tag 0x8000001B)');
      const errorLog = screen.getByText('Error Log').nextElementSibling as HTMLElement;
      expect(errorLog.textContent).toBe('backup stopped');
    });

    describe('the recoverable index drop note on historic rows (#11026)', () => {
      const indexNote = 'snapshot file index omitted (17950 entries): the result exceeded the 4934464 byte server result budget, so per-file restore browsing is unavailable for this snapshot';

      it('hides the note when it is all the row carries', async () => {
        mockJob('completed', `bounded: ${indexNote}`);
        render(<BackupJobList />);
        const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
        expect(within(row).queryByTestId('backup-job-error-summary')).toBeNull();
        expect(row.textContent).not.toContain('snapshot file index');

        await viewDetails('Gamma Laptop');
        await waitFor(() => expect(screen.queryByText('Error Log')).toBeNull());
        expect(document.body.textContent).not.toContain('snapshot file index');
      });

      it('keeps the other text, in the Errors column and the error log', async () => {
        mockJob('failed', `disk full || bounded: ${indexNote}`);
        render(<BackupJobList />);
        const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
        const summary = within(row).getByTestId('backup-job-error-summary');
        expect(summary.textContent).toContain('disk full');
        expect(summary.textContent).not.toContain('snapshot file index');

        await viewDetails('Gamma Laptop');
        const label = await screen.findByText('Error Log');
        expect((label.nextElementSibling as HTMLElement).textContent).toBe('disk full');
      });
    });

    it('shows no error at all for a completed run whose only note is skipped reparse points', async () => {
      mockJob('completed', reparseNote);

      render(<BackupJobList />);
      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      expect(within(row).queryByTestId('backup-job-error-summary')).toBeNull();

      await viewDetails('Gamma Laptop');
      expect((await screen.findByTestId('backup-job-reparse-skipped')).textContent).toContain('159');
      expect(screen.getByText('No error log recorded.')).toBeTruthy();
    });

    it('keeps the "files not backed up" block for a partial run with real file errors, without the skip text in it', async () => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/jobs') {
          return makeJsonResponse({ data: [partialJob({ errorCount: 21, errorLog: reparseNote })] });
        }
        if (url === '/backup/jobs/job-partial') {
          return makeJsonResponse({
            id: 'job-partial', type: 'file', deviceId: 'device-2', configId: 'config-1', status: 'partial',
            createdAt: '2026-04-01T17:59:00.000Z', errorCount: 21, errorLog: reparseNote,
          });
        }
        return makeJsonResponse({ error: 'Not found' }, false, 404);
      });

      render(<BackupJobList />);
      const row = (await screen.findByText('Gamma Laptop')).closest('tr') as HTMLElement;
      // errorCount still drives the Errors column when the log was only the skip.
      expect(within(row).getByTestId('backup-job-error-summary').textContent).toContain('21 errors');

      await viewDetails('Gamma Laptop');
      const block = await screen.findByTestId('backup-job-files-not-backed-up');
      expect(block.textContent).toContain('21');
      expect(block.textContent).not.toContain('reparse');
      expect(screen.getByTestId('backup-job-reparse-skipped')).toBeTruthy();
    });

    it('does not open the "files not backed up" block for a completed_with_errors run on the skip alone', async () => {
      // errorCount 0 + a reparse-only note: the warning block must not claim
      // files failed when the only thing in errorLog is the deliberate skip.
      mockJob('completed_with_errors', reparseNote);

      render(<BackupJobList />);
      await screen.findByText('Gamma Laptop');
      await viewDetails('Gamma Laptop');
      await screen.findByTestId('backup-job-reparse-skipped');
      expect(screen.queryByTestId('backup-job-files-not-backed-up')).toBeNull();
    });
  });

  it('labels the running-job action button "Stop"', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/jobs') {
        return makeJsonResponse({
          data: [runningJob({ transferredSize: 100, totalSize: 1000, fileCount: 1, totalFiles: 2 })],
        });
      }
      return makeJsonResponse({ error: 'Not found' }, false, 404);
    });

    render(<BackupJobList />);

    await screen.findByText('Beta Server');
    const stopButton = stopButtonFor('Beta Server');
    expect(stopButton.textContent).toContain('Stop');
  });
});

describe('BackupJobList device cell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'execute' }] },
    } as never);
  });

  const serve = (rows: unknown[]) =>
    fetchMock.mockImplementation(async (input) =>
      String(input) === '/backup/jobs' ? makeJsonResponse({ data: rows }) : makeJsonResponse({}, false, 404),
    );

  it('links the device of a job to the device record', async () => {
    serve([partialJob()]);
    render(<BackupJobList />);
    expect(await screen.findByRole('link', { name: 'Gamma Laptop' })).toHaveAttribute('href', '/devices/device-2');
  });

  it('shows the hostname under the device name, and the search matches both (#14760)', async () => {
    serve([partialJob({ deviceHostname: 'gl-07' }), partialJob({ id: 'job-other', deviceId: 'device-9', deviceName: 'Other', deviceHostname: 'zz-01' })]);
    render(<BackupJobList />);
    expect(await screen.findByRole('link', { name: 'Gamma Laptop' })).toBeInTheDocument();
    expect(screen.getByText('gl-07')).toHaveAttribute('title', 'gl-07');
    fireEvent.change(screen.getByTestId('backup-job-search'), { target: { value: 'gl-07' } });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Other' })).toBeNull());
    expect(screen.getByRole('link', { name: 'Gamma Laptop' })).toBeInTheDocument();
  });

  it('keeps the shortened id as the link text when the job has no device name', async () => {
    serve([partialJob({ deviceId: 'abcdef1234567890', deviceName: null })]);
    render(<BackupJobList />);
    expect(await screen.findByRole('link', { name: 'abcdef12' })).toHaveAttribute('href', '/devices/abcdef1234567890');
  });

  it('keeps the placeholder as plain text when the job has no device id', async () => {
    serve([partialJob({ deviceId: null, deviceName: null, configName: 'Weekly' })]);
    render(<BackupJobList />);
    await screen.findByText('--');
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });
});
