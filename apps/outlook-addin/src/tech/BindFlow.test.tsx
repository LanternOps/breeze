import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getEntraTokenInteractive, getEntraTokenSilent } from '@breeze/office-addin-core';
import { BindFlow } from './BindFlow';
import * as api from './api';
import { TechApiError } from './api';

vi.mock('@breeze/office-addin-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/office-addin-core')>()),
  getEntraTokenSilent: vi.fn(async () => 'entra-tok'),
  getEntraTokenInteractive: vi.fn(async () => 'entra-tok'),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function waitForFormReady(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('bind-email')).toBeTruthy());
}

describe('BindFlow', () => {
  it('keeps submit disabled until email, password, and MFA code are all filled', async () => {
    render(<BindFlow onBound={vi.fn()} onBack={vi.fn()} />);
    await waitForFormReady();

    const submit = screen.getByTestId('bind-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('bind-email'), { target: { value: 'tech@partner.example' } });
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('bind-password'), { target: { value: 'hunter2' } });
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('bind-mfa'), { target: { value: '123456' } });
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
});
