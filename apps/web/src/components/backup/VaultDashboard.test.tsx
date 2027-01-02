import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import VaultDashboard from './VaultDashboard';
import { fetchWithAuth, useAuthStore, type Permission } from '../../stores/auth';
import { i18n, loadLocale } from '../../lib/i18n';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

/** The list as a table; the phone's cards say the same once more. */
const table = async () => within(await screen.findByRole('table'));
/** Everything but Sync stands in the menu of the row. */
const inMenu = async (vaultId: string, action: string) => {
  fireEvent.click((await table()).getByTestId(`vaults-menu-${vaultId}`));
  return screen.findByTestId(`vaults-action-${action}-${vaultId}`);
};

const signIn = (...permissions: Permission[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'a@example.com', name: 'A', permissions } as never });

describe('VaultDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#vault';
    signIn({ resource: '*', action: '*' });
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [] }));
  });

  it('renders loading state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));

    render(<VaultDashboard />);

    expect(screen.getByText('Loading vaults...')).toBeTruthy();
  });

  it('renders empty state when no vaults exist', async () => {
    render(<VaultDashboard />);

    await screen.findByText('No vaults configured');
    expect(screen.getByText(/Add a local vault to enable on-site backup storage/i)).toBeTruthy();
  });

  it('renders alpha banner', async () => {
    render(<VaultDashboard />);

    await screen.findByText('Local Vaults');
    expect(screen.getByText(/Local vault \(local disk\/USB\) caching is in early access/i)).toBeTruthy();
    expect(screen.queryByText(/SMB/)).toBeNull();
    expect(screen.getByTestId('maturity-badge-backup_local_vault').dataset.variant).toBe('banner');
  });

  it('renders last sync error details for failed vaults', async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          {
            id: 'vault-1',
            deviceId: 'device-1',
            vaultPath: '/vault/path',
            vaultType: 'local',
            isActive: true,
            lastSyncStatus: 'failed',
            lastSyncAt: '2026-03-31T10:00:00.000Z',
            syncSizeBytes: 1024,
            lastSyncError: 'Vault sync failed: share unavailable',
          },
        ],
      })
    );

    render(<VaultDashboard />);

    const list = await table();
    expect(list.getByText(/Vault sync failed: share unavailable/i)).toBeTruthy();
    expect(list.getByText('Failed')).toBeTruthy();
  });

  describe('#8385', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      id: 'vault-1',
      deviceId: 'abcdef12-0000-0000-0000-000000000000',
      deviceName: 'ACME-FILESRV',
      vaultPath: '/vault/path',
      vaultType: 'local',
      isActive: true,
      lastSyncStatus: 'completed',
      ...over,
    });
    const setup = (rows: unknown[], mutationResponse: Response = makeJsonResponse({ deviceConfig: { status: 'queued' } })) => {
      fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
        if (init?.method && init.method !== 'GET') return mutationResponse;
        return makeJsonResponse({ data: rows });
      });
    };
    const mutation = () =>
      fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method) as [string, RequestInit];

    it('renders the device name supplied by the API', async () => {
      setup([row()]);
      render(<VaultDashboard />);
      expect((await table()).getByText('ACME-FILESRV')).toBeTruthy();
      expect(screen.queryByText('abcdef12')).toBeNull();
    });

    it('does not claim 0 snapshots or 0 B: the API sends no snapshot count, and an unsynced size is unknown (F9)', async () => {
      setup([row({ lastSyncStatus: null, syncSizeBytes: null })]);
      render(<VaultDashboard />);
      const list = await table();
      expect(list.queryByRole('columnheader', { name: 'Snapshots' })).toBeNull();
      expect(screen.queryByText('0 B')).toBeNull();
      expect(list.getByTestId('vault-size')).toHaveTextContent('Not reported');
      expect(screen.getByTestId('vault-total-size')).toHaveTextContent('Not reported');
    });

    it('deactivate PATCHes isActive:false (not active)', async () => {
      setup([row()]);
      render(<VaultDashboard />);
      fireEvent.click(await inMenu('vault-1', 'deactivate'));
      fireEvent.click(await screen.findByTestId('vault-deactivate-confirm'));
      await waitFor(() => expect(mutation()).toBeTruthy());
      const [url, init] = mutation();
      expect(url).toBe('/backup/vault/vault-1');
      expect(init.method).toBe('PATCH');
      const body = JSON.parse(init.body as string);
      expect(body).toEqual({ isActive: false });
      expect(body).not.toHaveProperty('active');
    });

    it('asks before it deactivates, says what stays, and reports the result (F10)', async () => {
      setup([row()]);
      render(<VaultDashboard />);
      fireEvent.click(await inMenu('vault-1', 'deactivate'));
      expect(mutation()).toBeUndefined();
      const dialog = await screen.findByTestId('vault-deactivate-dialog');
      expect(dialog).toHaveTextContent('Copies that are already there are not deleted');
      expect(dialog).toHaveTextContent('You can activate the vault again');
      expect(dialog).toHaveTextContent('If the device has another active vault, it copies to that one instead');
      fireEvent.click(await screen.findByTestId('vault-deactivate-confirm'));
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('when it receives the change') })));
    });

    it('activates an inactive vault again (F10)', async () => {
      setup([row({ isActive: false })]);
      render(<VaultDashboard />);
      fireEvent.click(await inMenu('vault-1', 'activate'));
      await waitFor(() => expect(mutation()).toBeTruthy());
      expect(JSON.parse(mutation()[1].body as string)).toEqual({ isActive: true });
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Vault activated') })));
    });

    it('shows an Inactive badge instead of sync status, says why Sync does nothing and offers no Deactivate', async () => {
      setup([row({ isActive: false })]);
      render(<VaultDashboard />);
      const list = await table();
      expect(list.getByText('Inactive')).toBeTruthy();
      expect(list.queryByText('Completed')).toBeNull();
      const sync = list.getByRole('button', { name: 'Sync: ACME-FILESRV' });
      expect(sync).toHaveAttribute('aria-disabled', 'true');
      expect(sync).toHaveAttribute('title', 'The vault is inactive. Activate it first.');
      fireEvent.click(sync);
      await act(async () => {});
      expect(mutation()).toBeUndefined();
      expect(await inMenu('vault-1', 'activate')).toBeTruthy();
      expect(screen.queryByTestId('vaults-action-deactivate-vault-1')).toBeNull();
    });

    it('warns when deactivation could not be pushed to the device', async () => {
      setup([row()], makeJsonResponse({ deviceConfig: { status: 'failed', error: 'device offline' } }));
      render(<VaultDashboard />);
      fireEvent.click(await inMenu('vault-1', 'deactivate'));
      fireEvent.click(await screen.findByTestId('vault-deactivate-confirm'));
      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'warning', message: expect.stringContaining('device offline') }),
        ),
      );
    });

    it('toasts a failed sync via runAction (e.g. no snapshot yet)', async () => {
      const msg = 'No backup snapshot to sync yet: run a file backup on this device first';
      setup([row()], makeJsonResponse({ error: msg }, false, 400));
      render(<VaultDashboard />);
      fireEvent.click((await table()).getByRole('button', { name: /^Sync/ }));
      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: msg })),
      );
    });
  });
});

