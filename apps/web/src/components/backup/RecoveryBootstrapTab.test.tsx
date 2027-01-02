import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, loadLocale } from '@/lib/i18n';
import RecoveryBootstrapTab from './RecoveryBootstrapTab';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  restoreAccessTokenFromCookie: vi.fn(async () => true),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: { totp: true, sms: true, passkey: true }, phoneConfigured: false } })),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
    blob: vi.fn().mockResolvedValue(new Blob()),
  }) as unknown as Response;

const restoreType = () => document.getElementById('recovery-bootstrap-restore-type') as HTMLSelectElement;

/** The list is a table and, for the phone, cards that say the same once more: the table counts. */
const rowOf = (id: string) => screen.getByText(id, { selector: 'td p' }).closest('tr')!;
/** The menu runs an action a moment after the press. */
const press = async (id: string, name: string) => {
  fireEvent.click(within(rowOf(id)).getByRole('button', { name: /^Actions for/ }));
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${name}`) })); });
};
/** An action in the menu of a row, looked at and left alone. */
const itemOf = (id: string, name: string) => {
  const trigger = within(rowOf(id)).getByRole('button', { name: /^Actions for/ });
  fireEvent.click(trigger);
  const item = screen.getByRole('menuitem', { name: new RegExp(`^${name}`) });
  const seen = { disabled: item.getAttribute('aria-disabled') === 'true', text: item.textContent };
  fireEvent.click(trigger);
  return seen;
};
const confirmRevoke = async () => fireEvent.click(await screen.findByTestId('recovery-token-revoke-confirm'));
const search = () => screen.getByTestId('recovery-tokens-filter-search');

/** No snapshot is chosen in advance: pick the complete one, then create. */
async function createToken() {
  await screen.findByRole('option', { name: /Nightly Snapshot/ });
  fireEvent.change(document.getElementById('recovery-bootstrap-snapshot')!, { target: { value: 'snapshot-1' } });
  fireEvent.click(screen.getByRole('button', { name: /Create token/i }));
}

describe('RecoveryBootstrapTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '';
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            {
              id: 'seed', label: 'Earlier', coverageKind: 'seed_checkpoint',
            },
            {
              id: 'snapshot-1',
              label: 'Nightly Snapshot',
              timestamp: '2026-03-28T10:00:00Z',
              size: 2147483648,
              bareMetalRestorable: true,
            },
          ],
        });
      }

      if (url === '/backup/bmr/tokens?limit=100' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/bmr/media?limit=100' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'media-verified',
              tokenId: 'token-1',
              snapshotId: 'snapshot-1',
              platform: 'linux',
              architecture: 'amd64',
              status: 'ready_signed',
              checksumSha256: 'bundle-checksum',
              signatureFormat: 'minisign',
              signingKeyId: 'current',
              signedAt: '2026-03-31T10:08:00Z',
              metadata: {
                helperBinaryVersion: 'workspace-local',
                helperBinaryDigestVerified: true,
                helperBinarySourceType: 'local',
                helperBinarySourceRef: 'agent/bin/breeze-backup',
                helperBinaryManifestVersion: '1',
              },
              downloadPath: '/backup/bmr/media/media-verified/download',
              signatureDownloadPath: '/backup/bmr/media/media-verified/signature',
            },
          ],
        });
      }

      if (url === '/backup/bmr/boot-media?limit=100' && method === 'GET') {
        // W04b: GET /bmr/boot-media is now the static, release-built Linux
        // recovery ISO catalog (agent/recovery-media/) — no longer a
        // per-token artifact list.
        return makeJsonResponse({
          data: [
            {
              platform: 'linux',
              arch: 'amd64',
              version: '0.112.0',
              filename: 'breeze-recovery-linux-amd64.iso',
              downloadUrl: '/api/v1/agents/download/recovery-iso/linux/amd64',
              sha256: 'a'.repeat(64),
              size: 419430400,
            },
            {
              platform: 'linux',
              arch: 'arm64',
              version: '0.112.0',
              filename: 'breeze-recovery-linux-arm64.iso',
              downloadUrl: '/api/v1/agents/download/recovery-iso/linux/arm64',
              sha256: null,
              size: null,
            },
          ],
        });
      }

      if (url === '/backup/bmr/tokens' && method === 'POST') {
        return makeJsonResponse({
          id: 'token-1',
          token: 'brz_rec_123',
          deviceId: 'device-1',
          snapshotId: 'snapshot-1',
          restoreType: 'bare_metal',
          status: 'active',
          sessionStatus: 'pending',
          createdAt: '2026-03-31T10:00:00Z',
          expiresAt: '2099-04-01T10:00:00Z',
          bootstrap: {
            version: 1,
            minHelperVersion: '0.5.0',
            serverUrl: window.location.origin,
            releaseUrl: 'https://github.com/lanternops/breeze/releases/latest',
            commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${window.location.origin}"`,
            prerequisites: ['Boot into a recovery environment.'],
          },
        }, true, 201);
      }

      if (url === '/backup/bmr/recover/authenticate' && method === 'POST') {
        return makeJsonResponse({
          tokenId: 'token-1',
          deviceId: 'device-1',
          snapshotId: 'snapshot-1',
          restoreType: 'bare_metal',
          authenticatedAt: '2026-03-31T10:05:00Z',
          bootstrap: {
            version: 1,
            minHelperVersion: '0.5.0',
            serverUrl: window.location.origin,
            releaseUrl: 'https://github.com/lanternops/breeze/releases/latest',
            commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${window.location.origin}"`,
            prerequisites: ['Boot into a recovery environment.'],
            providerType: 's3',
            backupConfig: {
              id: 'cfg-1',
              name: 'Primary S3',
              provider: 's3',
            },
            download: {
              type: 'breeze_proxy',
              method: 'GET',
              url: `${window.location.origin}/api/v1/backup/bmr/recover/download`,
              pathPrefix: 'snapshots/provider-snap-1',
              expiresAt: '2026-03-31T11:05:00Z',
            },
            snapshot: {
              id: 'snap-db-1',
              label: 'Nightly Snapshot',
              timestamp: '2026-03-28T10:00:00Z',
            },
            targetConfig: {
              targetPaths: { '/home': '/mnt/recovery/home' },
            },
          },
        });
      }

      if (url === '/backup/bmr/tokens/token-1' && method === 'GET') {
        return makeJsonResponse({
          id: 'token-1',
          deviceId: 'device-1',
          device: {
            displayName: 'Server 01',
          },
          snapshotId: 'snapshot-1',
          restoreType: 'bare_metal',
          status: 'active',
          sessionStatus: 'pending',
          createdAt: '2026-03-31T10:00:00Z',
          expiresAt: '2099-04-01T10:00:00Z',
          bootstrap: {
            version: 1,
            minHelperVersion: '0.5.0',
            serverUrl: window.location.origin,
            releaseUrl: 'https://github.com/lanternops/breeze/releases/latest',
            commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${window.location.origin}"`,
            prerequisites: ['Boot into a recovery environment.'],
          },
        });
      }

      if (url === '/backup/bmr/tokens/token-active' && method === 'GET') {
        return makeJsonResponse({
          id: 'token-active',
          deviceId: 'device-1',
          snapshotId: 'snapshot-1',
          restoreType: 'full',
          status: 'active',
          sessionStatus: 'pending',
          createdAt: '2026-03-31T08:00:00Z',
          expiresAt: '2099-04-01T08:00:00Z',
          bootstrap: {
            version: 1,
            minHelperVersion: '0.5.0',
            serverUrl: window.location.origin,
            releaseUrl: 'https://github.com/lanternops/breeze/releases/latest',
            commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${window.location.origin}"`,
            prerequisites: ['Boot into a recovery environment.'],
          },
        });
      }

      if (url === '/backup/bmr/tokens/token-expired' && method === 'GET') {
        return makeJsonResponse({
          id: 'token-expired',
          deviceId: 'device-2',
          snapshotId: 'snapshot-1',
          restoreType: 'selective',
          status: 'expired',
          sessionStatus: 'expired',
          createdAt: '2026-03-30T08:00:00Z',
          expiresAt: '2026-03-30T09:00:00Z',
        });
      }

      if (url === '/backup/bmr/tokens/token-active' && method === 'DELETE') {
        return makeJsonResponse({ id: 'token-active', status: 'revoked' });
      }

      if (url === '/backup/bmr/media' && method === 'POST') {
        return makeJsonResponse({
          id: 'media-1',
          tokenId: 'token-1',
          snapshotId: 'snapshot-1',
          platform: 'linux',
          architecture: 'amd64',
          status: 'pending',
          createdAt: '2026-03-31T10:06:00Z',
          completedAt: null,
          metadata: {},
          downloadPath: null,
        }, true, 202);
      }

      return makeJsonResponse({}, false, 404);
    });
  });

  it('labels the Recovery Bootstrap heading Beta', async () => {
    render(<RecoveryBootstrapTab />);

    await screen.findByText('Manual recovery environment');
    const heading = screen.getByRole('heading', { level: 2, name: /Recovery Bootstrap/i });
    expect(within(heading).getByTestId('maturity-badge-backup_bare_metal')).toBeTruthy();
  });

  it('creates a token, shows the exact CLI command, and previews the bootstrap bundle', async () => {
    render(<RecoveryBootstrapTab />);

    await screen.findByText('Manual recovery environment');
    await screen.findByText(/^Nightly Snapshot/);
    const partial = screen.getByRole('option', { name: /Earlier/ });
    expect(partial).toBeDisabled();
    expect(partial).toHaveTextContent('Incomplete backup');
    expect(partial.closest('select')).toHaveValue('');
    expect(screen.getByRole('button', { name: /Create token/i })).toBeDisabled();
    expect(screen.queryByText(/media builder/i)).toBeNull();

    await createToken();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/bmr/tokens',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            snapshotId: 'snapshot-1',
            restoreType: 'bare_metal',
            expiresInHours: 24,
          }),
        })
      );
    });

    const expectedCommand = `breeze-backup bmr-recover --token brz_rec_123 --server ${window.location.origin}`;
    expect(await screen.findByText(expectedCommand)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Preview bootstrap bundle/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/bmr/recover/authenticate',
        expect.objectContaining({
          method: 'POST',
          // The preview reports an enforcing client: it only reads the bootstrap.
          body: JSON.stringify({ token: 'brz_rec_123', integrityProtocolVersion: 2 }),
        })
      );
    });

    expect(await screen.findByText('Bootstrap bundle')).toBeTruthy();
    expect(screen.getByText('s3')).toBeTruthy();
    expect(screen.getByText('Primary S3')).toBeTruthy();
    expect(screen.getByText('breeze_proxy')).toBeTruthy();
    expect(screen.getByText('snapshots/provider-snap-1')).toBeTruthy();
    expect(screen.getByText('Bootable recovery media')).toBeTruthy();
    expect(screen.getByText(/Checksum checked:/)).toBeTruthy();
    // W04b: the boot-media catalog is the static release ISO list — its
    // rows carry a sha256 (rendered directly), not the old per-artifact
    // bootTemplate* trust metadata.
    expect(screen.getByText('breeze-recovery-linux-amd64.iso')).toBeTruthy();
  });

  it('asks for confirmation before creating a token for a backup without an integrity attestation, then resubmits', async () => {
    const base = fetchMock.getMockImplementation()!;
    let tokenPosts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (String(input) === '/backup/bmr/tokens' && method === 'POST') {
        tokenPosts += 1;
        if (tokenPosts === 1) return makeJsonResponse({
          error: 'Confirm the restore.',
          code: 'STEP_UP_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'confirm',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
      }
      return base(input, init);
    });

    render(<RecoveryBootstrapTab />);
    await screen.findByText(/^Nightly Snapshot/);
    await createToken();

    await screen.findByTestId('unattested-restore-stepup');
    fireEvent.click(screen.getByTestId('unattested-restore-stepup-confirm'));

    const expectedCommand = `breeze-backup bmr-recover --token brz_rec_123 --server ${window.location.origin}`;
    expect(await screen.findByText(expectedCommand)).toBeTruthy();
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => url === '/backup/bmr/tokens' && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies[1]).toMatchObject({ snapshotId: 'snapshot-1', confirmUnattestedRestore: true });
    expect(bodies[0]).not.toHaveProperty('confirmUnattestedRestore');
  });

  it('confirms a second factor and then the unattested restore, minting the second-factor grant once', async () => {
    const base = fetchMock.getMockImplementation()!;
    let tokenPosts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/users/me') return makeJsonResponse({ mfaEnabled: true, mfaMethod: 'totp' });
      if (url === '/auth/passkeys') return makeJsonResponse([]);
      if (url === '/auth/mfa/step-up' && method === 'POST') return makeJsonResponse({ stepUpGrantId: 'grant-token' });
      if (url === '/backup/bmr/tokens' && method === 'POST') {
        tokenPosts += 1;
        if (tokenPosts === 1) return makeJsonResponse({
          error: 'Confirm', code: 'MFA_STEP_UP_REQUIRED',
          stepUp: { operation: 'recovery_credential_mint', resource: { kind: 'bmr_token', snapshotId: 'snapshot-1' } },
        }, false, 403);
        if (tokenPosts === 2) return makeJsonResponse({
          error: 'Confirm the restore.',
          code: 'STEP_UP_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'confirm',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
      }
      return base(input, init);
    });

    render(<RecoveryBootstrapTab />);
    await screen.findByText(/^Nightly Snapshot/);
    await createToken();

    fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
    fireEvent.click(await screen.findByTestId('unattested-restore-stepup-confirm'));

    const expectedCommand = `breeze-backup bmr-recover --token brz_rec_123 --server ${window.location.origin}`;
    expect(await screen.findByText(expectedCommand)).toBeTruthy();
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => url === '/backup/bmr/tokens' && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).not.toHaveProperty('secondFactorGrant');
    expect(bodies[1]).toMatchObject({ secondFactorGrant: 'grant-token' });
    expect(bodies[1]).not.toHaveProperty('confirmUnattestedRestore');
    expect(bodies[2]).toMatchObject({ secondFactorGrant: 'grant-token', confirmUnattestedRestore: true });
    expect(fetchMock.mock.calls.filter(([url]) => url === '/auth/mfa/step-up')).toHaveLength(1);
  });

  it('sends a user without a second factor to set one up before creating a token, and Retry resubmits it', async () => {
    const base = fetchMock.getMockImplementation()!;
    let tokenPosts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (String(input) === '/backup/bmr/tokens' && method === 'POST') {
        tokenPosts += 1;
        if (tokenPosts === 1) return makeJsonResponse({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'enroll',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
      }
      return base(input, init);
    });

    render(<RecoveryBootstrapTab />);
    await screen.findByText(/^Nightly Snapshot/);
    await createToken();

    expect((await screen.findByTestId('unattested-restore-stepup-enroll')).getAttribute('href')).toBe('/settings/profile');
    expect(screen.queryByTestId('unattested-restore-stepup-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));

    const expectedCommand = `breeze-backup bmr-recover --token brz_rec_123 --server ${window.location.origin}`;
    expect(await screen.findByText(expectedCommand)).toBeTruthy();
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => url === '/backup/bmr/tokens' && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).not.toHaveProperty('stepUpGrant');
  });

  it('a Retry that fails keeps the set-up link and Retry visible; no token is created', async () => {
    const base = fetchMock.getMockImplementation()!;
    let tokenPosts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (String(input) === '/backup/bmr/tokens' && method === 'POST') {
        tokenPosts += 1;
        if (tokenPosts === 1) return makeJsonResponse({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'enroll',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
        return makeJsonResponse({ error: 'Recovery token service unavailable' }, false, 500);
      }
      return base(input, init);
    });

    render(<RecoveryBootstrapTab />);
    await screen.findByText(/^Nightly Snapshot/);
    await createToken();
    await screen.findByTestId('unattested-restore-stepup-enroll');
    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));

    await waitFor(() => expect(tokenPosts).toBe(2));
    await waitFor(() => expect(screen.getByTestId('unattested-restore-stepup-retry')).not.toBeDisabled());
    expect(screen.getByTestId('unattested-restore-stepup-enroll').getAttribute('href')).toBe('/settings/profile');
    expect(await screen.findByText('Recovery token service unavailable')).toBeTruthy();
    expect(screen.queryByText(/brz_rec_123/)).toBeNull();
    expect(screen.queryByText(/Recovery token created/)).toBeNull();
  });

  it('shows the snapshot label instead of the bare UUID in the bootstrap detail panel (#6496)', async () => {
    render(<RecoveryBootstrapTab />);

    await screen.findByText('Manual recovery environment');
    await createToken();

    const expectedCommand = `breeze-backup bmr-recover --token brz_rec_123 --server ${window.location.origin}`;
    await screen.findByText(expectedCommand);

    expect(screen.getAllByText('Nightly Snapshot').length).toBeGreaterThan(0);
    expect(screen.queryByText('snapshot-1')).toBeNull();
  });

  it('formats a linked restore job\'s restored size instead of printing raw bytes (#6496)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', timestamp: '2026-03-28T10:00:00Z', size: 2147483648 }],
        });
      }
      if (url === '/backup/bmr/tokens?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/media?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/boot-media?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });

      if (url === '/backup/bmr/tokens' && method === 'POST') {
        return makeJsonResponse({
          id: 'token-1',
          token: 'brz_rec_123',
          deviceId: 'device-1',
          snapshotId: 'snapshot-1',
          restoreType: 'bare_metal',
          status: 'active',
          sessionStatus: 'pending',
          createdAt: '2026-03-31T10:00:00Z',
          expiresAt: '2099-04-01T10:00:00Z',
          restoreJobId: 'restore-9',
          linkedRestoreJob: {
            id: 'restore-9',
            status: 'completed',
            completedAt: '2026-03-31T10:20:00Z',
            restoredFiles: 12,
            restoredSize: 402653184,
          },
          bootstrap: {
            version: 1,
            minHelperVersion: '0.5.0',
            serverUrl: window.location.origin,
            releaseUrl: 'https://github.com/lanternops/breeze/releases/latest',
            commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${window.location.origin}"`,
            prerequisites: ['Boot into a recovery environment.'],
          },
        }, true, 201);
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<RecoveryBootstrapTab />);
    await screen.findByText('Manual recovery environment');
    await createToken();

    await screen.findByText('384 MB');
    expect(screen.queryByText('402653184')).toBeNull();
  });

  const renderWithLinkedResult = async (result: Record<string, unknown>, status = 'completed') => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', timestamp: '2026-03-28T10:00:00Z', size: 2147483648 }],
        });
      }
      if (url === '/backup/bmr/tokens?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/media?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/boot-media?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/tokens' && method === 'POST') {
        return makeJsonResponse({
          id: 'token-1',
          token: 'brz_rec_123',
          deviceId: 'device-1',
          snapshotId: 'snapshot-1',
          restoreType: 'bare_metal',
          status: 'used',
          sessionStatus: 'completed',
          createdAt: '2026-03-31T10:00:00Z',
          expiresAt: '2099-04-01T10:00:00Z',
          restoreJobId: 'restore-9',
          linkedRestoreJob: {
            id: 'restore-9',
            status,
            completedAt: '2026-03-31T10:20:00Z',
            restoredFiles: 12,
            restoredSize: 1024,
            result,
          },
          bootstrap: {
            version: 1,
            minHelperVersion: '0.5.0',
            serverUrl: window.location.origin,
            releaseUrl: 'https://github.com/lanternops/breeze/releases/latest',
            commandTemplate: `breeze-backup bmr-recover --token <recovery-token> --server "${window.location.origin}"`,
            prerequisites: ['Boot into a recovery environment.'],
          },
        }, true, 201);
      }
      return makeJsonResponse({}, false, 404);
    });
    render(<RecoveryBootstrapTab />);
    await screen.findByText('Manual recovery environment');
    await createToken();
    await screen.findByText('Linked restore job / result');
  };

  it('shows files-only Windows recovery as an informational note, not a failure', async () => {
    await renderWithLinkedResult({
      status: 'completed',
      code: 'system_state_requires_rebuild',
      warnings: ['system_state_requires_rebuild: system state is applied by a bare-metal rebuild; this recovery restored files only'],
    });

    const note = await screen.findByTestId('restore-result-system-state-note');
    expect(note.textContent).toContain('System state is applied by a bare-metal rebuild');
    expect(screen.queryByTestId('recovery-restore-failure-reason')).toBeNull();
  });

  it('shows an unattested-snapshot warning as a warning, not a failure', async () => {
    await renderWithLinkedResult({
      status: 'completed',
      warnings: ['restored from an unattested snapshot: files were not checked against a snapshot attestation'],
    });

    const warning = await screen.findByTestId('restore-result-unattested-warning');
    expect(warning.textContent).toMatch(/not checked against a snapshot attestation/i);
    expect(screen.queryByTestId('recovery-restore-failure-reason')).toBeNull();
  });

  it('shows an integrity result code on a failed recovery', async () => {
    await renderWithLinkedResult(
      { status: 'failed', code: 'integrity_mismatch', error: 'snapshot manifest failed its integrity check' },
      'failed',
    );

    expect((await screen.findByTestId('recovery-restore-failure-reason')).textContent).toContain(
      'snapshot manifest failed its integrity check',
    );
    expect(screen.getByTestId('restore-result-code').textContent).toContain('integrity_mismatch');
    expect(screen.queryByTestId('restore-result-system-state-note')).toBeNull();
  });

  it('renders none of the result notes for a result without the new fields', async () => {
    await renderWithLinkedResult({ status: 'completed', filesRestored: 12 });
    expect(screen.queryByTestId('restore-result-system-state-note')).toBeNull();
    expect(screen.queryByTestId('restore-result-unattested-warning')).toBeNull();
    expect(screen.queryByTestId('restore-result-code')).toBeNull();
    expect(screen.queryByTestId('recovery-restore-failure-reason')).toBeNull();
  });

  // DBT-7: the API refuses `POST /backup/bmr/tokens` with 409
  // `{"error":"snapshot_not_bare_metal_restorable","reasons":[...]}` when the
  // snapshot wasn't assessed as bare-metal restorable. The raw machine code
  // must not leak into the UI verbatim, and the `reasons` the API bothered to
  // send must actually be shown — not silently dropped.
  it('shows plain copy and the reasons list for a snapshot_not_bare_metal_restorable refusal', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', timestamp: '2026-03-28T10:00:00Z', size: 2147483648 }],
        });
      }
      if (url === '/backup/bmr/tokens?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/media?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/boot-media?limit=100' && method === 'GET') return makeJsonResponse({ data: [] });
      if (url === '/backup/bmr/tokens' && method === 'POST') {
        return makeJsonResponse(
          {
            error: 'snapshot_not_bare_metal_restorable',
            reasons: ['missing EFI system partition', 'BitLocker volume not captured'],
          },
          false,
          409
        );
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RecoveryBootstrapTab />);
    await screen.findByText(/^Nightly Snapshot/);

    fireEvent.change(restoreType(), { target: { value: 'bare_metal' } });
    await createToken();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/backup/bmr/tokens', expect.objectContaining({ method: 'POST' }));
    });

    expect(await screen.findByText(/can.t be used for a bare-metal restore/i)).toBeInTheDocument();
    expect(screen.getByText('missing EFI system partition')).toBeInTheDocument();
    expect(screen.getByText('BitLocker volume not captured')).toBeInTheDocument();
    expect(screen.queryByText('snapshot_not_bare_metal_restorable')).toBeNull();
  });

  it('filters the token catalog of the server and revokes a token', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (
      String(input) === '/backup/bmr/tokens?limit=100'
        ? makeJsonResponse({
            data: [
              { id: 'token-active', deviceId: 'device-1', snapshotId: 'snapshot-1', restoreType: 'full', status: 'active', createdAt: '2026-03-31T08:00:00Z', expiresAt: '2099-04-01T08:00:00Z' },
              { id: 'token-expired', deviceId: 'device-2', snapshotId: 'snapshot-1', restoreType: 'selective', status: 'expired', createdAt: '2026-03-30T08:00:00Z', expiresAt: '2026-03-30T09:00:00Z' },
            ],
          })
        : base(input, init)
    ));

    render(<RecoveryBootstrapTab />);

    await screen.findByText('token-expired', { selector: 'td p' });
    fireEvent.click(screen.getByRole('button', { name: 'Active' }));
    expect(screen.queryByText('token-expired', { selector: 'td p' })).toBeNull();

    await press('token-active', 'Revoke');
    await screen.findByTestId('recovery-token-revoke-dialog');
    // Nothing is sent before the answer, and the question names what goes.
    const question = screen.getByTestId('recovery-token-revoke-dialog');
    expect(question).toHaveTextContent('Revoke the recovery token for device-1?');
    expect(question).toHaveTextContent('token-active');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    await confirmRevoke();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/bmr/tokens/token-active',
        expect.objectContaining({ method: 'DELETE' })
      );
    });

    // The filter still asks for active ones: the revoked token leaves the list, and the details say what it is.
    await waitFor(() => expect(screen.queryByText('token-active', { selector: 'td p' })).toBeNull());
    expect(screen.getByTestId('recovery-token-details')).toHaveTextContent('StatusRevoked');
  });

  it('refreshes the recovery bundle catalog after bundle creation', async () => {
    render(<RecoveryBootstrapTab />);

    await screen.findByText('Manual recovery environment');
    await createToken();
    await screen.findByText(/Recovery token created/i);

    fireEvent.click(screen.getByRole('button', { name: /Create bundle/i }));

    await waitFor(() => {
      const mediaRefreshCalls = fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/backup/bmr/media?limit=100' && ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET'
      );
      expect(mediaRefreshCalls.length).toBeGreaterThan(1);
    });
  });

  // W04b: booting recovery media is no longer built per-token — it's the
  // static, release-built breeze-recovery-linux-{amd64,arm64}.iso catalog,
  // shown with a Download button and no "create" action.
  it('renders the release-built linux recovery media catalog with a download action', async () => {
    render(<RecoveryBootstrapTab />);

    await screen.findByText('Manual recovery environment');
    await createToken();
    await screen.findByText(/Recovery token created/i);

    expect(await screen.findByText('breeze-recovery-linux-amd64.iso')).toBeInTheDocument();
    expect(screen.getByText('breeze-recovery-linux-arm64.iso')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create ISO/i })).toBeNull();

    const downloadButtons = screen.getAllByRole('button', { name: /Download ISO/i });
    expect(downloadButtons).toHaveLength(2);

    fireEvent.click(downloadButtons[0]!);

    await waitFor(() => {
      const downloadCalls = fetchMock.mock.calls.filter(
        ([url]) => String(url) === '/api/v1/agents/download/recovery-iso/linux/amd64'
      );
      expect(downloadCalls.length).toBeGreaterThan(0);
    });
  });

  // #12566: a Preview is a real sign-in with the token. Once the recovery
  // helper holds a session, a Preview cannot help and must not be sent.
  it('leads from an opened token to its device and its snapshot', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === '/backup/bmr/tokens/token-9'
      ? makeJsonResponse({ id: 'token-9', deviceId: 'd-9', device: { id: 'd-9', hostname: 'srv-09', displayName: 'Files' }, snapshotId: 'snapshot-1', restoreType: 'full', status: 'active', createdAt: '2026-03-31T10:00:00Z', expiresAt: '2099-04-01T10:00:00Z' })
      : base(input, init)));
    render(<RecoveryBootstrapTab />);
    await screen.findByRole('option', { name: /Nightly Snapshot/ });
    fireEvent.change(document.getElementById('recovery-bootstrap-load-id')!, { target: { value: 'token-9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    const link = await screen.findByTestId('recovery-token-snapshot-link');
    expect(link).toHaveAttribute('href', '#snapshots&snapshot=snapshot-1');
    expect(link).toHaveTextContent('Nightly Snapshot');
    expect(document.querySelector('a[href="/devices/d-9"]')).not.toBeNull();
  });

  it('says what is wrong with a new token in the language of the person', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      render(<RecoveryBootstrapTab />);
      await screen.findByRole('option', { name: /Nightly Snapshot/ });
      fireEvent.change(document.getElementById('recovery-bootstrap-snapshot')!, { target: { value: 'snapshot-1' } });
      fireEvent.change(document.getElementById('recovery-bootstrap-target-config')!, { target: { value: '{no' } });
      fireEvent.click(screen.getByRole('button', { name: 'Token erstellen' }));
      expect(await screen.findByText('Die Zielkonfiguration ist kein gültiges JSON.')).toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  describe('Preview gating (#12566)', () => {
    const authenticateCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url) === '/backup/bmr/recover/authenticate');

    it('does not sign in when a re-fetch shows the helper already holds a session', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (String(input) === '/backup/bmr/tokens/token-1' && method === 'GET') {
          return makeJsonResponse({
            id: 'token-1',
            deviceId: 'device-1',
            snapshotId: 'snapshot-1',
            restoreType: 'bare_metal',
            status: 'authenticated',
            sessionStatus: 'authenticated',
            authenticatedAt: '2026-03-31T10:01:00Z',
            createdAt: '2026-03-31T10:00:00Z',
            expiresAt: '2099-04-01T10:00:00Z',
          });
        }
        return base(input, init);
      });

      render(<RecoveryBootstrapTab />);
      await screen.findByText(/^Nightly Snapshot/);
      await createToken();
      await screen.findByText(/Recovery token created/i);

      // Local state still says "pending": only the re-fetch knows the helper signed in.
      fireEvent.click(screen.getByRole('button', { name: /Preview bootstrap bundle/i }));

      expect(await screen.findByText(/already has a recovery session/i)).toBeInTheDocument();
      expect(authenticateCalls()).toHaveLength(0);
      // Both Preview controls are now disabled.
      for (const button of screen.getAllByRole('button', { name: /Preview/i })) {
        expect(button).toBeDisabled();
      }
    });

    it('disables Preview for a snapshot only the recovery helper can sign in to', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (String(input) === '/backup/bmr/tokens' && method === 'POST') {
          const response = await base(input, init);
          const body = await response.json();
          return makeJsonResponse({ ...body, requiresRecoveryHelper: true }, true, 201);
        }
        return base(input, init);
      });

      render(<RecoveryBootstrapTab />);
      await screen.findByText(/^Nightly Snapshot/);
      await createToken();
      await screen.findByText(/Recovery token created/i);

      const previewButtons = screen.getAllByRole('button', { name: /Preview/i });
      expect(previewButtons.length).toBeGreaterThan(0);
      for (const button of previewButtons) {
        expect(button).toBeDisabled();
        fireEvent.click(button);
      }
      expect(screen.getAllByText(/only the recovery helper can read/i).length).toBeGreaterThan(0);
      await waitFor(() => expect(authenticateCalls()).toHaveLength(0));
    });

    it('still previews a pending token for a self-contained snapshot after re-checking it', async () => {
      render(<RecoveryBootstrapTab />);
      await screen.findByText(/^Nightly Snapshot/);
      await createToken();
      await screen.findByText(/Recovery token created/i);

      fireEvent.click(screen.getByRole('button', { name: /Preview bootstrap bundle/i }));

      await waitFor(() => expect(authenticateCalls()).toHaveLength(1));
      const refetchIndex = fetchMock.mock.calls.findIndex(
        ([url, init]) => String(url) === '/backup/bmr/tokens/token-1' && ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET'
      );
      const authIndex = fetchMock.mock.calls.findIndex(([url]) => String(url) === '/backup/bmr/recover/authenticate');
      expect(refetchIndex).toBeGreaterThanOrEqual(0);
      expect(refetchIndex).toBeLessThan(authIndex);
      // The loaded bundle is shown; no "unavailable" note beside it.
      expect(await screen.findByText('Bootstrap bundle')).toBeInTheDocument();
      expect(screen.queryByTestId('preview-unavailable-reason')).toBeNull();
    });
  });
});

