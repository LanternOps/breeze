import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeListFilter } from '../shared/list/listFilterCodec';
import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { i18n, loadLocale } from '../../lib/i18n';
import { installAstroClientRouterStandIn, type ClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';
import { expectSamePageClick } from '@/__tests__/expectSamePageClick';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


// Org scope, so the fleet-view gate stays open and the data paths under test run.
const scopeState = vi.hoisted(() => ({ scope: 'org' as 'org' | 'all', orgId: 'org-1' as string | null }));
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => (scopeState.scope === 'all'
    ? { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }
    : { ready: true, status: 'resolved', scope: 'org', orgId: scopeState.orgId, org: null, error: null }),
  getOrgScope: () => (scopeState.scope === 'all'
    ? { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }
    : { ready: true, status: 'resolved', scope: 'org', orgId: scopeState.orgId, org: null, error: null }),
}));
const scrollWithinNearest = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/lib/scrollWithin', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/scrollWithin')>()), scrollWithinNearest }));
vi.mock('./BackupHealthOverview', () => ({ default: () => <div data-testid="stub-health-overview" /> }));
/** What the role of the signed-in person allows; undefined until it is known. */
const person = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] as { resource: string; action: string }[] | undefined }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  fetchAndApplyPreferences: () => new Promise(() => {}),
  // The overdue run follows the person; the full job list asks for the permission to stop a job.
  useAuthStore: Object.assign(
    (select: (state: { user: { id: string; permissions?: unknown } }) => unknown) => select({ user: { id: 'u1', permissions: person.permissions } }),
    { getState: () => ({ user: { id: 'u1' } }), subscribe: () => () => {} },
  ),
}));
vi.mock('./HypervDashboard', () => ({
  default: () => <div>Hyper-V Dashboard Stub</div>,
}));
vi.mock('./VMRestoreWizard', () => ({
  default: () => <div>VM Restore Wizard</div>,
}));
vi.mock('./InstantBootStatus', () => ({
  default: () => <div>Instant Boot Status Stub</div>,
}));
vi.mock('./EncryptionKeyList', () => ({
  default: () => <div>Encryption Key List Stub</div>,
}));
// #6349: the file RestoreWizard shipped fully built but was never mounted, so
// file restores were API-only. This stub proves the Restore tab reaches it.
vi.mock('./RestoreWizard', () => ({
  default: () => <div>File Restore Wizard Stub</div>,
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

// The hidden backup features in the feature maturity registry, all previewed.
const ALL_BACKUP_PREVIEWS = ['backup_client_encryption', 'backup_vm_restore_new', 'backup_instant_boot'] as const;

/** What GET /backup/overdue-devices answers for these devices. */
const overduePage = (...devices: Array<{ id: string; name: string }>) =>
  makeJsonResponse({
    data: devices.map((device) => ({ ...device, online: true, running: false, canStart: true })),
    pagination: { limit: 500, offset: 0, total: devices.length },
    counts: { ready: devices.length, offline: 0, running: 0, blocked: 0 },
  });

describe('BackupDashboard usage history chart', () => {
  beforeEach(() => {
    person.permissions = [{ resource: '*', action: '*' }];
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [...ALL_BACKUP_PREVIEWS] });
    scopeState.scope = 'org';
    scopeState.orgId = 'org-1';
    window.location.hash = '';
    HTMLDialogElement.prototype.showModal = vi.fn(function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    });
  });

  describe('beside the overview', () => {
    const DAYS = { data: { points: [{ timestamp: '2026-12-01', totalBytes: 2048, providers: [{ provider: 'Primary S3', bytes: 2048 }] }] } };
    const OVERVIEW = { data: { stats: [], recentJobs: [{ id: 'job-1', device: 'edge-01', config: 'Nightly', status: 'completed' }] } };
    const WILL_APPEAR = 'Usage history will appear after the first few backup runs.';
    const chart = () => screen.queryByLabelText('Storage usage trend by provider over time');
    /** The requests of the page that wait, each to be answered by hand. */
    let waiting: Array<{ url: string; answer: (response: Response) => Promise<void> }>;
    const askedFor = (url: string) => waiting.filter((entry) => entry.url === url);
    beforeEach(() => {
      waiting = [];
      fetchWithAuthMock.mockImplementation((input) => {
        const url = String(input);
        if (url === '/backup/jobs/run-all/preview') return Promise.resolve(makeJsonResponse({ data: { deviceCount: 2, alreadyRunning: 0, offline: 0 } }));
        if (url === '/backup/jobs/run-all') return Promise.resolve(makeJsonResponse({ data: { created: 2, notStarted: [] } }, true, 201));
        if (url !== '/backup/dashboard' && url !== '/backup/usage-history?days=14') return Promise.resolve(makeJsonResponse({ data: [] }));
        return new Promise((resolve) => { waiting.push({ url, answer: (response) => act(async () => { resolve(response); }) }); });
      });
    });
    const overview = (nth = 0) => askedFor('/backup/dashboard')[nth]!;
    const usage = (nth = 0) => askedFor('/backup/usage-history?days=14')[nth]!;

    it('is asked for together with it, and the overview does not wait for the chart', async () => {
      render(<BackupDashboard />);
      expect(waiting.map(({ url }) => url)).toEqual(['/backup/dashboard', '/backup/usage-history?days=14']);
      await overview().answer(makeJsonResponse(OVERVIEW));
      expect(screen.getByText('edge-01')).toBeInTheDocument();
      // Nothing is known of the usage yet, so the page does not say that there is none.
      expect(screen.queryByText(WILL_APPEAR)).toBeNull();
      expect(screen.getByText('No provider timeline available yet.')).toBeInTheDocument();
      await usage().answer(makeJsonResponse(DAYS));
      expect(chart()).toBeInTheDocument();
      expect(waiting).toHaveLength(2);
    });

    it('waits for the overview when it comes first, and says so when there is no usage', async () => {
      render(<BackupDashboard />);
      await usage().answer(makeJsonResponse({ data: { points: [] } }));
      expect(screen.getByText('Loading backup overview...')).toBeInTheDocument();
      await overview().answer(makeJsonResponse(OVERVIEW));
      expect(screen.getByText(WILL_APPEAR)).toBeInTheDocument();
    });

    it('that fails leaves the overview as it is', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<BackupDashboard />);
      await usage().answer(makeJsonResponse({}, false));
      await overview().answer(makeJsonResponse(OVERVIEW));
      expect(screen.getByText('edge-01')).toBeInTheDocument();
      expect(screen.getByText('Usage history is currently unavailable.')).toBeInTheDocument();
      expect(screen.queryByText(WILL_APPEAR)).toBeNull();
    });

    it('does not stand in for an overview that failed, and "Try again" reads both again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<BackupDashboard />);
      await overview().answer(makeJsonResponse({}, false));
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(waiting).toHaveLength(4);
      // The first answer about the usage comes after the second question: it is not shown.
      await usage(0).answer(makeJsonResponse(DAYS));
      await overview(1).answer(makeJsonResponse(OVERVIEW));
      expect(chart()).toBeNull();
      await usage(1).answer(makeJsonResponse({ data: { points: [] } }));
      expect(chart()).toBeNull();
      expect(screen.getByText(WILL_APPEAR)).toBeInTheDocument();
    });

    it('that failed says so until the next answer', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<BackupDashboard />);
      await overview().answer(makeJsonResponse(OVERVIEW));
      await usage().answer(makeJsonResponse({}, false));
      const failed = screen.getByText('Usage history is currently unavailable.');
      // A run of all devices that was confirmed reads the page again.
      fireEvent.click(screen.getByRole('button', { name: /Run all backups/i }));
      fireEvent.click(await screen.findByRole('button', { name: /^Run backups/i }));
      await waitFor(() => expect(waiting).toHaveLength(4));
      expect(failed).toBeInTheDocument();
      await overview(1).answer(makeJsonResponse(OVERVIEW));
      await usage(1).answer(makeJsonResponse(DAYS));
      expect(failed).not.toBeInTheDocument();
      expect(chart()).toBeInTheDocument();
    });

    it('of a failed overview is not drawn without it', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      render(<BackupDashboard />);
      await usage().answer(makeJsonResponse(DAYS));
      await overview().answer(makeJsonResponse({}, false));
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      expect(chart()).toBeNull();
    });
  });

  it('renders provider usage timeline from API history payload', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [{ id: 'storage_used', name: 'Storage Used', value: '1.5 TB', change: '+4.2%' }],
            recentJobs: [
              {
                id: 'job-1',
                device: 'edge-01',
                config: 'Primary S3',
                status: 'completed',
                started: '10m ago',
                duration: '2m',
                size: '1.2 GB',
                errorLog: 'Chunk retry exceeded threshold'
              }
            ],
            storageProviders: [
              { id: 's3', name: 'S3', used: '1.2 TB', total: '2 TB', percent: 60 },
              { id: 'local', name: 'Local', used: '300 GB', total: '1 TB', percent: 30 }
            ],
            attentionItems: []
          }
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({
          data: {
            points: [
              {
                timestamp: '2026-02-01T00:00:00.000Z',
                totalBytes: 1000,
                providers: [
                  { provider: 's3', bytes: 700 },
                  { provider: 'local', bytes: 300 }
                ]
              },
              {
                timestamp: '2026-02-02T00:00:00.000Z',
                totalBytes: 2000,
                providers: [
                  { provider: 's3', bytes: 1300 },
                  { provider: 'local', bytes: 700 }
                ]
              }
            ]
          }
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('Storage by Provider');
    expect(await screen.findByLabelText('Storage usage trend by provider over time')).not.toBeNull();
    expect(screen.getByText(/Chunk retry exceeded threshold/i)).toBeTruthy();
    expect(screen.queryByText('Chart placeholder: integrate provider usage history.')).toBeNull();

    // G3-4 (#6496): with real provider rows present, the "no storage
    // providers configured" empty state must not render alongside them.
    expect(screen.getByText('S3')).toBeTruthy();
    expect(screen.getByText('Local')).toBeTruthy();
    expect(screen.queryByText(/No storage providers configured yet/i)).toBeNull();

    // #6496: the chart axis dates must use the app's own long date format
    // (e.g. "Feb 1, 2026"), not the runtime default short-numeric US locale
    // (e.g. "2/1/2026"). Assert the shape rather than an exact day, since the
    // UTC timestamps land on different local calendar days depending on the
    // test runner's timezone.
    const longDatePattern = /^[A-Z][a-z]{2} \d{1,2}, 2026$/;
    const shortNumericPattern = /^\d{1,2}\/\d{1,2}\/2026$/;
    const axisLabels = screen.getAllByText(longDatePattern);
    expect(axisLabels.length).toBe(2);
    expect(screen.queryByText(shortNumericPattern)).toBeNull();
  });

  it('renders the /backup/dashboard storageProviders rows instead of the empty state (#2562)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        // The shape apps/api/src/routes/backup/dashboard.ts actually sends.
        return makeJsonResponse({
          data: {
            storage: { totalBytes: 2048, snapshots: 2 },
            latestJobs: [],
            attentionItems: [],
            storageProviders: [
              { id: 'backblaze', name: 'Backblaze B2', usedBytes: 2048, snapshots: 2, configs: 1 },
              { id: 's3', name: 'S3', usedBytes: 0, snapshots: 0, configs: 1 },
            ],
          },
        });
      }
      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('Storage by Provider');
    expect(screen.getByText('Backblaze B2')).toBeTruthy();
    expect(screen.getByTestId('storage-provider-used-backblaze').textContent).toBe('2.00 KB');
    // A configured destination with no snapshots yet is still a row, not the
    // "none configured" empty state.
    expect(screen.getByTestId('storage-provider-used-s3').textContent).toBe('0 B');
    expect(screen.queryByText(/No storage providers configured yet/i)).toBeNull();
    // No capacity is known for object storage, so no "/ --" placeholder.
    expect(screen.queryByText(/\/ --/)).toBeNull();
  });

  it('renders a destination-level attention item from its structured fields (#11768)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            latestJobs: [],
            storageProviders: [],
            attentionItems: [
              {
                id: 'backup-destination-cfg-1',
                kind: 'destination_failing',
                // Server fallback text must not be what the user sees.
                title: 'SERVER FALLBACK TITLE',
                description: 'SERVER FALLBACK DESCRIPTION',
                severity: 'critical',
                configId: 'cfg-1',
                destinationName: 'Primary S3',
                failureCategory: 'storage',
                failureCause: 'storage_access_denied',
                failingDevices: 3,
                totalDevices: 3,
              },
            ],
          },
        });
      }
      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    expect(await screen.findByText('Primary S3: the latest backup failed on 3 of 3 devices')).toBeTruthy();
    expect(screen.queryByText('SERVER FALLBACK TITLE')).toBeNull();
    expect(screen.getByText(/refused the request/)).toBeTruthy();
    expect(screen.getByTestId('backup-destination-attention-link').getAttribute('href')).toBe('/backup#profiles');
    await expectSamePageClick(screen.getByTestId('backup-destination-attention-link'));
  });

  it('covers both answers when devices were refused or found nothing (#11781)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            latestJobs: [],
            storageProviders: [],
            attentionItems: [
              {
                id: 'backup-destination-cfg-1',
                kind: 'destination_failing',
                // Server fallback text must not be what the user sees.
                title: 'SERVER FALLBACK TITLE',
                description: 'SERVER FALLBACK DESCRIPTION',
                severity: 'critical',
                configId: 'cfg-1',
                destinationName: 'Primary S3',
                failureCategory: 'storage',
                failureCause: null,
                destinationRefusing: true,
                failingDevices: 3,
                totalDevices: 3,
              },
            ],
          },
        });
      }
      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    expect(await screen.findByText(/refuses requests, or says that the bucket or its objects are missing/)).toBeTruthy();
  });

  it.each([[true, /stopped making progress in parts/], [false, /saves them in parts/]] as const)(
    'names a large backup in parts in the attention list (stalled %s)', async (stalled, text) => {
      fetchWithAuthMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/dashboard') {
          return makeJsonResponse({data: {latestJobs: [], storageProviders: [], attentionItems: [{
            id: 'backup-parts-d1', kind: 'large_backup_in_parts', deviceName: 'FILES-01', stalled, severity: 'critical',
            title: 'SERVER FALLBACK TITLE', description: 'SERVER FALLBACK DESCRIPTION',
          }]}});
        }
        return url === '/backup/usage-history?days=14' ? makeJsonResponse({data: {points: []}}) : makeJsonResponse({}, false, 404);
      });
      render(<BackupDashboard />);
      expect(await screen.findByText('FILES-01: Large backup in parts')).toBeTruthy();
      expect(screen.getByTestId('backup-parts-attention')).toHaveTextContent(text);
      expect(screen.queryByText(/SERVER FALLBACK/)).toBeNull();
    });

  it('shows the recovery bootstrap tab', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    expect(await screen.findByRole('tab', { name: /Recovery Bootstrap/i })).toBeTruthy();
  });

  it('mounts the file restore wizard on the Restore tab (#6349)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    const restoreTab = (await screen.findByText('Restore')).closest('button');
    fireEvent.click(restoreTab!);

    expect(await screen.findByText('File Restore Wizard Stub')).toBeTruthy();
    expect(window.location.hash).toBe('#restore');
  });

  it('deep-links to the Restore tab from the #restore hash (#6349)', async () => {
    window.location.hash = '#restore';
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    expect(await screen.findByText('File Restore Wizard Stub')).toBeTruthy();
  });

  it('follows the Snapshots tab restore link to the Restore tab under Astro (G3-2)', async () => {
    // jsdom has no Astro runtime, so a naive fireEvent.click would follow the
    // browser default (hash updated, hashchange fired) even if the app were
    // broken in production. This stand-in reproduces Astro's ClientRouter
    // anchor interception so the test fails for the same reason the real
    // click does. See astroClientRouterStandIn.ts and shared/HashLink.tsx.
    const router: ClientRouterStandIn = installAstroClientRouterStandIn();
    window.location.hash = '#snapshots';

    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      if (url === '/backup/snapshots' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              label: 'Nightly Snapshot',
              createdAt: '2026-03-31T00:00:00Z',
              sizeBytes: 1048576,
              fileCount: 5,
              location: 'snapshots/provider-snap-1',
              expiresAt: '2026-04-30T00:00:00Z',
              legalHold: false,
              legalHoldReason: null,
              isImmutable: false,
              immutableUntil: null,
              immutabilityEnforcement: null,
              requestedImmutabilityEnforcement: null,
              immutabilityFallbackReason: null
            }
          ]
        });
      }

      if (url === '/backup/snapshots/snap-1/browse' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      return makeJsonResponse({}, false, 404);
    });

    try {
      render(<BackupDashboard />);

      const link = await screen.findByTestId('snapshot-browser-restore-link');
      fireEvent.click(link);

      expect(await screen.findByText('File Restore Wizard Stub')).toBeTruthy();
      // #6456: the snapshot being browsed is carried into the Restore tab's
      // hash so the wizard doesn't make the operator re-pick it.
      expect(window.location.hash).toBe('#restore?snapshot=snap-1');
    } finally {
      router.uninstall();
    }
  });

  it('shows the job of an unanswered SQL Server backup, with one overview read before the press and one after', async () => {
    let started = false;
    const job = { id: 'job-7', deviceId: 'device-1', deviceName: 'Server 01', configName: 'Primary', status: 'pending', type: 'manual', createdAt: '2026-02-01T00:00:00.000Z' };
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { recentJobs: started ? [{ id: 'job-7', device: 'Server 01', config: 'Primary', status: 'pending' }] : [] } });
      }
      if (url === '/backup/usage-history?days=14') return makeJsonResponse({ data: { points: [] } });
      if (url === '/backup/jobs') return makeJsonResponse({ data: started ? [job] : [] });
      if (url === '/backup/jobs/job-7') return makeJsonResponse(job);
      if (url === '/backup/mssql/instances') {
        return makeJsonResponse({ data: [{ id: 'i-1', deviceId: 'device-1', deviceName: 'Server 01', instanceName: 'MSSQLSERVER', databases: [{ name: 'AppDb' }] }] });
      }
      if (url === '/backup/mssql/backup') {
        started = true;
        return makeJsonResponse({ error: 'The device did not answer in time', code: 'command_timeout', backupJobId: 'job-7' }, false, 503);
      }
      return makeJsonResponse({ data: [] });
    });
    const overviewReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === '/backup/dashboard').length;
    window.location.hash = 'mssql';
    render(<BackupDashboard />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^Show the databases of/ }))[0]!);
    fireEvent.click((await screen.findAllByRole('button', { name: /Backup Now/ }))[0]!);
    const link = await screen.findByRole('link', { name: 'View backup jobs' });
    expect(overviewReads()).toBe(1);

    fireEvent.click(link);

    // The full list, with this job open.
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Server 01');
    expect(screen.queryByText(/No recent activity/)).toBeNull();
    expect(overviewReads()).toBe(2);
    // The short list knows it too.
    fireEvent.click(screen.getByText('Show recent'));
    expect(screen.queryByText(/No recent activity/)).toBeNull();
  });

  it('opens the full list with the job of a link that opens in a new browser tab', async () => {
    const job = { id: 'job-7', deviceName: 'Server 01', configName: 'Primary', status: 'pending', createdAt: '2026-02-01T00:00:00.000Z' };
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs') return makeJsonResponse({ data: [job] });
      if (url === '/backup/jobs/job-7') return makeJsonResponse(job);
      return makeJsonResponse({ data: {} });
    });
    window.location.hash = 'overview&job=job-7';
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Server 01');
    // The choice stays with the person after that.
    fireEvent.click(screen.getByText('Show recent'));
    expect(screen.queryByTestId('backup-job-details')).toBeNull();
    expect(screen.getByText('View all')).toBeTruthy();
    // The address names the job no longer, and the same link opens it again.
    expect(window.location.hash).toMatch(/^#overview/);
    expect(window.location.hash).not.toContain('job=');
    act(() => { window.location.hash = 'overview&job=job-7'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByTestId('backup-job-details')).toHaveTextContent('Server 01');
  });

  describe('a link opens the jobs, with the filter set and the job open', () => {
    const JOBS = [
      { id: 'job-7', deviceName: 'Server 01', configName: 'Primary', status: 'failed', createdAt: '2026-02-01T00:00:00.000Z' },
      { id: 'job-8', deviceName: 'Server 02', configName: 'Second', status: 'completed', createdAt: '2026-02-01T00:00:00.000Z' },
    ];
    const onlyFailed = `filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'failed' }] })}`;
    const rows = () => screen.queryAllByTestId(/^backup-jobs-table-row-/).map((el) => el.getAttribute('data-testid')!.slice('backup-jobs-table-row-'.length));
    beforeEach(() => {
      fetchWithAuthMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/jobs') return makeJsonResponse({ data: JOBS });
        const found = JOBS.find((j) => url === `/backup/jobs/${j.id}`);
        return makeJsonResponse(found ?? { data: {} });
      });
    });

    it.each([
      ['job=job-7', ['job-7', 'job-8'], 'Server 01'],
      ['overview&job=job-7', ['job-7', 'job-8'], 'Server 01'],
      ['class=failed', ['job-7'], null],
      ['overview&class=failed', ['job-7'], null],
      ['config=Second', ['job-8'], null],
      ['overview&config=Second&job=job-8', ['job-8'], 'Server 02'],
      [onlyFailed, ['job-7'], null],
      [`overview&${onlyFailed}&job=job-7`, ['job-7'], 'Server 01'],
      ['q=02', ['job-8'], null],
    ])('#%s', async (hash, ids, open) => {
      window.location.hash = hash;
      render(<BackupDashboard />);
      await waitFor(() => expect(rows()).toEqual(ids));
      if (open) expect(await screen.findByTestId('backup-job-details')).toHaveTextContent(open);
      else expect(screen.queryByTestId('backup-job-details')).toBeNull();
    });

    it('a link with a filter brings the list into view, once', async () => {
      scrollWithinNearest.mockClear();
      window.location.hash = 'class=failed';
      render(<BackupDashboard />);
      await waitFor(() => expect(rows()).toEqual(['job-7']));
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
      expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByTestId('backup-jobs-card'), { block: 'start' });
      // The filter changes in the address while the person is at the list: the page stays where it is.
      act(() => { window.location.hash = 'class=completed'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(rows()).toEqual(['job-8']));
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    });

    it('the button of the overview opens the list where the person is', async () => {
      scrollWithinNearest.mockClear();
      window.location.hash = '';
      render(<BackupDashboard />);
      fireEvent.click(await screen.findByText('View all'));
      await waitFor(() => expect(rows()).toHaveLength(2));
      expect(scrollWithinNearest).not.toHaveBeenCalled();
    });

    const goTo = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });

    it('a link opened after the button was used brings the list into view', async () => {
      scrollWithinNearest.mockClear();
      window.location.hash = '';
      render(<BackupDashboard />);
      fireEvent.click(await screen.findByText('View all'));
      await waitFor(() => expect(rows()).toHaveLength(2));
      goTo('verification');
      await waitFor(() => expect(screen.queryByTestId('backup-job-filter')).toBeNull());
      goTo('class=failed');
      await waitFor(() => expect(rows()).toEqual(['job-7']));
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    });

    it('Back to the same link leaves the page where it is', async () => {
      scrollWithinNearest.mockClear();
      window.location.hash = 'class=failed';
      render(<BackupDashboard />);
      await waitFor(() => expect(rows()).toEqual(['job-7']));
      // The list wrote the filter in its own form, which is what Back returns to.
      const left = window.location.hash;
      goTo('verification');
      await waitFor(() => expect(screen.queryByTestId('backup-job-filter')).toBeNull());
      goTo(left);
      await waitFor(() => expect(rows()).toEqual(['job-7']));
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    });

    it('from another tab too', async () => {
      window.location.hash = 'verification';
      render(<BackupDashboard />);
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes('verification'))).toBe(true));
      expect(screen.queryByTestId('backup-job-filter')).toBeNull();
      act(() => { window.location.hash = 'class=failed'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await waitFor(() => expect(rows()).toEqual(['job-7']));
    });

    it('a filter that cannot be read opens the list, which says so', async () => {
      window.location.hash = 'class=exploded';
      render(<BackupDashboard />);
      expect(await screen.findByTestId('backup-jobs-state-unreadable')).toBeInTheDocument();
      expect(rows()).toEqual([]);
    });

    it.each(['', 'overview'])('plain #%s stays the overview with the recent jobs', async (hash) => {
      window.location.hash = hash;
      render(<BackupDashboard />);
      expect(await screen.findByText('View all')).toBeInTheDocument();
      expect(screen.queryByTestId('backup-job-filter')).toBeNull();
    });
  });

  it.each(['class=failed', 'q=Server', 'config=cfg-1', 'page=2'])('opens the full list when the address holds %s', async (key) => {
    fetchWithAuthMock.mockImplementation(async (input) => (
      String(input) === '/backup/jobs'
        ? makeJsonResponse({ data: [{ id: 'job-7', deviceName: 'Server 01', configName: 'Primary', status: 'failed', createdAt: '2026-02-01T00:00:00.000Z' }] })
        : makeJsonResponse({ data: {} })
    ));
    window.location.hash = `overview&${key}`;
    render(<BackupDashboard />);
    // Closing it takes the filters out of the address, so a reload does not open it again.
    fireEvent.click(await screen.findByText('Show recent'));
    expect(screen.getByText('View all')).toBeTruthy();
    expect(window.location.hash).toBe('#overview');
  });

  it('a device whose backups fail is named in the language of the person', async () => {
    const item = { id: 'backup-failing-d1', title: 'Server 01: latest backup failed', description: 'disk full · Last unsuccessful 2026-02-01T00:00:00.000Z',
      severity: 'warning', kind: 'backup_failing', deviceName: 'Server 01', problem: 'failed', failures: 1, reason: 'disk full', at: '2026-02-01T00:00:00.000Z' };
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ data: { attentionItems: [item] } }));
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<BackupDashboard />);
      expect(await screen.findByText('Server 01: Letzte Sicherung fehlgeschlagen')).toBeTruthy();
      expect(screen.getByText(/^disk full · Zuletzt nicht erfolgreich: /)).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('mounts VM restore and instant boot status within the Hyper-V tab', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    fireEvent.click(await screen.findByRole('tab', { name: /Hyper-V/i }));

    expect(await screen.findByText('Hyper-V Dashboard Stub')).toBeTruthy();
    expect(screen.getByText('VM Restore Wizard')).toBeTruthy();
    expect(screen.getByText('Active instant boots')).toBeTruthy();
    expect(screen.getByText('Instant Boot Status Stub')).toBeTruthy();
  });

  it('reports offline and already-running devices separately in run-all flows', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      if (url === '/backup/jobs/run-all/preview' && method === 'GET') {
        return makeJsonResponse({ data: { deviceCount: 1, alreadyRunning: 2, offline: 3 } });
      }

      if (url === '/backup/jobs/run-all' && method === 'POST') {
        return makeJsonResponse({
          data: {
            created: 1,
            skipped: 5,
            skippedRunning: 2,
            skippedOffline: 3,
            failed: 1,
            jobIds: ['job-1'],
            failedJobIds: ['job-2'],
          },
        }, true, 201);
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    const runAllButton = await screen.findByRole('button', { name: /Run all backups/i });
    fireEvent.click(runAllButton);

    expect(await screen.findByText(/1 device/i)).toBeTruthy();
    expect(screen.getByText(/2 already running devices will be skipped/i)).toBeTruthy();
    expect(screen.getByText(/3 offline devices will be skipped/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Run backups/i }));

    const result = await screen.findByTestId('backup-run-all-result');
    expect(result).toHaveTextContent('1 backup job started.');
    expect(result).toHaveTextContent('A backup is already running (2)');
    expect(result).toHaveTextContent('Device offline (3)');
    expect(result).toHaveTextContent('The job could not be sent to the device (1)');
    expect(result).toHaveAttribute('data-tone', 'warning');
  });

  const serveRunAll = (result: Record<string, unknown>, ok = true) =>
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') return makeJsonResponse({ data: { stats: [], attentionItems: [] } });
      if (url === '/backup/usage-history?days=14') return makeJsonResponse({ data: { points: [] } });
      if (url === '/backup/jobs/run-all/preview') return makeJsonResponse({ data: { deviceCount: 2, alreadyRunning: 0, offline: 0 } });
      if (url === '/backup/jobs/run-all') return makeJsonResponse(ok ? { data: result } : result, ok, ok ? 201 : 400);
      return makeJsonResponse({}, false, 404);
    });
  const runAll = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Run all backups/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Run backups/i }));
  };

  it('asks before "Run all" in a named window with Cancel, which starts nothing (SF8)', async () => {
    serveRunAll({ created: 2, notStarted: [] });
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Run all backups/i }));
    const question = await screen.findByRole('dialog', { name: 'Run all backups' });
    expect(question).toHaveTextContent('This will start manual backup jobs for 2 devices.');
    await waitFor(() => expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => url === '/backup/jobs/run-all')).toEqual([]);
  });

  it('does not ask about "Run all" when the person went to another tab before the answer came', async () => {
    let answer = (_: Response) => {};
    serveRunAll({ created: 2, notStarted: [] });
    const serve = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url, init) => (String(url) === '/backup/jobs/run-all/preview' ? new Promise((resolve) => { answer = resolve; }) : serve(url, init)));
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Run all backups/i }));
    fireEvent.click(screen.getByRole('tab', { name: 'Snapshots' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await act(async () => answer(await serve('/backup/jobs/run-all/preview', undefined) as Response));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: /Run all backups/i })).toBeEnabled();
  });

  it('opens the list of all jobs from the tile that counts them (F44), and links the devices (SF9)', async () => {
    const job = (id: string, status: string) => ({ id, type: 'file', deviceId: `d-${id}`, deviceName: `PC-${id}`, configName: 'Nightly', status, startedAt: null, completedAt: null, errorCount: 0 });
    const jobs = [job('1', 'failed'), job('2', 'completed'), job('3', 'cancelled')];
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { totals: { jobs: 3, snapshots: 1 }, recentJobs: [jobs[0]], overdueDevices: [{ id: 'd-9', name: 'PC-9' }], attentionItems: [] } });
      }
      return makeJsonResponse({ data: url === '/backup/jobs' ? jobs : { points: [] } });
    });
    render(<BackupDashboard />);
    expect(await screen.findByRole('link', { name: 'PC-1' })).toHaveAttribute('href', '/devices/d-1');
    expect(screen.getByRole('link', { name: 'PC-9' })).toHaveAttribute('href', '/devices/d-9');
    fireEvent.click(within(screen.getByTestId('backup-stat-total_backups')).getByRole('link'));
    const list = within(await within(screen.getByTestId('backup-jobs-card')).findByRole('table'));
    await waitFor(() => expect(list.getAllByRole('row')).toHaveLength(1 + 3));
  });

  it('opens the snapshots that the tile counts, for a person who may read them', async () => {
    const snapshots = ['s-1', 's-2'].map((id) => ({
      id, label: `Backup ${id}`, sizeBytes: 1024, fileCount: 3, deviceId: 'd-1', deviceName: 'PC-1', createdAt: '2026-02-01T00:00:00.000Z',
    }));
    const answers: Record<string, unknown> = {
      '/backup/dashboard': { totals: { jobs: 3, snapshots: snapshots.length }, attentionItems: [] }, '/backup/snapshots': snapshots,
    };
    fetchWithAuthMock.mockImplementation(async (input) => makeJsonResponse({ data: answers[String(input)] ?? [] }));
    const { unmount } = render(<BackupDashboard />);
    const link = within(await screen.findByTestId('backup-stat-snapshots')).getByRole('link', { name: '2 snapshots: open the list' });
    fireEvent.click(link);
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.map(([url]) => String(url))).toContain('/backup/snapshots'));
    expect(window.location.hash).toBe('#snapshots');
    const list = within(await screen.findByRole('combobox', { name: 'Snapshot' }));
    await waitFor(() => expect(list.getAllByRole('option').map((row) => row.textContent)).toEqual([expect.stringContaining('Backup s-1'), expect.stringContaining('Backup s-2')]));
    unmount();

    // The number stays; the list would be refused.
    window.location.hash = '';
    person.permissions = [{ resource: 'organizations', action: 'read' }];
    render(<BackupDashboard />);
    const tile = within(await screen.findByTestId('backup-stat-snapshots'));
    expect(tile.getByText('2')).toBeInTheDocument();
    expect(tile.queryByRole('link')).toBeNull();
  });

  describe('the device of an entry that needs attention', () => {
    const at = '2026-02-01T00:00:00.000Z';
    const ITEMS = [
      { id: 'a', title: 'PC-1: latest backup failed', description: 'x', severity: 'warning', kind: 'backup_failing', problem: 'failed', failures: 1, reason: null, at, deviceId: 'd-1', deviceName: 'PC-1' },
      { id: 'b', title: 'PC-2: large backup', description: 'x', severity: 'warning', kind: 'large_backup_in_parts', stalled: false, deviceId: 'd-2', deviceName: 'PC-2' },
      { id: 'c', title: 'PC-3: backup failed (Cove)', description: 'x', severity: 'critical', deviceId: 'd-3', deviceName: 'PC-3' },
      { id: 'd', title: 'x', severity: 'critical', kind: 'destination_failing', destinationName: 'Vault', failingDevices: 2, totalDevices: 3, configId: 'c' },
    ];
    const texts = ['PC-1: Last backup failed', /^PC-2: /, 'PC-3: backup failed (Cove)'];
    const entry = async (text: string | RegExp) => within(await screen.findByTestId('backup-attention-list')).getByText(
      (_, el) => el?.hasAttribute('data-attention-title') === true && (typeof text === 'string' ? el.textContent === text : text.test(el.textContent ?? '')),
    );

    it('is a link to the device, and a destination has none', async () => {
      fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ data: { attentionItems: ITEMS } }));
      render(<BackupDashboard />);
      for (const [index, text] of texts.entries()) {
        const n = index + 1;
        expect(within(await entry(text)).getByRole('link', { name: `PC-${n}` })).toHaveAttribute('href', `/devices/d-${n}`);
      }
      expect(within(await entry(/Vault/)).queryByRole('link')).toBeNull();
    });

    it('is only a name without the permission to open devices, and for a server that names no id', async () => {
      fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ data: { attentionItems: ITEMS } }));
      person.permissions = [{ resource: 'backup', action: 'read' }];
      const { unmount } = render(<BackupDashboard />);
      for (const text of texts) expect(within(await entry(text)).queryByRole('link')).toBeNull();
      unmount();

      person.permissions = [{ resource: '*', action: '*' }];
      fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({ data: { attentionItems: ITEMS.map(({ deviceId: _, ...item }) => item) } }));
      render(<BackupDashboard />);
      for (const text of texts) expect(within(await entry(text)).queryByRole('link')).toBeNull();
    });
  });

  it('is not green when no backup started, and names the devices with the reason (F21)', async () => {
    serveRunAll({
      created: 0,
      notStarted: [
        { deviceId: 'd-1', deviceName: 'Alpha', reason: 'create_failed' },
        { deviceId: 'd-2', deviceName: 'Beta', reason: 'broken_profile' },
      ],
    });
    render(<BackupDashboard />);
    await runAll();
    const result = await screen.findByTestId('backup-run-all-result');
    expect(result).toHaveAttribute('data-tone', 'destructive');
    expect(result).toHaveTextContent('No backup job was started.');
    expect(result).toHaveTextContent('Breeze could not create the job (1) – Alpha');
    expect(result).toHaveTextContent('The backup profile has no usable data source (1) – Beta');
  });

  it('leads from a device that did not start to that device, and not where two share the name', async () => {
    serveRunAll({
      created: 0,
      notStarted: [
        { deviceId: 'd-1', deviceName: 'Alpha', reason: 'create_failed' },
        { deviceId: 'd-2', deviceName: 'Twin', reason: 'create_failed' },
        { deviceId: 'd-3', deviceName: 'Twin', reason: 'create_failed' },
      ],
    });
    render(<BackupDashboard />);
    await runAll();
    const result = within(await screen.findByTestId('backup-run-all-result'));
    expect(result.getByRole('link', { name: 'Alpha' })).toHaveAttribute('href', '/devices/d-1');
    expect(result.queryByRole('link', { name: 'Twin' })).toBeNull();
  });

  it('is green when every backup started (F21)', async () => {
    serveRunAll({ created: 2, notStarted: [] });
    render(<BackupDashboard />);
    await runAll();
    const result = await screen.findByTestId('backup-run-all-result');
    expect(result).toHaveAttribute('data-tone', 'success');
    expect(result).toHaveTextContent('2 backup jobs started.');
  });

  const serveOverview = (overview: Record<string, unknown>) =>
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') return makeJsonResponse({ data: overview });
      if (url === '/backup/usage-history?days=14') return makeJsonResponse({ data: { points: [] } });
      return makeJsonResponse({}, false, 404);
    });

  it('does not say all is well when the overdue and attention lists could not be worked out (F1)', async () => {
    serveOverview({
      overdueDevices: [], overdueError: true, attentionItems: [], attentionError: true,
      coverage: { protectedDevices: 0 }, totals: { jobs: 4, snapshots: 2 },
    });
    render(<BackupDashboard />);
    const overdue = await screen.findByTestId('backup-overdue-unknown');
    expect(overdue).toHaveTextContent('could not check which devices are overdue');
    expect(screen.getByTestId('backup-attention-unknown')).toHaveTextContent('could not check for backup problems');
    expect(screen.queryByText(/Nothing overdue/)).toBeNull();
    expect(screen.queryByText(/Backup health looks good/)).toBeNull();
    // The number of protected devices comes from the same failed reads.
    expect(screen.getByTestId('backup-stat-devices_covered')).toHaveTextContent('--');

    const before = fetchWithAuthMock.mock.calls.length;
    fireEvent.click(within(overdue).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThan(before));
  });

  it('keeps the items it has and says the list may be short when only some checks failed (F1)', async () => {
    serveOverview({
      overdueDevices: [], overdueError: false, attentionError: true,
      attentionItems: [{ id: 'a', title: 'Alpha: latest backup failed', severity: 'warning' }],
    });
    render(<BackupDashboard />);
    expect(await screen.findByText('Alpha: latest backup failed')).toBeTruthy();
    expect(screen.getByTestId('backup-attention-partial')).toHaveTextContent('There may be more problems');
    expect(screen.getByText(/Nothing overdue/)).toBeTruthy();
  });

  it('still says all is well when both lists were worked out and are empty', async () => {
    serveOverview({ overdueDevices: [], overdueError: false, attentionItems: [], attentionError: false });
    render(<BackupDashboard />);
    expect(await screen.findByText(/Nothing overdue/)).toBeTruthy();
    expect(screen.getByText(/Backup health looks good/)).toBeTruthy();
  });

  it('says that access is missing, without Retry, when the overview is refused', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'Forbidden' }, false, 403));
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-access-denied')).toBeTruthy();
    expect(screen.queryByText('Try again')).toBeNull();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
  });

  it('gives the full job list the whole row', async () => {
    serveOverview({ totals: { jobs: 1, snapshots: 1 } });
    render(<BackupDashboard />);
    const card = await screen.findByTestId('backup-jobs-card');
    expect(card).toHaveClass('lg:col-span-2');
    fireEvent.click(within(card).getByRole('button', { name: 'View all' }));
    expect(card).toHaveClass('lg:col-span-3');
  });

  it('offers no way to set up a backup to a role that may only read', async () => {
    person.permissions = [{ resource: 'backup', action: 'read' }, { resource: 'organizations', action: 'read' }];
    try {
      serveOverview({
        overdueDevices: [], overdueError: false, attentionItems: [], attentionError: false,
        coverage: { protectedDevices: 0, nothingBackedUp: true }, totals: { jobs: 0, snapshots: 0 },
      });
      render(<BackupDashboard />);
      for (const note of await screen.findAllByTestId('backup-nothing-yet')) expect(within(note).queryByRole('link')).toBeNull();
    } finally {
      person.permissions = [{ resource: '*', action: '*' }];
    }
  });

  it.each([
    ['may only read', [{ resource: 'backup', action: 'read' }, { resource: 'organizations', action: 'read' }], false],
    ['is not known yet', undefined, false],
    ['may run commands on devices', [{ resource: 'organizations', action: 'read' }, { resource: 'devices', action: 'execute' }], true],
  ])('offers "Run all" and "Run overdue backups" only to those who may start them: the role %s', async (_name, permissions, offered) => {
    person.permissions = permissions;
    try {
      serveOverview({
        overdueDevices: [{ id: 'device-1', name: 'Alpha', lastBackup: null }], overdueError: false, attentionItems: [], attentionError: false,
        coverage: { protectedDevices: 1 }, totals: { jobs: 1, snapshots: 1 },
      });
      render(<BackupDashboard />);
      expect(await screen.findByText('Alpha')).toBeTruthy();
      expect(!!screen.queryByRole('button', { name: /Run all backups/i })).toBe(offered);
      expect(!!screen.queryByTestId('backup-run-overdue')).toBe(offered);
    } finally {
      person.permissions = [{ resource: '*', action: '*' }];
    }
  });

  it.each([[1, '1 backup in total: open the list of all jobs'], [2, '2 backups in total: open the list of all jobs']])(
    'reads the number of all backups out as a sentence (%s)', async (jobs, name) => {
      serveOverview({ totals: { jobs, snapshots: 1 } });
      render(<BackupDashboard />);
      expect(await screen.findByRole('link', { name })).toHaveTextContent(String(jobs));
    });

  it('says nothing is backed up yet, and where to set it up, in place of an all-clear', async () => {
    serveOverview({
      overdueDevices: [], overdueError: false, attentionItems: [], attentionError: false,
      coverage: { protectedDevices: 0, nothingBackedUp: true }, totals: { jobs: 0, snapshots: 0 },
    });
    render(<BackupDashboard />);
    const notes = await screen.findAllByTestId('backup-nothing-yet');
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      expect(note).toHaveTextContent('Nothing is backed up yet');
      expect(within(note).getByRole('link')).toHaveAttribute('href', '/backup#profiles');
    }
    expect(screen.queryByText(/Nothing overdue/)).toBeNull();
    expect(screen.queryByText(/Backup health looks good/)).toBeNull();
    expect(screen.getByTestId('backup-stat-devices_covered')).toHaveTextContent('Devices with a restore point');
  });

  it('says that the first backup is not finished yet beside the snapshot that the tile counts', async () => {
    const only = (coverage: object) => serveOverview({
      overdueDevices: [], overdueError: false, attentionItems: [], attentionError: false,
      coverage: { protectedDevices: 0, nothingBackedUp: true, ...coverage }, totals: { jobs: 1, snapshots: 1 },
    });
    only({ firstBackupUnfinished: true });
    const { unmount } = render(<BackupDashboard />);
    const notes = await screen.findAllByTestId('backup-nothing-yet');
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      expect(note).toHaveTextContent('The first backup is not finished yet.');
      expect(note).not.toHaveTextContent('Nothing is backed up yet');
      // It is set up already.
      expect(within(note).queryByRole('link')).toBeNull();
    }
    expect(screen.getByTestId('backup-stat-snapshots')).toHaveTextContent('1');
    unmount();

    // An older server does not say so.
    only({});
    render(<BackupDashboard />);
    expect((await screen.findAllByTestId('backup-nothing-yet'))[0]).toHaveTextContent('Nothing is backed up yet');
  });

  it('opens the profiles when the link to set up a backup is clicked', async () => {
    serveOverview({
      overdueDevices: [], overdueError: false, attentionItems: [], attentionError: false,
      coverage: { protectedDevices: 0, nothingBackedUp: true }, totals: { jobs: 0, snapshots: 0 },
    });
    window.history.replaceState({}, '', '/backup');
    const router = installAstroClientRouterStandIn();
    try {
      render(<BackupDashboard />);
      const [note] = await screen.findAllByTestId('backup-nothing-yet');
      fireEvent.click(within(note!).getByRole('link'));
      expect(router.intercepted).toHaveLength(0);
      await waitFor(() => expect(screen.queryByTestId('backup-nothing-yet')).toBeNull());
      expect(window.location.hash).toBe('#profiles');
    } finally {
      router.uninstall();
      window.history.replaceState({}, '', '/');
    }
  });

  it('does not say that nothing is backed up when the server knows of a backup elsewhere', async () => {
    serveOverview({
      overdueDevices: [], overdueError: false, attentionItems: [], attentionError: false,
      coverage: { protectedDevices: 0, nothingBackedUp: false }, totals: { jobs: 0, snapshots: 0 },
    });
    render(<BackupDashboard />);
    expect(await screen.findByText(/Nothing overdue/)).toBeTruthy();
    expect(screen.queryByTestId('backup-nothing-yet')).toBeNull();
  });

  it('shows the reason of a recent job without internal tags, and the site of an overdue device', async () => {
    serveOverview({
      overdueDevices: [
        { id: 'd1', name: 'PC-1', siteName: 'Main office', lastBackup: null },
        { id: 'd2', name: 'PC-2', lastBackup: null },
      ],
      attentionItems: [],
      recentJobs: [
        { id: 'j1', deviceName: 'Alpha', status: 'failed', errorLog: '[stale-backup-reaper] No progress for 30 minutes' },
        { id: 'j2', deviceName: 'Beta', status: 'cancelled', errorLog: 'Skipped: previous run still running (started 2026-12-08T06:02:50.069Z)' },
        { id: 'j3', deviceName: 'Gamma', status: 'failed', errorLog: 'backup stopped because the agent was updated or restarted', failureCategory: 'cancelled', failureCause: 'agent_restarted' },
      ],
    });
    render(<BackupDashboard />);
    expect(await screen.findByText('No progress for 30 minutes')).toBeTruthy();
    // #14315: an agent restart is no failure.
    expect(screen.getByText('Interrupted')).toBeTruthy();
    expect(screen.getByText(/agent was updated or restarted/).closest('[data-testid="backup-recent-job-reason"]')?.className).not.toMatch(/destructive/);
    expect(screen.queryByText(/stale-backup-reaper/)).toBeNull();
    expect(screen.queryByText(/2026-12-08T06/)).toBeNull();
    expect(screen.getByText(/Skipped: previous run still running/).closest('[data-testid="backup-recent-job-reason"]')?.className).not.toMatch(/destructive/);
    expect(screen.getByText('Main office')).toBeTruthy();
    expect(screen.queryByText(/Unassigned/)).toBeNull();
  });

  it('shows no success rate, not 0%, when nothing finished in 24 hours (F22)', async () => {
    serveOverview({ jobsLast24h: { completed: 0, failed: 0, partial: 0, running: 1, queued: 0 } });
    render(<BackupDashboard />);
    const tile = await screen.findByTestId('backup-stat-success_rate');
    expect(tile).toHaveTextContent('--');
    expect(tile).not.toHaveTextContent('0%');
  });

  it('names the devices that "Run all" would leave out, with the reason, when none is eligible', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/jobs/run-all/preview') {
        return makeJsonResponse({ data: { deviceCount: 0, deviceIds: [], alreadyRunning: 0, offline: 0, leftOut: [
          { deviceId: 'd1', deviceName: 'Alpha', reason: 'no_config' }, { deviceId: 'd2', deviceName: 'Beta', reason: 'no_config' },
        ] } });
      }
      return makeJsonResponse({ data: url === '/backup/dashboard' ? { overdueDevices: [], attentionItems: [] } : { points: [] } });
    });
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Run all backups/i }));
    expect(await screen.findByTestId('backup-run-all-left-out')).toHaveTextContent('No backup destination is set (2) – Alpha, Beta');
    expect(screen.queryByRole('button', { name: /^Run backups$/i })).toBeNull();
  });

  it('runs overdue backups from the overview card', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [],
            storageProviders: [],
            attentionItems: [],
            overdueDevices: [
              { id: 'device-1', name: 'Alpha', lastBackup: 'Yesterday' },
              { id: 'device-2', name: 'Beta', lastBackup: '2 days ago' },
              { id: 'device-3', name: 'Gamma', lastBackup: '3 days ago' },
            ],
          },
        });
      }

      if (url.startsWith('/backup/overdue-devices?')) {
        return overduePage({ id: 'device-1', name: 'Alpha' }, { id: 'device-2', name: 'Beta' }, { id: 'device-3', name: 'Gamma' });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      if (url === '/backup/jobs/run/device-1' && method === 'POST') {
        return makeJsonResponse({ id: 'job-1', jobCount: 3 }, true, 201);
      }

      if (url === '/backup/jobs/run/device-2' && method === 'POST') {
        return makeJsonResponse({ code: 'already_running', error: 'A backup job is already pending or running for this device' }, false, 409);
      }

      if (url === '/backup/jobs/run/device-3' && method === 'POST') {
        return makeJsonResponse({ error: 'Dispatch failed' }, false, 502);
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    const runOverdueButton = await screen.findByRole('button', { name: /Run overdue backups/i });
    fireEvent.click(runOverdueButton);
    // F20: like "Run all", it asks first and says how many it starts.
    expect(await screen.findByTestId('backup-run-overdue-dialog')).toHaveTextContent('Start a backup on 3 overdue devices that are online?');
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/backup/jobs/run/device-1', expect.anything());
    fireEvent.click(screen.getByTestId('backup-run-overdue-confirm'));

    const result = await screen.findByTestId('backup-run-overdue-result');
    expect(result).toHaveAttribute('data-tone', 'warning');
    expect(result).toHaveTextContent('3 backup jobs started.');
    expect(result).toHaveTextContent('A backup is already running (1) – Beta');
    expect(result).toHaveTextContent('Dispatch failed (1) – Gamma');

    expect(fetchWithAuthMock).toHaveBeenCalledWith('/backup/jobs/run/device-1', expect.objectContaining({ method: 'POST', orgIdOverride: 'org-1' }));
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/backup/jobs/run/device-2', expect.objectContaining({ method: 'POST', orgIdOverride: 'org-1' }));
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/backup/jobs/run/device-3', expect.objectContaining({ method: 'POST', orgIdOverride: 'org-1' }));
  });

  it('says that the overdue and attention lists are cut (F17)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => (String(input) === '/backup/dashboard'
      ? makeJsonResponse({ data: {
          overdueDevices: [{ id: 'd1', name: 'Alpha' }, { id: 'd2', name: 'Beta' }], overdueTotal: 34,
          attentionItems: [{ id: 'a', title: 'Alpha failed' }], attentionTotal: 27, attentionTotalIsMinimum: true,
        } })
      : makeJsonResponse({ data: { points: [] } })));
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-overdue-shown')).toHaveTextContent('Showing 2 of 34 overdue devices');
    expect(screen.getByTestId('backup-attention-shown')).toHaveTextContent('Showing 1 of at least 27 alerts');
  });

  it('says nothing about a cut when the lists are complete', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => (String(input) === '/backup/dashboard'
      ? makeJsonResponse({ data: { overdueDevices: [{ id: 'd1', name: 'Alpha' }], overdueTotal: 1, attentionItems: [{ id: 'a', title: 'Alpha failed' }], attentionTotal: 1, attentionTotalIsMinimum: false } })
      : makeJsonResponse({ data: { points: [] } })));
    render(<BackupDashboard />);
    await screen.findByText('Alpha failed');
    expect(screen.queryByTestId('backup-overdue-shown')).toBeNull();
    expect(screen.queryByTestId('backup-attention-shown')).toBeNull();
  });

  it('keeps what an overdue run started when a later request breaks off (F21)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { overdueDevices: [{ id: 'device-1', name: 'Alpha' }, { id: 'device-2', name: 'Beta' }] } });
      }
      if (url.startsWith('/backup/overdue-devices?')) return overduePage({ id: 'device-1', name: 'Alpha' }, { id: 'device-2', name: 'Beta' });
      if (url === '/backup/jobs/run/device-1') return makeJsonResponse({ id: 'job-1' }, true, 201);
      if (url === '/backup/jobs/run/device-2') throw new Error('Failed to fetch');
      return makeJsonResponse({ data: { points: [] } });
    });
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Run overdue backups/i }));
    fireEvent.click(await screen.findByTestId('backup-run-overdue-confirm'));
    const result = await screen.findByTestId('backup-run-overdue-result');
    expect(result).toHaveTextContent('1 backup job started.');
    expect(result).toHaveTextContent('1 device gave no answer, so its backup may have started: Beta');
  });

  it('counts the jobs that did start on a device whose seed series is not due, and calls a running backup no failure', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({ data: { overdueDevices: [{ id: 'device-1', name: 'Alpha' }, { id: 'device-2', name: 'Beta' }] } });
      }
      if (url.startsWith('/backup/overdue-devices?')) return overduePage({ id: 'device-1', name: 'Alpha' }, { id: 'device-2', name: 'Beta' });
      if (url === '/backup/jobs/run/device-1') return makeJsonResponse({ code: 'seed_not_due', error: 'x', jobIds: ['j1', 'j2'] }, false, 409);
      if (url === '/backup/jobs/run/device-2') return makeJsonResponse({ code: 'already_running', error: 'x' }, false, 409);
      return makeJsonResponse({ data: { points: [] } });
    });
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Run overdue backups/i }));
    fireEvent.click(await screen.findByTestId('backup-run-overdue-confirm'));
    const result = await screen.findByTestId('backup-run-overdue-result');
    expect(result).toHaveTextContent('2 backup jobs started.');
    expect(result).not.toHaveTextContent('Alpha');
    expect(result).toHaveAttribute('data-tone', 'success');
  });

  it('takes back "all is well" when a later refresh fails (F1)', async () => {
    let broken = false;
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return broken ? makeJsonResponse({}, false) : makeJsonResponse({ data: { totals: { jobs: 1 }, overdueDevices: [], attentionItems: [] } });
      }
      if (url === '/backup/jobs/run-all/preview') return makeJsonResponse({ data: { deviceCount: 1, alreadyRunning: 0, offline: 0 } });
      if (url === '/backup/jobs/run-all') { broken = true; return makeJsonResponse({ data: { created: 1, notStarted: [] } }, true, 201); }
      return makeJsonResponse({ data: { points: [] } });
    });
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
    render(<BackupDashboard />);
    expect(await screen.findByText(/Nothing overdue/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Run all backups/i }));
    fireEvent.click(await screen.findByRole('button', { name: /^Run backups$/i }));
    expect(await screen.findByTestId('backup-overdue-unknown')).toBeTruthy();
    expect(screen.getByTestId('backup-attention-unknown')).toBeTruthy();
    expect(screen.queryByText(/Nothing overdue/)).toBeNull();
  });

  it('counts partial jobs in the 24h success-rate denominator but not the numerator', async () => {
    // A device whose every run is partial used to read as having no runs at all
    // (0 completed + 0 failed => rate 0% off a zero denominator).
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            jobsLast24h: { completed: 1, failed: 0, partial: 1, running: 0, pending: 0 },
            recentJobs: [],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('Success rate (24h)');
    // 1 completed of (1 completed + 1 partial) = 50%, not 100%.
    expect(screen.getByText('50%')).toBeTruthy();
  });

  it.each([
    [undefined, null],
    ['checking', 'Checking files'],
    ['publishing', 'Publishing backup'],
  ])('shows recent job activity when reported (%s)', async (phase, label) => {
    fetchWithAuthMock.mockImplementation(async input => makeJsonResponse({ data: String(input) === '/backup/dashboard'
      ? { recentJobs: [{ id: 'run', status: 'running', phase }] }
      : { points: [] } }));
    render(<BackupDashboard />);
    if (label) expect(await screen.findByText(label)).toBeVisible();
    else {
      expect(await screen.findByText('Running')).toBeVisible();
      expect(screen.queryByText('Uploading')).toBeNull();
    }
  });

  it('distinguishes a saved part from a refusal in recent jobs', async () => {
    fetchWithAuthMock.mockImplementation(async input => makeJsonResponse({ data: String(input) === '/backup/dashboard'
      ? {latestJobs: [
        {id: 'part', status: 'checkpointed', laterSeries: true},
        {id: 'unused', status: 'checkpointed', laterSeries: true, partUnused: true},
        {id: 'failed', status: 'failed', autoRefusal: 'newer_backup', errorLog: 'Server text'},
      ]} : {points: []} }));
    render(<BackupDashboard />);
    expect(await screen.findByText('Part saved, continues in the next run')).toBeVisible();
    expect(screen.getByText('Part no longer needed')).toBeVisible();
    expect(screen.getByText(/Breeze kept the newer result/)).toBeVisible();
    expect(screen.queryByText('Warning')).toBeNull();
  });

  it('renders a partial recent job as a distinct warning state', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [
              {
                id: 'job-partial',
                device: 'edge-02',
                config: 'Primary S3',
                status: 'partial',
                started: '5m ago',
                duration: '3m',
                size: '85 B',
              },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-02');
    expect(screen.getByText('Partial')).toBeTruthy();
    expect(screen.queryByText('Warning')).toBeNull();
  });

  it('renders a pending catch-up recent job as "Queued", not the generic Warning bucket (#11036)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [
              { id: 'job-pending', device: 'edge-03', config: 'Primary S3', status: 'pending', started: '1m ago', duration: '-', size: '-' },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-03');
    expect(screen.getByText('Queued')).toBeTruthy();
    expect(screen.queryByText('Warning')).toBeNull();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Unmapped backup job status'));
    warn.mockRestore();
  });

  it('renders a cancelled recent job as "Cancelled", not the generic Warning bucket (#11036)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [
              { id: 'job-cancelled', device: 'edge-03', config: 'Primary S3', status: 'cancelled', started: '1m ago', duration: '-', size: '-' },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-03');
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(screen.queryByText('Warning')).toBeNull();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Unmapped backup job status'));
    warn.mockRestore();
  });

  it('keeps skipped reparse points out of a recent job\'s red error line (#9543)', async () => {
    const reparseNote =
      '1 reparse point(s) were not backed up (junctions and mount points are skipped, not followed; 1 other): ' +
      'C:\\a.exe (other reparse point, tag 0x8000001B)';
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [
              { id: 'job-stopped', device: 'edge-03', config: 'Primary S3', status: 'failed', started: '5m ago', duration: '3m', size: '85 B', errorLog: `backup stopped; ${reparseNote}` },
              { id: 'job-clean', device: 'edge-04', config: 'Primary S3', status: 'completed', started: '6m ago', duration: '3m', size: '85 B', errorLog: reparseNote },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-04');
    expect(screen.getByText('backup stopped')).toBeTruthy();
    expect(screen.queryByText(/reparse point/i)).toBeNull();
  });

  it('labels a recent job diagnostic with its failure category (#11027)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            // The key the API actually sends (GET /backup/dashboard → latestJobs).
            latestJobs: [
              { id: 'job-bad', device: 'edge-05', config: 'Primary S3', status: 'failed', started: '5m ago', duration: '3m', size: '85 B', errorLog: 'Agent not connected', errorDetail: 'Job detail', failureCategory: 'device_offline' },
              { id: 'job-ok', device: 'edge-06', config: 'Primary S3', status: 'completed', started: '6m ago', duration: '3m', size: '85 B', errorLog: null, warning: 'Check the file list', failureCategory: null },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-06');
    expect(screen.getByText('Job detail').closest('details')).toBeTruthy();
    expect(screen.getByText('Check the file list').parentElement?.className).toContain('text-warning');
    const badges = screen.getAllByTestId('backup-failure-category');
    expect(badges).toHaveLength(1);
    expect(badges[0]?.getAttribute('data-category')).toBe('device_offline');
    expect(screen.getByText('Agent not connected')).toBeTruthy();
  });

  it('keeps the recoverable index drop note out of a recent job\'s red error line (#11026)', async () => {
    const indexNote = 'snapshot file index omitted (17950 entries): the result exceeded the 4934464 byte server result budget, so per-file restore browsing is unavailable for this snapshot';
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [
              { id: 'job-stopped', device: 'edge-03', config: 'Primary S3', status: 'failed', started: '5m ago', duration: '3m', size: '85 B', errorLog: `backup stopped || bounded: ${indexNote}` },
              { id: 'job-clean', device: 'edge-04', config: 'Primary S3', status: 'completed', started: '6m ago', duration: '3m', size: '85 B', errorLog: `bounded: ${indexNote}` },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }
      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-04');
    expect(screen.getByText('backup stopped')).toBeTruthy();
    expect(screen.queryByText(/snapshot file index/i)).toBeNull();
  });

  it('counts completed_with_errors jobs as successful restore points in the 24h success rate (#5396)', async () => {
    // completed_with_errors is a restorable snapshot, so it belongs in the
    // numerator (like completed) as well as the denominator — not just the
    // denominator the way `partial` is.
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            jobsLast24h: { completed: 1, completedWithErrors: 1, failed: 0, partial: 0, running: 0, pending: 0 },
            recentJobs: [],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('Success rate (24h)');
    // (1 completed + 1 completed_with_errors) of 2 total = 100%.
    expect(screen.getByText('100%')).toBeTruthy();
  });

  it('renders a completed_with_errors recent job as its own amber state, never green "Success"', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/dashboard') {
        return makeJsonResponse({
          data: {
            stats: [],
            recentJobs: [
              {
                id: 'job-cwe',
                device: 'edge-03',
                config: 'Primary S3',
                status: 'completed_with_errors',
                started: '5m ago',
                duration: '3m',
                size: '85 B',
              },
            ],
            storageProviders: [],
            attentionItems: [],
          },
        });
      }

      if (url === '/backup/usage-history?days=14') {
        return makeJsonResponse({ data: { points: [] } });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<BackupDashboard />);

    await screen.findByText('edge-03');
    expect(screen.getByText('Completed with errors')).toBeTruthy();
    expect(screen.queryByText('Success')).toBeNull();
    expect(screen.queryByText('Warning')).toBeNull();
  });

  it('renders the health view alone in all-organizations mode, calling neither org-only endpoint', async () => {
    scopeState.scope = 'all';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: {} }));
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Contoso' }] as never });
    render(<BackupDashboard />);
    expect(await screen.findByTestId('stub-health-overview')).toBeInTheDocument();
    const urls = fetchWithAuthMock.mock.calls.map(([u]) => String(u));
    expect(urls).not.toContain('/backup/dashboard');
    expect(urls.some((u) => u.startsWith('/backup/usage-history'))).toBe(false);
    // F18: the tabs are not just gone; the page says why and offers an organization.
    const prompt = screen.getByTestId('org-required-state');
    expect(prompt).toHaveTextContent('work for one organization at a time');
    expect(within(prompt).getByRole('button', { name: 'Contoso' })).toBeTruthy();
  });

  it('renders the health view above the tiles in org mode and still loads the dashboard', async () => {
    scopeState.scope = 'org';
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: {} }));
    render(<BackupDashboard />);
    expect(await screen.findByTestId('stub-health-overview')).toBeInTheDocument();
    expect(fetchWithAuthMock.mock.calls.map(([u]) => String(u))).toContain('/backup/dashboard');
  });
});

