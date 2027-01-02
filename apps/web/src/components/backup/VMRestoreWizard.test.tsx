import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';

import { formatDateTime } from '@/lib/dateTimeFormat';
import { SNAPSHOT_TIME } from './snapshotCards';
import VMRestoreWizard from './VMRestoreWizard';
import { fetchWithAuth } from '../../stores/auth';
import { clearUnansweredActions } from '../../lib/unansweredActions';
import { useFeaturesStore } from '../../stores/featuresStore';
import { showToast } from '../shared/Toast';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';

const session = vi.hoisted(() => ({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] as object[] | undefined } }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(session),
  restoreAccessTokenFromCookie: vi.fn(async () => true),
}));

// runAction routes every outcome through the Toast singleton.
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

// Full (Hyper-V) restore and instant boot are hidden features in the feature
// maturity registry. Every test previews both unless it says otherwise.
beforeEach(() => {
  window.location.hash = '';
  useFeaturesStore.setState({
    loaded: true,
    configOk: true,
    previewFeatures: ['backup_vm_restore_new', 'backup_instant_boot'],
  });
});

describe('VMRestoreWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnansweredActions();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            {
              id: 'snapshot-1',
              label: 'Nightly Snapshot',
              createdAt: '2026-03-28T10:00:00Z',
              sizeBytes: 2147483648,
            },
          ],
        });
      }
      if (url.startsWith('/devices/options?')) {
        const params = new URL(url, 'http://localhost').searchParams;
        const data = params.get('osType') === 'linux'
          ? [{ id: 'linux-host-1', hostname: 'rebuild-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }]
          : [{ id: 'device-1', hostname: 'hyperv-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }];
        return makeJsonResponse({
          data,
          page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
        });
      }
      if (url === '/backup/restore/as-vm/estimate/snapshot-1') {
        return makeJsonResponse({
          data: {
            memoryMb: 12288,
            cpuCount: 6,
            diskSizeGb: 180,
          },
        });
      }
      if (url === '/backup/restore/as-vm' || url === '/backup/restore/instant-boot') {
        return makeJsonResponse({
          data: {
            id: 'restore-1',
            status: 'pending',
          },
        });
      }
      return makeJsonResponse({});
    });
  });

  it('renders the first step for snapshot selection', async () => {
    render(<VMRestoreWizard orgId="org-1" />);

    await screen.findByText('Select backup snapshot');
    expect(screen.getByText('Nightly Snapshot')).toBeTruthy();
    expect(screen.getByText('1. Snapshot')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
  });

  it('says that the snapshots could not be loaded, with Retry, not that there are none (F11)', async () => {
    const base = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) => (
      broken && String(input) === '/backup/snapshots' ? makeJsonResponse({}, false) : base(input, init)
    ));
    render(<VMRestoreWizard orgId="org-1" />);
    const failed = await screen.findByTestId('vm-restore-snapshots-error');
    expect(screen.queryByText('No snapshots available.')).toBeNull();
    broken = false;
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Nightly Snapshot')).toBeTruthy();
  });

  describe('says when the VM size is only a suggestion (F12)', () => {
    const profile = { cpuCores: 6, totalMemoryMB: 12288, disks: [{ sizeBytes: 180 * 1024 ** 3 }] };
    const estimates = (byId: Record<string, () => Response | Promise<Response>>, hardwareProfile: unknown = profile) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/backup/snapshots') {
          return makeJsonResponse({ data: Object.keys(byId).map((id) => ({ id, label: `Backup ${id}`, hardwareProfile })) });
        }
        const id = url.split('/as-vm/estimate/')[1];
        return id ? byId[id]!() : base(input, init);
      });
    };
    const good = () => makeJsonResponse({ memoryMb: 12288, cpuCount: 6, diskSizeGb: 180 });
    const pick = async (id: string) => {
      fireEvent.click(screen.getByRole('button', { name: /1\. Snapshot/i }));
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(`Backup ${id}`) }));
      fireEvent.click(screen.getByRole('button', { name: /4\. VM Specs/i }));
    };

    it('claims measured values only when the hardware was read', async () => {
      estimates({ a: good });
      render(<VMRestoreWizard orgId="org-1" />);
      await screen.findByText('Select backup snapshot');
      await pick('a');
      expect(await screen.findByText(/Pre-filled from the backup hardware profile/)).toBeTruthy();
      expect(screen.queryByTestId('vm-specs-suggested')).toBeNull();
    });

    it.each([
      ['the estimate failed', () => makeJsonResponse({}, false), profile],
      ['the backup holds no hardware', good, null],
      ['the disk size was raised above the one read', () => makeJsonResponse({ memoryMb: 12288, cpuCount: 6, diskSizeGb: 360 }), profile],
    ])('says it is a suggestion when %s, also in the review', async (_name, answer, hardware) => {
      estimates({ a: answer }, hardware);
      render(<VMRestoreWizard orgId="org-1" />);
      await screen.findByText('Select backup snapshot');
      await pick('a');
      expect(await screen.findByTestId('vm-specs-suggested')).toHaveTextContent('only a suggestion');
      expect(screen.queryByText(/Pre-filled from the backup hardware profile/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
      expect(screen.getByTestId('vm-specs-suggested')).toBeTruthy();
    });

    it.each([
      ['its answer', () => makeJsonResponse({ memoryMb: 12288, cpuCount: 6, diskSizeGb: 180 })],
      ['its failure', () => makeJsonResponse({}, false)],
    ])('starts no restore before the estimate gave %s', async (_name, answer) => {
      let settle!: (r: Response) => void;
      estimates({ a: () => new Promise<Response>((resolve) => { settle = resolve; }) });
      render(<VMRestoreWizard orgId="org-1" />);
      await screen.findByText('Select backup snapshot');
      await pick('a');
      fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
      fireEvent.click(await screen.findByRole('radio'));
      fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
      fireEvent.change(screen.getByLabelText(/VM name/i), { target: { value: 'Restored' } });
      fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
      const start = screen.getByRole('button', { name: /Start Full Restore/i });
      expect(start).toBeDisabled();
      expect(screen.getByTestId('vm-restore-waiting-estimate')).toBeTruthy();
      await act(async () => settle(answer()));
      expect(start).toBeEnabled();
      expect(screen.queryByTestId('vm-restore-waiting-estimate')).toBeNull();
    });

    it('does not carry the values of one snapshot to the next, nor take a late answer for it', async () => {
      let late!: (r: Response) => void;
      estimates({ a: () => new Promise<Response>((resolve) => { late = resolve; }), b: () => makeJsonResponse({}, false) });
      render(<VMRestoreWizard orgId="org-1" />);
      await screen.findByText('Select backup snapshot');
      await pick('a');
      // A late answer must not replace what someone typed meanwhile.
      expect(screen.getByLabelText(/Memory/)).toBeDisabled();
      await pick('b');
      await screen.findByTestId('vm-specs-suggested');
      await act(async () => late(good()));
      expect(screen.getByLabelText(/Memory/)).toHaveValue(4096);
      expect(screen.getByTestId('vm-specs-suggested')).toBeTruthy();
    });
  });

  it('names the device on each snapshot card', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            { id: 'snapshot-1', label: 'Nightly', deviceName: 'Mac Mini', createdAt: '2026-03-28T10:00:00Z' },
            { id: 'snapshot-2', label: 'Nightly', deviceName: 'SRV01', coverageKind: 'seed_checkpoint', createdAt: '2026-03-28T11:00:00Z' },
          ],
        });
      }
      return base(input, init);
    });

    render(<VMRestoreWizard orgId="org-1" />);

    expect(await screen.findByRole('button', { name: /Nightly.*Mac Mini/i })).toBeTruthy();
    const partial = screen.getByRole('button', { name: /Nightly.*SRV01/i });
    expect(partial).toBeTruthy();
    expect(partial).toBeDisabled();
    expect(partial).toHaveTextContent('Incomplete backup');
    expect(partial).toHaveTextContent('virtual machine restores require a complete backup');
  });

  describe('with more backups than one screen holds', () => {
    const many = [
      ...Array.from({ length: 151 }, (_, i) => ({ id: `s-${i}`, label: null, deviceId: 'dev-a', deviceName: 'SRV-A', createdAt: new Date(Date.UTC(2026, 2, 28, 10) - i * 3_600_000).toISOString() })),
      { id: 'b-0', label: 'Only one', deviceId: 'dev-b', deviceName: 'SRV-B', createdAt: '2025-01-01T10:00:00Z' },
    ];
    beforeEach(() => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (
        String(input) === '/backup/snapshots' ? makeJsonResponse({ data: many }) : base(input, init)
      ));
    });

    it('draws the newest first and more on request, and narrows to one device', async () => {
      render(<VMRestoreWizard orgId="org-1" />);
      expect(await screen.findAllByTestId('vm-restore-snapshot')).toHaveLength(12);
      fireEvent.click(screen.getByTestId('snapshots-show-more'));
      expect(screen.getAllByTestId('vm-restore-snapshot')).toHaveLength(24);

      fireEvent.change(screen.getByTestId('vm-restore-device'), { target: { value: 'dev-b' } });
      expect(screen.getAllByTestId('vm-restore-snapshot')).toHaveLength(1);
      expect(screen.getByText('Only one')).toBeTruthy();
      expect(screen.queryByTestId('snapshots-show-more')).toBeNull();
    });

    it('names a chosen snapshot without a label on Review by its time and device', async () => {
      render(<VMRestoreWizard orgId="org-1" />);
      fireEvent.click((await screen.findAllByTestId('vm-restore-snapshot'))[1]!);
      fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
      const review = screen.getByTestId('vm-restore-review-snapshot');
      expect(review).toHaveTextContent(formatDateTime(many[1]!.createdAt, SNAPSHOT_TIME));
      expect(review).toHaveTextContent('SRV-A');
      expect(review).not.toHaveTextContent('None selected');
    });

    it('keeps the chosen snapshot and the step for a reload, and sends nothing by itself', async () => {
      const { unmount } = render(<VMRestoreWizard orgId="org-1" />);
      fireEvent.click((await screen.findAllByTestId('vm-restore-snapshot'))[1]!);
      fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
      unmount();
      render(<VMRestoreWizard orgId="org-1" />);
      expect(await screen.findByTestId('vm-restore-review-snapshot')).toHaveTextContent(formatDateTime(many[1]!.createdAt, SNAPSHOT_TIME));
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    });

    it('says that the snapshot of a link was not found, and starts at the first step', async () => {
      window.location.hash = '#hyperv&vmsnapshot=gone&vmstep=review';
      render(<VMRestoreWizard orgId="org-1" />);
      expect(await screen.findByTestId('vm-restore-snapshot-not-found')).toHaveTextContent('The snapshot of this link was not found');
      expect(screen.getAllByTestId('vm-restore-snapshot')).toHaveLength(12);
      expect(window.location.hash).toBe('#hyperv');
    });

    it('drops a chosen snapshot of a device that is no longer listed', async () => {
      render(<VMRestoreWizard orgId="org-1" />);
      fireEvent.click((await screen.findAllByTestId('vm-restore-snapshot'))[0]!);
      fireEvent.change(screen.getByTestId('vm-restore-device'), { target: { value: 'dev-b' } });
      expect(screen.getByTestId('vm-restore-missing')).toHaveTextContent('Choose a snapshot');
    });
  });

  it('shows CPU, memory and disk chips from the hardware profile the snapshot list sends', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            {
              id: 'snapshot-1',
              label: 'Whole machine',
              createdAt: '2026-03-28T10:00:00Z',
              // GET /backup/snapshots shape (stored systemstate.HardwareProfile names)
              hardwareProfile: {
                cpuCores: 8,
                totalMemoryMB: 16384,
                disks: [{ sizeBytes: 256 * 1024 ** 3 }, { sizeBytes: 256 * 1024 ** 3 }],
              },
            },
          ],
        });
      }
      return base(input, init);
    });

    render(<VMRestoreWizard orgId="org-1" />);

    const card = await screen.findByRole('button', { name: /Whole machine/i });
    expect(card.textContent).toContain('8 CPU');
    expect(card.textContent).toContain('16 GB');
    expect(card.textContent).toContain('512 GB');
  });

  it('shows each snapshot\'s integrity status in the picker', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/snapshots') {
        return makeJsonResponse({ data: [
          { id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z', integrityStatus: 'pending' },
          { id: 'snapshot-2', label: 'Weekly Snapshot', createdAt: '2026-03-21T10:00:00Z' },
        ] });
      }
      return base(input, init);
    });
    render(<VMRestoreWizard orgId="org-1" />);
    await screen.findByRole('button', { name: /Nightly Snapshot/i });
    expect(screen.getAllByTestId('snapshot-integrity-badge').map((el) => el.textContent)).toEqual(['Checking']);
  });

  it('renders the Beta banner', async () => {
    render(<VMRestoreWizard orgId="org-1" />);

    await screen.findByText('VM Restore Wizard');
    expect(screen.getByTestId('maturity-badge-backup_vm_restore_new').textContent).toMatch(
      /Restoring backups as Hyper-V VMs and Instant Boot are in early access/i
    );
  });

  describe('a start whose answer is lost', () => {
    const page = (status: number): Response =>
      ({ ok: status < 400, status, statusText: '', json: async () => { throw new SyntaxError('Unexpected token <'); } }) as unknown as Response;
    const lost: Array<[string, () => Response | Promise<Response>]> = [
      ['the connection was lost', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a proxy sent its page with 502', () => page(502)],
      ['a proxy sent its page with 200', () => page(200)],
    ];
    let answer: () => Response | Promise<Response>;
    const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    beforeEach(() => {
      HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
      HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (init?.method === 'POST' ? answer() : base(input, init)));
    });
    const start = () => screen.getByRole('button', { name: /Start Full Restore/i });
    const review = async (orgId = 'org-1') => {
      window.location.hash = '';
      render(<VMRestoreWizard orgId={orgId} />);
      fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
      fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
      fireEvent.click(await screen.findByRole('radio'));
      fireEvent.click(screen.getByRole('button', { name: /4\. VM Specs/i }));
      await screen.findByDisplayValue('12288');
      fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
      fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Recovered VM' } });
      fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    };

    /** Off for as long as nobody knows whether the first one runs: a press sends nothing. */
    const expectOff = () => {
      const before = posts().length;
      expect(start()).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(start());
      expect(posts()).toHaveLength(before);
    };

    it.each(lost)('is not called a failure when %s, and Start comes back only after a yes', async (_name, response) => {
      answer = response;
      await review();
      fireEvent.click(start());
      const notice = await screen.findByTestId('restore-start-unknown');
      expect(notice).toHaveTextContent('it is not known whether it started');
      expect(showToastMock.mock.calls.map(([toast]) => toast.message)).toEqual([expect.stringContaining('not known whether the restore started')]);
      expect(screen.queryByText('Failed to start restore')).toBeNull();
      expectOff();
      expect(screen.getByTestId('restore-start-unknown-history')).toHaveAttribute('href', '#restore');
      fireEvent.click(screen.getByTestId('restore-start-unknown-allow'));
      expect(screen.getByTestId('restore-start-unknown-dialog')).toHaveTextContent('can overwrite what the first one wrote');
      expectOff();
      fireEvent.click(screen.getByTestId('restore-start-unknown-confirm'));
      expectReady(start());
      expect(posts()).toHaveLength(1);
    });

    it('stays off when the user comes back from the restore history, only in its organization', async () => {
      answer = lost[0]![1];
      await review();
      fireEvent.click(start());
      await screen.findByTestId('restore-start-unknown');
      cleanup();
      await review('org-2');
      expectReady(start());
      cleanup();
      await review();
      expect(screen.getByTestId('restore-start-unknown')).toBeTruthy();
      expectOff();
    });

    it('sends one request for two presses in one moment', async () => {
      const post = held<Response>();
      answer = () => post.promise;
      await review();
      fireEvent.click(start());
      fireEvent.click(screen.getByRole('button', { name: /Starting/i }));
      expect(posts()).toHaveLength(1);
      await act(async () => post.answer(makeJsonResponse({ data: { id: 'restore-1' } })));
      expect(posts()).toHaveLength(1);
    });

    it.each([
      ['started', () => makeJsonResponse({ data: { id: 'restore-1' } })],
      ['was refused', () => makeJsonResponse({ error: 'Device is offline' }, false, 409)],
    ])('keeps the focus while it starts and when it %s', async (_name, response) => {
      const post = held<Response>();
      answer = () => post.promise;
      await review();
      start().focus();
      fireEvent.click(start());
      expectWaiting(screen.getByRole('button', { name: /Starting/i }));
      await act(async () => post.answer(response()));
      expectReady(start());
      expect(start()).toHaveFocus();
    });

    it('does not start again while Enter is held down', async () => {
      await review();
      // `fireEvent` answers false when the browser would not press the button.
      expect(fireEvent.keyDown(start(), { key: 'Enter' })).toBe(true);
      expect(fireEvent.keyDown(start(), { key: 'Enter', repeat: true })).toBe(false);
      expect(fireEvent.keyDown(start(), { key: 'Tab', repeat: true })).toBe(true);
    });

    it('keeps the focus, and stays off, when the answer is lost', async () => {
      answer = lost[0]![1];
      await review();
      start().focus();
      fireEvent.click(start());
      await screen.findByTestId('restore-start-unknown');
      expectWaiting(start());
    });

    it('stays a failure when the API says so', async () => {
      answer = () => makeJsonResponse({ error: 'Device is offline' }, false, 409);
      await review();
      fireEvent.click(start());
      expect(await screen.findByText('Device is offline')).toBeTruthy();
      expect(start()).toBeEnabled();
      expect(screen.queryByTestId('restore-start-unknown')).toBeNull();
    });
  });

  it('prefills VM specs from the estimate and submits the nested VM restore payload', async () => {
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    fireEvent.click(await screen.findByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: /4\. VM Specs/i }));

    await waitFor(() => {
      expect(screen.getByDisplayValue('12288')).toBeTruthy();
      expect(screen.getByDisplayValue('6')).toBeTruthy();
      expect(screen.getByDisplayValue('180')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Recovered VM' } });
    fireEvent.change(screen.getByLabelText(/Virtual Switch/i), { target: { value: 'Prod Switch' } });

    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Full Restore/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/restore/as-vm',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          snapshotId: 'snapshot-1',
          targetDeviceId: 'device-1',
          vmName: 'Recovered VM',
          hypervisor: 'hyperv',
          vmSpecs: {
            memoryMb: 12288,
            cpuCount: 6,
            diskSizeGb: 180,
          },
          switchName: 'Prod Switch',
        }),
      })
    ));
  });

  describe('offers only backups that can become a machine', () => {
    const mockSnapshots = (rows: unknown[]) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (
        String(input) === '/backup/snapshots' ? makeJsonResponse({ data: rows }) : base(input, init)
      ));
    };
    const at = '2026-03-28T10:00:00Z';
    const unsuitable = [
      { id: 'sql-full', label: 'SQL full', createdAt: at, backupType: 'database', backupKind: 'mssql_database' },
      { id: 'sql-log', label: 'SQL log', createdAt: at, backupType: 'database', backupKind: 'mssql_backup' },
      { id: 'state', label: 'System state', createdAt: at, backupType: 'system_image', layoutPlatform: 'windows', systemStateOnly: true },
      { id: 'hv', label: 'Exported machine', createdAt: at, backupType: 'application', backupKind: 'hyperv_export' },
      { id: 'linux-files', label: 'Linux files', createdAt: at, backupType: 'system_image', layoutPlatform: 'linux', layoutManifestKey: 'k', bareMetalRestorable: false },
    ];

    it('leaves out SQL Server, Hyper-V and other systems, and says how many', async () => {
      mockSnapshots([...unsuitable, { id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: at, backupType: 'system_image' }]);
      render(<VMRestoreWizard orgId="org-1" />);
      expect(await screen.findByRole('button', { name: /Nightly Snapshot/i })).toBeTruthy();
      for (const { label } of unsuitable) expect(screen.queryByText(label)).toBeNull();
      expect(screen.getByTestId('vm-restore-unsuitable').textContent).toMatch(/^5 backups are not listed/);
      // No tab restores them: the hint names the API, with its documentation (V2).
      const hint = screen.getByTestId('vm-restore-unsuitable');
      expect(hint).not.toHaveTextContent(/their own tabs/);
      expect(hint).toHaveTextContent(/SQL Server and Hyper-V backups through the API/);
      const link = within(hint).getByRole('link', { name: 'API documentation' });
      expect(link).toHaveAttribute('href', 'https://docs.breezermm.com/backup/api-reference/');
      expect(link).toHaveAttribute('target', '_blank');
    });

    it('leaves out the file backups of devices that do not run Windows, and keeps those of an unknown system', async () => {
      mockSnapshots([
        { id: 'mac', label: 'Mac files', createdAt: at, backupType: 'file', deviceOs: 'macos' },
        { id: 'lin', label: 'Linux files', createdAt: at, backupType: 'file', deviceOs: 'linux' },
        { id: 'win', label: 'Windows files', createdAt: at, backupType: 'file', deviceOs: 'windows' },
        { id: 'old', label: 'Older files', createdAt: at, backupType: 'file', deviceOs: null },
      ]);
      render(<VMRestoreWizard orgId="org-1" />);
      expect(await screen.findByRole('button', { name: /Windows files/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Older files/ })).toBeTruthy();
      expect(screen.queryByText('Mac files')).toBeNull();
      expect(screen.queryByText('Linux files')).toBeNull();
      expect(screen.getByTestId('vm-restore-unsuitable').textContent).toMatch(/^2 backups are not listed/);
      // None of them is a SQL Server or Hyper-V backup.
      expect(within(screen.getByTestId('vm-restore-unsuitable')).queryByRole('link')).toBeNull();
    });

    it('says why the list is empty when no backup can become a machine', async () => {
      mockSnapshots(unsuitable);
      render(<VMRestoreWizard orgId="org-1" />);
      expect(await screen.findByTestId('vm-restore-unsuitable')).toBeTruthy();
      expect(screen.getByText('No backup here can be restored as a virtual machine.')).toBeTruthy();
      expect((screen.getByRole('button', { name: /^Continue/i }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('offers only the rebuild engine for a Linux system', async () => {
      mockSnapshots([{ id: 'lin', label: 'Linux machine', createdAt: at, backupType: 'system_image', layoutPlatform: 'linux', layoutManifestKey: 'k', bareMetalRestorable: true }]);
      render(<VMRestoreWizard orgId="org-1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Linux machine/i }));
      fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
      expect(screen.getByTestId('vm-restore-engine-rebuild')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Full Restore/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Instant Boot/i })).toBeNull();
    });
  });

  it('keeps Continue off without a snapshot and without a host, with the reason beside it', async () => {
    render(<VMRestoreWizard orgId="org-1" />);
    const cont = () => screen.getByRole('button', { name: /^Continue/i }) as HTMLButtonElement;
    await screen.findByRole('button', { name: /Nightly Snapshot/i });
    expect(cont().disabled).toBe(true);
    expect(screen.getByTestId('vm-restore-missing').textContent).toBe('Choose a snapshot to continue.');

    fireEvent.click(screen.getByRole('button', { name: /Nightly Snapshot/i }));
    expect(cont().disabled).toBe(false);
    expect(screen.queryByTestId('vm-restore-missing')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    expect(cont().disabled).toBe(true);
    expect(screen.getByTestId('vm-restore-missing').textContent).toBe('Choose a target host to continue.');
    fireEvent.click(await screen.findByRole('radio'));
    expect(cont().disabled).toBe(false);
  });

  it('says on Review what is missing before the restore can start', async () => {
    render(<VMRestoreWizard orgId="org-1" />);
    await screen.findByRole('button', { name: /Nightly Snapshot/i });
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    expect((screen.getByRole('button', { name: /Start Full Restore/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('vm-restore-missing').textContent).toBe('Choose a snapshot to continue.');
  });

  it('blocks Continue on the VM Name step until a name is typed, and says why (#7213)', async () => {
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));

    const cont = screen.getByRole('button', { name: /^Continue/i }) as HTMLButtonElement;
    expect(cont.disabled).toBe(true);
    expect(screen.getByText(/Enter a VM name to continue/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Recovered VM' } });
    expect((screen.getByRole('button', { name: /^Continue/i }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/Enter a VM name to continue/i)).toBeNull();
  });

  it('asks for the mode before the VM name, and the rebuild engine has no VM Name or Target Host step', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snapshot-win', label: 'Windows Server Snapshot', layoutManifestKey: 'k', layoutPlatform: 'windows', bareMetalRestorable: true }],
        });
      }
      if (url.startsWith('/devices/options?')) {
        return makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
      }
      return makeJsonResponse({});
    });

    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Windows Server Snapshot/i }));

    // Mode is chosen right after the snapshot, before any name is asked for.
    fireEvent.click(screen.getByRole('button', { name: /^Continue/i }));
    expect(screen.getByText('Restore mode')).toBeTruthy();
    expect(screen.getByRole('button', { name: '2. Mode' })).toBeTruthy();

    fireEvent.click(screen.getByTestId('vm-restore-engine-rebuild'));
    const pills = screen.getAllByRole('button', { name: /^\d\. / }).map((b) => b.textContent);
    expect(pills).toEqual(['1. Snapshot', '2. Mode', '3. VM Specs', '4. Review']);

    // Continue waits for the rebuild host, never for a VM name the engine does not take.
    expect((screen.getByRole('button', { name: /^Continue/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('vm-restore-missing').textContent).toBe('Choose a rebuild host to continue.');
    fireEvent.click(screen.getByRole('button', { name: '4. Review' }));
    expect(screen.getByRole('button', { name: /Start Rebuild/i })).toBeTruthy();
    expect(screen.queryByText(/Enter a VM name/i)).toBeNull();
  });

  it('explains why Start is disabled when the VM name is empty (#7213)', async () => {
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));

    const start = screen.getByRole('button', { name: /Start Full Restore/i }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(screen.getByText(/Enter a VM name on the VM Name step/i)).toBeTruthy();
  });

  it.each([
    ['Instant Boot', '9', '10'],
    ['Full Restore', '0', '1'],
  ])('%s: a disk smaller than the least size is not sent, and the page says the least', async (name, tooSmall, least) => {
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    fireEvent.click(await screen.findByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Copy' } });
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(name, 'i') }));
    const disk = (value: string) => {
      fireEvent.click(screen.getByRole('button', { name: /4\. VM Specs/i }));
      fireEvent.change(screen.getByLabelText(/Disk/i), { target: { value } });
    };
    disk(tooSmall);
    expect(screen.getByTestId('vm-restore-missing')).toHaveTextContent(new RegExp(`\\b${least} GB`));
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    expect(screen.getByRole('button', { name: new RegExp(`Start ${name}`, 'i') })).toBeDisabled();
    disk(least);
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    expect(screen.queryByTestId('vm-restore-missing')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`Start ${name}`, 'i') }));
    await waitFor(() => {
      const sent = fetchMock.mock.calls.find(([url]) => /restore\/(instant-boot|as-vm)$/.test(String(url)));
      expect(JSON.parse(String(sent?.[1]?.body)).vmSpecs.diskSizeGb).toBe(Number(least));
    });
  });

  it.each([
    ['may only read backups', [{ resource: 'backup', action: 'read' }], true],
    ['is not known yet', undefined, false],
  ])('shows no Start when the role %s, and says so only when it is known', async (_name, permissions, said) => {
    session.user.permissions = permissions;
    try {
      render(<VMRestoreWizard orgId="org-1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
      fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
      expect(screen.queryByRole('button', { name: /Start Full Restore/i })).toBeNull();
      expect(!!screen.queryByText('Your role does not allow you to start a restore.')).toBe(said);
    } finally {
      session.user.permissions = [{ resource: '*', action: '*' }];
    }
  });

  it('sends the nested VM spec payload for instant boot', async () => {
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    fireEvent.click(await screen.findByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Instant VM' } });
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(screen.getByRole('button', { name: /Instant Boot/i }));
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Instant Boot/i }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => url === '/backup/restore/instant-boot')).toBe(true);
    });

    const instantBootCall = fetchMock.mock.calls.find(([url]) => url === '/backup/restore/instant-boot');
    expect(instantBootCall).toBeTruthy();
    const [, options] = instantBootCall ?? [];
    const body = JSON.parse(String((options as { body?: string } | undefined)?.body ?? '{}'));
    expect(body).toMatchObject({
      snapshotId: 'snapshot-1',
      targetDeviceId: 'device-1',
      vmName: 'Instant VM',
    });
    expect(body.vmSpecs).toEqual(
      expect.objectContaining({
        memoryMb: expect.any(Number),
        cpuCount: expect.any(Number),
        diskSizeGb: expect.any(Number),
      })
    );
  });

  it('asks for confirmation before an instant boot of a backup without an integrity attestation, then resubmits', async () => {
    const base = fetchMock.getMockImplementation()!;
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/restore/instant-boot') {
        posts += 1;
        if (posts === 1) {
          return makeJsonResponse({
            error: 'Confirm the restore.',
            code: 'STEP_UP_REQUIRED',
            stepUp: {
              operation: 'backup_unattested_restore',
              method: 'confirm',
              reason: 'producer_only_other_target',
              resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'vm_instant_boot' },
            },
          }, false, 403);
        }
      }
      return base(input, init);
    });

    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    fireEvent.click(await screen.findByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Instant VM' } });
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(screen.getByRole('button', { name: /Instant Boot/i }));
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Instant Boot/i }));

    const prompt = await screen.findByTestId('unattested-restore-stepup');
    expect(prompt.textContent).toMatch(/only the original device can check/i);
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));

    fireEvent.click(screen.getByTestId('unattested-restore-stepup-confirm'));
    await waitFor(() => expect(posts).toBe(2));
    const bodies = fetchMock.mock.calls
      .filter(([url]) => url === '/backup/restore/instant-boot')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies[0]).not.toHaveProperty('confirmUnattestedRestore');
    expect(bodies[1]).toMatchObject({ snapshotId: 'snapshot-1', vmName: 'Instant VM', confirmUnattestedRestore: true });
    await waitFor(() => expect(screen.queryByTestId('unattested-restore-stepup')).toBeNull());
  });

  it('sends a user without a second factor to set one up before an instant boot, and Retry resubmits it', async () => {
    const base = fetchMock.getMockImplementation()!;
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/restore/instant-boot') {
        posts += 1;
        if (posts === 1) {
          return makeJsonResponse({
            error: 'Enroll a second factor to confirm this restore.',
            code: 'MFA_ENROLLMENT_REQUIRED',
            stepUp: {
              operation: 'backup_unattested_restore',
              method: 'enroll',
              reason: 'producer_only_other_target',
              resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'vm_instant_boot' },
            },
          }, false, 403);
        }
      }
      return base(input, init);
    });

    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    fireEvent.click(await screen.findByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Instant VM' } });
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(screen.getByRole('button', { name: /Instant Boot/i }));
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Instant Boot/i }));

    const prompt = await screen.findByTestId('unattested-restore-stepup');
    expect(prompt.textContent).toMatch(/only the original device can check/i);
    expect(screen.getByTestId('unattested-restore-stepup-enroll').getAttribute('href')).toBe('/settings/profile');
    expect(screen.queryByTestId('unattested-restore-stepup-confirm')).toBeNull();
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));

    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));
    await waitFor(() => expect(posts).toBe(2));
    const bodies = fetchMock.mock.calls
      .filter(([url]) => url === '/backup/restore/instant-boot')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).not.toHaveProperty('stepUpGrant');
    await waitFor(() => expect(screen.queryByTestId('unattested-restore-stepup')).toBeNull());
  });

  it('a Retry that fails keeps the set-up link and Retry visible; nothing was restored', async () => {
    const base = fetchMock.getMockImplementation()!;
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/restore/instant-boot') {
        posts += 1;
        if (posts === 1) {
          return makeJsonResponse({
            error: 'Enroll a second factor to confirm this restore.',
            code: 'MFA_ENROLLMENT_REQUIRED',
            stepUp: {
              operation: 'backup_unattested_restore',
              method: 'enroll',
              reason: 'producer_only_other_target',
              resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'vm_instant_boot' },
            },
          }, false, 403);
        }
        return makeJsonResponse({ error: 'Instant boot service unavailable', code: 'restore_job_not_created' }, false, 500);
      }
      return base(input, init);
    });

    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /3\. Target Host/i }));
    fireEvent.click(await screen.findByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
    fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'Instant VM' } });
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(screen.getByRole('button', { name: /Instant Boot/i }));
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Instant Boot/i }));
    await screen.findByTestId('unattested-restore-stepup-enroll');

    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));
    await waitFor(() => expect(posts).toBe(2));
    await waitFor(() => expect(screen.getByTestId('unattested-restore-stepup-retry')).not.toBeDisabled());
    expect(screen.getByTestId('unattested-restore-stepup-enroll')).toBeTruthy();
    expect(await screen.findByText('Instant boot service unavailable')).toBeTruthy();
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('does not offer the rebuild engine for a snapshot without a layout manifest', async () => {
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));

    expect(screen.getByRole('button', { name: /Instant Boot/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Rebuild engine/i })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('osType=linux'))).toBe(false);
  });

  it('offers the rebuild engine for a whole-machine snapshot and submits engine: rebuild without an identity', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            { id: 'snapshot-linux', label: 'Linux Server Snapshot', createdAt: '2026-03-28T10:00:00Z', sizeBytes: 1024, layoutManifestKey: 'backups/snap-ext-1/layout.json', layoutPlatform: 'linux', bareMetalRestorable: true },
          ],
        });
      }
      if (url.startsWith('/devices/options?')) {
        const params = new URL(url, 'http://localhost').searchParams;
        const data = params.get('osType') === 'linux'
          ? [{ id: 'linux-host-1', hostname: 'rebuild-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }]
          : [{ id: 'device-1', hostname: 'hyperv-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }];
        return makeJsonResponse({ data, page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
      }
      if (url === '/backup/restore/as-vm') {
        return makeJsonResponse({ jobId: 'job-1', recoveryId: 'rec-1', commandId: 'cmd-1', status: 'queued' }, true, 202);
      }
      return makeJsonResponse({});
    });

    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Linux Server Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Rebuild engine/i }));

    // Linux host picker + output path appear inline
    expect(screen.getByTestId('vm-restore-rebuild-host-picker')).toHaveAttribute('data-os-filter', 'linux');
    fireEvent.click(await screen.findByRole('radio', { name: /rebuild-01/i }));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('osType=linux'))).toBe(true);
    // Hyper-V VM creation is a Windows-host feature; never offered for Linux.
    expect(screen.queryByTestId('vm-restore-hyperv-options')).toBeNull();
    fireEvent.change(screen.getByLabelText(/Output path/i), { target: { value: '/srv/rebuild/dev-1.vhdx' } });

    // A Linux host creates no VM, so the step does not say how to get one.
    fireEvent.click(screen.getByRole('button', { name: /3\. VM Specs/i }));
    expect(screen.getByTestId('vm-specs-no-vm')).toHaveTextContent(/creates no virtual machine/);
    expect(screen.getByTestId('vm-specs-no-vm')).not.toHaveTextContent(/Mode step/);

    fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
    expect(screen.getByText(/Attach the VHDX to a Hyper-V VM manually/i)).toBeTruthy();
    expect(screen.getByText('/srv/rebuild/dev-1.vhdx')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Start Rebuild/i }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => url === '/backup/restore/as-vm')).toBe(true);
    });
    const call = fetchMock.mock.calls.find(([url]) => url === '/backup/restore/as-vm');
    const body = JSON.parse(String((call?.[1] as { body?: string } | undefined)?.body ?? '{}'));
    expect(body).toEqual({
      engine: 'rebuild',
      snapshotId: 'snapshot-linux',
      rebuildHostDeviceId: 'linux-host-1',
      outputPath: '/srv/rebuild/dev-1.vhdx',
    });
    expect(body).not.toHaveProperty('identity');
    expect(body).not.toHaveProperty('targetDeviceId');

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it.each([
    ['snapshot_not_bare_metal_restorable', /can't be rebuilt/i],
    ['checkpoint_selective_only', /virtual machine restores require a complete backup/i],
    ['checkpoint_not_ready', /not ready.*virtual machine restores require a complete backup/i],
  ] as const)('surfaces a failed rebuild submission through runAction (%s)', async (code, message) => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snapshot-linux', label: 'Linux Server Snapshot', layoutManifestKey: 'k', layoutPlatform: 'linux', bareMetalRestorable: true }] });
      }
      if (url.startsWith('/devices/options?')) {
        const params = new URL(url, 'http://localhost').searchParams;
        const data = params.get('osType') === 'linux'
          ? [{ id: 'linux-host-1', hostname: 'rebuild-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }]
          : [];
        return makeJsonResponse({ data, page: { nextCursor: null, returned: data.length, total: data.length, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
      }
      if (url === '/backup/restore/as-vm') {
        // The verdict can flip between the list load and the submit.
        return makeJsonResponse(code.startsWith('checkpoint_')
          ? { code, error: 'Only eligible files can be restored.' }
          : { error: code, details: {} }, false, 409);
      }
      return makeJsonResponse({});
    });

    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Linux Server Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Rebuild engine/i }));
    fireEvent.click(await screen.findByRole('radio', { name: /rebuild-01/i }));
    fireEvent.change(screen.getByLabelText(/Output path/i), { target: { value: '/srv/rebuild/dev-1.vhdx' } });
    fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Rebuild/i }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    // Readable copy in the toast and the banner, never the raw machine code.
    const toast = showToastMock.mock.calls.find(([arg]) => arg.type === 'error')?.[0];
    expect(toast?.message).toMatch(message);
    expect(toast?.message).not.toContain(code);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText(code)).toBeNull();
  });

  it('does not offer the rebuild engine for a layout-bearing snapshot that is not bare-metal restorable', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            { id: 'snapshot-unverified', label: 'Unverified Snapshot', layoutManifestKey: 'k', layoutPlatform: 'windows', bareMetalRestorable: null },
            { id: 'snapshot-refused', label: 'Refused Snapshot', layoutManifestKey: 'k2', layoutPlatform: 'windows', bareMetalRestorable: false },
          ],
        });
      }
      return makeJsonResponse({});
    });

    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Unverified Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    expect(screen.getByRole('button', { name: /Instant Boot/i })).toBeTruthy();
    expect(screen.queryByTestId('vm-restore-engine-rebuild')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /1\. Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /Refused Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    expect(screen.queryByTestId('vm-restore-engine-rebuild')).toBeNull();
  });
});

