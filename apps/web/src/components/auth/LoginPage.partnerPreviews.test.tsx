// A sign-in that redirects to a requested page waits (briefly) for the partner's preview features
// (#13604 W06), so the preview hint cookie is in place when the web server renders that page.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const login = vi.fn();

vi.mock('../../stores/auth', () => ({
  useAuthStore: Object.assign(
    (selector: (s: { login: typeof login }) => unknown) => selector({ login }),
    {},
  ),
  apiLogin: vi.fn(),
  apiVerifyMFA: vi.fn(),
  apiVerifyPasskeyMFA: vi.fn(),
  apiSendSmsMfaCode: vi.fn(),
  fetchAndApplyPreferences: vi.fn(),
  fetchWithAuth: vi.fn(async () => new Response('{}', { status: 200 })),
}));

vi.mock('../../stores/featuresStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/featuresStore')>();
  return { ...actual, waitForPartnerPreviews: vi.fn() };
});

vi.mock('../../lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

vi.mock('../../lib/loginContext', () => ({
  getLoginContext: vi.fn(async () => ({ branding: null, partnerSso: null })),
}));

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify({ cfAccessLogin: { enabled: false } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
});

import LoginPage from './LoginPage';
import { apiLogin, apiVerifyMFA } from '../../stores/auth';
import { waitForPartnerPreviews } from '../../stores/featuresStore';
import { navigateTo } from '../../lib/navigation';

const waitMock = vi.mocked(waitForPartnerPreviews);

const success = {
  success: true,
  user: { id: 'u1', email: 'jane@example.com', name: 'Jane', mfaEnabled: false },
  tokens: { accessToken: 'a', refreshToken: 'r', expiresInSeconds: 900 },
  requiresSetup: false,
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function fillAndSubmit() {
  await waitFor(() => screen.getByLabelText(/email/i));
  fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'jane@example.com' } });
  fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'Sup3rSecure!' } });
  fireEvent.click(screen.getByTestId('login-submit'));
}

describe('LoginPage waits for the partner preview features before a requested-page redirect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(navigateTo).mockResolvedValue('soft');
  });

  it('a sign-in with a requested page navigates only after the read settles, and after login()', async () => {
    const read = deferred();
    waitMock.mockImplementationOnce(() => read.promise);
    vi.mocked(apiLogin).mockResolvedValueOnce(success);
    render(<LoginPage next="/devices/compare?ids=a,b" />);

    await fillAndSubmit();
    await waitFor(() => expect(waitMock).toHaveBeenCalledTimes(1));
    // The read belongs to the new identity: login() has already run.
    expect(login.mock.invocationCallOrder[0]).toBeLessThan(waitMock.mock.invocationCallOrder[0]!);
    expect(navigateTo).not.toHaveBeenCalled();

    await act(async () => read.resolve());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices/compare?ids=a,b'));
  });

  it('a sign-in with no requested page does not wait', async () => {
    vi.mocked(apiLogin).mockResolvedValueOnce(success);
    render(<LoginPage />);

    await fillAndSubmit();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/'));
    expect(waitMock).not.toHaveBeenCalled();
  });

  it('a sign-in that goes to setup instead of the requested page does not wait', async () => {
    vi.mocked(apiLogin).mockResolvedValueOnce({ ...success, requiresSetup: true });
    render(<LoginPage next="/devices/compare" />);

    await fillAndSubmit();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/setup'));
    expect(waitMock).not.toHaveBeenCalled();
  });

  it('the MFA completion path waits the same way', async () => {
    const read = deferred();
    waitMock.mockImplementationOnce(() => read.promise);
    vi.mocked(apiLogin).mockResolvedValueOnce({ success: true, mfaRequired: true, tempToken: 'temp-1', mfaMethod: 'totp' });
    render(<LoginPage next="/devices/compare" />);
    await fillAndSubmit();
    await screen.findByText(/Verify your identity/i);

    vi.mocked(apiVerifyMFA).mockResolvedValueOnce(success);
    for (let i = 0; i < 6; i++) {
      fireEvent.change(screen.getByTestId(`mfa-digit-${i}`), { target: { value: String((i + 1) % 10) } });
    }
    fireEvent.click(screen.getByTestId('mfa-submit'));

    await waitFor(() => expect(waitMock).toHaveBeenCalledTimes(1));
    expect(navigateTo).not.toHaveBeenCalled();
    await act(async () => read.resolve());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices/compare'));
  });
});