describe('RecoveryBootstrapTab token list', () => {
  const STORAGE_KEY = 'breeze-backup-recovery-bootstrap-catalog';
  const token = (n: number, device?: Record<string, string>) => ({
    id: `token-${n}`, deviceId: `device-${n}`, device, snapshotId: 's1', restoreType: 'full', status: 'active',
    createdAt: new Date(Date.UTC(2026, 2, 31) - n * 60_000).toISOString(), expiresAt: '2099-04-01T10:00:00Z',
  });
  let pages: Record<string, () => Response>;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '';
    useOrgStore.setState({ currentOrgId: 'org-a' });
    pages = { '/backup/bmr/tokens?limit=100': () => makeJsonResponse({ data: [token(1)], pagination: { limit: 100, offset: 0, count: 1, total: 1 } }) };
    fetchMock.mockImplementation(async (input) => pages[String(input)]?.() ?? makeJsonResponse({ data: [] }));
  });
  afterEach(() => useOrgStore.setState({ currentOrgId: null }));

  const rowIds = () => screen.queryAllByText(/^token-\d+$/, { selector: 'td p' }).map((el) => el.textContent);

  it('shows only what the server has and removes the entry an earlier version kept in the browser (F4)', async () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([{ id: 'token-99', status: 'active' }]));
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-1', { selector: 'td p' });
    expect(rowIds()).toEqual(['token-1']);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('starts over when another organization comes into view', async () => {
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-1', { selector: 'td p' });
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [token(2)] });
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
    await screen.findByText('token-2', { selector: 'td p' });
    expect(rowIds()).toEqual(['token-2']);
  });

  it('names device and time of each snapshot, chooses none, and tells two of one day apart (F4, F25)', async () => {
    pages['/backup/snapshots'] = () => makeJsonResponse({ data: [
      { id: 's1', label: 'Nightly', deviceName: 'SRV01', createdAt: '2026-03-28T09:10:00Z' },
      { id: 's2', label: 'Nightly', deviceName: 'SRV01', createdAt: '2026-03-28T10:45:00Z' },
    ] });
    render(<RecoveryBootstrapTab />);
    const select = await screen.findByLabelText('Snapshot', { selector: '#recovery-bootstrap-snapshot' });
    expect(select).toHaveValue('');
    const texts = within(select).getAllByRole('option').slice(1).map((o) => o.textContent);
    expect(texts[0]).toMatch(/SRV01 — Nightly — .*:10/);
    expect(texts[1]).toMatch(/SRV01 — Nightly — .*:45/);
  });

  const many = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => token(from + i));
  const page = (rows: unknown[], offset: number, total: number) => () => makeJsonResponse({ data: rows, pagination: { limit: 100, offset, count: rows.length, total } });
  const more = () => fireEvent.click(screen.getByRole('button', { name: 'Load more tokens' }));

  it('says that the list is cut until every token of the server is loaded (F34)', async () => {
    pages['/backup/bmr/tokens?limit=100'] = page(many(1, 100), 0, 101);
    // A token made meanwhile moves the pages by one: token-100 comes again.
    pages['/backup/bmr/tokens?limit=100&offset=100'] = page([token(100), token(101)], 100, 102);
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByTestId('recovery-tokens-cut')).toHaveTextContent('not complete');
    expect(screen.getByTestId('recovery-tokens-count')).toHaveTextContent('100 of 101 tokens loaded');
    more();
    await waitFor(() => expect(screen.getByTestId('recovery-tokens-count')).toHaveTextContent('101 of 102 tokens loaded'));
    // The new token is still missing: the list says so, and the button reads from the start.
    expect(screen.getByTestId('recovery-tokens-cut')).toBeInTheDocument();
    pages['/backup/bmr/tokens?limit=100'] = page([token(0), ...many(1, 99)], 0, 102);
    more();
    await screen.findByText('token-0', { selector: 'td p' });
    expect(screen.queryByTestId('recovery-tokens-cut')).toBeNull();
    expect(screen.queryByTestId('recovery-search-cut')).toBeNull();
    expect(screen.getByTestId('recovery-tokens-count')).toHaveTextContent('102 tokens loaded');
  });

  it('reads on when a page brings nothing new, until it finds the missing token', async () => {
    pages['/backup/bmr/tokens?limit=100'] = page(many(1, 100), 0, 201);
    pages['/backup/bmr/tokens?limit=100&offset=100'] = page(many(1, 100), 100, 201);
    pages['/backup/bmr/tokens?limit=100&offset=200'] = page([token(101)], 200, 201);
    render(<RecoveryBootstrapTab />);
    await screen.findByTestId('recovery-tokens-cut');
    more();
    await waitFor(() => expect(screen.getByTestId('recovery-tokens-count')).toHaveTextContent('101 of 201'));
  });

  it('ends a search for missing tokens after one round, and can be asked again', async () => {
    pages['/backup/bmr/tokens?limit=100'] = page([token(1)], 0, 2);
    render(<RecoveryBootstrapTab />);
    await screen.findByTestId('recovery-tokens-cut');
    pages['/backup/bmr/tokens?limit=100&offset=1'] = page([], 1, 2);
    fetchMock.mockClear();
    more();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more tokens' })).toBeEnabled());
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps the loaded rows and offers the page again when it cannot be read', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [token(1)], pagination: { limit: 100, offset: 0, count: 1, total: 2 } });
    pages['/backup/bmr/tokens?limit=100&offset=1'] = () => makeJsonResponse({}, false);
    render(<RecoveryBootstrapTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more tokens' }));
    expect(await screen.findByTestId('recovery-tokens-error')).toHaveTextContent('Failed to load more recovery tokens');
    expect(rowIds()).toEqual(['token-1']);
    pages['/backup/bmr/tokens?limit=100&offset=1'] = () => makeJsonResponse({ data: [token(2)], pagination: { limit: 100, offset: 1, count: 1, total: 2 } });
    fireEvent.click(within(screen.getByTestId('recovery-tokens-error')).getByRole('button', { name: 'Retry' }));
    await screen.findByText('token-2', { selector: 'td p' });
    expect(screen.queryByTestId('recovery-tokens-error')).toBeNull();
  });

  it('says that the tokens could not be read, not that there are none', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({}, false);
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByTestId('recovery-tokens-error')).toHaveTextContent('Failed to load recovery tokens');
    expect(screen.queryByText('No recovery tokens found')).toBeNull();
    expect(screen.queryByText('No recovery tokens match the current filters.')).toBeNull();
  });

  it('says that bundles or boot media could not be read, and still shows the other list', async () => {
    pages['/backup/bmr/boot-media?limit=100'] = () => makeJsonResponse({}, false);
    pages['/backup/bmr/media?limit=100'] = () => makeJsonResponse({ data: [{ id: 'm1', tokenId: 'token-1', platform: 'linux', architecture: 'amd64', status: 'ready_signed', checksumSha256: 'bundle-sum' }] });
    render(<RecoveryBootstrapTab />);
    const failed = await screen.findByTestId('recovery-boot-media-error');
    expect(await screen.findByText('bundle-sum')).toBeTruthy();
    expect(screen.queryByText(/No bootable recovery media/)).toBeNull();
    pages['/backup/bmr/boot-media?limit=100'] = () => makeJsonResponse({ data: [] });
    pages['/backup/bmr/media?limit=100'] = () => makeJsonResponse({}, false);
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('recovery-bundles-error')).toBeTruthy();
    expect(screen.queryByText(/No recovery bundles have been created/)).toBeNull();
    expect(screen.queryByTestId('recovery-boot-media-error')).toBeNull();
  });

  it('names the device of a token made just now', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [] });
    pages['/backup/snapshots'] = () => makeJsonResponse({ data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', deviceName: 'SRV01', createdAt: '2026-03-28T09:10:00Z' }] });
    pages['/backup/bmr/tokens'] = () => makeJsonResponse({ id: 'token-7', token: 'brz_rec_x', deviceId: 'device-7', snapshotId: 'snapshot-1', restoreType: 'full', status: 'active' }, true, 201);
    render(<RecoveryBootstrapTab />);
    await createToken();
    const id = await screen.findByText('token-7', { selector: 'td p' });
    expect(id.closest('tr')).toHaveTextContent('SRV01');
  });

  it('says that the snapshots could not be read, and still lists the tokens', async () => {
    pages['/backup/snapshots'] = () => makeJsonResponse({}, false);
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByTestId('recovery-snapshots-error')).toHaveTextContent('Failed to load snapshots');
    expect(screen.queryByText('No snapshots available')).toBeNull();
    expect(await screen.findByText('token-1', { selector: 'td p' })).toBeTruthy();
  });

  it.each(['front desk', 'HOST-02'])('finds a token by the name of its device: %s (F35)', async (query) => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [token(1), token(2, { displayName: 'Front desk PC', hostname: 'host-02' })] });
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-2', { selector: 'td p' });
    fireEvent.change(search(), { target: { value: query } });
    expect(rowIds()).toEqual(['token-2']);
  });

  it.each(['revoked', 'bare metal'])('finds a token by what its row shows: %s (F35)', async (query) => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [token(1), { ...token(2), status: 'revoked', restoreType: 'bare_metal' }] });
    render(<RecoveryBootstrapTab />);
    const row = (await screen.findByText('token-2', { selector: 'td p' })).closest('tr')!;
    expect(row.textContent!.toLowerCase()).toContain(query);
    fireEvent.change(search(), { target: { value: query } });
    expect(rowIds()).toEqual(['token-2']);
  });

  it('shows the target of a token once it was read, and finds the token by it (F35)', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [token(1), token(2)] });
    // Only the answer for one token carries the target; the list does not.
    pages['/backup/bmr/tokens/token-2'] = () => makeJsonResponse({ ...token(2), targetConfig: { targetPaths: { '/home': '/restore/home' }, notes: 'Rack 4' } });
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-2', { selector: 'td p' });
    await press('token-2', 'Refresh');
    await waitFor(() => expect(rowOf('token-2')).toHaveTextContent('Target: /home \u2192 /restore/home, Rack 4'));
    for (const query of ['/restore/home', 'rack 4']) {
      fireEvent.change(search(), { target: { value: query } });
      expect(rowIds()).toEqual(['token-2']);
    }
  });

  it('shows the target of a token made just now (F35)', async () => {
    pages['/backup/snapshots'] = () => makeJsonResponse({ data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T09:10:00Z' }] });
    pages['/backup/bmr/tokens'] = () => makeJsonResponse({ id: 'token-7', token: 'brz_rec_x', deviceId: 'device-7', snapshotId: 'snapshot-1', restoreType: 'full', status: 'active' }, true, 201);
    render(<RecoveryBootstrapTab />);
    fireEvent.change(await screen.findByLabelText(/target config/i), { target: { value: '{"targetPaths":{"/home":"/restore/home"}}' } });
    await createToken();
    await screen.findByText('token-7', { selector: 'td p' });
    expect(rowOf('token-7')).toHaveTextContent('Target: /home → /restore/home');
  });

  it('keeps the question about a token while its revoke runs, and leaves it open when the server refuses', async () => {
    let answer!: (r: Response) => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (init?.method === 'DELETE'
      ? new Promise<Response>((resolve) => { answer = resolve; }) : base(input, init)));
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-1', { selector: 'td p' });
    await press('token-1', 'Revoke');
    await confirmRevoke();
    fireEvent.keyDown(screen.getByTestId('recovery-token-revoke-dialog'), { key: 'Escape' });
    expect(screen.getByTestId('recovery-token-revoke-dialog')).toBeInTheDocument();
    await act(async () => answer(makeJsonResponse({ error: 'no' }, false, 403)));
    expect(screen.getByTestId('recovery-token-revoke-dialog')).toHaveTextContent('token-1');
    expect(screen.getByText('token-1', { selector: 'td p' }).closest('tr')).toHaveTextContent('Active');
    // Answered, the question can be closed.
    fireEvent.keyDown(screen.getByTestId('recovery-token-revoke-dialog'), { key: 'Escape' });
    expect(screen.queryByTestId('recovery-token-revoke-dialog')).toBeNull();
  });

  /** Requests that wait for their answer, by method and address. */
  function hold() {
    const waiting = new Map<string, (r: Response) => void>();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const key = `${init?.method ?? 'GET'} ${String(input)}`;
      return key.startsWith('GET /backup/bmr/tokens/') || key.startsWith('DELETE ') || key.includes('/recover/authenticate')
        ? new Promise<Response>((resolve) => waiting.set(key, resolve)) : base(input, init);
    });
    return { waiting, answer: (key: string, body: unknown, ok = true) => act(async () => waiting.get(key)!(makeJsonResponse(body, ok))) };
  }
  const two = () => { pages['/backup/bmr/tokens?limit=100'] = page([token(1), token(2)], 0, 2); };

  it('does not show a revoked token as active when an older refresh answers last', async () => {
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-1', { selector: 'td p' });
    const { answer } = hold();
    await press('token-1', 'Refresh');
    await press('token-1', 'Revoke');
    await confirmRevoke();
    await answer('DELETE /backup/bmr/tokens/token-1', { id: 'token-1', status: 'revoked' });
    expect(rowOf('token-1')).toHaveTextContent('Revoked');
    await answer('GET /backup/bmr/tokens/token-1', token(1));
    expect(rowOf('token-1')).toHaveTextContent('Revoked');
    expect(rowOf('token-1')).not.toHaveTextContent('Active');
    // A refresh asked for after that is taken.
    await press('token-1', 'Refresh');
    await answer('GET /backup/bmr/tokens/token-1', { ...token(1), status: 'expired' });
    expect(rowOf('token-1')).toHaveTextContent('Expired');
  });

  it('counts a token made while the list was read', async () => {
    pages['/backup/snapshots'] = () => makeJsonResponse({ data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T09:10:00Z' }] });
    pages['/backup/bmr/tokens'] = () => makeJsonResponse({ ...token(7), token: 'brz_rec_x' }, true, 201);
    pages['/backup/bmr/tokens?limit=100'] = page([token(1)], 0, 3);
    render(<RecoveryBootstrapTab />);
    await screen.findByTestId('recovery-tokens-cut');
    let late!: (r: Response) => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === '/backup/bmr/tokens?limit=100&offset=1'
      ? new Promise<Response>((resolve) => { late = resolve; }) : base(input, init)));
    more();
    await createToken();
    await screen.findByText('token-7', { selector: 'td p' });
    pages['/backup/bmr/tokens?limit=100'] = page([token(7), token(1)], 0, 4);
    pages['/backup/bmr/tokens?limit=100&offset=2'] = page([token(2)], 2, 4);
    // This answer is from before: it does not know token-7, and token-3 is missing in it.
    await act(async () => late(page([token(2)], 1, 3)()));
    await waitFor(() => expect(screen.getByTestId('recovery-tokens-count')).toHaveTextContent('3 of 4 tokens loaded'));
  });

  it('does not take an older answer of the lookup by ID over a revoke', async () => {
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-1', { selector: 'td p' });
    const { answer } = hold();
    fireEvent.change(screen.getByLabelText('Token ID'), { target: { value: 'token-1' } });
    fireEvent.click(within(screen.getByTestId('recovery-token-lookup')).getByRole('button', { name: 'Load' }));
    await press('token-1', 'Revoke');
    await confirmRevoke();
    await answer('DELETE /backup/bmr/tokens/token-1', { id: 'token-1', status: 'revoked' });
    await answer('GET /backup/bmr/tokens/token-1', token(1));
    expect(rowOf('token-1')).toHaveTextContent('Revoked');
  });

  it('holds the buttons of a token by its own requests only', async () => {
    two();
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-2', { selector: 'td p' });
    const { answer } = hold();
    const held = (id: string) => itemOf(id, 'Refresh').disabled;
    await press('token-1', 'Refresh');
    expect(held('token-2')).toBe(false);
    await press('token-2', 'Refresh');
    await answer('GET /backup/bmr/tokens/token-2', token(2));
    expect(held('token-2')).toBe(false);
    expect(held('token-1')).toBe(true);
    await answer('GET /backup/bmr/tokens/token-1', token(1));
    expect(held('token-1')).toBe(false);
  });

  it('does not sign in with a token that was revoked while Preview checked it', async () => {
    pages['/backup/snapshots'] = () => makeJsonResponse({ data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T09:10:00Z' }] });
    pages['/backup/bmr/tokens'] = () => makeJsonResponse({ ...token(7), token: 'brz_rec_x' }, true, 201);
    render(<RecoveryBootstrapTab />);
    await createToken();
    await screen.findByText('token-7', { selector: 'td p' });
    const { answer, waiting } = hold();
    await press('token-7', 'Preview');
    await press('token-7', 'Revoke');
    await confirmRevoke();
    await answer('DELETE /backup/bmr/tokens/token-7', { id: 'token-7', status: 'revoked' });
    await answer('GET /backup/bmr/tokens/token-7', token(7));
    expect([...waiting.keys()].some((key) => key.includes('authenticate'))).toBe(false);
    expect(rowOf('token-7')).toHaveTextContent('Revoked');
  });

  it('keeps the bundles of a revoked token expired when an older read answers last', async () => {
    const bundle = { id: 'm1', tokenId: 'token-1', platform: 'linux', architecture: 'amd64', status: 'ready_signed', downloadPath: '/d' };
    pages['/backup/bmr/media?limit=100'] = () => makeJsonResponse({ data: [bundle] });
    pages['/backup/bmr/tokens/token-1'] = () => makeJsonResponse({ id: 'token-1', status: 'revoked' });
    pages['/backup/bmr/boot-media?limit=100'] = () => makeJsonResponse({}, false);
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByText('Ready, signed')).toBeInTheDocument();
    let late!: (r: Response) => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/backup/bmr/media')
      ? new Promise<Response>((resolve) => { late = resolve; }) : base(input, init)));
    fireEvent.click(within(screen.getByTestId('recovery-boot-media-error')).getByRole('button', { name: 'Retry' }));
    await press('token-1', 'Revoke');
    await confirmRevoke();
    await waitFor(() => expect(screen.queryByText('Ready, signed')).toBeNull());
    await act(async () => late(makeJsonResponse({ data: [bundle] })));
    expect(screen.queryByText('Ready, signed')).toBeNull();
  });

  it.each([
    ['revoked', { status: 'revoked' }, 'This token was revoked.'],
    ['expired', { status: 'expired' }, 'This token has expired.'],
    ['past its time', { expiresAt: '2026-01-01T00:00:00Z' }, 'This token has expired.'],
    ['used', { status: 'used', sessionStatus: 'completed' }, 'This token was used.'],
  ])('holds Preview and Create bundle of a token that is %s, and says why', async (_name, state, reason) => {
    pages['/backup/snapshots'] = () => makeJsonResponse({ data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T09:10:00Z' }] });
    // Made in this visit, so that its secret is known and Preview is there at all.
    pages['/backup/bmr/tokens'] = () => makeJsonResponse({ ...token(7), token: 'brz_rec_x', ...state }, true, 201);
    render(<RecoveryBootstrapTab />);
    await createToken();
    await screen.findByText('token-7', { selector: 'td p' });
    const preview = itemOf('token-7', 'Preview');
    expect(preview.disabled).toBe(true);
    expect(preview.text).toContain(reason);
    expect(screen.getByRole('button', { name: 'Preview bootstrap bundle' })).toBeDisabled();
    expect(screen.getByTestId('preview-unavailable-reason')).toHaveTextContent(reason);
    const bundle = screen.getByRole('button', { name: 'Create bundle' });
    expect(bundle).toBeDisabled();
    expect(bundle).toHaveAccessibleDescription(new RegExp(reason));
    expect(screen.getByTestId('recovery-bundle-blocked')).toHaveTextContent(reason);
  });

  it('holds Create bundle when the snapshot of the token is gone', async () => {
    pages['/backup/bmr/tokens?limit=100'] = page([{ ...token(1), snapshotId: null }], 0, 1);
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByTestId('recovery-bundle-blocked')).toHaveTextContent('The snapshot of this token no longer exists.');
    expect(screen.getByRole('button', { name: 'Create bundle' })).toBeDisabled();
  });

  describe('for a role', () => {
    const role = (...grants: [string, string][]) =>
      useAuthStore.setState({ user: { id: 'u1', permissions: grants.map(([resource, action]) => ({ resource, action })) } as never });
    beforeEach(() => {
      pages['/backup/snapshots'] = () => makeJsonResponse({ data: [{ id: 'snapshot-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T09:10:00Z' }] });
    });
    afterEach(() => useAuthStore.setState({ user: null }));
    const open = async () => {
      render(<RecoveryBootstrapTab />);
      await screen.findByText('token-1', { selector: 'td p' });
      await screen.findByRole('option', { name: /Nightly Snapshot/ });
      fireEvent.change(document.getElementById('recovery-bootstrap-snapshot')!, { target: { value: 'snapshot-1' } });
    };

    it('that may only read, holds what changes something and says why', async () => {
      role(['backup', 'read']);
      await open();
      const create = screen.getByRole('button', { name: 'Create token' });
      expect(create).toBeDisabled();
      expect(create).toHaveAccessibleDescription('Your role does not allow you to create recovery tokens.');
      expect(itemOf('token-1', 'Revoke')).toEqual({ disabled: true, text: 'RevokeYour role does not allow you to revoke recovery tokens.' });
      expect(screen.getByRole('button', { name: 'Create bundle' })).toBeDisabled();
      expect(screen.getByTestId('recovery-bundle-blocked')).toHaveTextContent('Your role does not allow you to create recovery bundles.');
      expect(itemOf('token-1', 'Refresh').disabled).toBe(false);
      const code = screen.getByRole('button', { name: 'Create recovery code' });
      expect(code).toBeDisabled();
      expect(code).toHaveAccessibleDescription('Your role does not allow you to create recovery codes.');
    });

    it('that may write backups but not run anything on devices, holds only the new token and the new code', async () => {
      role(['backup', 'read'], ['backup', 'write']);
      await open();
      expect(screen.getByRole('button', { name: 'Create token' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Create recovery code' })).toBeDisabled();
      expect(itemOf('token-1', 'Revoke').disabled).toBe(false);
      expect(screen.getByRole('button', { name: 'Create bundle' })).toBeEnabled();
    });

    it('that may do both, holds nothing', async () => {
      role(['backup', '*'], ['devices', 'execute']);
      await open();
      for (const name of ['Create token', 'Create recovery code', 'Create bundle']) expect(screen.getByRole('button', { name })).toBeEnabled();
      expect(itemOf('token-1', 'Revoke').disabled).toBe(false);
      expect(screen.queryByText(/Your role does not allow/)).toBeNull();
    });
  });

  describe('the restore type of a new token', () => {
    beforeEach(() => {
      pages['/backup/snapshots'] = () => makeJsonResponse({ data: [
        { id: 'whole', label: 'Whole machine', createdAt: '2026-03-28T09:10:00Z', bareMetalRestorable: true },
        { id: 'files', label: 'Files only', createdAt: '2026-03-28T09:10:00Z', bareMetalRestorable: false },
        { id: 'unknown', label: 'Not assessed', createdAt: '2026-03-28T09:10:00Z', bareMetalRestorable: null },
      ] });
    });
    const choose = async (id: string) => {
      await screen.findByRole('option', { name: /Files only/ });
      fireEvent.change(document.getElementById('recovery-bootstrap-snapshot')!, { target: { value: id } });
    };
    const create = () => screen.getByRole('button', { name: 'Create token' });

    it('starts as one that the chosen snapshot allows', async () => {
      render(<RecoveryBootstrapTab />);
      await choose('files');
      expect(restoreType()).toHaveValue('full');
      await choose('whole');
      expect(restoreType()).toHaveValue('bare_metal');
      await choose('unknown');
      expect(restoreType()).toHaveValue('full');
      fireEvent.click(create());
      await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body).includes('"restoreType":"full"'))).toBe(true));
    });

    it('stays the one the person chose, and says when the snapshot does not allow it', async () => {
      render(<RecoveryBootstrapTab />);
      await screen.findByRole('option', { name: /Files only/ });
      fireEvent.change(restoreType(), { target: { value: 'selective' } });
      await choose('whole');
      expect(restoreType()).toHaveValue('selective');
      expect(create()).toBeEnabled();
      fireEvent.change(restoreType(), { target: { value: 'bare_metal' } });
      expect(create()).toBeEnabled();
      await choose('files');
      expect(restoreType()).toHaveValue('bare_metal');
      expect(create()).toBeDisabled();
      expect(create()).toHaveAccessibleDescription(/not marked Bare-metal restorable. Choose Full or Selective/);
    });

    it('is named by the guidance at the top', async () => {
      render(<RecoveryBootstrapTab />);
      expect(await screen.findByTestId('recovery-way-token')).toHaveTextContent('Choose the restore type Full, or Selective for a part. Bare metal needs a snapshot marked Bare-metal restorable.');
    });
  });

  it('does not find a token by a word that its row does not show (F35)', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [{ ...token(1), restoreType: 'bare_metal' }] });
    render(<RecoveryBootstrapTab />);
    await screen.findByText('token-1', { selector: 'td p' });
    fireEvent.change(search(), { target: { value: 'bare_metal' } });
    expect(rowIds()).toEqual([]);
  });

  it('says beside the search that it covers only the loaded tokens (F35)', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [token(1)], pagination: { limit: 100, offset: 0, count: 1, total: 2 } });
    pages['/backup/bmr/tokens?limit=100&offset=1'] = () => makeJsonResponse({ data: [token(2)], pagination: { limit: 100, offset: 1, count: 1, total: 2 } });
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByTestId('recovery-search-cut')).toHaveTextContent('Search and filters only cover the tokens loaded so far');
    fireEvent.click(screen.getByRole('button', { name: 'Load more tokens' }));
    await screen.findByText('token-2', { selector: 'td p' });
    expect(screen.queryByTestId('recovery-search-cut')).toBeNull();
  });

  it('keeps a shown recovery code when the snapshots are read again and there are no tokens (F37)', async () => {
    pages['/backup/bmr/tokens?limit=100'] = () => makeJsonResponse({ data: [] });
    pages['/backup/snapshots'] = () => makeJsonResponse({}, false);
    pages['/backup/snapshots?bareMetalRestorable=true'] = () => makeJsonResponse({ data: [{ id: 's1', deviceId: 'device-1', label: 'Nightly', createdAt: '2026-03-28T10:00:00Z' }] });
    pages['/backup/bmr/recoveries?'] = () => makeJsonResponse({
      id: 'recovery-1', deviceId: 'device-1', snapshotId: 's1', identity: 'original', status: 'created',
      overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', code: 'ABC-DEF-GHJ',
    }, true, 201);
    render(<RecoveryBootstrapTab />);
    const failed = await screen.findByTestId('recovery-snapshots-error');
    const panel = within(screen.getByTestId('bare-metal-recovery-panel'));
    await panel.findByRole('option', { name: /Nightly/ });
    fireEvent.change(panel.getByLabelText('Snapshot'), { target: { value: 's1' } });
    fireEvent.click(panel.getByRole('button', { name: 'Create recovery code' }));
    await screen.findByText('ABC-DEF-GHJ');

    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => (String(input) === '/backup/snapshots'
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : pages[String(input)]?.() ?? makeJsonResponse({ data: [] })));
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(screen.getByText('ABC-DEF-GHJ')).toBeInTheDocument();
    await act(async () => answer(makeJsonResponse({ data: [] })));
    expect(screen.getByText('ABC-DEF-GHJ')).toBeInTheDocument();
  });
});