describe('VaultDashboard and what happens meanwhile', () => {
  const rows = [
    { id: 'v1', deviceId: 'd1', deviceName: 'FILES-01', vaultPath: 'D:', vaultType: 'local', isActive: true, lastSyncStatus: 'completed' },
    { id: 'v2', deviceId: 'd2', deviceName: 'FILES-02', vaultPath: 'E:', vaultType: 'usb', isActive: false },
  ];
  let list: () => Response;
  let end: (response: Response) => void;
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#vault';
    signIn({ resource: '*', action: '*' });
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false });
    list = () => makeJsonResponse({ data: rows });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') return new Promise<Response>((resolve) => { end = resolve; });
      return String(url).includes('/devices/options')
        ? makeJsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } })
        : list();
    });
  });
  afterEach(() => useOrgStore.setState({ currentOrgId: null }));

  const actions: [string, () => Promise<void>][] = [
    ['a sync', async () => { fireEvent.click((await table()).getByRole('button', { name: 'Sync: FILES-01' })); }],
    ['an activation', async () => { fireEvent.click(await inMenu('v2', 'activate')); }],
    ['a deactivation', async () => {
      fireEvent.click(await inMenu('v1', 'deactivate'));
      fireEvent.click(await screen.findByTestId('vault-deactivate-confirm'));
    }],
    ['a saved form', async () => {
      fireEvent.click(await inMenu('v1', 'edit'));
      fireEvent.click(await screen.findByRole('button', { name: 'Update Vault' }));
    }],
  ];
  const answers: [string, () => Response][] = [
    ['success', () => makeJsonResponse({ id: 'v1', deviceConfig: { status: 'queued' } })],
    ['warning', () => makeJsonResponse({ id: 'v1', deviceConfig: { status: 'failed', error: 'offline' } })],
    ['refusal', () => makeJsonResponse({ error: 'No' }, false, 400)],
  ];
  it.each(actions.flatMap(([action, start]) => answers.map(([kind, answer]) => ({ action, start, kind, answer }))))(
    'says the $kind of $action while the organization stays, and nothing of it over another one',
    async ({ start, answer }) => {
      const { unmount } = render(<VaultDashboard />);
      await start();
      await waitFor(() => expect(end).toBeTypeOf('function'));
      await act(async () => end(answer()));
      expect(showToastMock).toHaveBeenCalledTimes(1);
      unmount();
      showToastMock.mockClear();
      render(<VaultDashboard />);
      end = undefined as never;
      await start();
      await waitFor(() => expect(end).toBeTypeOf('function'));
      act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
      await act(async () => end(answer()));
      expect(showToastMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['could not be read', () => makeJsonResponse({}, false, 500)],
    ['is refused', () => makeJsonResponse({}, false, 403)],
  ])('keeps the form and its text when the list that is read again %s', async (_name, again) => {
    list = () => makeJsonResponse({ data: rows });
    render(<VaultDashboard />);
    fireEvent.click(await inMenu('v1', 'edit'));
    fireEvent.change(await screen.findByLabelText('Vault Path'), { target: { value: 'F:\\typed' } });
    list = again;
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(end).toBeTypeOf('function'));
    await act(async () => end(makeJsonResponse(null)));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('is not known');
    await waitFor(() => expect(screen.getAllByTestId(/vaults-load-error|vault-access-denied/).length).toBeGreaterThan(0));
    expect(screen.getByLabelText('Vault Path')).toHaveValue('F:\\typed');
  });
});

