import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GRANT = '11111111-1111-4111-8111-111111111111';

const commitMfaEnrollmentIfCurrent = vi.fn(() => true);
const authState = {
  commitMfaEnrollmentIfCurrent,
  isAuthenticated: true,
  tokens: { accessToken: 'existing', expiresInSeconds: 900 },
  user: { id: 'user-1', email: 'user@example.com', name: 'User', mfaEnabled: false },
  sessionGeneration: 1,
};

vi.mock('../../stores/auth', () => ({
  AuthSessionExpiredError: class AuthSessionExpiredError extends Error {},
  AuthThrottledError: class AuthThrottledError extends Error {},
  AuthRefreshUnavailableError: class AuthRefreshUnavailableError extends Error {},
  apiEnableSmsMfa: vi.fn(),
  apiEnableTotpMfa: vi.fn(),
  apiEnrollPasskey: vi.fn(),
  apiGetMfaEnrollmentOptions: vi.fn(),
  fetchWithAuth: vi.fn(),
  restoreAccessTokenFromCookie: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (state: typeof authState) => unknown) => selector(authState),
    { getState: () => authState },
  ),
}));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/signOut', () => ({ signOutOfServer: vi.fn() }));
vi.mock('./MFASetupForm', () => ({
  default: ({ onSubmit, errorMessage }: { onSubmit: (code: string) => void; errorMessage?: string }) => (
    <>
      <button data-testid="confirm-totp" onClick={() => onSubmit('123456')}>Confirm TOTP</button>
      {errorMessage && <p data-testid="totp-form-error">{errorMessage}</p>}
    </>
  ),
}));

import ForcedMfaSetupPage from './ForcedMfaSetupPage';
import { apiEnableTotpMfa, apiEnrollPasskey, apiGetMfaEnrollmentOptions, fetchWithAuth } from '../../stores/auth';
import { signOutOfServer } from '../../lib/signOut';
import { navigateTo } from '../../lib/navigation';
import { readSsoReauthGrant, SSO_REAUTH_GRANT_KEY, stashSsoReauthGrant } from '../../lib/ssoReauthGrant';