describe('RecoveryBootstrapTab: which way to rebuild a machine (F36)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input) => makeJsonResponse({
      data: String(input) === '/backup/bmr/boot-media?limit=100'
        ? [{ platform: 'linux', arch: 'amd64', version: '1.2.3', filename: 'breeze-recovery-linux-amd64.iso', downloadUrl: '/iso' }] : [],
    }));
  });

  it('says at the top which way fits which machine, under the names the two forms carry', async () => {
    render(<RecoveryBootstrapTab />);
    const guide = await screen.findByTestId('recovery-ways');
    const code = within(guide).getByTestId('recovery-way-code');
    expect(code).toHaveTextContent('Bare-metal recovery');
    expect(code).toHaveTextContent('Linux');
    const token = within(guide).getByTestId('recovery-way-token');
    expect(token).toHaveTextContent('Create recovery token');
    expect(token).toHaveTextContent(/Windows and macOS/);
    expect(token).toHaveTextContent(/Install the operating system first/);
    for (const name of ['Bare-metal recovery', 'Create recovery token']) {
      expect(guide.compareDocumentPosition(screen.getByRole('heading', { name })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('offers the recovery media to somebody who has made no token', async () => {
    render(<RecoveryBootstrapTab />);
    expect(await screen.findByText('breeze-recovery-linux-amd64.iso')).toBeInTheDocument();
    expect(screen.getByText(/Create or load a recovery token to inspect/)).toBeInTheDocument();
  });

  it('says that the server offers no media only once it has answered so', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => (String(input) === '/backup/bmr/boot-media?limit=100'
      ? new Promise<Response>((resolve) => { answer = resolve; }) : makeJsonResponse({ data: [] })));
    render(<RecoveryBootstrapTab />);
    const media = await screen.findByTestId('recovery-boot-media');
    expect(media).not.toHaveTextContent('No bootable recovery media');
    await act(async () => answer(makeJsonResponse({ data: [] })));
    expect(media).toHaveTextContent('No bootable recovery media is available on this server.');
  });

  it('says what the lookup by ID is for', async () => {
    render(<RecoveryBootstrapTab />);
    const lookup = await screen.findByTestId('recovery-token-lookup');
    expect(lookup).toHaveTextContent('not in the list');
    expect(lookup).toHaveTextContent('does not start a recovery');
  });
});

describe('RecoveryBootstrapTab token table device cell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '';
  });

  const serve = (deviceId: string | null, device?: Record<string, string> | null) =>
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/bmr/tokens?limit=100') {
        return makeJsonResponse({
          data: [{ id: 'token-row', deviceId, ...(device === undefined ? {} : { device }), snapshotId: 'snapshot-1', restoreType: 'full', status: 'active', createdAt: '2026-03-31T10:00:00Z', expiresAt: '2099-04-01T10:00:00Z' }],
        });
      }
      return makeJsonResponse({ data: [] });
    });

  const tokenRow = async () => (await screen.findByText('token-row', { selector: 'td p' })).closest('tr') as HTMLElement;

  it('links the token device to the device record', async () => {
    serve('device-1');
    render(<RecoveryBootstrapTab />);
    const link = within(await tokenRow()).getByRole('link', { name: 'device-1' });
    expect(link).toHaveAttribute('href', '/devices/device-1');
  });

  it('shows the device name, not its id, for a listed token with a device (#14316)', async () => {
    serve('device-1', { hostname: 'host-01', displayName: 'Front desk PC' });
    render(<RecoveryBootstrapTab />);
    const link = within(await tokenRow()).getByRole('link', { name: 'Front desk PC' });
    expect(link).toHaveAttribute('href', '/devices/device-1');
    expect(within(await tokenRow()).getByText('host-01')).toHaveAttribute('title', 'host-01');
  });

  it('falls back to the hostname when the device has no display name (#14316)', async () => {
    serve('device-1', { hostname: 'host-01' });
    render(<RecoveryBootstrapTab />);
    expect(within(await tokenRow()).getByRole('link', { name: 'host-01' })).toBeTruthy();
  });

  it('falls back to the id when the listed token has no visible device (#14316)', async () => {
    serve('device-1', null);
    render(<RecoveryBootstrapTab />);
    expect(within(await tokenRow()).getByRole('link', { name: 'device-1' })).toBeTruthy();
  });

  it('keeps the placeholder as plain text when the token has no device', async () => {
    serve(null);
    render(<RecoveryBootstrapTab />);
    const row = await tokenRow();
    expect(within(row).getByText('Not reported')).toBeTruthy();
    expect(within(row).queryByRole('link')).toBeNull();
  });
});
