import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MSSQL_BACKUP_CHAINS_ANSWER } from '@breeze/shared/testing/mssqlBackupChains';

import MssqlDashboard from './MssqlDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const session = vi.hoisted(() => ({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] as object[] | undefined } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(session),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const mockInstances = [
  {
    id: 'instance-1',
    deviceId: 'device-1',
    deviceName: 'Server 01',
    instanceName: 'MSSQLSERVER',
    version: '2022',
    edition: 'Standard',
    port: 1433,
    status: 'online',
    databases: [
      {
        name: 'AppDb',
        recoveryModel: 'full',
        sizeMb: 512,
        tdeEnabled: false,
      },
    ],
  },
];

describe('MssqlDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/mssql/instances') {
        return makeJsonResponse({ data: mockInstances });
      }
      if (url === '/backup/mssql/chains') {
        return makeJsonResponse({ data: [] });
      }
      if (url === '/backup/mssql/discovery-targets') {
        return makeJsonResponse({
          data: [{ id: 'device-1', displayName: 'Server 01', osType: 'windows', status: 'online', eligible: true }],
        });
      }
      return makeJsonResponse({});
    });
  });

  it('takes its search and the open instance from the address, and keeps them there (SF7)', async () => {
    window.location.hash = '#mssql&q=2022&instance=instance-1';
    render(<MssqlDashboard />);
    expect(await screen.findByText('AppDb')).toBeInTheDocument();
    const search = screen.getByLabelText('Search instances');
    expect(search).toHaveValue('2022');
    const toggle = screen.getByRole('button', { name: 'Show the databases of MSSQLSERVER' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.queryByText('AppDb')).toBeNull();
    fireEvent.change(search, { target: { value: 'nothing' } });
    expect(window.location.hash).toBe('#mssql&q=nothing');
    expect(screen.queryByText('MSSQLSERVER')).toBeNull();
  });

  it('renders loading state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));

    render(<MssqlDashboard />);

    expect(screen.getByText('Loading SQL Server instances...')).toBeTruthy();
  });

  it('renders empty state when no instances exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/mssql/instances' || url === '/backup/mssql/chains') {
        return makeJsonResponse({ data: [] });
      }
      if (url === '/backup/mssql/discovery-targets') {
        return makeJsonResponse({
          data: [{ id: 'device-1', displayName: 'Server 01', osType: 'windows', status: 'online', eligible: true }],
        });
      }
      return makeJsonResponse({});
    });

    render(<MssqlDashboard />);

    await screen.findByText('No SQL Server instances found');
    expect(screen.getByText(/Run discovery on Server 01 to detect SQL Server instances/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Run discovery/i })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  describe('discovery outcome (F8)', () => {
    const serve = (discoverPayload: unknown, instances: unknown[] = []) =>
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/mssql/discover/device-1') return makeJsonResponse(discoverPayload);
        if (url === '/backup/mssql/instances') return makeJsonResponse({ data: instances });
        if (url === '/backup/mssql/discovery-targets') {
          return makeJsonResponse({ data: [{ id: 'device-1', displayName: 'Server 01', eligible: true }] });
        }
        return makeJsonResponse({ data: [] });
      });

    it('says that the device did not answer in time', async () => {
      serve({});
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input).includes('/backup/mssql/discover/')
        ? makeJsonResponse({ error: 'timed out', code: 'command_timeout' }, false, 503)
        : served(input, init)));
      render(<MssqlDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: /Run discovery/i }));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The device did not answer in time. The list was not updated.' })));
      expect(screen.queryByTestId('mssql-discovery-result')).toBeNull();
    });

    it.each([
      [{ data: null, discovery: { outcome: 'unreadable' } }, 'could not read the result', 'error'],
      [{ data: [], discovery: { outcome: 'not_stored' } }, 'could not save the result', 'error'],
      [{ data: [], discovery: { outcome: 'stored', found: 0 } }, 'found no SQL Server instances', 'info'],
      // An API that does not send the outcome yet: raw text is no result.
      [{ data: 'raw text' }, 'could not read the result', 'error'],
    ])('says what happened in the empty state: %j', async (payload, text, tone) => {
      serve(payload);
      render(<MssqlDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: /Run discovery/i }));
      const notice = await screen.findByTestId('mssql-discovery-result');
      expect(notice).toHaveTextContent(text);
      expect(notice).toHaveAttribute('data-tone', tone);
      expect(screen.queryByText(/discovery completed/i)).toBeNull();
    });

    it('says how many instances were found', async () => {
      serve({ data: [{}], discovery: { outcome: 'stored', found: 1 } }, mockInstances);
      render(<MssqlDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Discover' }));
      const notice = await screen.findByTestId('mssql-discovery-result');
      expect(notice).toHaveTextContent('1 SQL Server instance found');
      expect(notice).toHaveAttribute('data-tone', 'success');
    });
  });

  it('explains when no protected SQL discovery targets exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/mssql/instances' || url === '/backup/mssql/chains') {
        return makeJsonResponse({ data: [] });
      }
      if (url === '/backup/mssql/discovery-targets') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({});
    });

    render(<MssqlDashboard />);

    await screen.findByText('No SQL discovery targets available');
    expect(screen.getByText(/Assign an SQL Server backup policy to a Windows device/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Run discovery/i })).toBeNull();
  });

  it('renders alpha banner', async () => {
    render(<MssqlDashboard />);

    await screen.findByText('SQL Server Backup');
    expect(screen.getByText(/SQL Server backup is in early access/i)).toBeTruthy();
    expect(screen.getByTestId('maturity-badge-backup_mssql').dataset.variant).toBe('banner');
  });

  it('sends the provider-backed MSSQL backup payload expected by the API', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/mssql/instances') {
        return makeJsonResponse({ data: mockInstances });
      }
      if (url === '/backup/mssql/chains') {
        return makeJsonResponse({ data: [] });
      }
      if (url === '/backup/mssql/discovery-targets') {
        return makeJsonResponse({
          data: [{ id: 'device-1', displayName: 'Server 01', osType: 'windows', status: 'online', eligible: true }],
        });
      }
      if (url === '/backup/mssql/backup' && method === 'POST') {
        return makeJsonResponse({ data: { backupJobId: 'job-1' } });
      }
      return makeJsonResponse({});
    });

    render(<MssqlDashboard />);

    await screen.findByText('MSSQLSERVER');
    fireEvent.click(screen.getByRole('button', { name: 'Show the databases of MSSQLSERVER' }));
    fireEvent.click(screen.getByRole('button', { name: /Backup Now/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/mssql/backup',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'device-1',
          instance: 'MSSQLSERVER',
          database: 'AppDb',
          backupType: 'full',
        }),
      })
    ));
    expect(await screen.findByText('Backup started for AppDb (MSSQLSERVER, Server 01).')).toBeTruthy();
  });

  describe('Discover in the header (F31)', () => {
    const targets = [
      { id: 'device-1', displayName: 'Server 01', eligible: true },
      { id: 'device-2', displayName: 'Server 02', eligible: true },
      { id: 'device-3', displayName: 'Server 03', eligible: false },
    ];
    let discover: () => Promise<Response>;
    let list: unknown[];
    const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
    beforeEach(() => {
      list = targets;
      discover = async () => makeJsonResponse({ data: [{}, {}], discovery: { outcome: 'stored', found: 2 } });
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/discover/')) return discover();
        if (url === '/backup/mssql/instances') return makeJsonResponse({ data: mockInstances });
        if (url === '/backup/mssql/discovery-targets') return makeJsonResponse({ data: list });
        return makeJsonResponse({ data: [] });
      });
    });
    const choose = async (id: string) => {
      const select = await screen.findByLabelText('Device to discover');
      fireEvent.change(select, { target: { value: id } });
    };
    const button = () => screen.getByRole('button', { name: 'Discover instances' });

    it('discovers a second device although an instance is known, once for two presses, in the organization of the page', async () => {
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      fireEvent.click(button());
      fireEvent.click(button());
      const notice = await screen.findByTestId('mssql-discovery-result');
      expect(notice).toHaveTextContent('Server 02');
      expect(notice).toHaveTextContent('2 SQL Server instances found');
      expect(calls('/discover/')).toHaveLength(1);
      const [url, init] = calls('/discover/')[0]!;
      expect(url).toBe('/backup/mssql/discover/device-2');
      expect(init).toMatchObject({ method: 'POST', orgIdOverride: 'org-1' });
      // The route waits longer for the device than a request normally may take.
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(calls('/mssql/instances')).toHaveLength(2);
      expect(calls('/mssql/instances').every(([, options]) => (options as { orgIdOverride?: string }).orgIdOverride === 'org-1')).toBe(true);
    });

    it('keeps the page while the instances are read again', async () => {
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      const search = screen.getByLabelText('Search instances');
      fetchMock.mockImplementation(() => new Promise(() => {}));
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(screen.getByLabelText('Search instances')).toBe(search);
      expect(screen.getByText('MSSQLSERVER')).toBeTruthy();
    });

    it('cannot be pressed for a device that is offline, and shows one device without a choice', async () => {
      const { unmount } = render(<MssqlDashboard orgId="org-1" />);
      await choose('device-3');
      expect(button()).toBeDisabled();
      unmount();
      list = targets.slice(1);
      render(<MssqlDashboard orgId="org-1" />);
      await screen.findByText('MSSQLSERVER');
      expect(screen.queryByLabelText('Device to discover')).toBeNull();
      expect(screen.getByText('Server 02')).toBeTruthy();
      expect(button()).toBeEnabled();
    });

    it('does not call a device that did not answer a success', async () => {
      discover = async () => makeJsonResponse({ error: 'timed out', code: 'command_timeout' }, false, 503);
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      fireEvent.click(button());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The device did not answer in time. The list was not updated.' })));
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      expect(screen.queryByTestId('mssql-discovery-result')).toBeNull();
    });

    it.each([
      ['a lost connection', async () => { throw new TypeError('Failed to fetch'); }],
      ['a gateway page', async () => makeJsonResponse(null, false, 502)],
    ])('says that the result is not known after %s, reads again and does not repeat', async (_name, answer) => {
      discover = answer as () => Promise<Response>;
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      fireEvent.click(button());
      const notice = await screen.findByTestId('mssql-discovery-result');
      expect(notice).toHaveTextContent('Server 02');
      expect(notice).toHaveTextContent('result is not known');
      expect(notice).toHaveAttribute('data-tone', 'warning');
      expect(calls('/mssql/instances')).toHaveLength(2);
      expect(calls('/discover/')).toHaveLength(1);
    });

    it('still says that the result is not known when the list could not be read again, without any instance', async () => {
      let broken = false;
      discover = async () => { broken = true; throw new TypeError('Failed to fetch'); };
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/backup/mssql/instances') return broken ? makeJsonResponse({ error: 'x' }, false, 500) : makeJsonResponse({ data: [] });
        return served(input, init);
      });
      render(<MssqlDashboard orgId="org-1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Run discovery/ }));
      const notice = await screen.findByTestId('mssql-discovery-result');
      expect(notice).toHaveTextContent('result is not known');
      expect(notice).toHaveTextContent('could not be read again');
      expect(notice).not.toHaveTextContent('was read again');
    });

    it('offers no other discovery while one runs', async () => {
      discover = () => new Promise(() => {});
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      fireEvent.click(button());
      expect(screen.getByRole('button', { name: 'Discover' })).toBeDisabled();
    });

    it('does not call a discovery failed when the API broke off', async () => {
      discover = async () => makeJsonResponse({ error: 'Internal Server Error' }, false, 500);
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      fireEvent.click(button());
      expect(await screen.findByTestId('mssql-discovery-result')).toBeInTheDocument();
      expect(showToast).not.toHaveBeenCalled();
    });

    it('shows the server\'s message when the discovery failed', async () => {
      discover = async () => makeJsonResponse({ error: 'The SQL Browser service is off', code: 'command_failed' }, false, 500);
      render(<MssqlDashboard orgId="org-1" />);
      await choose('device-2');
      fireEvent.click(button());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The SQL Browser service is off' })));
      expect(screen.queryByTestId('mssql-discovery-result')).toBeNull();
    });
  });

  describe('backup chains', () => {
    let chainsAnswer: () => Response;
    let instances: unknown[];
    const [broken, healthy] = MSSQL_BACKUP_CHAINS_ANSWER.data;
    beforeEach(() => {
      instances = mockInstances;
      chainsAnswer = () => makeJsonResponse(MSSQL_BACKUP_CHAINS_ANSWER);
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/mssql/instances') return makeJsonResponse({ data: instances });
        if (url === '/backup/mssql/chains') return chainsAnswer();
        return makeJsonResponse({ data: [] });
      });
    });
    const cards = () => screen.findAllByTestId('mssql-chain');

    it('draws the answer of the route, in its order', async () => {
      render(<MssqlDashboard orgId="org-1" />);
      const [first, second] = await cards();
      expect(first).toHaveTextContent('Orders');
      expect(first).toHaveTextContent('SQLEXPRESS');
      expect(within(first!).getByRole('link', { name: 'sql-02' })).toHaveAttribute('href', `/devices/${broken!.deviceId}`);
      expect(within(first!).getByText('Broken')).toHaveAttribute('data-code', 'broken');
      expect(within(first!).getByText('Broken')).toHaveClass('text-destructive-ink');
      expect(within(first!).getByText('Broken').className).not.toContain('success');
      expect(within(first!).getByText('Not active')).toBeTruthy();
      expect(within(first!).getByText(/^There is no full backup/)).toHaveAttribute('data-code', 'missing_full_backup');
      expect(within(first!).getByTestId('mssql-chain-last-full')).toHaveTextContent('No full backup is stored');
      expect(first).toHaveTextContent('No stored backups were found for this chain.');

      expect(second).toHaveTextContent('AppDb');
      expect(within(second!).getByRole('link', { name: 'Accounts server' })).toHaveAttribute('href', `/devices/${healthy!.deviceId}`);
      expect(within(second!).getByText('No break recorded')).toHaveAttribute('data-code', 'active');
      expect(within(second!).getByText('No break recorded').className).not.toContain('success');
      expect(screen.queryByText('Healthy')).toBeNull();
      expect(screen.getByTestId('mssql-chains-meaning')).toHaveTextContent('does not check that every backup');
      expect(within(second!).getByText('Active')).toBeTruthy();
      expect(within(second!).getByTestId('mssql-chain-last')).toHaveTextContent('Differential');
      expect(within(second!).getByTestId('mssql-chain-last-full')).not.toHaveTextContent(/Not known|No full backup/);
      expect(second).toHaveTextContent('Latest backups, at most 10');
      const items = within(second!).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      expect(items[0]).toHaveTextContent(/Differential.*1.00 KB/);
      expect(items[1]).toHaveTextContent(/Full.*5.00 MB/);
      expect(within(items[1]!).getByText('Full')).toHaveAttribute('data-code', 'full');
      expect(second).not.toHaveTextContent('No stored backups');
    });

    it('explains "No break recorded" only where a chain says it', async () => {
      chainsAnswer = () => makeJsonResponse({ ...MSSQL_BACKUP_CHAINS_ANSWER, data: [broken] });
      render(<MssqlDashboard orgId="org-1" />);
      await cards();
      expect(screen.queryByTestId('mssql-chains-meaning')).toBeNull();
    });

    it('says of a full backup that does not match only that, and no cause', async () => {
      chainsAnswer = () => makeJsonResponse({
        ...MSSQL_BACKUP_CHAINS_ANSWER, data: [{ ...healthy, health: 'broken', continuity: 'database_backup_lsn_mismatch' }],
      });
      render(<MssqlDashboard orgId="org-1" />);
      const [card] = await cards();
      expect(within(card!).getByText(/does not match the chain/)).toHaveAttribute('data-code', 'database_backup_lsn_mismatch');
      expect(card).toHaveTextContent('Log backups are not affected.');
      expect(card).not.toHaveTextContent(/outside|elsewhere/i);
    });

    it('does not call a broken chain active, and says how long its full backup is kept', async () => {
      chainsAnswer = () => makeJsonResponse({
        ...MSSQL_BACKUP_CHAINS_ANSWER,
        data: [{ ...healthy, health: 'broken', continuity: 'database_backup_lsn_mismatch' }, broken, healthy],
      });
      render(<MssqlDashboard orgId="org-1" />);
      const [mismatch, missing, whole] = await cards();
      expect(within(mismatch!).queryByText('Active')).toBeNull();
      expect(within(mismatch!).queryByText('Not active')).toBeNull();
      expect(mismatch).toHaveTextContent('Its full backup is kept until the next full backup.');
      // Nothing to keep, and nothing to explain.
      expect(missing).not.toHaveTextContent('is kept until');
      expect(whole).not.toHaveTextContent('is kept until');
    });

    it('promises to keep a full backup only when there is one', async () => {
      // The answer of a chain that is still active and whose full backup was deleted.
      chainsAnswer = () => makeJsonResponse({
        ...MSSQL_BACKUP_CHAINS_ANSWER,
        data: [{ ...healthy, health: 'broken', continuity: 'missing_full_backup', isActive: true, fullSnapshotId: null, lastFullBackupAt: null }],
      });
      render(<MssqlDashboard orgId="org-1" />);
      const [card] = await cards();
      expect(within(card!).getByText('Broken')).toBeInTheDocument();
      expect(card).not.toHaveTextContent('is kept until');
      expect(within(card!).queryByText('Active')).toBeNull();
    });

    it('does not know the time of a full backup that is stored without one', async () => {
      chainsAnswer = () => makeJsonResponse({ ...MSSQL_BACKUP_CHAINS_ANSWER, data: [{ ...healthy, lastFullBackupAt: null }] });
      render(<MssqlDashboard orgId="org-1" />);
      expect(within((await cards())[0]!).getByTestId('mssql-chain-last-full')).toHaveTextContent('Not known');
    });

    it('shows a code that it does not know as it is', async () => {
      chainsAnswer = () => makeJsonResponse({
        ...MSSQL_BACKUP_CHAINS_ANSWER,
        data: [{ ...healthy, health: 'constructor', continuity: 'log_gap', lastBackupType: 'copy_only', snapshots: [{ ...healthy!.snapshots![0], type: 'file_group' }] }],
      });
      render(<MssqlDashboard orgId="org-1" />);
      const [card] = await cards();
      for (const code of ['constructor', 'log_gap', 'copy_only', 'file_group']) {
        expect(card).toHaveTextContent(code);
      }
    });

    it('says nothing of the backups when the server does not know them', async () => {
      chainsAnswer = () => makeJsonResponse({ ...MSSQL_BACKUP_CHAINS_ANSWER, data: [{ ...healthy, snapshots: null }] });
      render(<MssqlDashboard orgId="org-1" />);
      const [card] = await cards();
      expect(within(card!).queryAllByRole('listitem')).toHaveLength(0);
      expect(card).not.toHaveTextContent('No stored backups');
      expect(card).not.toHaveTextContent('Latest backups');
    });

    it.each(Object.keys(healthy!).flatMap((field) => [
      [field, 'missing', undefined], [field, 'null', null], [field, 'damaged', { odd: [1] }], [field, 'a number', 7],
    ] as const))('draws a chain whose %s is %s', async (field, _name, value) => {
      chainsAnswer = () => makeJsonResponse({ ...MSSQL_BACKUP_CHAINS_ANSWER, data: [{ ...healthy, [field]: value }, broken] });
      render(<MssqlDashboard orgId="org-1" />);
      expect(await cards()).toHaveLength(2);
      expect(screen.getByText('MSSQLSERVER', { selector: 'td *' })).toBeTruthy();
    });

    it('draws chains and backups that are not even objects', async () => {
      chainsAnswer = () => makeJsonResponse({ data: [null, 'x', { ...healthy, snapshots: [null, 'x', {}, { id: 'a', timestamp: 'never', sizeBytes: 'big' }] }] });
      render(<MssqlDashboard orgId="org-1" />);
      const all = await cards();
      expect(all).toHaveLength(3);
      expect(all[0]).toHaveTextContent('Database not known');
      expect(within(all[2]!).getAllByRole('listitem')).toHaveLength(4);
    });

    it('says that there is no chain yet only when the server answered with none', async () => {
      chainsAnswer = () => makeJsonResponse({ data: [], snapshotsPerChain: 10 });
      const { unmount } = render(<MssqlDashboard orgId="org-1" />);
      expect(await screen.findByText(/No backup chain yet/)).toBeTruthy();
      unmount();

      for (const answer of [makeJsonResponse({ error: 'x' }, false, 500), makeJsonResponse({ data: 'x' }), makeJsonResponse(null)]) {
        chainsAnswer = () => answer;
        const view = render(<MssqlDashboard orgId="org-1" />);
        await screen.findByText(/backup chains/, { selector: '.text-destructive-ink' });
        expect(screen.queryByText(/No backup chain yet/)).toBeNull();
        view.unmount();
      }
    });

    it('keeps the chains it has when a later read fails', async () => {
      render(<MssqlDashboard orgId="org-1" />);
      await cards();
      chainsAnswer = () => makeJsonResponse({ error: 'x' }, false, 500);
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await screen.findByText(/backup chains \(500\)/);
      expect(await cards()).toHaveLength(2);
    });

    it.each([
      ['fails', () => makeJsonResponse({ error: 'x' }, false, 500)],
      ['gets no answer', () => { throw new TypeError('Failed to fetch'); }],
    ])('no longer says that there is no chain when a later read %s', async (_name, answer) => {
      chainsAnswer = () => makeJsonResponse({ data: [], snapshotsPerChain: 10 });
      render(<MssqlDashboard orgId="org-1" />);
      await screen.findByText(/No backup chain yet/);
      chainsAnswer = answer;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(screen.queryByText(/No backup chain yet/)).toBeNull());
      expect(await screen.findByText(/Could not load/)).toBeTruthy();
    });

    it('shows the chains also when no instance is known', async () => {
      instances = [];
      render(<MssqlDashboard orgId="org-1" />);
      expect(await cards()).toHaveLength(2);
    });
  });

  it.each([['without a port', { port: null }], ['with port 0', { port: 0 }], ['from before the port was read', { port: undefined }]])(
    'does not name a port for an instance %s', async (_name, port) => {
      fetchMock.mockImplementation(async (input) => makeJsonResponse({
        data: String(input) === '/backup/mssql/instances' ? [{ ...mockInstances[0], ...port }] : [],
      }));
      render(<MssqlDashboard orgId="org-1" />);
      const row = (await screen.findByText('MSSQLSERVER')).closest('tr')!;
      expect(row).not.toHaveTextContent('1433');
      expect(row.children[4]).toHaveTextContent(/^(Not known|Unknown)$/);
    });

  describe('Backup Now and the devices of the rows', () => {
    const two = [
      { ...mockInstances[0]!, deviceName: 'Server 01' },
      { ...mockInstances[0]!, id: 'instance-2', deviceId: 'device-2', deviceName: 'srv02' },
      // No policy names this device any more, so it is no discovery target.
      { ...mockInstances[0]!, id: 'instance-3', deviceId: 'device-3-long-id', deviceName: 'srv03' },
      { ...mockInstances[0]!, id: 'instance-4', deviceId: 'device-4-long-id', deviceName: null },
    ];
    let backup: () => Promise<Response>;
    let discover: () => Promise<Response>;
    let instances: () => Promise<Response>;
    const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
    beforeEach(() => {
      backup = async () => makeJsonResponse({ data: { backupJobId: 'job-1', status: 'running' } }, true, 202);
      discover = async () => makeJsonResponse({ data: [{}], discovery: { outcome: 'stored', found: 1 } });
      instances = async () => makeJsonResponse({ data: two });
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/mssql/backup') return backup();
        if (url.includes('/discover/')) return discover();
        if (url === '/backup/mssql/instances') return instances();
        if (url === '/backup/mssql/discovery-targets') {
          return makeJsonResponse({ data: [{ id: 'device-1', displayName: 'Server 01', eligible: true }, { id: 'device-2', hostname: 'srv02', eligible: true }] });
        }
        return makeJsonResponse({ data: [] });
      });
    });
    const press = async (row = 0) => {
      await screen.findAllByText('MSSQLSERVER');
      fireEvent.click(screen.getAllByRole('button', { name: /^Show the databases of/ })[row]!);
      const button = screen.getByRole('button', { name: /Backup Now/ });
      fireEvent.click(button);
      fireEvent.click(button);
    };

    it('names the device in every row, also one that is no longer a discovery target', async () => {
      render(<MssqlDashboard orgId="org-1" />);
      await screen.findAllByText('MSSQLSERVER');
      const links = screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]);
      expect(links).toEqual([
        ['Server 01', '/devices/device-1'],
        ['srv02', '/devices/device-2'],
        ['srv03', '/devices/device-3-long-id'],
        ['Device device-4', '/devices/device-4-long-id'],
      ]);
    });

    it('sends one request for two presses, to the device of the row, in the organization of the page', async () => {
      render(<MssqlDashboard orgId="org-1" />);
      await press(1);
      expect(await screen.findByTestId('mssql-backup-result')).toHaveTextContent('Backup started for AppDb (MSSQLSERVER, srv02).');
      expect(calls('/mssql/backup')).toHaveLength(1);
      const [, init] = calls('/mssql/backup')[0]!;
      expect(init).toMatchObject({ method: 'POST', orgIdOverride: 'org-1' });
      expect(JSON.parse(String(init!.body))).toMatchObject({ deviceId: 'device-2' });
    });

    it('shows the text of a SQL error as the device sent it', async () => {
      const error = 'Msg 3201, Level 16, State 1: Cannot open backup device. Operating system error 5 (Access is denied.).';
      backup = async () => makeJsonResponse({ error, code: 'command_failed' }, false, 500);
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      const said = await screen.findByTestId('mssql-backup-result');
      expect(said).toHaveTextContent(`AppDb (MSSQLSERVER, Server 01): ${error}`);
      expect(said).toHaveAttribute('data-tone', 'error');
    });

    it('keeps a refusal readable when a discovery that was running ends', async () => {
      let end!: (r: Response) => void;
      discover = () => new Promise((resolve) => { end = resolve; });
      backup = async () => makeJsonResponse({ error: 'The backup helper must be updated' }, false, 409);
      render(<MssqlDashboard orgId="org-1" />);
      await screen.findAllByText('MSSQLSERVER');
      fireEvent.click(screen.getByRole('button', { name: 'Discover instances' }));
      await press();
      const said = await screen.findByTestId('mssql-backup-result');
      expect(said).toHaveTextContent('AppDb (MSSQLSERVER, Server 01): The backup helper must be updated');
      expect(said).toHaveAttribute('data-tone', 'error');
      await act(async () => end(makeJsonResponse({ data: [{}], discovery: { outcome: 'stored', found: 1 } })));
      await screen.findByTestId('mssql-discovery-result');
      expect(screen.getByTestId('mssql-backup-result')).toHaveTextContent('The backup helper must be updated');
    });

    it.each([
      ['a lost connection', async () => { throw new TypeError('Failed to fetch'); }],
      ['a 504', async () => makeJsonResponse(null, false, 504)],
    ])('says that the result is not known after %s, reads the list again and does not repeat', async (_name, answer) => {
      backup = answer as () => Promise<Response>;
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      const said = await screen.findByTestId('mssql-backup-result');
      expect(said).toHaveTextContent('is not known');
      expect(said).toHaveTextContent('was read again');
      expect(said).not.toHaveTextContent(/failed/i);
      expect(said).toHaveAttribute('data-tone', 'warning');
      expect(calls('/mssql/instances')).toHaveLength(2);
      expect(calls('/mssql/backup')).toHaveLength(1);
    });

    it('says that it is not known whether the backup runs when the device did not answer, with a way to the jobs', async () => {
      backup = async () => makeJsonResponse(
        { error: 'The device did not answer in time', code: 'command_timeout', backupJobId: 'job-1' }, false, 503,
      );
      const seeJobs = vi.fn();
      render(<MssqlDashboard orgId="org-1" onSeeJobs={seeJobs} />);
      await press();
      const said = await screen.findByTestId('mssql-backup-result');
      expect(said).toHaveAttribute('data-tone', 'warning');
      expect(said).toHaveTextContent('whether the backup started is not known');
      expect(said).toHaveTextContent('job-1');
      expect(said).not.toHaveTextContent(/failed|backup started for/i);
      expect(showToast).not.toHaveBeenCalled();
      const link = within(said).getByRole('link', { name: 'View backup jobs' });
      expect(link).toHaveAttribute('href', '#overview&job=job-1');
      window.location.hash = 'mssql';
      // A new browser tab opens the jobs; this page stays as it is.
      fireEvent.click(link, { ctrlKey: true });
      expect(seeJobs).not.toHaveBeenCalled();
      fireEvent.click(link);
      expect(seeJobs).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toBe('#overview&job=job-1');
    });

    it('links to the jobs without naming one when the answer names none', async () => {
      backup = async () => { throw new TypeError('Failed to fetch'); };
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      const said = await screen.findByTestId('mssql-backup-result');
      expect(within(said).getByRole('link', { name: 'View backup jobs' })).toHaveAttribute('href', '#overview');
      expect(said).not.toHaveTextContent(/backup job is/);
    });

    it('says that a backup that was never sent did not run', async () => {
      backup = async () => makeJsonResponse(
        { error: 'The server text', code: 'command_not_sent', backupJobId: 'job-1' }, false, 503,
      );
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      const said = await screen.findByTestId('mssql-backup-result');
      expect(said).toHaveAttribute('data-tone', 'error');
      expect(said).toHaveTextContent('AppDb (MSSQLSERVER, Server 01): The backup was never sent to the device, so it did not run.');
    });

    it('links to the jobs only when the outcome is not known', async () => {
      backup = async () => makeJsonResponse({ error: 'The backup helper must be updated' }, false, 409);
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      expect(within(await screen.findByTestId('mssql-backup-result')).queryByRole('link')).toBeNull();
    });

    it.each([
      ['is empty', false],
      ['is empty and the rest failed', true],
    ])('still shows it when the list read again %s', async (_name, chainsFail) => {
      const served = fetchMock.getMockImplementation()!;
      let gone = false;
      backup = async () => { gone = true; throw new TypeError('Failed to fetch'); };
      instances = async () => makeJsonResponse({ data: gone ? [] : two });
      fetchMock.mockImplementation(async (input, init) => (gone && chainsFail && String(input) === '/backup/mssql/chains'
        ? makeJsonResponse({ error: 'x' }, false, 500)
        : served(input, init)));
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      expect(await screen.findByTestId('mssql-backup-result')).toHaveTextContent('is not known');
      expect(screen.queryByText('MSSQLSERVER')).toBeNull();
    });

    it('does not say that the list was read again when a newer read took over and failed', async () => {
      const waits: ((r: Response) => void)[] = [];
      backup = async () => {
        instances = () => new Promise((resolve) => { waits.push(resolve); });
        throw new TypeError('Failed to fetch');
      };
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      await waitFor(() => expect(waits).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await act(async () => waits[0]!(makeJsonResponse({ data: two })));
      expect(screen.queryByTestId('mssql-backup-result')).toBeNull();
      await act(async () => waits[1]!(makeJsonResponse({ error: 'x' }, false, 500)));
      expect(screen.getByTestId('mssql-backup-result')).toHaveTextContent('could not be read again');
    });

    it('says so when the list could not be read again', async () => {
      backup = async () => { instances = async () => makeJsonResponse({ error: 'x' }, false, 500); throw new TypeError('Failed to fetch'); };
      render(<MssqlDashboard orgId="org-1" />);
      await press();
      expect(await screen.findByTestId('mssql-backup-result')).toHaveTextContent('could not be read again');
    });

    it('never lets an older answer of the list replace a newer one', async () => {
      const waits: ((r: Response) => void)[] = [];
      render(<MssqlDashboard orgId="org-1" />);
      await screen.findAllByText('MSSQLSERVER');
      instances = () => new Promise((resolve) => { waits.push(resolve); });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await act(async () => waits[1]!(makeJsonResponse({ data: [{ ...two[0], instanceName: 'NEWER' }] })));
      await act(async () => waits[0]!(makeJsonResponse({ data: [{ ...two[0], instanceName: 'OLDER' }] })));
      expect(screen.getByText('NEWER')).toBeTruthy();
      expect(screen.queryByText('OLDER')).toBeNull();
    });

    it.each([
      ['instances', '/backup/mssql/instances', (name: string) => [{ ...two[0], instanceName: name }]],
      ['chains', '/backup/mssql/chains', (name: string) => [{ ...MSSQL_BACKUP_CHAINS_ANSWER.data[1], database: name }]],
      ['devices', '/backup/mssql/discovery-targets', (name: string) => ['a', 'b'].map((id) => ({ id, displayName: `${name} ${id}`, eligible: true }))],
    ] as const)('never lets an older answer replace newer %s when its body comes late', async (_name, slow, list) => {
      const served = fetchMock.getMockImplementation()!;
      render(<MssqlDashboard orgId="org-1" />);
      await screen.findAllByText('MSSQLSERVER');
      let endOlder!: (body: unknown) => void;
      let reads = 0;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) !== slow) return served(input, init);
        reads += 1;
        if (reads > 1) return makeJsonResponse({ data: list('NEWER') });
        // The head is here before the newer read begins; the body is not.
        return { ok: true, status: 200, json: () => new Promise((resolve) => { endOlder = resolve; }) } as unknown as Response;
      });
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(endOlder).toBeTypeOf('function'));
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect((await screen.findAllByText(/NEWER/)).length).toBeGreaterThan(0);
      await act(async () => endOlder({ data: list('OLDER') }));
      expect(screen.queryAllByText(/OLDER/)).toHaveLength(0);
      expect(screen.getAllByText(/NEWER/).length).toBeGreaterThan(0);
    });
  });

  describe('an instance named by the address that is not there', () => {
    const notice = () => screen.queryByTestId('mssql-linked-instance-not-found');
    it.each([['the list has others', mockInstances], ['the list is empty', []]])('is said, and leaves the address, when %s', async (_name, instances) => {
      window.location.hash = '#mssql&q=2022&instance=gone';
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (input === '/backup/mssql/instances' ? makeJsonResponse({ data: instances }) : served(input, init)));
      render(<MssqlDashboard />);
      expect(await screen.findByTestId('mssql-linked-instance-not-found')).toHaveTextContent('The SQL Server instance of this link was not found');
      expect(window.location.hash).toBe('#mssql&q=2022');
      fireEvent.click(within(notice()!).getByRole('button', { name: 'Close' }));
      expect(notice()).toBeNull();
    });

    it('is not said while the list is read, or when it could not be read', async () => {
      window.location.hash = '#mssql&instance=gone';
      let answer!: (response: Response) => void;
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (input === '/backup/mssql/instances'
        ? new Promise<Response>((resolve) => { answer = resolve; }) : served(input, init)));
      render(<MssqlDashboard />);
      await waitFor(() => expect(answer).toBeTypeOf('function'));
      expect(notice()).toBeNull();
      answer(makeJsonResponse({}, false, 500));
      await screen.findByRole('button', { name: 'Try again' });
      expect(notice()).toBeNull();
      expect(window.location.hash).toBe('#mssql&instance=gone');
    });

    it('is not said of one that only the search leaves out', async () => {
      window.location.hash = '#mssql&q=nothing&instance=instance-1';
      render(<MssqlDashboard />);
      await screen.findByText(/No instances match/i);
      expect(notice()).toBeNull();
      expect(window.location.hash).toBe('#mssql&q=nothing&instance=instance-1');
    });
  });

  it.each([
    ['may only read', [{ resource: 'organizations', action: 'read' }]],
    ['is not known yet', undefined],
  ])('shows the instances without discovery and backup when the role %s', async (_name, permissions) => {
    session.user.permissions = permissions;
    window.location.hash = '#mssql&instance=instance-1';
    try {
      const { unmount } = render(<MssqlDashboard />);
      expect(await screen.findByText('AppDb')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Backup Now|Discover/i })).toBeNull();
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
      unmount();
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (input === '/backup/mssql/instances' ? makeJsonResponse({ data: [] }) : served(input, init)));
      render(<MssqlDashboard />);
      await screen.findByText('No SQL Server instances found');
      expect(screen.queryByRole('button', { name: /discovery/i })).toBeNull();
      expect(screen.queryByText(/Run discovery/i)).toBeNull();
    } finally {
      session.user.permissions = [{ resource: '*', action: '*' }];
    }
  });
});
