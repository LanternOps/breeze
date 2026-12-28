import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import VaultDashboard from './VaultDashboard';
import { fetchWithAuth, useAuthStore, type Permission } from '../../stores/auth';
import { i18n, loadLocale } from '../../lib/i18n';
import { showToast } from '../shared/Toast';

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

const signIn = (...permissions: Permission[]) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'a@example.com', name: 'A', permissions } as never });

describe('VaultDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

    expect(await screen.findByText(/Vault sync failed: share unavailable/i)).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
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
      expect(await screen.findByText('ACME-FILESRV')).toBeTruthy();
      expect(screen.queryByText('abcdef12')).toBeNull();
    });

    it('does not claim 0 snapshots or 0 B: the API sends no snapshot count, and an unsynced size is unknown (F9)', async () => {
      setup([row({ lastSyncStatus: null, syncSizeBytes: null })]);
      render(<VaultDashboard />);
      await screen.findByText('ACME-FILESRV');
      expect(screen.queryByRole('columnheader', { name: 'Snapshots' })).toBeNull();
      expect(screen.queryByText('0 B')).toBeNull();
      expect(screen.getByTestId('vault-size')).toHaveTextContent('--');
      expect(screen.getByTestId('vault-total-size')).toHaveTextContent('--');
    });

    it('deactivate PATCHes isActive:false (not active)', async () => {
      setup([row()]);
      render(<VaultDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
      fireEvent.click(screen.getByTestId('vault-deactivate-confirm'));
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
      fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
      expect(mutation()).toBeUndefined();
      const dialog = screen.getByTestId('vault-deactivate-dialog');
      expect(dialog).toHaveTextContent('Copies that are already there are not deleted');
      expect(dialog).toHaveTextContent('You can activate the vault again');
      expect(dialog).toHaveTextContent('If the device has another active vault, it copies to that one instead');
      fireEvent.click(screen.getByTestId('vault-deactivate-confirm'));
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('when it receives the change') })));
    });

    it('activates an inactive vault again (F10)', async () => {
      setup([row({ isActive: false })]);
      render(<VaultDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Activate' }));
      await waitFor(() => expect(mutation()).toBeTruthy());
      expect(JSON.parse(mutation()[1].body as string)).toEqual({ isActive: true });
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Vault activated') })));
    });

    it('shows an Inactive badge instead of sync status, disables Sync and offers no Deactivate', async () => {
      setup([row({ isActive: false })]);
      render(<VaultDashboard />);
      expect(await screen.findByText('Inactive')).toBeTruthy();
      expect(screen.queryByText('Completed')).toBeNull();
      expect((screen.getByRole('button', { name: /Sync/ }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.queryByRole('button', { name: 'Deactivate' })).toBeNull();
    });

    it('warns when deactivation could not be pushed to the device', async () => {
      setup([row()], makeJsonResponse({ deviceConfig: { status: 'failed', error: 'device offline' } }));
      render(<VaultDashboard />);
      fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
      fireEvent.click(screen.getByTestId('vault-deactivate-confirm'));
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
      fireEvent.click(await screen.findByRole('button', { name: /Sync/ }));
      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: msg })),
      );
    });
  });
});

describe('VaultDashboard device cell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    expect(await screen.findByRole('link', { name: text })).toHaveAttribute('href', '/devices/abcdef1234567890');
  });

  it('shows the hostname under the device name (#14760)', async () => {
    serve({ deviceId: 'device-1', deviceName: 'Lab Device', deviceHostname: 'lab-01' });
    render(<VaultDashboard />);
    await screen.findByRole('link', { name: 'Lab Device' });
    expect(screen.getByText('lab-01')).toHaveAttribute('title', 'lab-01');
  });

  it('shows the name as plain text when the vault has no device id', async () => {
    serve({ deviceName: 'Lab Device' });
    render(<VaultDashboard />);
    expect(await screen.findByText('Lab Device')).toBeTruthy();
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });

  describe('offers only what the person may do', () => {
    const list = () => fetchMock.mockResolvedValue(makeJsonResponse({ data: [
      { id: 'v1', deviceId: 'd1', deviceName: 'FILES-01', vaultPath: 'D:', vaultType: 'local', isActive: true, lastSyncStatus: 'failed' },
      { id: 'v2', deviceId: 'd2', deviceName: 'FILES-02', vaultPath: 'E:', vaultType: 'usb', isActive: false },
    ] }));
    const names = () => screen.queryAllByRole('button').map((button) => button.textContent!.trim());

    it('nothing for a person who may only read', async () => {
      list();
      signIn({ resource: 'organizations', action: 'read' });
      render(<VaultDashboard />);
      await screen.findByText('FILES-01');
      expect(names()).toEqual([]);
      expect(screen.queryByRole('columnheader', { name: 'Actions' })).toBeNull();
    });

    it('Sync for a person who may run commands on devices', async () => {
      list();
      signIn({ resource: 'devices', action: 'execute' });
      render(<VaultDashboard />);
      await screen.findByText('FILES-01');
      expect(names()).toEqual(['Sync', 'Sync']);
    });

    it('Add, Edit, Deactivate and Activate for a person who may change the organization', async () => {
      list();
      signIn({ resource: 'organizations', action: 'write' });
      render(<VaultDashboard />);
      await screen.findByText('FILES-01');
      expect(names()).toEqual(['Add Vault', 'Edit', 'Deactivate', 'Edit', 'Activate']);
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
      await screen.findByText('FILES-01');
      expect(screen.getByText('Fehlgeschlagen')).toBeTruthy();
      expect(screen.getByText('Lokaler Datenträger')).toBeTruthy();
      expect(screen.queryByText(/early access/)).toBeNull();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
