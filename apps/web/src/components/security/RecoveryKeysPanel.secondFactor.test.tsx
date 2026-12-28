import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock, restoreAccessTokenFromCookie: vi.fn(async () => true),
  registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: { totp: true, sms: true, passkey: true }, phoneConfigured: false } })) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock, restoreAccessTokenFromCookie: vi.fn(async () => true),
  registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  apiGetMfaEnrollmentOptions: vi.fn(async () => ({ success: true, options: { allowedMethods: { totp: true, sms: true, passkey: true }, phoneConfigured: false } })) }));

import RecoveryKeysPanel from './RecoveryKeysPanel';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const KEY_ID = '33333333-3333-4333-8333-333333333333';
const PLAINTEXT = '111111-222222-333333-444444-555555-666666-777777-888888';
const REVEAL_URL = `/security/encryption/devices/${DEVICE_ID}/recovery-keys/${KEY_ID}/reveal`;

const json = (payload: unknown, status = 200) => ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const listPayload = {
  data: {
    device: { id: DEVICE_ID, hostname: 'PC-01', os: 'windows' },
    keys: [{ id: KEY_ID, keyType: 'bitlocker_recovery_password', volumeMount: 'C:', protectorId: 'p-1', status: 'active', escrowedAt: '2026-07-01T00:00:00Z', supersededAt: null }],
    accessHistory: [],
  },
};

describe('RecoveryKeysPanel second-factor confirmation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks for a second factor when the server requires one, then reveals with the grant', async () => {
    let reveals = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === REVEAL_URL) {
        reveals += 1;
        if (reveals === 1) {
          return json({
            error: 'Confirm', code: 'MFA_STEP_UP_REQUIRED',
            stepUp: { operation: 'recovery_key_reveal', resource: { deviceId: DEVICE_ID, keyId: KEY_ID } },
          }, 403);
        }
        return json({ data: { id: KEY_ID, recoveryKey: PLAINTEXT } });
      }
      if (url === '/users/me') return json({ mfaEnabled: true, mfaMethod: 'totp' });
      if (url === '/auth/passkeys') return json([]);
      if (url === '/auth/mfa/step-up' && init?.method === 'POST') return json({ stepUpGrantId: '99999999-9999-4999-8999-999999999999' });
      return json(listPayload);
    });

    render(<RecoveryKeysPanel deviceId={DEVICE_ID} />);
    await waitFor(() => expect(screen.getByText('C:')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /reveal/i }));

    fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));

    await waitFor(() => expect(screen.getByText(PLAINTEXT)).toBeTruthy());
    const mint = fetchWithAuthMock.mock.calls.find(([url]) => url === '/auth/mfa/step-up');
    expect(JSON.parse(String(mint![1].body))).toEqual({
      method: 'totp', code: '123456', operation: 'recovery_key_reveal', resource: { deviceId: DEVICE_ID, keyId: KEY_ID },
    });
    const revealCalls = fetchWithAuthMock.mock.calls.filter(([url]) => url === REVEAL_URL);
    expect(revealCalls[0]![1].body).toBeUndefined();
    expect(JSON.parse(String(revealCalls[1]![1].body))).toEqual({ secondFactorGrant: '99999999-9999-4999-8999-999999999999' });
  });
});