const replacement = {
  success: true as const,
  recoveryCodes: ['RC-ONE', 'RC-TWO'],
  tokens: { accessToken: 'replacement', expiresInSeconds: 900 },
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const options = (over: Record<string, unknown> = {}) => ({
  success: true as const,
  options: {
    allowedMethods: { totp: true, sms: true, passkey: true },
    phoneConfigured: true,
    hasPassword: false,
    mfaEnrollmentRequired: true,
    ...over,
  },
});

const originalLocation = window.location;
const assign = vi.fn();
/** jsdom cannot navigate; everything but assign() stays the live location. */
function stubAssign() {
  Object.defineProperty(window, 'location', {
    configurable: true,
    // An empty target: a proxy may not replace jsdom's own fixed `assign`.
    value: new Proxy({}, {
      get: (_target, key) => {
        if (key === 'assign') return assign;
        const value = Reflect.get(originalLocation, key, originalLocation);
        return typeof value === 'function' ? value.bind(originalLocation) : value;
      },
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/auth/mfa/setup?forced=1');
  vi.mocked(apiGetMfaEnrollmentOptions).mockResolvedValue(options());
  vi.mocked(fetchWithAuth).mockImplementation(async () => json({ qrCodeDataUrl: 'data:,qr', secret: 'S' }));
  stubAssign();
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('ForcedMfaSetupPage for an account without a password', () => {
  it('asks for a verification at the identity provider, never for a password', async () => {
    render(<ForcedMfaSetupPage />);
    expect(await screen.findByTestId('forced-mfa-sso-verify')).toBeEnabled();
    expect(screen.getByTestId('forced-mfa-sign-out')).toBeEnabled();
    expect(screen.queryByLabelText(/current password/i)).not.toBeInTheDocument();
    // No trip starts by itself: a failing provider must never become a loop.
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('starts the round trip for this page and goes to the provider', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ authUrl: 'https://idp.example/authorize' }));
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByTestId('forced-mfa-sso-verify'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.example/authorize'));
    expect(fetchWithAuth).toHaveBeenCalledWith('/sso/reauth/start', {
      method: 'POST',
      body: JSON.stringify({ returnTo: 'mfa_enrollment' }),
    });
  });

  it('enrolls an authenticator app with the returned proof', async () => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    vi.mocked(apiEnableTotpMfa).mockResolvedValue(replacement);
    render(<ForcedMfaSetupPage />);

    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }));
    expect(window.location.hash).toBe('');
    fireEvent.click(await screen.findByTestId('confirm-totp'));

    expect(await screen.findByTestId('enrollment-recovery-codes')).toHaveTextContent('RC-ONE');
    expect(fetchWithAuth).toHaveBeenCalledWith('/auth/mfa/setup', {
      method: 'POST', body: JSON.stringify({ ssoReauthGrantId: GRANT }),
    });
    expect(apiEnableTotpMfa).toHaveBeenCalledWith('123456', { ssoReauthGrantId: GRANT });
    expect(sessionStorage.getItem(SSO_REAUTH_GRANT_KEY)).toBeNull();
  });

  it('enrolls a passkey with the returned proof', async () => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    vi.mocked(apiEnrollPasskey).mockResolvedValue(replacement);
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByTestId('enroll-method-passkey'));
    // Text messages take the password on the server, so they are not offered.
    expect(screen.queryByTestId('enroll-method-sms')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }));
    await screen.findByTestId('enrollment-recovery-codes');
    expect(apiEnrollPasskey).toHaveBeenCalledWith({ ssoReauthGrantId: GRANT });
  });

  it('says that enrollment is required after the deadline, also when the return address does not', async () => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    render(<ForcedMfaSetupPage />);
    expect(await screen.findByTestId('forced-mfa-banner')).toBeInTheDocument();
  });

  it('keeps the proof across a reload, for this page only', async () => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    const first = render(<ForcedMfaSetupPage />);
    await screen.findByTestId('enroll-method-totp');
    first.unmount();
    expect(readSsoReauthGrant('user-1')).toEqual({ grantId: GRANT, intent: 'mfa_enrollment' });

    render(<ForcedMfaSetupPage />);
    expect(await screen.findByTestId('enroll-method-totp')).toBeInTheDocument();
  });

  it('does not pick up a proof the profile page is holding', async () => {
    stashSsoReauthGrant(GRANT, 'delete_passkey', 'user-1');
    render(<ForcedMfaSetupPage />);
    expect(await screen.findByTestId('forced-mfa-sso-verify')).toBeInTheDocument();
    expect(readSsoReauthGrant('user-1')).not.toBeNull();
  });

  it.each([
    ['setup', 'enrollment_grant_expired'],
    ['enable', 'enrollment_grant_expired'],
    ['enable', 'enrollment_proof_required'],
  ])('goes back to the verification when %s answers %s', async (where, code) => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    if (where === 'setup') {
      vi.mocked(fetchWithAuth).mockResolvedValue(json({ error: 'expired', code }, 400));
    } else {
      vi.mocked(apiEnableTotpMfa).mockResolvedValue({ success: false, error: 'expired', code });
    }
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }));
    if (where === 'enable') fireEvent.click(await screen.findByTestId('confirm-totp'));

    expect(await screen.findByTestId('forced-mfa-sso-verify')).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/verification has expired/i);
    expect(sessionStorage.getItem(SSO_REAUTH_GRANT_KEY)).toBeNull();
  });

  it('keeps the proof when only the code was wrong', async () => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    vi.mocked(apiEnableTotpMfa).mockResolvedValue({ success: false, error: 'Invalid MFA code', code: 'mfa_code_invalid' });
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }));
    fireEvent.click(await screen.findByTestId('confirm-totp'));
    expect(await screen.findByTestId('totp-form-error')).toHaveTextContent('Invalid MFA code');
  });

  it.each([
    ['provider_refused', /did not confirm/i],
    ['reauth_failed', /may be unavailable/i],
    ['reauth_expired', /took too long/i],
    ['domain_not_allowed', /email domain/i],
    ['identity_mismatch', /not the one linked/i],
    ['something_new', /could not verify/i],
  ])('explains %s once, with a retry and a sign-out', async (code, text) => {
    window.history.replaceState(null, '', `/auth/mfa/setup?ssoReauthError=${code}`);
    render(<ForcedMfaSetupPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByTestId('forced-mfa-sso-verify')).toBeEnabled();
    expect(screen.getByTestId('forced-mfa-sign-out')).toBeEnabled();
    expect(window.location.search).toBe('');
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it.each([
    [429, /too many attempts/i],
    [404, /ask your administrator/i],
    [503, /could not start/i],
  ])('explains a start that answers %s and allows another try', async (status, text) => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ error: 'server text' }, status));
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByTestId('forced-mfa-sso-verify'));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByTestId('forced-mfa-sso-verify')).toBeEnabled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('is usable again when the browser comes back from an unreachable provider', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ authUrl: 'https://idp.example/authorize' }));
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByTestId('forced-mfa-sso-verify'));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(screen.getByTestId('forced-mfa-sso-verify')).toBeDisabled();
    act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    expect(screen.getByTestId('forced-mfa-sso-verify')).toBeEnabled();
  });

  it('signs out', async () => {
    vi.mocked(signOutOfServer).mockResolvedValue({ kind: 'complete' });
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByTestId('forced-mfa-sign-out'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it('says when the server did not confirm the sign-out', async () => {
    vi.mocked(signOutOfServer).mockResolvedValue({ kind: 'partial', message: 'x' });
    render(<ForcedMfaSetupPage />);
    fireEvent.click(await screen.findByTestId('forced-mfa-sign-out'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be confirmed/i);
    fireEvent.click(screen.getByTestId('forced-mfa-go-to-login'));
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
  });
});

describe('ForcedMfaSetupPage when the account has a password', () => {
  it('asks for the password and ignores a returned proof', async () => {
    window.history.replaceState(null, '', `/auth/mfa/setup#ssoReauthGrant=${GRANT}`);
    vi.mocked(apiGetMfaEnrollmentOptions).mockResolvedValue(options({ hasPassword: true }));
    render(<ForcedMfaSetupPage />);
    expect(await screen.findByLabelText(/current password/i)).toBeInTheDocument();
    expect(screen.queryByTestId('forced-mfa-sso-verify')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/current password/i), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/auth/mfa/setup', {
      method: 'POST', body: JSON.stringify({ currentPassword: 'pw' }),
    }));
  });

  it('says why when a password was set during the trip', async () => {
    window.history.replaceState(null, '', '/auth/mfa/setup?ssoReauthError=password_set');
    vi.mocked(apiGetMfaEnrollmentOptions).mockResolvedValue(options({ hasPassword: true }));
    render(<ForcedMfaSetupPage />);
    expect(await screen.findByLabelText(/current password/i)).toBeInTheDocument();
    expect(screen.getByText(/now has a password/i)).toBeInTheDocument();
  });
});
