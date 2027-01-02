import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuthMock, runActionMock } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(),
  runActionMock: vi.fn(),
}));

const { auth } = vi.hoisted(() => ({ auth: { user: { permissions: [{ resource: 'devices', action: 'execute' }] } } }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: fetchWithAuthMock,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(auth),
}));
vi.mock('@/lib/runAction', () => ({
  runAction: runActionMock,
  handleActionError: vi.fn(),
  ActionError: class ActionError extends Error {},
}));

import { confirmLeave } from '@/lib/unsavedWork';
import RecoveryKeysPanel from './RecoveryKeysPanel';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const KEY_ID = '33333333-3333-4333-8333-333333333333';

const listPayload = {
  data: {
    device: { id: DEVICE_ID, hostname: 'PC-01', os: 'windows' },
    keys: [{
      id: KEY_ID, keyType: 'bitlocker_recovery_password', volumeMount: 'C:',
      protectorId: 'p-1', status: 'active', escrowedAt: '2026-07-01T00:00:00Z', supersededAt: null,
    }],
    accessHistory: [],
  },
};

function mockList() {
  fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => listPayload });
}

describe('RecoveryKeysPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user.permissions = [{ resource: 'devices', action: 'execute' }];
  });

  it('lists escrowed keys without key material', async () => {
    mockList();
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByText('C:')).toBeTruthy());
    expect(screen.getByText(/BitLocker/i)).toBeTruthy();
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      `/security/encryption/devices/${DEVICE_ID}/recovery-keys`,
      expect.anything()
    );
  });

  it('reveals a key on demand via the reveal endpoint', async () => {
    mockList();
    runActionMock.mockResolvedValue('111111-222222-333333-444444-555555-666666-777777-888888');
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByText('C:')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /reveal/i }));
    await waitFor(() =>
      expect(screen.getByText('111111-222222-333333-444444-555555-666666-777777-888888')).toBeTruthy()
    );
    expect(runActionMock).toHaveBeenCalledTimes(1);
  });

  it('shows the empty state when no keys are escrowed', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { device: { id: DEVICE_ID, hostname: 'PC-01', os: 'linux' }, keys: [], accessHistory: [] } }),
    });
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByText(/no recovery keys escrowed/i)).toBeTruthy());
  });

  it('shows the user display name and a translated action in recent access', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          ...listPayload.data,
          accessHistory: [
            { id: 'e1', keyId: KEY_ID, userEmail: 'admin@example.com', userName: 'Ada Admin', action: 'revealed', createdAt: '2026-07-02T00:00:00Z' },
            { id: 'e2', keyId: KEY_ID, userEmail: 'other@example.com', userName: null, action: 'revealed', createdAt: '2026-07-03T00:00:00Z' },
          ],
        },
      }),
    });
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByTestId('recovery-access-e1')).toBeTruthy());
    const named = screen.getByTestId('recovery-access-e1').textContent ?? '';
    expect(named).toContain('Ada Admin');
    expect(named).not.toContain('admin@example.com');
    expect(named).toContain('revealed the key');
    expect(screen.getByTestId('recovery-access-e2').textContent).toContain('other@example.com');
  });

  it('rotate on Windows sends the chosen escrowed volume', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          ...listPayload.data,
          keys: [
            ...listPayload.data.keys,
            { id: 'k2', keyType: 'bitlocker_recovery_password', volumeMount: 'D:', protectorId: 'p-2', status: 'active', escrowedAt: '2026-07-01T00:00:00Z', supersededAt: null },
            { id: 'k3', keyType: 'bitlocker_recovery_password', volumeMount: 'E:', protectorId: 'p-3', status: 'superseded', escrowedAt: '2026-06-01T00:00:00Z', supersededAt: '2026-07-01T00:00:00Z' },
          ],
        },
      }),
    });
    runActionMock.mockResolvedValue(undefined);
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByTestId('recovery-rotate-open')).toBeTruthy());
    fireEvent.click(screen.getByTestId('recovery-rotate-open'));
    const select = screen.getByTestId('recovery-rotate-volume') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['C:', 'D:']);
    fireEvent.change(select, { target: { value: 'D:' } });
    fireEvent.click(screen.getByTestId('recovery-rotate-confirm'));
    await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
    await runActionMock.mock.calls[0]![0].request();
    const [, init] = fetchWithAuthMock.mock.calls.at(-1)!;
    expect(JSON.parse(init.body)).toEqual({ volumeMount: 'D:' });
  });

  it('disables rotate on Windows when no volume has an active escrowed key', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { ...listPayload.data, keys: [{ ...listPayload.data.keys[0], status: 'superseded' }] },
      }),
    });
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByTestId('recovery-rotate-open')).toBeTruthy());
    expect((screen.getByTestId('recovery-rotate-open') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('recovery-rotate-open')).toHaveAccessibleDescription(/active recovery key of this device/);
    // The key's state in words.
    expect(screen.getByTestId(`recovery-key-${KEY_ID}`)).toHaveTextContent('Replaced');
  });

  it('shows a replaced key as readable as an active one: it may be the one a disk still has', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { ...listPayload.data, keys: [{ ...listPayload.data.keys[0], status: 'superseded' }] },
      }),
    });
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    const row = await screen.findByTestId(`recovery-key-${KEY_ID}`);
    for (let at: HTMLElement | null = screen.getByTestId(`recovery-key-reveal-${KEY_ID}`); at; at = at.parentElement) {
      expect(at.className).not.toMatch(/(^|\s)opacity-/);
    }
    // The badge is what tells it apart.
    expectReadable('badge', within(row).getByText('Replaced').className, [], PANE_BASES);
  });

  it('offers neither Rotate nor Collect to a user who may not run things on the device', async () => {
    auth.user.permissions = [{ resource: 'devices', action: 'read' }];
    mockList();
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await screen.findByTestId('recovery-keys-panel');
    expect(screen.queryByTestId('recovery-rotate-open')).toBeNull();
    expect(screen.queryByTestId('recovery-collect')).toBeNull();
  });

  it('on a Mac asks in a dialog that names the device and its fields, says what is missing, and keeps what was typed when the request fails', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { ...listPayload.data, device: { id: DEVICE_ID, hostname: 'MAC-01', os: 'macos' }, keys: [] } }),
    });
    runActionMock.mockRejectedValue(new Error('down'));
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByTestId('recovery-rotate-open'));
    const dialog = await screen.findByRole('dialog', { name: 'Rotate recovery key' });
    expect(dialog).toHaveTextContent('MAC-01');
    const confirm = within(dialog).getByTestId('recovery-rotate-confirm');
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveAccessibleDescription('Enter the FileVault username and password, or the current recovery key.');
    fireEvent.change(within(dialog).getByLabelText('FileVault username'), { target: { value: 'someone' } });
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: 'a-password' } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(within(dialog).getByLabelText('FileVault username')).toHaveValue('someone');
    // It is asked about before it is dropped, and it is gone afterwards.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByTestId('recovery-rotate-open'));
    expect(screen.getByLabelText('FileVault username')).toHaveValue('');
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('on a Mac holds the page while the dialog has typed text, and asks nothing without it', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: { ...listPayload.data, device: { id: DEVICE_ID, hostname: 'MAC-01', os: 'macos' }, keys: [] } }),
    });
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    fireEvent.click(await screen.findByTestId('recovery-rotate-open'));
    expect(confirmLeave()).toBe(true);
    fireEvent.click(screen.getByTestId('recovery-rotate-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('recovery-rotate-open'));
    fireEvent.change(screen.getByLabelText('Current recovery key'), { target: { value: 'ABCD' } });
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('recovery-rotate-cancel'));
    expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
    leave.mockRestore();
  });
});
