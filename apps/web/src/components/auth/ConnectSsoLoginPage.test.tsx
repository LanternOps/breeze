import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const loginMock = vi.fn();

vi.mock('../../stores/auth', () => ({
  useAuthStore: Object.assign(
    (selector: (s: { login: ReturnType<typeof vi.fn> }) => unknown) => selector({ login: loginMock }),
    {},
  ),
  apiSsoLinkPending: vi.fn(),
  apiSsoLinkConfirm: vi.fn(),
  apiVerifyMFA: vi.fn(),
  apiVerifyPasskeyMFA: vi.fn(),
  apiSendSmsMfaCode: vi.fn(),
  fetchAndApplyPreferences: vi.fn(),
}));

vi.mock('../../lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

vi.mock('../../stores/featuresStore', () => ({
  waitForPartnerPreviews: vi.fn(async () => {}),
}));

import ConnectSsoLoginPage from './ConnectSsoLoginPage';
import { apiSsoLinkPending, apiSsoLinkConfirm, apiVerifyMFA } from '../../stores/auth';
import { navigateTo } from '../../lib/navigation';
import { waitForPartnerPreviews } from '../../stores/featuresStore';

const PENDING = { success: true as const, email: 'v@example.com', providerName: 'Acme IdP' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiSsoLinkPending).mockResolvedValue(PENDING);
});

async function submitPassword(password = 'hunter2!') {
  await waitFor(() => screen.getByTestId('connect-sso-password'));
  fireEvent.change(screen.getByTestId('connect-sso-password'), { target: { value: password } });
  fireEvent.click(screen.getByTestId('connect-sso-submit'));
}

