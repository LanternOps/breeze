import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

import SsoCallbackAddressPanel, { type SsoProviderCallback } from './SsoCallbackAddressPanel';

const OWN = 'https://breeze.example.test/api/v1/sso/callback/11111111-1111-4111-8111-111111111111';
const SHARED = 'https://breeze.example.test/api/v1/sso/callback';

function callback(overrides: Partial<SsoProviderCallback> = {}): SsoProviderCallback {
  return {
    redirectUriMode: 'shared',
    providerCallbackUrl: OWN,
    sharedCallbackUrl: SHARED,
    sharedCallbackCutoff: null,
    ...overrides,
  };
}

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as unknown as Response;
}

describe('SsoCallbackAddressPanel', () => {
  const assign = vi.fn();
  const originalLocation = window.location;

  beforeEach(() => {
    fetchWithAuth.mockReset();
    showToastMock.mockReset();
    assign.mockReset();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it("shows the provider's own redirect URI and says to register it at the identity provider", () => {
    render(<SsoCallbackAddressPanel providerId="p-1" callback={callback()} onSwitched={vi.fn()} />);

    expect(screen.getByTestId('sso-callback-provider-url')).toHaveTextContent(OWN);
    expect(screen.getByTestId('sso-callback-address-panel')).toHaveTextContent(/register/i);
  });

  it('for a provider on the shared redirect URI, names it and offers a test and a switch', () => {
    render(<SsoCallbackAddressPanel providerId="p-1" callback={callback()} onSwitched={vi.fn()} />);

    expect(screen.getByTestId('sso-callback-shared-notice')).toHaveTextContent(SHARED);
    expect(screen.getByTestId('sso-callback-test')).toBeInTheDocument();
    expect(screen.getByTestId('sso-callback-switch')).toBeInTheDocument();
  });

  it('shows no cutoff date when none is configured', () => {
    render(<SsoCallbackAddressPanel providerId="p-1" callback={callback()} onSwitched={vi.fn()} />);

    expect(screen.queryByTestId('sso-callback-cutoff')).toBeNull();
  });

  it('shows the cutoff date only when one is configured', () => {
    render(
      <SsoCallbackAddressPanel
        providerId="p-1"
        callback={callback({ sharedCallbackCutoff: '2030-02-01T00:00:00.000Z' })}
        onSwitched={vi.fn()}
      />,
    );

    expect(screen.getByTestId('sso-callback-cutoff')).toHaveTextContent('2030');
  });

  it('offers no switch once the provider uses its own redirect URI', () => {
    render(
      <SsoCallbackAddressPanel
        providerId="p-1"
        callback={callback({ redirectUriMode: 'per_provider' })}
        onSwitched={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('sso-callback-shared-notice')).toBeNull();
    expect(screen.queryByTestId('sso-callback-switch')).toBeNull();
    expect(screen.getByTestId('sso-callback-test')).toBeInTheDocument();
  });

  it("starts a test sign-in on the provider's own redirect URI", async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ authUrl: 'https://idp.example.test/authorize?x=1' }));
    render(<SsoCallbackAddressPanel providerId="p-1" callback={callback()} onSwitched={vi.fn()} />);

    fireEvent.click(screen.getByTestId('sso-callback-test'));

    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.example.test/authorize?x=1'));
    expect(fetchWithAuth).toHaveBeenCalledWith('/sso/providers/p-1/callback-test', { method: 'POST' });
  });

  it('switches the provider after confirmation and reports the new state', async () => {
    const onSwitched = vi.fn();
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ data: { callback: callback({ redirectUriMode: 'per_provider' }) } }));
    render(<SsoCallbackAddressPanel providerId="p-1" callback={callback()} onSwitched={onSwitched} />);

    fireEvent.click(screen.getByTestId('sso-callback-switch'));
    fireEvent.click(screen.getByTestId('sso-callback-switch-confirm'));

    await waitFor(() => expect(onSwitched).toHaveBeenCalledWith(expect.objectContaining({ redirectUriMode: 'per_provider' })));
    expect(fetchWithAuth).toHaveBeenCalledWith('/sso/providers/p-1/redirect-uri-mode', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ mode: 'per_provider' }),
    }));
  });

  it('does not switch until the administrator confirms', () => {
    render(<SsoCallbackAddressPanel providerId="p-1" callback={callback()} onSwitched={vi.fn()} />);

    fireEvent.click(screen.getByTestId('sso-callback-switch'));

    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.getByTestId('sso-callback-switch-confirm')).toBeInTheDocument();
  });
});
