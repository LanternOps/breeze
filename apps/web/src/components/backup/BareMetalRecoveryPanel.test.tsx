import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import BareMetalRecoveryPanel from './BareMetalRecoveryPanel';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  restoreAccessTokenFromCookie: vi.fn(async () => true),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: { totp: true, sms: true, passkey: true }, phoneConfigured: false } })),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const SNAPSHOT_ID = 'snapshot-1';
const RECOVERY_ID = 'recovery-1';

// Fake timers are required to deterministically test the 10s poll interval,
// which also means testing-library's waitFor (setTimeout-based retries)
// cannot be used — flush() replaces it, matching the pattern already used by
// OrganizationsPage.merge.test.tsx in this codebase.
async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BareMetalRecoveryPanel', () => {
  it('carries no Beta badge of its own: the Recovery Bootstrap heading owns it', async () => {
    fetchMock.mockImplementation(async () => makeJsonResponse({ data: [] }));
    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.queryByTestId('maturity-badge-backup_bare_metal')).toBeNull();
  });

  it('marks incomplete snapshots and prevents bare-metal selection', async () => {
    fetchMock.mockImplementation(async (input) => makeJsonResponse({
      data: String(input).startsWith('/backup/snapshots?')
        ? [{ id: 'seed', label: 'Earlier', coverageKind: 'seed_checkpoint' }] : [],
    }));
    render(<BareMetalRecoveryPanel />);
    await flush();
    const partial = screen.getByRole('option', { name: /Earlier/ });
    expect(partial).toBeDisabled();
    expect(partial).toHaveTextContent('Incomplete backup');
  });

  it('creates a recovery and shows the formatted code', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        return makeJsonResponse({
          id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
          status: 'created', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          code: 'ABC-DEF-GHJ',
        }, true, 201);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
  });

  it('asks for confirmation before creating a recovery for a backup without an integrity attestation, then resubmits', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Confirm the restore.',
          code: 'STEP_UP_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'confirm',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
        return makeJsonResponse({
          id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
          status: 'created', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          code: 'ABC-DEF-GHJ',
        }, true, 201);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();
    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();

    expect(screen.getByTestId('unattested-restore-stepup')).toBeInTheDocument();
    expect(screen.queryByTestId('bare-metal-recovery-code')).toBeNull();
    fireEvent.click(screen.getByTestId('unattested-restore-stepup-confirm'));
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => String(url).startsWith('/backup/bmr/recoveries?') && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toEqual([
      { snapshotId: SNAPSHOT_ID, identity: 'original' },
      { snapshotId: SNAPSHOT_ID, identity: 'original', confirmUnattestedRestore: true },
    ]);
  });

  it('asks for a second factor before creating a recovery, then resubmits with the grant', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url === '/users/me') return makeJsonResponse({ mfaEnabled: true, mfaMethod: 'totp' });
      if (url === '/auth/passkeys') return makeJsonResponse([]);
      if (url === '/auth/mfa/step-up' && method === 'POST') return makeJsonResponse({ stepUpGrantId: 'grant-bmr' });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Confirm', code: 'MFA_STEP_UP_REQUIRED',
          stepUp: { operation: 'recovery_credential_mint', resource: { kind: 'bmr_recovery', snapshotId: SNAPSHOT_ID } },
        }, false, 403);
        return makeJsonResponse({
          id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
          status: 'created', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          code: 'ABC-DEF-GHJ',
        }, true, 201);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();
    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();

    expect(screen.queryByTestId('bare-metal-recovery-code')).toBeNull();
    fireEvent.change(screen.getByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => String(url).startsWith('/backup/bmr/recoveries?') && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toEqual([
      { snapshotId: SNAPSHOT_ID, identity: 'original' },
      { snapshotId: SNAPSHOT_ID, identity: 'original', secondFactorGrant: 'grant-bmr' },
    ]);
  });

  it('sends a user without a second factor to set one up, and Retry resubmits the recovery', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'enroll',
            reason: 'unattested_legacy',
            resource: { snapshotId: SNAPSHOT_ID, targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
        return makeJsonResponse({
          id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
          status: 'created', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          code: 'ABC-DEF-GHJ',
        }, true, 201);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();
    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();

    expect(screen.getByTestId('unattested-restore-stepup-enroll')).toHaveAttribute('href', '/settings/profile');
    expect(screen.queryByTestId('unattested-restore-stepup-confirm')).toBeNull();
    expect(screen.queryByTestId('bare-metal-recovery-create-error')).toBeNull();
    expect(screen.queryByTestId('bare-metal-recovery-code')).toBeNull();
    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => String(url).startsWith('/backup/bmr/recoveries?') && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies).toEqual([
      { snapshotId: SNAPSHOT_ID, identity: 'original' },
      { snapshotId: SNAPSHOT_ID, identity: 'original' },
    ]);
  });

  it('a Retry that fails keeps the set-up link and Retry visible; no recovery code is shown', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'enroll',
            reason: 'unattested_legacy',
            resource: { snapshotId: SNAPSHOT_ID, targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
        return makeJsonResponse({ error: 'A recovery is already open for this device.' }, false, 409);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();
    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();
    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));
    await flush();

    expect(posts).toBe(2);
    expect(screen.getByTestId('unattested-restore-stepup-enroll')).toHaveAttribute('href', '/settings/profile');
    expect(screen.getByTestId('unattested-restore-stepup-retry')).not.toBeDisabled();
    expect(screen.getByTestId('bare-metal-recovery-create-error')).toHaveTextContent('A recovery is already open for this device.');
    expect(screen.queryByTestId('bare-metal-recovery-code')).toBeNull();
  });

  it('formats the snapshot option timestamp with the app date format, not a raw US locale string (#6496)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-09-20T20:08:10.000Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    const option = screen.getByText(/Nightly Snapshot —/);
    expect(option.textContent).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}/);
    // Positive check too: prove the long format actually rendered, not just
    // that the old short-numeric format is absent (e.g. a blank/undefined
    // timestamp would also pass the negative-only assertion above).
    expect(option.textContent).toMatch(/[A-Z][a-z]{2} \d{1,2}, 2026/);
  });

  it("renders a refused create's reasons", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly Snapshot', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        return makeJsonResponse({ error: 'snapshot_not_bare_metal_restorable', reasons: ['LVM volumes are not supported'] }, false, 409);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();

    expect(screen.getByText('LVM volumes are not supported')).toBeInTheDocument();
  });

  it.each([true, false])('the snapshot of a recovery leads to the snapshot for a person who may read backups (%s)', async (mayRead) => {
    useAuthStore.setState({ user: { id: 'u1', permissions: mayRead ? [{ resource: 'backup', action: 'read' }] : [] } as never });
    fetchMock.mockImplementation(async (input) => makeJsonResponse({
      data: String(input).startsWith('/backup/snapshots?')
        ? [{ id: SNAPSHOT_ID, label: 'Nightly', createdAt: '2026-03-28T10:00:00Z', deviceId: 'device-1', deviceName: 'SRV-1' }]
        : [{ id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original', status: 'restoring', createdAt: '2026-08-30T00:00:00Z' }],
    }));
    render(<BareMetalRecoveryPanel />);
    await flush();
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(links.includes(`#snapshots&snapshot=${SNAPSHOT_ID}`)).toBe(mayRead);
    useAuthStore.setState({ user: null });
  });

  it("timeline reflects status: 'restoring'", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET' && url.includes('limit=20')) {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
            status: 'restoring', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-timeline-restoring')).toHaveClass('border-primary');
    expect(screen.getByTestId('bare-metal-recovery-timeline-validated')).not.toHaveClass('border-primary');
  });

  it('overdue: true shows the amber notice', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET' && url.includes('limit=20')) {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
            status: 'rebooted', overdue: true, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-overdue-notice')).toBeInTheDocument();
  });

  it('terminal checked_in stops polling', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET' && url.includes('limit=20')) {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
            status: 'checked_in', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();
    await flush();
    expect(screen.getByTestId('bare-metal-recovery-status')).toBeInTheDocument();

    const callCountAfterLoad = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callCountAfterLoad);
  });

  it('shows the file-index preparing status while fileIndex is not complete', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET' && url.includes('limit=20')) {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
            status: 'media_booted', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z',
            failureReason: null, fileIndexStatus: 'hydrating',
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-file-index-status')).toHaveTextContent(
      'Preparing file index for cross-snapshot references\u2026',
    );
  });

  it.each([
    ['failed', /could not be made/],
    ['none', /No verified file index has been made/],
    ['agent', /No verified file index has been made/],
  ])('does not claim to prepare an index that is %s (F15)', async (fileIndexStatus, text) => {
    fetchMock.mockImplementation(async (input) => makeJsonResponse({
      data: String(input).startsWith('/backup/bmr/recoveries?') ? [{
        id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original', status: 'created',
        overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null, fileIndexStatus,
      }] : [],
    }));
    render(<BareMetalRecoveryPanel />);
    await flush();
    const status = screen.getByTestId('bare-metal-recovery-file-index-status');
    expect(status).toHaveTextContent(text);
    expect(status).not.toHaveTextContent('Preparing');
    expect(status.querySelector('.animate-spin')).toBeNull();
  });

  describe('after a code is made (F37)', () => {
    const CODES = ['ABC-DEF-GHJ', 'KLM-NPQ-RST'];

    async function makeCode() {
      let made = 0;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if ((init as RequestInit | undefined)?.method === 'POST') {
          const n = made++;
          return makeJsonResponse({
            id: `recovery-${n + 1}`, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'new', status: 'created',
            overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null, code: CODES[n],
          }, true, 201);
        }
        if (url.startsWith('/backup/bmr/recoveries/')) {
          return makeJsonResponse({
            id: 'recovery-1', deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'new', status: 'media_booted',
            overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          });
        }
        return makeJsonResponse({
          data: url.startsWith('/backup/snapshots?')
            ? [{ id: SNAPSHOT_ID, deviceId: 'device-1', deviceName: 'SRV01', label: 'Nightly', createdAt: '2026-03-28T10:00:00Z' }] : [],
        });
      });
      render(<BareMetalRecoveryPanel />);
      await flush();
      await fillAndCreate();
    }

    async function fillAndCreate() {
      fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
      fireEvent.click(screen.getByLabelText(/New device/));
      fireEvent.click(screen.getByRole('button', { name: 'Create recovery code' }));
      await flush();
    }

    const next = () => screen.getByRole('button', { name: 'Close this code and create another' });

    it('keeps the code readable while the recovery goes on, and says that it is shown only once', async () => {
      await makeCode();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(screen.getByTestId('bare-metal-recovery-timeline-media_booted')).toHaveClass('border-primary');
      expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('ABC-DEF-GHJ');
      expect(screen.getByTestId('bare-metal-recovery-code-once')).toHaveTextContent('cannot show it again');
    });

    it('closes the code and starts the next one with an empty form', async () => {
      await makeCode();
      fireEvent.click(next());
      expect(screen.queryByText('ABC-DEF-GHJ')).toBeNull();
      expect(screen.getByLabelText('Snapshot')).toHaveValue('');
      expect(screen.getByLabelText('Snapshot')).toHaveFocus();
      expect(screen.getByLabelText(/Original device/)).toBeChecked();
      // How the first recovery goes on stays in view.
      expect(screen.getByTestId('bare-metal-recovery-status')).toBeInTheDocument();

      await fillAndCreate();
      expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('KLM-NPQ-RST');
      expect(screen.queryByText('ABC-DEF-GHJ')).toBeNull();
    });

    it('leaves the code in no storage, address or log', async () => {
      const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      await makeCode();
      fireEvent.click(next());
      const kept = JSON.stringify([
        { ...window.localStorage }, { ...window.sessionStorage }, window.location.href, window.history.state,
        logs.map((log) => log.mock.calls.map((call) => call.map(String))),
      ]);
      logs.forEach((log) => log.mockRestore());
      expect(kept).not.toContain('ABC-DEF-GHJ');
    });
  });

  it('names the device of each snapshot in the choice', async () => {
    fetchMock.mockImplementation(async (input) => makeJsonResponse({
      data: String(input).startsWith('/backup/snapshots?')
        ? [{ id: 's', label: 'Nightly', deviceName: 'SRV01', createdAt: '2026-03-28T10:00:00Z' }] : [],
    }));
    render(<BareMetalRecoveryPanel />);
    await flush();
    expect(screen.getByRole('option', { name: /SRV01 — Nightly — / })).toBeTruthy();
  });

  it('does not show the file-index status once fileIndexStatus is complete', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET' && url.includes('limit=20')) {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
            status: 'restoring', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z',
            failureReason: null, fileIndexStatus: 'complete',
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.queryByTestId('bare-metal-recovery-file-index-status')).not.toBeInTheDocument();
  });

  it('renders a snapshot_storage_identity_unknown create refusal reason', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') {
        return makeJsonResponse({ data: [{ id: SNAPSHOT_ID, deviceId: 'device-1', label: 'Nightly', createdAt: '2026-03-28T10:00:00Z' }] });
      }
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'POST') {
        return makeJsonResponse({
          error: 'snapshot_storage_identity_unknown',
          reasons: ["Breeze has not yet verified where this snapshot's files are stored. Wait for the next retention run or choose a newer full backup."],
        }, false, 409);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();
    fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: SNAPSHOT_ID } });
    fireEvent.click(screen.getByText('Create recovery code'));
    await flush();

    expect(screen.getByText(/has not yet verified where this snapshot's files are stored/)).toBeInTheDocument();
  });

  it("a 'completed' (new-identity) recovery ends the timeline on Completed, not Checked in (W08)", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'new',
            status: 'completed', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    const last = screen.getByTestId('bare-metal-recovery-timeline-checked_in');
    expect(last).toHaveTextContent('Completed');
    expect(last).toHaveClass('border-primary');
  });

  it('explains an empty restorable-snapshot list instead of showing a bare select (W08)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-no-snapshots')).toBeInTheDocument();
  });

  it('shows a load error, not the empty-snapshots hint, when the snapshot list fails to load (W08)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') return makeJsonResponse({}, false, 500);
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<BareMetalRecoveryPanel />);
    await flush();

    expect(screen.getByTestId('bare-metal-recovery-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('bare-metal-recovery-no-snapshots')).toBeNull();
  });

  it('a network failure loading snapshots also shows the load error (W08)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<BareMetalRecoveryPanel />);
    await flush();
    expect(screen.getByTestId('bare-metal-recovery-load-error')).toBeInTheDocument();
    err.mockRestore();
  });

  it("a 'checked_in' recovery still labels the last step Checked in (W08)", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/snapshots?') && method === 'GET') return makeJsonResponse({ data: [] });
      if (url.startsWith('/backup/bmr/recoveries?') && method === 'GET') {
        return makeJsonResponse({
          data: [{
            id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original',
            status: 'checked_in', overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null,
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });
    render(<BareMetalRecoveryPanel />);
    await flush();
    expect(screen.getByTestId('bare-metal-recovery-timeline-checked_in')).toHaveTextContent('Checked in');
  });

  describe('the last recovery names its device and its snapshot (F16)', () => {
    const recovery = (over: Record<string, unknown> = {}) => ({
      id: RECOVERY_ID, deviceId: 'device-1', snapshotId: SNAPSHOT_ID, identity: 'original', status: 'restoring',
      overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null, ...over,
    });
    const listed = { id: SNAPSHOT_ID, deviceId: 'device-1', deviceName: 'SRV01', label: 'Nightly', createdAt: '2026-09-20T20:08:10.000Z' };
    const other = { id: 'snapshot-2', deviceId: 'device-2', deviceName: 'SRV02', label: 'Other', createdAt: '2026-01-02T03:04:05.000Z' };
    const show = async (last: unknown, snapshots: unknown[] | null) => {
      fetchMock.mockImplementation(async (input) => (String(input).startsWith('/backup/snapshots?')
        ? makeJsonResponse(snapshots ? { data: snapshots } : { error: 'x' }, snapshots !== null)
        : makeJsonResponse({ data: [last] })));
      render(<BareMetalRecoveryPanel />);
      await flush();
      return screen.getByTestId('bare-metal-recovery-subject');
    };

    it('links the device and gives the time of its snapshot', async () => {
      const subject = await show(recovery(), [other, listed]);
      const link = screen.getByRole('link', { name: 'SRV01' });
      expect(subject).toContainElement(link);
      expect(link).toHaveAttribute('href', '/devices/device-1');
      expect(subject).toHaveTextContent(/Sep \d{1,2}, 2026/);
      expect(subject).not.toHaveTextContent('SRV02');
    });

    it('says that the snapshot is not in the list, and shows no other one', async () => {
      const subject = await show(recovery({ snapshotId: 'gone-snapshot' }), [listed, other]);
      expect(screen.getByRole('link', { name: 'SRV01' })).toHaveAttribute('href', '/devices/device-1');
      expect(subject).toHaveTextContent('not in the list of snapshots');
      expect(subject).not.toHaveTextContent('2026');
    });

    it('says that the time is not known when the list was not read', async () => {
      const subject = await show(recovery(), null);
      expect(subject).toHaveTextContent('could not be read');
      expect(screen.getByRole('link', { name: 'Device device-1' })).toHaveAttribute('href', '/devices/device-1');
    });

    it('says that a recovery names no snapshot', async () => {
      const subject = await show(recovery({ snapshotId: null }), [listed]);
      expect(subject).toHaveTextContent('does not name its snapshot');
      expect(subject).not.toHaveTextContent('2026');
    });

    it('names a device in every choice, also one without a name', async () => {
      await show(recovery(), [
        listed,
        { ...other, deviceName: null, deviceHostname: 'srv02.host' },
        { ...other, id: 'snapshot-3', label: 'Third', deviceName: null },
        { id: 'snapshot-4', label: 'Fourth', createdAt: other.createdAt },
      ]);
      expect(screen.getByRole('option', { name: /SRV01 — Nightly/ })).toBeTruthy();
      expect(screen.getByRole('option', { name: /srv02\.host — Other/ })).toBeTruthy();
      expect(screen.getByRole('option', { name: /srv02\.host — Third/ })).toBeTruthy();
      expect(screen.getByRole('option', { name: /Device not known — Fourth/ })).toBeTruthy();
    });
  });

  describe('a late answer (the recovery that is followed)', () => {
    const recovery = (id: string, n: number, over: Record<string, unknown> = {}) => ({
      id, deviceId: `device-${n}`, snapshotId: `snap-${n}`, identity: 'original', status: 'restoring',
      overdue: false, codeExpiresAt: '2026-03-28T10:15:00Z', failureReason: null, ...over,
    });
    const A = recovery('rec-a', 1);
    const B = recovery('rec-b', 2, { status: 'created' });
    const snapshots = [1, 2].map((n) => ({
      id: `snap-${n}`, deviceId: `device-${n}`, deviceName: n === 1 ? 'SERVER-A' : 'SERVER-B', label: 'Nightly', createdAt: `2026-0${n}-02T10:00:00Z`,
    }));
    let list: () => Promise<Response>;
    let one: (id: string) => Promise<Response>;
    const pending = () => {
      let resolve!: (r: Response) => void;
      return { promise: new Promise<Response>((r) => { resolve = r; }), resolve: (r: Response) => resolve(r) };
    };
    const readsOf = (id: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(`/backup/bmr/recoveries/${id}?`)).length;
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    const createB = async () => {
      fireEvent.change(screen.getByLabelText('Snapshot'), { target: { value: 'snap-2' } });
      fireEvent.click(screen.getByText('Create recovery code'));
      await flush();
      expect(screen.getByTestId('bare-metal-recovery-code')).toHaveTextContent('BBB-BBB-BBB');
    };
    beforeEach(() => {
      list = async () => makeJsonResponse({ data: [A] });
      one = async (id) => makeJsonResponse(id === 'rec-a' ? A : B);
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') return makeJsonResponse({ ...B, code: 'BBB-BBB-BBB' }, true, 201);
        if (url.startsWith('/backup/snapshots?')) return makeJsonResponse({ data: snapshots });
        const id = /recoveries\/([^?]+)/.exec(url)?.[1];
        return id ? one(id) : list();
      });
    });

    it('of the recovery before does not come back over the new one, and the new one is read next', async () => {
      const slow = pending();
      one = (id) => (id === 'rec-a' ? slow.promise : Promise.resolve(makeJsonResponse(B)));
      render(<BareMetalRecoveryPanel />);
      await flush();
      await tick();
      expect(readsOf('rec-a')).toBe(1);

      await createB();
      slow.resolve(makeJsonResponse(A));
      await flush();
      const subject = screen.getByTestId('bare-metal-recovery-subject');
      expect(subject).toHaveTextContent('SERVER-B');
      expect(subject).not.toHaveTextContent('SERVER-A');

      await tick();
      expect(readsOf('rec-b')).toBe(1);
      expect(readsOf('rec-a')).toBe(1);
    });

    it('of the first list does not come over a recovery that was created meanwhile', async () => {
      const slow = pending();
      let first = true;
      const served = fetchMock.getMockImplementation()!;
      // The snapshots are there, the recoveries of the re-read are slow.
      list = () => { const answer = first ? Promise.resolve(makeJsonResponse({ data: [] })) : slow.promise; first = false; return answer; };
      fetchMock.mockImplementation(served);
      const view = render(<BareMetalRecoveryPanel orgId="org-1" />);
      await flush();
      view.rerender(<BareMetalRecoveryPanel orgId="org-2" />);
      await flush();
      await createB();
      slow.resolve(makeJsonResponse({ data: [A] }));
      await flush();
      expect(screen.getByTestId('bare-metal-recovery-subject')).toHaveTextContent('SERVER-B');
    });
  });
});
