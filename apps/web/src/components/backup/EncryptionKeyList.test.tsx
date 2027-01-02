import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import EncryptionKeyList from './EncryptionKeyList';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

/** The keys as a table; the phone's cards say the same once more. */
const table = async () => within(await screen.findByRole('table', { name: 'Encryption Keys' }));

describe('EncryptionKeyList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#encryption';
    // Client-side encryption is a hidden feature in the feature maturity registry; these tests preview it.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_client_encryption'] });
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [] }));
  });

  it('renders loading state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));

    render(<EncryptionKeyList />);

    expect(screen.getByText('Loading encryption keys...')).toBeTruthy();
  });

  it('renders empty state when no keys exist', async () => {
    render(<EncryptionKeyList />);

    await screen.findByText('No encryption keys configured.');
  });

  it('not previewed: renders nothing and never requests the encryption API', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { container } = render(<EncryptionKeyList />);

    expect(container.innerHTML).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders the Beta banner with the feature disclaimer', async () => {
    render(<EncryptionKeyList />);

    await screen.findByText('Encryption Keys');
    const banner = screen.getByTestId('maturity-badge-backup_client_encryption');
    expect(banner.textContent).toMatch(/Client-side encryption keys are not available yet/i);
  });

  it('shows the error banner, not the empty state, when the list fails to load', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));

    render(<EncryptionKeyList />);

    await screen.findByText('boom');
    expect(screen.getByText('Encryption Keys')).toBeTruthy();
  });

  it('says nothing about configured keys when they could not be read, and can read again', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'down' }, false, 500));
    render(<EncryptionKeyList />);
    const error = await screen.findByTestId('encryption-keys-error');
    expect(screen.queryByText('No encryption keys configured.')).toBeNull();
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ data: [] }));
    fireEvent.click(within(error).getByRole('button'));
    expect(await screen.findByText('No encryption keys configured.')).toBeTruthy();
  });

  it('offers no create, rotate or deactivate control', async () => {
    fetchMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { id: 'k1', name: 'Legacy key', keyType: 'aes_256', keyHash: 'abc', isActive: true, createdAt: '2026-05-06T00:00:00Z', rotatedAt: null, expiresAt: null },
        ],
      }),
    );

    render(<EncryptionKeyList />);

    const keys = await table();
    expect(keys.getByText('Legacy key')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /create\b/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /rotate/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deactivate/i })).toBeNull();
    // Only the headers that sort: no row has an action.
    expect(within(keys.getAllByRole('row')[1]!).queryByRole('button')).toBeNull();
  });

  it('states that client-side keys are unavailable and backups rely on provider encryption', async () => {
    render(<EncryptionKeyList />);

    await screen.findByText('Encryption Keys');
    expect(screen.getByText(/encrypted at rest by the storage provider/i)).toBeTruthy();
  });

  it('lists existing keys read-only using the fields the API returns', async () => {
    fetchMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { id: 'k1', name: 'Legacy key', keyType: 'aes_256', keyHash: 'abc', isActive: true, createdAt: '2026-05-06T00:00:00Z', rotatedAt: null, expiresAt: null },
        ],
      }),
    );

    render(<EncryptionKeyList />);

    const row = (await table()).getByText('Legacy key').closest('tr') as HTMLElement;
    expect(within(row).getByText('AES-256')).toBeTruthy();
    expect(within(row).getByText('Active')).toBeTruthy();
  });

  it('sorts the keys, and brings the order back after a reload', async () => {
    const key = { keyType: 'aes_256', isActive: true, createdAt: '2026-05-06T00:00:00Z' };
    fetchMock.mockImplementation(async () => makeJsonResponse({ data: [{ ...key, id: 'k1', name: 'B' }, { ...key, id: 'k2', name: 'A' }] }));
    const names = async () => (await table()).getAllByText(/^[AB]$/).map((cell) => cell.textContent);
    const { unmount } = render(<EncryptionKeyList />);
    expect(await names()).toEqual(['B', 'A']);
    fireEvent.click(screen.getByTestId('encryption-keys-table-sort-name'));
    await waitFor(async () => expect(await names()).toEqual(['A', 'B']));
    unmount();
    // The order comes from the address, not from the preference of the person.
    window.localStorage.clear();
    render(<EncryptionKeyList />);
    expect(await names()).toEqual(['A', 'B']);
  });

  it('renders rsa, inactive and unknown key types, and only ever issues a GET', async () => {
    fetchMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { id: 'k1', name: 'Rsa key', keyType: 'rsa_2048', isActive: false, createdAt: '2026-05-06T00:00:00Z' },
          { id: 'k2', name: 'Odd key', keyType: 'chacha20', isActive: true, createdAt: '2026-05-06T00:00:00Z' },
        ],
      }),
    );

    render(<EncryptionKeyList />);

    const rsa = (await table()).getByText('Rsa key').closest('tr') as HTMLElement;
    expect(within(rsa).getByText('RSA-2048')).toBeTruthy();
    expect(within(rsa).getByText('Inactive')).toBeTruthy();
    const odd = (await table()).getByText('Odd key').closest('tr') as HTMLElement;
    expect(within(odd).getByText('chacha20')).toBeTruthy();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const call of fetchMock.mock.calls) {
      expect(call[0]).toBe('/backup/encryption/keys');
      expect((call[1] as RequestInit | undefined)?.method ?? 'GET').toBe('GET');
    }
  });
});