// W06d (Task 22): the rebuild host must run the snapshot's platform, so the
// picker filters by the snapshot's layoutPlatform; a Windows host adds the
// optional Hyper-V VM block and takes drive-letter VHDX paths.
describe('VMRestoreWizard — platform-matched rebuild host', () => {
  const pageOf = (data: unknown[]) => ({
    data,
    page: { nextCursor: null, returned: data.length, total: data.length, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
  });
  const windowsHost = { id: 'windows-host-1', hostname: 'hv-rebuild-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null };
  const linuxHost = { id: 'linux-host-1', hostname: 'rebuild-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null };

  function mockWithSnapshots(snapshots: unknown[]) {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: snapshots });
      if (url.startsWith('/devices/options?')) {
        const params = new URL(url, 'http://localhost').searchParams;
        const os = params.get('osType');
        return makeJsonResponse(pageOf(os === 'linux' ? [linuxHost] : os === 'windows' ? [windowsHost] : []));
      }
      if (url.startsWith('/backup/restore/as-vm/estimate/')) {
        return makeJsonResponse({ data: { memoryMb: 8192, cpuCount: 4, diskSizeGb: 120 } });
      }
      if (url === '/backup/restore/as-vm') {
        return makeJsonResponse({ jobId: 'job-1', recoveryId: 'rec-1', commandId: 'cmd-1', status: 'queued' }, true, 202);
      }
      return makeJsonResponse({});
    });
  }

  const windowsSnapshot = { id: 'snapshot-win', label: 'Windows Server Snapshot', layoutManifestKey: 'backups/snap-win/layout.json', layoutPlatform: 'windows', bareMetalRestorable: true };
  const linuxSnapshot = { id: 'snapshot-linux', label: 'Linux Server Snapshot', layoutManifestKey: 'backups/snap-lin/layout.json', layoutPlatform: 'linux', bareMetalRestorable: true };

  async function openRebuildFor(label: RegExp) {
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(await screen.findByTestId('vm-restore-engine-rebuild'));
  }

  function bodyOfRestoreCall() {
    const call = fetchMock.mock.calls.find(([url]) => url === '/backup/restore/as-vm');
    return JSON.parse(String((call?.[1] as { body?: string } | undefined)?.body ?? '{}'));
  }

  it('filters the rebuild host picker to the Windows snapshot\'s platform', async () => {
    mockWithSnapshots([windowsSnapshot]);
    await openRebuildFor(/Windows Server Snapshot/i);

    expect(screen.getByTestId('vm-restore-rebuild-host-picker')).toHaveAttribute('data-os-filter', 'windows');
    expect(await screen.findByRole('radio', { name: /hv-rebuild-01/i })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /^rebuild-01/i })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('osType=linux'))).toBe(false);
  });

  it('does not offer the rebuild engine when the layout records no platform (the API would refuse it)', async () => {
    mockWithSnapshots([{ id: 'snapshot-old', label: 'Old Snapshot', layoutManifestKey: 'backups/snap-old/layout.json', bareMetalRestorable: true }]);
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Old Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));

    expect(screen.getByRole('button', { name: /Instant Boot/i })).toBeTruthy();
    expect(screen.queryByTestId('vm-restore-engine-rebuild')).toBeNull();
  });

  it('accepts a drive-letter VHDX path on a Windows host and refuses a POSIX one', async () => {
    mockWithSnapshots([windowsSnapshot]);
    await openRebuildFor(/Windows Server Snapshot/i);
    fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));

    const output = screen.getByTestId('vm-restore-rebuild-output-path') as HTMLInputElement;
    expect(output.placeholder).toMatch(/^C:\\/);

    fireEvent.change(output, { target: { value: '/srv/rebuild/x.vhdx' } });
    expect(screen.getByTestId('vm-restore-rebuild-output-path-invalid')).toBeInTheDocument();

    fireEvent.change(output, { target: { value: '\\\\server\\share\\x.vhdx' } });
    expect(screen.getByTestId('vm-restore-rebuild-output-path-invalid')).toBeInTheDocument();

    fireEvent.change(output, { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });
    expect(screen.queryByTestId('vm-restore-rebuild-output-path-invalid')).toBeNull();
  });

  it('shows the optional Hyper-V fields for a Windows host and sends hyperv with the VM specs', async () => {
    mockWithSnapshots([windowsSnapshot]);
    await openRebuildFor(/Windows Server Snapshot/i);
    fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));

    expect(screen.getByTestId('vm-restore-hyperv-options')).toBeInTheDocument();
    // No switch named → the hint warns there will be no network adapter.
    fireEvent.change(screen.getByTestId('vm-restore-hyperv-vm-name'), { target: { value: 'srv-01-restored' } });
    expect(screen.getByTestId('vm-restore-hyperv-no-nic-hint')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('vm-restore-hyperv-switch'), { target: { value: 'Isolated' } });
    expect(screen.queryByTestId('vm-restore-hyperv-no-nic-hint')).toBeNull();
    fireEvent.change(screen.getByTestId('vm-restore-rebuild-output-path'), { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });

    fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
    // A VM will be created, so the manual-attach note gives way to the VM note.
    expect(screen.getByTestId('vm-restore-rebuild-hyperv-note')).toHaveTextContent('srv-01-restored');
    expect(screen.queryByText(/Attach the VHDX to a Hyper-V VM manually/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Start Rebuild/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/backup/restore/as-vm')).toBe(true));

    expect(bodyOfRestoreCall()).toEqual({
      engine: 'rebuild',
      snapshotId: 'snapshot-win',
      rebuildHostDeviceId: 'windows-host-1',
      outputPath: 'C:\\Rebuild\\srv-01.vhdx',
      hyperv: { vmName: 'srv-01-restored', switchName: 'Isolated', memoryMb: 8192, cpuCount: 4 },
    });
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('keeps an emptied size empty and says what is missing instead of putting in another number (F46)', async () => {
    mockWithSnapshots([windowsSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Windows Server Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /4\. VM Specs/i }));
    await waitFor(() => expect(screen.getByLabelText(/Memory/i)).toHaveValue(8192));
    const missing = () => screen.queryByTestId('vm-restore-missing');
    for (const [label, words] of [[/Memory/i, '512 MB of memory'], [/CPU/i, '1 CPU'], [/Disk/i, 'disk size']] as const) {
      const field = screen.getByLabelText(label) as HTMLInputElement;
      const before = field.value;
      fireEvent.change(field, { target: { value: '' } });
      expect(field).toHaveValue(null);
      expect(missing()).toHaveTextContent(words);
      expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled();
      fireEvent.change(field, { target: { value: before } });
      expect(missing()).toBeNull();
    }
  });

  it.each(['full', 'rebuild'])('does not start a %s restore with an emptied size, also when Review is opened directly (F46)', async (mode) => {
    mockWithSnapshots([windowsSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Windows Server Snapshot/i }));
    if (mode === 'rebuild') {
      fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
      fireEvent.click(await screen.findByTestId('vm-restore-engine-rebuild'));
      fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));
      fireEvent.change(screen.getByTestId('vm-restore-hyperv-vm-name'), { target: { value: 'srv-01-restored' } });
      fireEvent.change(screen.getByTestId('vm-restore-rebuild-output-path'), { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });
    } else {
      fireEvent.click(screen.getByRole('button', { name: /3\. Target/i }));
      fireEvent.click((await screen.findAllByRole('radio'))[0]!);
      fireEvent.click(screen.getByRole('button', { name: /5\. VM Name/i }));
      fireEvent.change(screen.getByLabelText(/VM Name/i), { target: { value: 'srv-01-restored' } });
    }
    fireEvent.click(screen.getByRole('button', { name: /\d\. VM Specs/i }));
    const memory = () => screen.getByLabelText(/Memory/i);
    await waitFor(() => expect(memory()).toHaveValue(8192));
    const start = () => screen.getByRole('button', { name: /^Start/ });
    fireEvent.click(screen.getByRole('button', { name: /\d\. Review/i }));
    expect(start()).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /\d\. VM Specs/i }));
    fireEvent.change(memory(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /\d\. Review/i }));
    expect(start()).toBeDisabled();
    expect(screen.getByTestId('vm-restore-missing')).toHaveTextContent('512 MB of memory');
  });

  it('never sends an odd hyperv.memoryMb (Hyper-V needs a multiple of 2 MB; the API refuses it)', async () => {
    mockWithSnapshots([windowsSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Windows Server Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /4\. VM Specs/i }));
    // Wait for the estimate to pre-fill (8192) before overriding it.
    await waitFor(() => expect((screen.getByLabelText(/Memory/i) as HTMLInputElement).value).toBe('8192'));
    fireEvent.change(screen.getByLabelText(/Memory/i), { target: { value: '4097' } });
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.click(await screen.findByTestId('vm-restore-engine-rebuild'));
    fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));
    fireEvent.change(screen.getByTestId('vm-restore-hyperv-vm-name'), { target: { value: 'srv-01-restored' } });
    fireEvent.change(screen.getByTestId('vm-restore-rebuild-output-path'), { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });
    fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Rebuild/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/backup/restore/as-vm')).toBe(true));

    expect(bodyOfRestoreCall().hyperv).toEqual({ vmName: 'srv-01-restored', memoryMb: 4096, cpuCount: 4 });
  });

  it('asks a rebuild for no value that is not sent, and says what size the new disk gets (V2)', async () => {
    mockWithSnapshots([windowsSnapshot]);
    await openRebuildFor(/Windows Server Snapshot/i);
    fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));
    fireEvent.change(screen.getByTestId('vm-restore-rebuild-output-path'), { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });

    // No VM is asked for: neither memory nor CPU nor a disk size would be sent.
    fireEvent.click(screen.getByRole('button', { name: /3\. VM Specs/i }));
    expect(screen.queryAllByRole('spinbutton')).toEqual([]);
    expect(screen.queryByTestId('vm-specs-suggested')).toBeNull();
    expect(screen.getByTestId('vm-specs-rebuild-disk')).toHaveTextContent(/size of the system disk of the backed-up machine/);
    expect(screen.getByTestId('vm-specs-no-vm')).toHaveTextContent(/Mode step/);

    // With a VM, its memory and CPU are sent; the disk size still is not.
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    fireEvent.change(screen.getByTestId('vm-restore-hyperv-vm-name'), { target: { value: 'srv-01-restored' } });
    fireEvent.click(screen.getByRole('button', { name: /3\. VM Specs/i }));
    expect(screen.getByLabelText(/Memory/i)).toHaveValue(8192);
    expect(screen.getByLabelText(/CPU/i)).toHaveValue(4);
    expect(screen.queryByLabelText(/Disk/i)).toBeNull();
    expect(screen.queryByTestId('vm-specs-no-vm')).toBeNull();
    expect(screen.getByTestId('vm-specs-rebuild-disk')).toBeTruthy();
    expect(screen.getByTestId('vm-specs-suggested')).toHaveTextContent(/^Memory and CPU are only a suggestion/);
  });

  it('omits hyperv when no VM name is given and keeps the manual-attach note', async () => {
    mockWithSnapshots([windowsSnapshot]);
    await openRebuildFor(/Windows Server Snapshot/i);
    fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));
    fireEvent.change(screen.getByTestId('vm-restore-hyperv-switch'), { target: { value: 'Isolated' } });
    fireEvent.change(screen.getByTestId('vm-restore-rebuild-output-path'), { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });

    fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
    expect(screen.getByText(/Attach the VHDX to a Hyper-V VM manually/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Start Rebuild/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/backup/restore/as-vm')).toBe(true));

    const body = bodyOfRestoreCall();
    expect(body).not.toHaveProperty('hyperv');
    expect(body.rebuildHostDeviceId).toBe('windows-host-1');
  });

  it.each([
    {
      name: 'uses the API reasons for a refusal without its own copy',
      body: { error: 'snapshot_storage_identity_unknown', details: { reasons: ['The snapshot storage location could not be identified.'] } },
      expected: 'The snapshot storage location could not be identified.',
    },
    {
      name: 'explains a recovery already in progress',
      body: { error: 'recovery_in_progress', details: { recoveryId: 'rec-9', status: 'running' } },
      expected: /already in progress/i,
    },
    {
      name: 'explains a snapshot that no longer exists',
      body: { error: 'snapshot_not_found' },
      expected: /snapshot no longer exists/i,
    },
    {
      name: 'explains a rebuild host that no longer exists',
      body: { error: 'rebuild_host_not_found' },
      expected: /rebuild host no longer exists/i,
    },
  ])('rebuild refusal copy: $name', async ({ body, expected }) => {
    mockWithSnapshots([windowsSnapshot]);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/backup/restore/as-vm') return makeJsonResponse(body, false, 409);
      return base(input, init);
    });
    await openRebuildFor(/Windows Server Snapshot/i);
    fireEvent.click(await screen.findByRole('radio', { name: /hv-rebuild-01/i }));
    fireEvent.change(screen.getByTestId('vm-restore-rebuild-output-path'), { target: { value: 'C:\\Rebuild\\srv-01.vhdx' } });
    fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start Rebuild/i }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    const toast = showToastMock.mock.calls.find(([arg]) => arg.type === 'error')?.[0];
    if (typeof expected === 'string') expect(toast?.message).toBe(expected);
    else expect(toast?.message).toMatch(expected);
    expect(toast?.message).not.toContain(body.error);
  });

  it('clears the picked rebuild host when the snapshot platform changes', async () => {
    mockWithSnapshots([linuxSnapshot, windowsSnapshot]);
    await openRebuildFor(/Linux Server Snapshot/i);
    fireEvent.click(await screen.findByRole('radio', { name: /rebuild-01/i }));

    fireEvent.click(screen.getByRole('button', { name: /1\. Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /Windows Server Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));

    expect(screen.getByTestId('vm-restore-rebuild-host-picker')).toHaveAttribute('data-os-filter', 'windows');
    const radio = (await screen.findByRole('radio', { name: /hv-rebuild-01/i })) as HTMLInputElement;
    expect(radio.checked).toBe(false);
    expect(screen.queryByRole('radio', { name: /^rebuild-01/i })).toBeNull();
  });
});