describe('VaultDashboard device cell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#vault';
  });

  const serve = (over: Record<string, unknown>) =>
    fetchMock.mockResolvedValue(
      makeJsonResponse({ data: [{ id: 'vault-1', vaultPath: '/vault/path', vaultType: 'local', isActive: true, ...over }] }),
    );

  it.each([
    ['Lab Device', 'Lab Device'],
    [null, 'abcdef12'],
  ])('links the vault device to the device record (name %s)', async (deviceName, text) => {
    serve({ deviceId: 'abcdef1234567890', deviceName });
    render(<VaultDashboard />);
    expect((await table()).getByRole('link', { name: text })).toHaveAttribute('href', '/devices/abcdef1234567890');
  });

  it('shows the hostname under the device name (#14760)', async () => {
    serve({ deviceId: 'device-1', deviceName: 'Lab Device', deviceHostname: 'lab-01' });
    render(<VaultDashboard />);
    expect((await table()).getByText('lab-01')).toHaveAttribute('title', 'lab-01');
  });

  it('shows the name as plain text when the vault has no device id', async () => {
    serve({ deviceName: 'Lab Device' });
    render(<VaultDashboard />);
    expect((await table()).getByText('Lab Device')).toBeTruthy();
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });

  describe('offers only what the person may do', () => {
    const list = () => fetchMock.mockResolvedValue(makeJsonResponse({ data: [
      { id: 'v1', deviceId: 'd1', deviceName: 'FILES-01', vaultPath: 'D:', vaultType: 'local', isActive: true, lastSyncStatus: 'failed' },
      { id: 'v2', deviceId: 'd2', deviceName: 'FILES-02', vaultPath: 'E:', vaultType: 'usb', isActive: false },
    ] }));
    /** What the first and the second vault offer, in the row and in its menu. */
    const offered = async (vaultId: string) => {
      const list = await table();
      const inline = list.queryAllByTestId(new RegExp(`^vaults-inline-.*-${vaultId}$`)).map((button) => button.textContent);
      const menu = list.queryByTestId(`vaults-menu-${vaultId}`);
      if (!menu) return inline;
      fireEvent.click(menu);
      const items = (await screen.findAllByRole('menuitem')).map((item) => item.textContent);
      fireEvent.click(menu);
      return [...inline, ...items];
    };

    it('nothing for a person who may only read', async () => {
      list();
      signIn({ resource: 'organizations', action: 'read' });
      render(<VaultDashboard />);
      expect(await offered('v1')).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Add Vault' })).toBeNull();
    });

    it('Sync for a person who may run commands on devices', async () => {
      list();
      signIn({ resource: 'devices', action: 'execute' });
      render(<VaultDashboard />);
      expect(await offered('v1')).toEqual(['Sync']);
      expect(screen.queryByRole('button', { name: 'Add Vault' })).toBeNull();
    });

    it('Add, Edit, Deactivate and Activate for a person who may change the organization', async () => {
      list();
      signIn({ resource: 'organizations', action: 'write' });
      render(<VaultDashboard />);
      expect(await offered('v1')).toEqual(['Edit', 'Deactivate']);
      expect(await offered('v2')).toEqual(['Edit', 'Activate']);
      expect(screen.getByRole('button', { name: 'Add Vault' })).toBeTruthy();
    });
  });

  it('shows the notice, the state and the kind of a vault in the language of the person', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [
      { id: 'v1', deviceId: 'd1', deviceName: 'FILES-01', vaultPath: 'D:', vaultType: 'local', isActive: true, lastSyncStatus: 'failed' },
    ] }));
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<VaultDashboard />);
      const list = await table();
      expect(list.getByText('Fehlgeschlagen')).toBeTruthy();
      expect(list.getByText('Lokaler Datenträger')).toBeTruthy();
      expect(screen.queryByText(/early access/)).toBeNull();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('VaultDashboard list and tiles', () => {
  const vault = (id: string, over: Record<string, unknown> = {}) => ({
    id, deviceId: `d-${id}`, deviceName: `SRV-${id}`, vaultPath: `D:\\${id}`, vaultType: 'local', isActive: true, lastSyncStatus: 'completed', syncSizeBytes: 10, ...over,
  });
  const names = async () => (await table()).getAllByRole('link').map((link) => link.textContent);

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#vault';
    signIn({ resource: '*', action: '*' });
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [
      vault('b', { lastSyncStatus: 'failed', syncSizeBytes: 900 }),
      vault('a', { syncSizeBytes: 5000 }),
      vault('c', { lastSyncStatus: 'failed', isActive: false }),
      vault('d', { vaultType: 'usb', syncSizeBytes: null }),
    ] }));
  });

  it('opens exactly the vaults that the error tile counts, and all of them again from the total', async () => {
    render(<VaultDashboard />);
    const errors = await screen.findByRole('link', { name: 'Vaults with Errors 1' });
    fireEvent.click(errors);
    await waitFor(async () => expect(await names()).toEqual(['SRV-b']));
    expect((await table()).getByText('Failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Total Vaults 4' }));
    await waitFor(async () => expect(await names()).toHaveLength(4));
  });

  it('shows the narrowed vaults again after a reload', async () => {
    const first = render(<VaultDashboard />);
    fireEvent.click(await screen.findByRole('link', { name: 'Vaults with Errors 1' }));
    await waitFor(async () => expect(await names()).toEqual(['SRV-b']));
    first.unmount();
    render(<VaultDashboard />);
    await waitFor(async () => expect(await names()).toEqual(['SRV-b']));
  });

  it('opens the form of the vault in the address again after a reload, and says when it is gone', async () => {
    window.location.hash = '#vault&vault=gone';
    const first = render(<VaultDashboard />);
    expect(await screen.findByTestId('vault-linked-not-found')).toHaveTextContent('The vault of this link was not found');
    first.unmount();
    window.location.hash = '#vault&vault=b';
    render(<VaultDashboard />);
    const { vaultPath } = vault('b') as { vaultPath: string };
    expect(await screen.findByDisplayValue(vaultPath)).toBeInTheDocument();
  });

  it('leaves the size, and a count of nothing, as text', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [vault('a')] }));
    render(<VaultDashboard />);
    await table();
    expect(screen.queryByRole('link', { name: /Total Synced Size/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Vaults with Errors/ })).toBeNull();
  });

  it('sorts by size and finds a vault by its path', async () => {
    render(<VaultDashboard />);
    fireEvent.click((await table()).getByRole('button', { name: /Size/ }));
    await waitFor(async () => expect((await names()).slice(0, 3)).toEqual(['SRV-c', 'SRV-b', 'SRV-a']));
    fireEvent.change(screen.getByLabelText('Search by device name or path'), { target: { value: 'd:\\d' } });
    await waitFor(async () => expect(await names()).toEqual(['SRV-d']));
    expect(window.location.hash).toContain('q=');
  });

  it('says in words that the vaults could not be read, and reads them again', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({}, false, 500));
    render(<VaultDashboard />);
    const error = await screen.findByTestId('vaults-load-error');
    expect(error).toHaveTextContent("Couldn't load the vaults.");
    fireEvent.click(within(error).getByRole('button'));
    expect(await names()).toHaveLength(4);
  });

  it('does not put an older answer over a newer one', async () => {
    let answerOld!: (r: Response) => void;
    render(<VaultDashboard />);
    await table();
    let reads = 0;
    fetchMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method) return makeJsonResponse({});
      reads += 1;
      if (reads === 1) return new Promise<Response>((resolve) => { answerOld = resolve; });
      return makeJsonResponse({ data: [vault('new')] });
    });
    fireEvent.click((await table()).getByRole('button', { name: 'Sync: SRV-a' }));
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.click((await table()).getByRole('button', { name: 'Sync: SRV-b' }));
    await waitFor(async () => expect(await names()).toEqual(['SRV-new']));
    await act(async () => answerOld(makeJsonResponse({ data: [vault('old')] })));
    expect(await names()).toEqual(['SRV-new']);
  });
});