describe('ConnectSsoLoginPage (#4067)', () => {
  it('describes the ceremony (account email) and completes login on password confirm', async () => {
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({
      state: 'complete',
      user: { id: 'u1', email: 'v@example.com', name: 'V' } as never,
      tokens: { accessToken: 'a', expiresInSeconds: 900 } as never,
      requiresSetup: false,
      redirectPath: '/dashboard',
    });

    render(<ConnectSsoLoginPage />);
    await submitPassword();

    await waitFor(() => expect(apiSsoLinkConfirm).toHaveBeenCalledWith('hunter2!'));
    expect((screen.getByTestId('connect-sso-email') as HTMLInputElement).value).toBe('v@example.com');
    await waitFor(() => expect(loginMock).toHaveBeenCalled());
    expect(navigateTo).toHaveBeenCalledWith('/dashboard');
  });

  // #13663: the requested page may be a partner's preview page, which the web server serves only
  // once the preview hint is written, so wait for the previews read as password sign-in does.
  it.each([
    ['/devices/compare', true],
    ['/', false],
  ])('going to %s, waits for the partner previews: %s', async (redirectPath, waits) => {
    const order: string[] = [];
    vi.mocked(waitForPartnerPreviews).mockImplementation(async () => { order.push('wait'); });
    vi.mocked(navigateTo).mockImplementation(async () => { order.push('navigate'); return 'hard'; });
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({
      state: 'complete',
      user: { id: 'u1', email: 'v@example.com', name: 'V' } as never,
      tokens: { accessToken: 'a', expiresInSeconds: 900 } as never,
      requiresSetup: false,
      redirectPath,
    });

    render(<ConnectSsoLoginPage />);
    await submitPassword();

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(redirectPath));
    expect(order).toEqual(waits ? ['wait', 'navigate'] : ['navigate']);
  });

  it('shows the expired state when the ceremony is gone (no cookie / TTL elapsed)', async () => {
    vi.mocked(apiSsoLinkPending).mockResolvedValue({ success: false, expired: true });

    render(<ConnectSsoLoginPage />);

    await waitFor(() => screen.getByTestId('connect-sso-expired'));
    expect(screen.getByTestId('connect-sso-back-to-login')).toHaveAttribute('href', '/login');
  });

  it('surfaces the generic error on a wrong password without navigating', async () => {
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({ state: 'failed', reason: 'other', error: 'Invalid email or password' });

    render(<ConnectSsoLoginPage />);
    await submitPassword('wrong');

    await waitFor(() => screen.getByTestId('connect-sso-error'));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(loginMock).not.toHaveBeenCalled();
  });

  it('hands off to the MFA step when confirm returns mfaRequired, then completes via mfa verify', async () => {
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({
      state: 'mfa',
      challenge: {
        tempToken: 'temp-1',
        primary: 'totp',
        methods: ['totp'],
        allowedMethods: { totp: true, sms: false, passkey: false },
        recoveryAvailable: false,
        phoneLast4: null,
      },
    });
    vi.mocked(apiVerifyMFA).mockResolvedValue({
      success: true,
      user: { id: 'u1', email: 'v@example.com', name: 'V' } as never,
      tokens: { accessToken: 'a', refreshToken: 'r', expiresInSeconds: 900 } as never,
      requiresSetup: false,
      redirectPath: '/dashboard',
    });

    render(<ConnectSsoLoginPage />);
    await submitPassword();

    // MFA form appears; the identity was NOT linked yet.
    await waitFor(() => screen.getByText(/verify your identity/i));
    expect(loginMock).not.toHaveBeenCalled();

    for (let i = 0; i < 6; i++) {
      fireEvent.change(screen.getByTestId(`mfa-digit-${i}`), { target: { value: String(i + 1) } });
    }
    fireEvent.click(screen.getByTestId('mfa-submit'));

    await waitFor(() => expect(apiVerifyMFA).toHaveBeenCalledWith('123456', 'temp-1', 'totp'));
    await waitFor(() => expect(loginMock).toHaveBeenCalled());
    expect(navigateTo).toHaveBeenCalledWith('/dashboard');
  });

  it('renders the retryable unavailable state (NOT expired) on a transient describe failure, and recovers on retry', async () => {
    vi.mocked(apiSsoLinkPending)
      .mockResolvedValueOnce({ success: false, expired: false, error: 'Network error' })
      .mockResolvedValueOnce(PENDING);

    render(<ConnectSsoLoginPage />);

    // A 503/429/network blip must NOT read as "expired" — that would send the
    // user on a needless full IdP round-trip while the record is still valid.
    await waitFor(() => screen.getByTestId('connect-sso-unavailable'));
    expect(screen.queryByTestId('connect-sso-expired')).toBeNull();

    fireEvent.click(screen.getByTestId('connect-sso-retry'));
    await waitFor(() => screen.getByTestId('connect-sso-form'));
    expect(apiSsoLinkPending).toHaveBeenCalledTimes(2);
  });

  it('shows translated copy for a completion failure instead of stranding the user on the MFA form', async () => {
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({ state: 'failed', reason: 'completion_failed' });

    render(<ConnectSsoLoginPage />);
    await submitPassword();

    await waitFor(() => screen.getByTestId('connect-sso-error'));
    expect(screen.getByTestId('connect-sso-error').textContent).toMatch(/could not be completed/i);
  });

  it('flips to the expired state when confirm reports the ceremony expired', async () => {
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({ state: 'failed', reason: 'expired' });

    render(<ConnectSsoLoginPage />);
    await submitPassword();

    await waitFor(() => screen.getByTestId('connect-sso-expired'));
  });

  it.each([
    ['the password was sent', async () => {
      vi.mocked(apiSsoLinkConfirm).mockResolvedValue({ state: 'failed', reason: 'expired' });
      render(<ConnectSsoLoginPage />);
      await screen.findByTestId('connect-sso-password');
      screen.getByTestId('connect-sso-submit').focus();
      await submitPassword();
    }],
    ['the code was sent', async () => {
      vi.mocked(apiSsoLinkConfirm).mockResolvedValue({
        state: 'mfa',
        challenge: { tempToken: 't', primary: 'totp', methods: ['totp'], phoneLast4: null, allowedMethods: { totp: true, sms: false, passkey: false } },
      } as never);
      vi.mocked(apiVerifyMFA).mockResolvedValue({ success: false, error: 'sso_link_expired' } as never);
      render(<ConnectSsoLoginPage />);
      await submitPassword();
      fireEvent.change(await screen.findByTestId('mfa-digit-0'), { target: { value: '123456' } });
      fireEvent.click(screen.getByTestId('mfa-submit'));
    }],
  ])('puts the focus on the heading when the link has expired after %s', async (_what, send) => {
    await send();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'This sign-in link has expired' })).toHaveFocus());
  });

  it('takes no focus when the link had expired before the page opened', async () => {
    vi.mocked(apiSsoLinkPending).mockResolvedValue({ success: false, expired: true } as never);
    render(<ConnectSsoLoginPage />);
    await screen.findByTestId('connect-sso-expired');
    expect(document.body).toHaveFocus();
  });

  it('has a heading while it checks the link', () => {
    vi.mocked(apiSsoLinkPending).mockReturnValue(new Promise(() => {}));
    render(<ConnectSsoLoginPage />);
    expect(screen.getByTestId('connect-sso-checking')).toContainElement(screen.getByRole('heading', { level: 1, name: 'Connect and sign in' }));
  });

  it('sends the password once, and the button keeps the focus while it waits', async () => {
    let answer: (result: Awaited<ReturnType<typeof apiSsoLinkConfirm>>) => void = () => {};
    vi.mocked(apiSsoLinkConfirm).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(<ConnectSsoLoginPage />);
    await screen.findByTestId('connect-sso-password');
    const button = screen.getByTestId('connect-sso-submit');
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByTestId('connect-sso-password'), { target: { value: 'hunter2!' } });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(apiSsoLinkConfirm).toHaveBeenCalledTimes(1);
    answer({ state: 'failed', reason: 'invalid', error: 'Invalid password' } as never);
    expect(await screen.findByText('Invalid password')).toBeInTheDocument();
    expect(button).not.toHaveAttribute('aria-disabled');
  });

  it('drops the error of one verification method when another one is picked', async () => {
    vi.mocked(apiSsoLinkConfirm).mockResolvedValue({
      state: 'mfa',
      challenge: {
        tempToken: 't', primary: 'totp', methods: ['totp', 'recovery'], phoneLast4: null,
        allowedMethods: { totp: true, sms: false, passkey: false },
      },
    } as never);
    vi.mocked(apiVerifyMFA).mockResolvedValue({ success: false, error: 'Invalid MFA code' } as never);
    render(<ConnectSsoLoginPage />);
    await submitPassword();
    const first = await screen.findByTestId('mfa-digit-0');
    fireEvent.change(first, { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('mfa-submit'));
    expect(await screen.findByText('Invalid MFA code')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('mfa-method-select'), { target: { value: 'recovery' } });
    expect(screen.getByTestId('mfa-recovery-code')).toBeInTheDocument();
    expect(screen.queryByText('Invalid MFA code')).not.toBeInTheDocument();
  });
});