describe('BackupDashboard hidden features (feature maturity registry)', () => {
  const emptyDashboard = async (input: unknown) => {
    const url = String(input);
    if (url === '/backup/dashboard') {
      return makeJsonResponse({ data: { stats: [], recentJobs: [], storageProviders: [], attentionItems: [] } });
    }
    if (url === '/backup/usage-history?days=14') return makeJsonResponse({ data: { points: [] } });
    return makeJsonResponse({}, false, 404);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    scopeState.scope = 'org';
    scopeState.orgId = 'org-1';
    window.location.hash = '';
    fetchWithAuthMock.mockImplementation(emptyDashboard);
  });

  it('client encryption not previewed: no Encryption tab', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(<BackupDashboard />);

    expect(await screen.findByRole('tab', { name: /Recovery Bootstrap/i })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /Encryption/i })).toBeNull();
  });

  it('client encryption not previewed: the #encryption hash falls back to the overview', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    window.location.hash = '#encryption';
    render(<BackupDashboard />);

    expect(await screen.findByTestId('stub-health-overview')).toBeInTheDocument();
    expect(screen.queryByText('Encryption Key List Stub')).toBeNull();
  });

  it('Beta tabs carry their registry badge; the others carry none', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(<BackupDashboard />);

    const tabButton = async (name: RegExp) => within(await screen.findByRole('tab', { name }));
    const expected: Array<[RegExp, string]> = [
      [/SQL Server/i, 'backup_mssql'],
      [/Hyper-V/i, 'backup_hyperv'],
      [/Recovery Bootstrap/i, 'backup_bare_metal'],
      [/SLA/i, 'backup_sla'],
      [/Vault/i, 'backup_local_vault'],
    ];
    for (const [name, key] of expected) {
      expect((await tabButton(name)).getByTestId(`maturity-badge-${key}`)).toBeTruthy();
    }
    for (const name of [/Overview/i, /Verification/i, /Profiles/i, /Snapshots/i, /Restore/i]) {
      const btn = await screen.findByRole('tab', { name: new RegExp(`^${name.source}$`, 'i') });
      expect(btn.querySelector('[data-testid^="maturity-badge-"]')).toBeNull();
      expect(btn.textContent).not.toMatch(/alpha|beta/i);
    }
  });

  it('client encryption previewed: the Encryption tab is offered without the Alpha chip and mounts the key list', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_client_encryption'] });
    render(<BackupDashboard />);

    const tab = await screen.findByRole('tab', { name: /Encryption/i });
    expect(tab.textContent?.trim()).toBe('Encryption');
    // The other Beta tabs keep their badge.
    expect(within(screen.getByRole('tab', { name: /Vault/i })).getByTestId('maturity-badge-backup_local_vault')).toBeTruthy();
    fireEvent.click(tab);
    expect(await screen.findByText('Encryption Key List Stub')).toBeTruthy();
    expect(window.location.hash).toBe('#encryption');
  });

  it('client encryption previewed: deep-links to the Encryption tab from the hash', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_client_encryption'] });
    window.location.hash = '#encryption';
    render(<BackupDashboard />);

    expect(await screen.findByText('Encryption Key List Stub')).toBeTruthy();
  });

  it('instant boot not previewed: the Hyper-V tab has no Active instant boots card', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(<BackupDashboard />);

    fireEvent.click(await screen.findByRole('tab', { name: /Hyper-V/i }));

    expect(await screen.findByText('Hyper-V Dashboard Stub')).toBeTruthy();
    expect(screen.getByText('VM Restore Wizard')).toBeTruthy();
    expect(screen.queryByText('Active instant boots')).toBeNull();
    expect(screen.queryByText('Instant Boot Status Stub')).toBeNull();
  });
});
