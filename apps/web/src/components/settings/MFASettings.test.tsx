import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import MFASettings from './MFASettings';

/**
 * #4018 review finding 7: the SSO enrollment road's terminal write needs the
 * single-use grant, and the component must not issue the request without one.
 *
 * Pinned HERE rather than through ProfilePage because ProfilePage cannot
 * currently produce the state: it sets `ssoSetupReady` and `ssoReauthGrantId`
 * in the same mount effect and clears them together, and the passwordless
 * confirm-identity view's only action is a full-page navigation to the IdP.
 * MFASettings takes the two as INDEPENDENT props, so the combination is one a
 * caller can hand it — and the component owes a sane answer either way rather
 * than posting a proofless request and rendering the 401 on a screen with no
 * password field and no re-verify button.
 */
describe('MFASettings — passwordless enrollment with no re-auth grant', () => {
  const baseProps = {
    enabled: false,
    hasPassword: false,
    ssoSetupReady: true,
    qrCodeDataUrl: 'data:image/png;base64,abc',
  } as const;

  function fillCode() {
    const digits = document.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]');
    expect(digits.length).toBe(6);
    digits.forEach((input, index) => {
      fireEvent.change(input, { target: { value: String(index + 1) } });
    });
  }

  it('offers IdP re-verification instead of Verify, and never calls onEnable', async () => {
    const onEnable = vi.fn();
    const onSsoReauth = vi.fn();

    render(
      <MFASettings
        {...baseProps}
        ssoReauthGrantAvailable={false}
        onEnable={onEnable}
        onSsoReauth={onSsoReauth}
      />
    );

    await screen.findByText(/Set up authenticator/i);
    fillCode();

    expect(screen.getByTestId('mfa-sso-grant-lost')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Verify and enable/i })).toBeNull();

    fireEvent.click(screen.getByTestId('mfa-sso-reauth-retry'));

    await waitFor(() => expect(onSsoReauth).toHaveBeenCalledTimes(1));
    expect(onEnable).not.toHaveBeenCalled();
  });

  it('keeps the ordinary Verify button when the grant IS available', async () => {
    const onEnable = vi.fn();

    render(
      <MFASettings {...baseProps} ssoReauthGrantAvailable onEnable={onEnable} />
    );

    await screen.findByText(/Set up authenticator/i);
    fillCode();

    expect(screen.queryByTestId('mfa-sso-grant-lost')).toBeNull();
    expect(screen.queryByTestId('mfa-sso-reauth-retry')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Verify and enable/i }));

    // A passwordless account sends no password — the parent attaches the grant.
    await waitFor(() => expect(onEnable).toHaveBeenCalledWith('123456', ''));
  });

  // The prop defaults to true so the password road and any caller that predates
  // it are untouched: a password account must never see the SSO CTA.
  it('leaves a password account alone', async () => {
    const onEnable = vi.fn();

    render(
      <MFASettings
        enabled={false}
        hasPassword
        ssoSetupReady
        qrCodeDataUrl="data:image/png;base64,abc"
        onEnable={onEnable}
      />
    );

    await screen.findByText(/Set up authenticator/i);
    fillCode();

    expect(screen.queryByTestId('mfa-sso-grant-lost')).toBeNull();
    expect(screen.getByRole('button', { name: /Verify and enable/i })).toBeTruthy();
  });
});

describe('MFASettings — text messages as the second factor', () => {
  it('draws the phone row as enabled, with the digits of the phone, also without a policy answer', () => {
    render(<MFASettings enabled mfaMethod="sms" phoneLast4="4567" />);
    expect(screen.getByText('SMS codes')).toBeTruthy();
    expect(screen.getByText(/4567/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disable' })).toBeTruthy();
  });

  it('can ask for the code that turning it off needs', () => {
    const send = vi.fn();
    render(<MFASettings enabled mfaMethod="sms" phoneLast4="4567" onSendRecoveryStepUpCode={send} />);
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('mfa-disable-send-sms'));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('says why it cannot be turned off here when the policy refuses SMS codes', () => {
    render(<MFASettings enabled mfaMethod="sms" phoneLast4="4567" smsDisallowed />);
    expect(screen.getByTestId('mfa-sms-not-allowed')).toHaveTextContent(/administrator/);
    expect(screen.queryByRole('button', { name: 'Disable' })).toBeNull();
  });

  it('names no digits while they are not known', () => {
    const { unmount } = render(<MFASettings enabled mfaMethod="sms" />);
    expect(screen.getByText('SMS codes are sent to your verified phone.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\*{2,}|ending in/);
    unmount();

    render(<MFASettings enabled={false} smsAllowed phoneVerified />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Enable' }).at(-1)!);
    expect(screen.getByText('SMS codes will be sent to your verified phone.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\*{2,}|ending in/);
  });

  it('says what to remove first when there are passkeys too, in place of the button', () => {
    render(<MFASettings enabled mfaMethod="sms" phoneLast4="4567" passkeyCount={2} />);
    expect(screen.getByTestId('mfa-sms-passkeys-first')).toHaveTextContent(/Remove your passkeys/);
    expect(screen.queryByRole('button', { name: 'Disable' })).toBeNull();
  });

  it('shows no phone row to somebody who does not use it and is not offered it', () => {
    render(<MFASettings enabled mfaMethod="totp" />);
    expect(screen.queryByText('SMS codes')).toBeNull();
  });
});

describe('MFASettings: names', () => {
  it('names the phone number and each digit of the code', async () => {
    render(<MFASettings enabled={false} smsAllowed phoneVerified={false} onVerifyPhone={async () => ({ success: true })} />);
    fireEvent.click(screen.getByRole('button', { name: /verify phone/i }));
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+14155550100' } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: /send code/i }));
    const digits = await screen.findAllByRole('textbox', { name: /^Digit \d of 6$/ });
    expect(digits.map((d) => d.getAttribute('aria-label'))).toEqual([1, 2, 3, 4, 5, 6].map((n) => `Digit ${n} of 6`));
  });

  it('names each digit of the code of the authenticator app', () => {
    render(<MFASettings enabled={false} ssoSetupReady qrCodeDataUrl="data:," onEnable={vi.fn()} />);
    expect(screen.getByRole('textbox', { name: 'Digit 1 of 6' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Digit 6 of 6' })).toBeInTheDocument();
  });
});