describe('VMRestoreWizard — hidden restore modes (feature maturity registry)', () => {
  const plainSnapshot = { id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' };
  const wholeMachine = { id: 'snapshot-linux', label: 'Linux Server Snapshot', layoutManifestKey: 'k', layoutPlatform: 'linux', bareMetalRestorable: true };

  function mockWithSnapshots(snapshots: unknown[]) {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: snapshots });
      if (url.startsWith('/devices/options?')) {
        return makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
      }
      return makeJsonResponse({});
    });
  }

  const preview = (previewFeatures: string[]) =>
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: previewFeatures as never });
  const pills = () => screen.getAllByRole('button', { name: /^\d\. / }).map((b) => b.textContent);
  const restoreCalls = () =>
    fetchMock.mock.calls.filter(([url]) => url === '/backup/restore/as-vm' || url === '/backup/restore/instant-boot');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('both hidden, snapshot not rebuild-eligible: no mode is offered, an empty state shows, and nothing is submitted', async () => {
    preview([]);
    mockWithSnapshots([plainSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    expect(pills()).toEqual(['1. Snapshot', '2. Mode']);
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));

    expect(screen.queryByRole('button', { name: /^Full Restore/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Instant Boot/i })).toBeNull();
    expect(screen.queryByTestId('vm-restore-engine-rebuild')).toBeNull();
    expect(screen.getByTestId('vm-restore-no-mode')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Start/i })).toBeNull();
    expect(screen.queryByTestId('maturity-badge-backup_vm_restore_new')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(restoreCalls()).toEqual([]);
  });

  it('both hidden, whole-machine snapshot: only the rebuild engine is offered, and it is the default', async () => {
    preview([]);
    mockWithSnapshots([wholeMachine, plainSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Linux Server Snapshot/i }));
    expect(pills()).toEqual(['1. Snapshot', '2. Mode', '3. VM Specs', '4. Review']);
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    expect(screen.getByTestId('vm-restore-engine-rebuild')).toBeTruthy();
    expect(screen.getByTestId('vm-restore-rebuild-host-picker')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Full Restore/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Instant Boot/i })).toBeNull();

    // A snapshot the rebuild engine cannot take never falls back to a hidden mode.
    fireEvent.click(screen.getByRole('button', { name: /1\. Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /Nightly Snapshot/i }));
    expect(pills()).toEqual(['1. Snapshot', '2. Mode']);
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    expect(screen.getByTestId('vm-restore-no-mode')).toBeTruthy();
    expect(restoreCalls()).toEqual([]);
  });

  it('only full restore previewed: Full Restore is offered and the default, Instant Boot is not', async () => {
    preview(['backup_vm_restore_new']);
    mockWithSnapshots([plainSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    expect(pills()).toEqual(['1. Snapshot', '2. Mode', '3. Target Host', '4. VM Specs', '5. VM Name', '6. Review']);
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    expect(screen.getByRole('button', { name: /^Full Restore/i }).className).toContain('border-primary');
    expect(screen.queryByRole('button', { name: /^Instant Boot/i })).toBeNull();
    expect(screen.queryByTestId('vm-restore-no-mode')).toBeNull();
    expect(screen.getByTestId('maturity-badge-backup_vm_restore_new')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    expect(screen.getByRole('button', { name: /Start Full Restore/i })).toBeTruthy();
  });

  it('keeps the mode in effect when the step leaves Mode, even if /config answers later', async () => {
    // /config still pending: only the rebuild engine is available, so it is the default.
    const realLoad = useFeaturesStore.getState().load;
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [], load: async () => {} });
    try {
      mockWithSnapshots([wholeMachine]);
      render(<VMRestoreWizard orgId="org-1" />);

      fireEvent.click(await screen.findByRole('button', { name: /Linux Server Snapshot/i }));
      fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
      expect(screen.getByTestId('vm-restore-engine-rebuild').className).toContain('border-primary');
      fireEvent.click(screen.getByRole('button', { name: /4\. Review/i }));
      expect(screen.getByRole('button', { name: /Start Rebuild/i })).toBeTruthy();

      // /config answers and previews Full Restore: the Review step must not switch engines.
      act(() => {
        useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_vm_restore_new'] as never });
      });
      expect(screen.getByRole('button', { name: /Start Rebuild/i })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Start Full Restore/i })).toBeNull();
    } finally {
      useFeaturesStore.setState({ load: realLoad });
    }
  });

  it('keeps the chosen engine for a reload on a later step, also when the features answer last', async () => {
    const realLoad = useFeaturesStore.getState().load;
    window.location.hash = '#hyperv&vmsnapshot=snapshot-linux&vmstep=review&vmmode=full';
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [], load: async () => {} });
    try {
      mockWithSnapshots([{ ...wholeMachine, layoutPlatform: 'windows' }]);
      render(<VMRestoreWizard orgId="org-1" />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByRole('button', { name: /Start Rebuild/i })).toBeNull();
      act(() => {
        useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_vm_restore_new'] as never });
      });
      expect(await screen.findByRole('button', { name: /Start Full Restore/i })).toBeTruthy();
    } finally {
      useFeaturesStore.setState({ load: realLoad });
    }
  });

  it('asks for the mode again when the one of the address can no longer be used', async () => {
    window.location.hash = '#hyperv&vmsnapshot=snapshot-linux&vmstep=review&vmmode=instant';
    preview(['backup_vm_restore_new']);
    mockWithSnapshots([{ ...wholeMachine, layoutPlatform: 'windows' }]);
    render(<VMRestoreWizard orgId="org-1" />);
    expect(await screen.findByTestId('vm-restore-engine-rebuild')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Start /i })).toBeNull();
  });

  it('subtitle does not mention instant boot while it is not previewed', async () => {
    preview(['backup_vm_restore_new']);
    mockWithSnapshots([plainSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);

    await screen.findByRole('button', { name: /Nightly Snapshot/i });
    expect(screen.getByText('Restore a backup as a Hyper-V virtual machine.')).toBeTruthy();
    expect(screen.queryByText('Restore a backup as a Hyper-V virtual machine or instant boot.')).toBeNull();
  });

  it('subtitle mentions instant boot while it is previewed', async () => {
    preview(['backup_vm_restore_new', 'backup_instant_boot']);
    mockWithSnapshots([plainSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);

    await screen.findByRole('button', { name: /Nightly Snapshot/i });
    expect(screen.getByText('Restore a backup as a Hyper-V virtual machine or instant boot.')).toBeTruthy();
  });

  it('only instant boot previewed: Instant Boot is offered and the default, Full Restore is not', async () => {
    preview(['backup_instant_boot']);
    mockWithSnapshots([plainSnapshot]);
    render(<VMRestoreWizard orgId="org-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Nightly Snapshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /2\. Mode/i }));
    expect(screen.getByRole('button', { name: /^Instant Boot/i }).className).toContain('border-primary');
    expect(screen.queryByRole('button', { name: /^Full Restore/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /6\. Review/i }));
    expect(screen.getByRole('button', { name: /Start Instant Boot/i })).toBeTruthy();
  });
});

describe('VMRestoreWizard: what is chosen is said, not only coloured (#14905)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnansweredActions();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [
          { id: 'a', label: 'Backup A' },
          { id: 'b', label: 'Backup B' },
          { id: 'c', label: 'Backup C', coverageKind: 'seed_checkpoint' },
        ] });
      }
      if (url.startsWith('/devices/options?')) {
        return makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
      }
      return makeJsonResponse({});
    });
  });
  const pressed = (group: HTMLElement) => within(group).getAllByRole('button')
    .filter((button) => button.getAttribute('aria-pressed') === 'true');

  it('says which step is open', async () => {
    const user = userEvent.setup();
    render(<VMRestoreWizard orgId="org-1" />);
    await screen.findByText('Select backup snapshot');
    const current = () => screen.getAllByRole('button').filter((button) => button.getAttribute('aria-current') === 'step');
    expect(current()).toEqual([screen.getByRole('button', { name: /^1\. / })]);
    await user.tab();
    await user.tab();
    const mode = screen.getByRole('button', { name: /^2\. / });
    expect(document.activeElement).toBe(mode);
    await user.keyboard('{Enter}');
    expect(current()).toEqual([mode]);
    expect(document.activeElement).toBe(mode);
  });

  it('says which backup is chosen, in a group with a name', async () => {
    const user = userEvent.setup();
    render(<VMRestoreWizard orgId="org-1" />);
    const group = await screen.findByRole('group', { name: 'Select backup snapshot' });
    const backup = (name: string) => within(group).getByRole('button', { name: new RegExp(name) });
    for (const button of within(group).getAllByRole('button')) expect(button).toHaveAttribute('aria-pressed', 'false');
    act(() => backup('Backup A').focus());
    await user.keyboard('{Enter}');
    expect(pressed(group)).toEqual([backup('Backup A')]);
    expect(document.activeElement).toBe(backup('Backup A'));
    await user.tab();
    await user.keyboard(' ');
    expect(pressed(group)).toEqual([backup('Backup B')]);
    expect(backup('Backup C')).toBeDisabled();
  });

  it('says which mode is chosen, also the one the page chose itself', async () => {
    const user = userEvent.setup();
    render(<VMRestoreWizard orgId="org-1" />);
    await user.click(await screen.findByRole('button', { name: /Backup A/ }));
    await user.click(screen.getByRole('button', { name: /^2\. / }));
    const group = screen.getByRole('group', { name: 'Restore mode' });
    const [full, instant] = within(group).getAllByRole('button');
    expect(pressed(group)).toEqual([full]);
    act(() => full!.focus());
    await user.tab();
    await user.keyboard('{Enter}');
    expect(pressed(group)).toEqual([instant]);
    expect(document.activeElement).toBe(instant);
  });
});
