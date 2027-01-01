import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { holdEntraAccount, getEntraTokenChooseAccount, getEntraTokenInteractive, getEntraTokenSilent } from '@breeze/office-addin-core';
import { BindFlow } from './BindFlow';
import * as api from './api';
import { TechApiError } from './api';

/** A Microsoft token as far as the form reads it: only its middle part counts. */
const { jwt, putBack } = vi.hoisted(() => ({
  putBack: vi.fn(),
  jwt: (claims: object): string => {
    const bytes = new TextEncoder().encode(JSON.stringify(claims));
    return `h.${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.s`;
  },
}));

vi.mock('@breeze/office-addin-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/office-addin-core')>()),
  getEntraTokenSilent: vi.fn(async () => 'entra-tok'),
  getEntraTokenInteractive: vi.fn(async () => 'entra-tok'),
  getEntraTokenChooseAccount: vi.fn(async () => 'entra-tok'),
  holdEntraAccount: vi.fn(() => putBack),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function waitForFormReady(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('bind-email')).toBeTruthy());
}

describe('BindFlow', () => {
  it('keeps submit disabled until email, password and MFA code are filled and the account is confirmed', async () => {
    render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
    await waitForFormReady();

    const submit = screen.getByTestId('bind-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@partner.example' } });
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('bind-own-account'));
    expect(submit.disabled).toBe(false);
  });

  it('surfaces invalid_mfa inline without calling onBound', async () => {
    vi.spyOn(api, 'bindTechnician').mockRejectedValue(new TechApiError(401, 'invalid_mfa'));
    const onBound = vi.fn();
    render(<BindFlow onBound={onBound} onBack={vi.fn()} />);
    await waitForFormReady();

    fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@partner.example' } });
    fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
    fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '000000' } });
    fireEvent.click(screen.getByTestId('bind-own-account'));
    fireEvent.click(screen.getByTestId('bind-submit'));

    await waitFor(() => expect(screen.getByTestId('bind-error')).toBeTruthy());
    expect(screen.getByTestId('bind-error').textContent).toMatch(/verification code/i);
    expect(onBound).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid_credentials', 401, /could not sign in with that email and password.*wait a few minutes/i],
    ['ip_not_allowed', 403, /network/i],
    ['rate_limited', 429, /too many attempts/i],
    ['mfa_enrollment_required', 403, /multi-factor/i],
    ['mfa_method_not_allowed', 403, /authenticator app.*does not allow/i],
    ['service_unavailable', 503, /not available right now/i],
    ['not_enabled', 404, /not turned on/i],
    ['identity_already_bound', 409, /already linked/i],
  ])('surfaces %s inline', async (code, status, pattern) => {
    vi.spyOn(api, 'bindTechnician').mockRejectedValue(new TechApiError(status, code));
    render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
    await waitForFormReady();

    fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@partner.example' } });
    fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
    fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('bind-own-account'));
    fireEvent.click(screen.getByTestId('bind-submit'));

    await waitFor(() => expect(screen.getByTestId('bind-error')).toBeTruthy());
    expect(screen.getByTestId('bind-error').textContent).toMatch(pattern);
  });

  it('a blocked MSAL popup logs the error and shows the popup-specific message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const popupError = Object.assign(new Error('popup blocked'), {
      errorCode: 'popup_window_error',
    });
    vi.mocked(getEntraTokenSilent).mockRejectedValueOnce(new Error('sso unavailable'));
    vi.mocked(getEntraTokenInteractive).mockRejectedValueOnce(popupError);
    render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('bind-token-error')).toBeTruthy());
    expect(screen.getByTestId('bind-token-error').textContent).toMatch(/blocked the Microsoft sign-in popup/i);
    expect(errorSpy).toHaveBeenCalledWith('BindFlow: Entra token acquisition failed', {
      name: 'Error',
      code: 'popup_window_error',
    });
  });

  it('calls bindTechnician with the acquired Entra token and form fields, then onBound on success', async () => {
    vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
    const onBound = vi.fn();
    render(<BindFlow onBound={onBound} onBack={vi.fn()} />);
    await waitForFormReady();

    fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@partner.example' } });
    fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
    fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('bind-own-account'));
    fireEvent.click(screen.getByTestId('bind-submit'));

    await waitFor(() => expect(onBound).toHaveBeenCalledTimes(1));
    expect(api.bindTechnician).toHaveBeenCalledWith({
      accessToken: 'entra-tok',
      email: 'tech@partner.example',
      password: 'hunter2',
      mfaCode: '123456',
    });
    expect(screen.queryByTestId('bind-error')).toBeNull();
  });

  async function fillAndSubmit(): Promise<void> {
    await waitForFormReady();
    fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@example.com' } });
    fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
    fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('bind-own-account'));
    fireEvent.click(screen.getByTestId('bind-submit'));
  }

  it('"Try again" after a blocked popup goes straight to the Microsoft window', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(getEntraTokenSilent).mockClear();
    vi.mocked(getEntraTokenSilent).mockRejectedValueOnce(new Error('sso unavailable'));
    vi.mocked(getEntraTokenInteractive).mockRejectedValueOnce({ errorCode: 'popup_window_error' });
    render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('bind-token-retry'));
    await waitForFormReady();
    expect(getEntraTokenSilent).toHaveBeenCalledTimes(1);
  });

  it('"Back" is there while it connects, after a failure and in the form', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onBack = vi.fn();
    vi.mocked(getEntraTokenSilent).mockRejectedValueOnce(new Error('sso unavailable'));
    vi.mocked(getEntraTokenInteractive).mockRejectedValueOnce({ errorCode: 'user_cancelled' });
    render(<BindFlow onBound={vi.fn()} onBack={onBack} />);
    fireEvent.click(screen.getByTestId('bind-back'));
    await screen.findByTestId('bind-token-error');
    fireEvent.click(screen.getByTestId('bind-back'));
    fireEvent.click(screen.getByTestId('bind-token-retry'));
    await waitForFormReady();
    fireEvent.click(screen.getByTestId('bind-back'));
    expect(onBack).toHaveBeenCalledTimes(3);
  });

  it('opens no Microsoft window for somebody who went back', async () => {
    let fail!: (e: Error) => void;
    vi.mocked(getEntraTokenInteractive).mockClear();
    vi.mocked(getEntraTokenSilent).mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const { unmount } = render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
    unmount();
    fail(new Error('sso unavailable'));
    await new Promise((r) => setTimeout(r, 0));
    expect(getEntraTokenInteractive).not.toHaveBeenCalled();
  });

  it('does not report a link that finished after the person went back', async () => {
    let done!: (r: { bound: boolean }) => void;
    vi.spyOn(api, 'bindTechnician').mockReturnValue(new Promise((r) => (done = r)));
    const onBound = vi.fn();
    const { unmount } = render(<BindFlow onBound={onBound} onBack={vi.fn()} />);
    await fillAndSubmit();
    unmount();
    done({ bound: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(onBound).not.toHaveBeenCalled();
  });

  it('stays busy until the sign-in after the link is done, so a second click links nothing twice', async () => {
    const bind = vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
    render(<BindFlow onBound={() => new Promise<void>(() => {})} onBack={vi.fn()} />);
    await fillAndSubmit();
    await new Promise((r) => setTimeout(r, 0));
    expect((screen.getByTestId('bind-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(bind).toHaveBeenCalledTimes(1);
  });

  it('a Microsoft token that got too old: a fresh one on "Try again", and what was typed stays', async () => {
    vi.spyOn(api, 'bindTechnician').mockRejectedValue(new TechApiError(401, 'invalid_token'));
    render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
    await fillAndSubmit();
    expect((await screen.findByTestId('bind-token-error')).textContent).toMatch(/run out/i);
    fireEvent.click(screen.getByTestId('bind-token-retry'));
    await waitForFormReady();
    expect((screen.getByTestId('bind-email') as HTMLInputElement).value).toBe('tech@example.com');
  });

  describe('which Microsoft account will be linked', () => {
    it('is said before the password is asked', async () => {
      vi.mocked(getEntraTokenSilent).mockResolvedValueOnce(jwt({ preferred_username: 'name@example.com', name: 'N' }));
      render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
      await waitForFormReady();
      const account = screen.getByTestId('bind-account');
      expect(account.textContent).toBe('This Microsoft account will be linked to your Breeze login: name@example.com');
      const after = (el: HTMLElement) => account.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(after(screen.getByTestId('bind-own-account'))).toBeTruthy();
      expect(after(screen.getByTestId('bind-password'))).toBeTruthy();
      expect(screen.getByLabelText('This is my own account')).toBe(screen.getByTestId('bind-own-account'));
    });

    it.each([
      ['upn', { upn: 'old@example.com' }, 'old@example.com'],
      ['email', { email: 'mail@example.com' }, 'mail@example.com'],
      ['letters outside ASCII', { preferred_username: 'jörg@example.com' }, 'jörg@example.com'],
    ])('reads %s', async (_n, claims, address) => {
      vi.mocked(getEntraTokenSilent).mockResolvedValueOnce(jwt(claims));
      render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
      await waitForFormReady();
      expect(screen.getByTestId('bind-account').textContent).toContain(address);
    });

    it('a token without an address says that it cannot be read', async () => {
      render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />); // 'entra-tok' is no JWT
      await waitForFormReady();
      expect(screen.getByTestId('bind-account').textContent).toMatch(/could not read/i);
      expect((screen.getByTestId('bind-own-account') as HTMLInputElement).checked).toBe(false);
    });

    it('"Use another account": the choice, the new address, the tick is off again and what was typed stays', async () => {
      const bind = vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
      const other = jwt({ preferred_username: 'other@example.com' });
      vi.mocked(getEntraTokenSilent).mockResolvedValueOnce(jwt({ preferred_username: 'shared@example.com' }));
      vi.mocked(getEntraTokenChooseAccount).mockResolvedValueOnce(other);
      render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
      await waitForFormReady();
      fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@example.com' } });
      fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
      fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
      fireEvent.click(screen.getByTestId('bind-own-account'));
      fireEvent.click(screen.getByTestId('bind-another-account'));
      fireEvent.click(screen.getByTestId('bind-another-account')); // a second click opens no second window
      await waitFor(() => expect(screen.getByTestId('bind-account').textContent).toContain('other@example.com'));
      expect(getEntraTokenChooseAccount).toHaveBeenCalledTimes(1);
      expect((screen.getByTestId('bind-own-account') as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId('bind-submit') as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByTestId('bind-own-account'));
      fireEvent.click(screen.getByTestId('bind-submit'));
      await waitFor(() => expect(bind).toHaveBeenCalled());
      expect(bind.mock.calls[0]![0]).toMatchObject({ accessToken: other, email: 'tech@example.com' });
    });

    it('"Back" puts the former account back, also when the window answers later', async () => {
      let chosen!: (t: string) => void;
      vi.mocked(getEntraTokenChooseAccount).mockReturnValueOnce(new Promise((r) => (chosen = r)));
      putBack.mockClear();
      const { unmount } = render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
      await waitForFormReady();
      expect(holdEntraAccount).toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('bind-another-account'));
      unmount();
      expect(putBack).toHaveBeenCalledTimes(1);
      chosen('late');
      await waitFor(() => expect(putBack).toHaveBeenCalledTimes(2));
    });

    it('after the link the account stays', async () => {
      vi.spyOn(api, 'bindTechnician').mockResolvedValue({ bound: true });
      putBack.mockClear();
      const onBound = vi.fn();
      const { unmount } = render(<BindFlow onBound={onBound} onBack={vi.fn()} />);
      await fillAndSubmit();
      await waitFor(() => expect(onBound).toHaveBeenCalled());
      unmount();
      expect(putBack).not.toHaveBeenCalled();
    });

    it('a cancelled choice keeps the account and says so', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(getEntraTokenSilent).mockResolvedValueOnce(jwt({ preferred_username: 'name@example.com' }));
      vi.mocked(getEntraTokenChooseAccount).mockRejectedValueOnce({ errorCode: 'user_cancelled' });
      render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
      await waitForFormReady();
      fireEvent.click(screen.getByTestId('bind-another-account'));
      expect((await screen.findByTestId('bind-error')).textContent).toMatch(/cancelled/i);
      expect(screen.getByTestId('bind-account').textContent).toContain('name@example.com');
    });
  });
});
