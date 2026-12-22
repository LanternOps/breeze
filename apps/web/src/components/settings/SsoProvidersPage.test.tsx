import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const { showToastMock, orgScopeRef, authUserRef } = vi.hoisted(() => ({
  showToastMock: vi.fn(),
  // Org scope by default, so the fleet-view gate stays open and the data paths
  // under test run. The #7252 block flips it to the All-organizations view.
  orgScopeRef: {
    current: { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null } as Record<string, unknown>,
  },
  authUserRef: { current: {} as { canManagePartnerWide?: boolean } },
}));
const ORG_SCOPE = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
const FLEET_SCOPE = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => orgScopeRef.current,
  getOrgScope: () => orgScopeRef.current,
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (sel: (s: { user: unknown }) => unknown) => sel({ user: authUserRef.current }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

const getJwtClaims = vi.fn(() => ({ scope: 'partner', partnerId: 'p-1', orgId: null }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => getJwtClaims() }));

import SsoProvidersPage from './SsoProvidersPage';

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as unknown as Response;
}

type Provider = {
  id: string;
  name: string;
  type: 'oidc' | 'saml';
  status: 'active' | 'inactive' | 'testing';
  autoProvision: boolean;
  enforceSSO: boolean;
  createdAt: string;
  partnerId?: string | null;
};

const PARTNER_PROVIDER: Provider = {
  id: 'pp-1',
  name: 'Team Login',
  type: 'oidc',
  status: 'active',
  autoProvision: true,
  enforceSSO: false,
  createdAt: '2026-01-01T00:00:00Z',
  partnerId: 'p-1',
};

/**
 * Route the 4 fetches the page makes on mount. Callers override the two
 * providers responses; presets + roles default to sensible values.
 */
function routes(opts: {
  org?: Response;
  partner?: Response;
  roles?: Response;
}) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/sso/providers') return Promise.resolve(opts.org ?? jsonRes({ data: [] }));
    if (url === '/sso/providers?scope=partner')
      return Promise.resolve(opts.partner ?? jsonRes({ data: [] }));
    if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
    if (url === '/roles')
      return Promise.resolve(
        opts.roles ?? jsonRes({ data: [{ id: 'pr-1', name: 'Partner Technician', scope: 'partner' }] })
      );
    return Promise.resolve(jsonRes({ data: [] }));
  });
}

describe('SsoProvidersPage partner-axis behavior', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    showToastMock.mockClear();
    getJwtClaims.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    orgScopeRef.current = ORG_SCOPE;
    authUserRef.current = {};
  });

  it('tolerates the expected org-fetch 400 (no org context) and still shows partner rows', async () => {
    routes({
      org: jsonRes({ error: 'Organization ID required' }, false, 400),
      partner: jsonRes({ data: [PARTNER_PROVIDER] }),
    });
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    // Expected 400 is not a real error — no error banner.
    expect(screen.queryByText(/Failed to fetch SSO providers/)).toBeNull();
  });

  it('surfaces a real org-fetch 500 while still rendering partner rows', async () => {
    routes({
      org: jsonRes({ error: 'boom' }, false, 500),
      partner: jsonRes({ data: [PARTNER_PROVIDER] }),
    });
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText(/Failed to fetch SSO providers/)).toBeTruthy());
    // Rows that DID load are still rendered.
    expect(screen.getByText('Team Login')).toBeTruthy();
  });

  it('surfaces a partner-fetch 500', async () => {
    routes({
      org: jsonRes({ data: [] }),
      partner: jsonRes({ error: 'boom' }, false, 500),
    });
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText(/Failed to fetch SSO providers/)).toBeTruthy());
  });

  it('PATCHes an edited provider without ownerScope in the body (create-only field)', async () => {
    fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
      if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
      if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/sso/providers/pp-1' && (!opts || !opts.method)) {
        return Promise.resolve(
          jsonRes({
            data: {
              name: 'Team Login',
              type: 'oidc',
              preset: '',
              issuer: 'https://idp.example.com',
              clientId: 'client-1',
              scopes: 'openid profile email',
              attributeMapping: { email: 'email', name: 'name' },
              autoProvision: true,
              defaultRoleId: '',
              allowedDomains: '',
              enforceSSO: false,
              hasClientSecret: true,
            },
          })
        );
      }
      if (url === '/sso/providers/pp-1' && opts?.method === 'PATCH') {
        return Promise.resolve(jsonRes({ data: PARTNER_PROVIDER }));
      }
      return Promise.resolve(jsonRes({ data: [] }));
    });

    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    await screen.findByRole('button', { name: /save changes/i });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      const patchCall = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
      );
      expect(patchCall).toBeTruthy();
      const body = JSON.parse((patchCall![1] as { body: string }).body);
      expect(body).not.toHaveProperty('ownerScope');
    });
  });

  // Providers are created with OpenID Connect only, and a provider's type
  // cannot be changed (the API refuses any `type` other than the stored one).
  // A provider stored as `saml` before that change is still listed and
  // editable (e.g. renamed). The form's type is always 'oidc', so the edit
  // form must never send `type`: for such a provider it would be refused.
  it('PATCHes an edited legacy SAML provider without a type in the body', async () => {
    const SAML_PROVIDER: Provider = { ...PARTNER_PROVIDER, id: 'sp-1', name: 'Old SAML', type: 'saml', status: 'inactive' };
    fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
      if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [SAML_PROVIDER] }));
      if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/sso/providers/sp-1' && (!opts || !opts.method)) {
        return Promise.resolve(
          jsonRes({
            data: {
              name: 'Old SAML',
              type: 'saml',
              status: 'inactive',
              preset: '',
              issuer: 'https://saml.example.com',
              clientId: '',
              scopes: 'openid profile email',
              attributeMapping: { email: 'email', name: 'name' },
              autoProvision: true,
              defaultRoleId: '',
              allowedDomains: '',
              enforceSSO: false,
              hasClientSecret: false,
            },
          })
        );
      }
      if (url === '/sso/providers/sp-1' && opts?.method === 'PATCH') {
        return Promise.resolve(jsonRes({ data: SAML_PROVIDER }));
      }
      return Promise.resolve(jsonRes({ data: [] }));
    });

    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Old SAML')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const nameInput = await screen.findByDisplayValue('Old SAML');
    fireEvent.change(nameInput, { target: { value: 'Old SAML (retired)' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      const patchCall = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/sp-1' && (c[1] as { method?: string })?.method === 'PATCH'
      );
      expect(patchCall).toBeTruthy();
      const body = JSON.parse((patchCall![1] as { body: string }).body);
      expect(body).toMatchObject({ name: 'Old SAML (retired)' });
      expect(body).not.toHaveProperty('type');
    });
  });

  // #4018: sso_providers.trustsIdpMfa lets an org opt into treating the IdP's
  // own MFA assertion as satisfying Breeze's MFA-gated routes. Off by default.
  function routeEditableProvider(trustsIdpMfa: boolean, stepUpAcr: string | null = null) {
    fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
      if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
      if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/sso/providers/pp-1' && (!opts || !opts.method)) {
        return Promise.resolve(
          jsonRes({
            data: {
              name: 'Team Login',
              type: 'oidc',
              preset: '',
              issuer: 'https://idp.example.com',
              clientId: 'client-1',
              scopes: 'openid profile email',
              attributeMapping: { email: 'email', name: 'name' },
              autoProvision: true,
              defaultRoleId: '',
              allowedDomains: '',
              enforceSSO: false,
              trustsIdpMfa,
              stepUpAcr,
              hasClientSecret: true,
            },
          })
        );
      }
      if (url === '/sso/providers/pp-1' && opts?.method === 'PATCH') {
        return Promise.resolve(jsonRes({ data: PARTNER_PROVIDER }));
      }
      return Promise.resolve(jsonRes({ data: [] }));
    });
  }

  it('renders the trust-IdP-MFA toggle reflecting the provider value', async () => {
    routeEditableProvider(false);
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const toggle = await screen.findByTestId('provider-trusts-idp-mfa');
    expect((toggle as HTMLInputElement).checked).toBe(false);
  });

  it('loads the configured fresh-MFA context and can explicitly clear it', async () => {
    routeEditableProvider(true, 'breeze-fresh-mfa');
    render(<SsoProvidersPage />);
    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const context = await screen.findByTestId('provider-step-up-acr');
    expect(context).toHaveValue('breeze-fresh-mfa');
    fireEvent.change(context, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => {
      const patchCall = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse((patchCall![1] as { body: string }).body).stepUpAcr).toBeNull();
    });
  });

  it('saves a trimmed fresh-MFA context', async () => {
    routeEditableProvider(true);
    render(<SsoProvidersPage />);
    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(await screen.findByTestId('provider-step-up-acr'), { target: { value: '  breeze-fresh-mfa  ' } });
    fireEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => {
      const patchCall = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse((patchCall![1] as { body: string }).body).stepUpAcr).toBe('breeze-fresh-mfa');
    });
  });

  it('PATCHes trustsIdpMfa when the toggle is turned on', async () => {
    routeEditableProvider(false);
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const toggle = await screen.findByTestId('provider-trusts-idp-mfa');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('provider-save'));

    await waitFor(() => {
      const patchCall = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
      );
      expect(patchCall).toBeTruthy();
      const body = JSON.parse((patchCall![1] as { body: string }).body);
      expect(body.trustsIdpMfa).toBe(true);
    });
  });

  // The `false` cases above are indistinguishable from the form's own fallback
  // (`selectedProviderDetails.trustsIdpMfa ?? false`), so deleting the mapping
  // at SsoProvidersPage.tsx failed nothing. Only a `true` provider proves the
  // stored value is actually threaded into the form — and getting this wrong is
  // a SECURITY regression in the quiet direction: the toggle would read "off"
  // for an org whose IdP MFA assertion is in fact being trusted.
  it('reflects a provider that ALREADY trusts IdP MFA', async () => {
    routeEditableProvider(true);
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const toggle = await screen.findByTestId('provider-trusts-idp-mfa');
    expect((toggle as HTMLInputElement).checked).toBe(true);
  });

  // #4068: enabling Enforce SSO preflights the lockout population and demands
  // an explicit acknowledged confirmation naming the users who lose access.
  describe('enforce-SSO lockout confirm-through', () => {
    const PREFLIGHT_URL = '/sso/providers/enforcement-preflight';

    const preflightPayload = (unlinked: Array<{ id: string; email: string; name: string; isSelf?: boolean; hasPasskey?: boolean }>) => ({
      data: {
        totalActiveUsers: 5,
        unlinkedCount: unlinked.length,
        selfLockedOut: unlinked.some(u => u.isSelf),
        truncated: false,
        loginProvider: { id: 'pp-1', name: 'Team Login', type: 'oidc' },
        unlinked: unlinked.map(u => ({ isSelf: false, hasPasskey: false, ...u }))
      }
    });

    function routeWithPreflight(opts: {
      provider?: Partial<Provider> & { enforceSSO: boolean };
      preflight: ReturnType<typeof preflightPayload>;
    }) {
      const provider = { ...PARTNER_PROVIDER, ...opts.provider };
      fetchWithAuth.mockImplementation((url: string, reqOpts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [provider] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        if (url === PREFLIGHT_URL) return Promise.resolve(jsonRes(opts.preflight));
        if (url === '/sso/providers/pp-1' && (!reqOpts || !reqOpts.method)) {
          return Promise.resolve(
            jsonRes({
              data: {
                name: 'Team Login',
                type: 'oidc',
                preset: '',
                issuer: 'https://idp.example.com',
                clientId: 'client-1',
                scopes: 'openid profile email',
                attributeMapping: { email: 'email', name: 'name' },
                autoProvision: true,
                defaultRoleId: '',
                allowedDomains: '',
                enforceSSO: provider.enforceSSO,
                status: provider.status,
                hasClientSecret: true,
              },
            })
          );
        }
        if (url === '/sso/providers/pp-1' && reqOpts?.method === 'PATCH') {
          return Promise.resolve(jsonRes({ data: provider }));
        }
        if (url === '/sso/providers/pp-1/status' && reqOpts?.method === 'POST') {
          return Promise.resolve(jsonRes({ data: provider }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });
    }

    const enforceToggle = () => screen.getByTestId('provider-enforce-sso') as HTMLInputElement;

    it('shows the lockout confirm with the unlinked users, gates on the checkbox, then PATCHes with acknowledgeLockout', async () => {
      routeWithPreflight({
        provider: { enforceSSO: false },
        preflight: preflightPayload([
          { id: 'u-1', email: 'a@example.com', name: 'A', isSelf: true },
          { id: 'u-2', email: 'b@example.com', name: 'B', hasPasskey: true }
        ])
      });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const toggle = await waitFor(() => enforceToggle());
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('provider-save'));

      // The confirm overlay names both users; no PATCH yet.
      const modal = await screen.findByTestId('enforce-lockout-modal');
      expect(modal.textContent).toContain('a@example.com');
      expect(modal.textContent).toContain('b@example.com');
      const patchBefore = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
      );
      expect(patchBefore).toBeUndefined();

      // Confirm is disabled until acknowledged.
      const confirm = screen.getByTestId('enforce-lockout-confirm') as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      fireEvent.click(screen.getByTestId('enforce-lockout-ack'));
      expect(confirm.disabled).toBe(false);
      fireEvent.click(confirm);

      await waitFor(() => {
        const patchCall = fetchWithAuth.mock.calls.find(
          (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
        );
        expect(patchCall).toBeTruthy();
        const body = JSON.parse((patchCall![1] as { body: string }).body);
        expect(body.enforceSSO).toBe(true);
        expect(body.acknowledgeLockout).toBe(true);
      });
    });

    it('saves straight through (no modal, no acknowledgeLockout) when nobody would be locked out', async () => {
      routeWithPreflight({ provider: { enforceSSO: false }, preflight: preflightPayload([]) });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const toggle = await waitFor(() => enforceToggle());
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('provider-save'));

      await waitFor(() => {
        const patchCall = fetchWithAuth.mock.calls.find(
          (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
        );
        expect(patchCall).toBeTruthy();
        const body = JSON.parse((patchCall![1] as { body: string }).body);
        expect(body).not.toHaveProperty('acknowledgeLockout');
      });
      expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
    });

    it('cancel closes the overlay, fires no mutation, and keeps the edit form (with its state) open', async () => {
      routeWithPreflight({
        provider: { enforceSSO: false },
        preflight: preflightPayload([{ id: 'u-1', email: 'a@example.com', name: 'A' }])
      });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const toggle = await waitFor(() => enforceToggle());
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('provider-save'));

      await screen.findByTestId('enforce-lockout-modal');
      fireEvent.click(screen.getByTestId('enforce-lockout-cancel'));

      // Overlay gone; NO PATCH fired; the edit form is still mounted and the
      // toggle still reflects the admin's in-progress change.
      expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
      expect(fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
      )).toBeUndefined();
      expect(enforceToggle().checked).toBe(true);
    });

    it('opens the confirm from the SERVER 409 payload when the preflight read fails (backstop path)', async () => {
      const provider = { ...PARTNER_PROVIDER, enforceSSO: false };
      const serverPreflight = preflightPayload([{ id: 'u-9', email: 'server@example.com', name: 'S' }]);
      let patchCount = 0;
      fetchWithAuth.mockImplementation((url: string, reqOpts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [provider] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        // Preflight endpoint is down.
        if (url === '/sso/providers/enforcement-preflight') return Promise.resolve(jsonRes({ error: 'boom' }, false, 500));
        if (url === '/sso/providers/pp-1' && (!reqOpts || !reqOpts.method)) {
          return Promise.resolve(jsonRes({
            data: {
              name: 'Team Login', type: 'oidc', preset: '', issuer: 'https://idp.example.com',
              clientId: 'client-1', scopes: 'openid profile email',
              attributeMapping: { email: 'email', name: 'name' },
              autoProvision: true, defaultRoleId: '', allowedDomains: '',
              enforceSSO: false, hasClientSecret: true
            }
          }));
        }
        if (url === '/sso/providers/pp-1' && reqOpts?.method === 'PATCH') {
          patchCount += 1;
          if (patchCount === 1) {
            // Server backstop refuses the unacknowledged lockout.
            return Promise.resolve(jsonRes({
              error: 'would lock out 1 user(s)',
              code: 'sso_enforcement_lockout_confirmation_required',
              preflight: serverPreflight.data
            }, false, 409));
          }
          return Promise.resolve(jsonRes({ data: provider }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });

      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const toggle = await waitFor(() => enforceToggle());
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('provider-save'));

      // The 409's own payload feeds the confirm dialog.
      const modal = await screen.findByTestId('enforce-lockout-modal');
      expect(modal.textContent).toContain('server@example.com');

      fireEvent.click(screen.getByTestId('enforce-lockout-ack'));
      fireEvent.click(screen.getByTestId('enforce-lockout-confirm'));

      await waitFor(() => {
        expect(patchCount).toBe(2);
        const secondPatch = fetchWithAuth.mock.calls.filter(
          (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
        )[1];
        const body = JSON.parse((secondPatch![1] as { body: string }).body);
        expect(body.acknowledgeLockout).toBe(true);
      });
    });

    it('opens the confirm from the status route 409 when activating with the preflight down', async () => {
      const provider = { ...PARTNER_PROVIDER, enforceSSO: true, status: 'inactive' as const };
      const serverPreflight = preflightPayload([{ id: 'u-9', email: 'server@example.com', name: 'S' }]);
      let statusCount = 0;
      fetchWithAuth.mockImplementation((url: string, reqOpts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [provider] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/providers/enforcement-preflight') return Promise.resolve(jsonRes({ error: 'boom' }, false, 500));
        if (url === '/sso/providers/pp-1/status' && reqOpts?.method === 'POST') {
          statusCount += 1;
          if (statusCount === 1) {
            return Promise.resolve(jsonRes({
              error: 'would lock out 1 user(s)',
              code: 'sso_enforcement_lockout_confirmation_required',
              preflight: serverPreflight.data
            }, false, 409));
          }
          return Promise.resolve(jsonRes({ data: provider }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });

      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Activate' }));

      const modal = await screen.findByTestId('enforce-lockout-modal');
      expect(modal.textContent).toContain('server@example.com');

      fireEvent.click(screen.getByTestId('enforce-lockout-ack'));
      fireEvent.click(screen.getByTestId('enforce-lockout-confirm'));

      await waitFor(() => {
        expect(statusCount).toBe(2);
        const second = fetchWithAuth.mock.calls.filter(
          (c) => c[0] === '/sso/providers/pp-1/status' && (c[1] as { method?: string })?.method === 'POST'
        )[1];
        const body = JSON.parse((second![1] as { body: string }).body);
        expect(body).toMatchObject({ status: 'active', acknowledgeLockout: true });
      });
    });

    it('does not preflight or warn on CREATE (providers are born inactive — activation is the guarded moment)', async () => {
      routes({ org: jsonRes({ data: [] }), partner: jsonRes({ data: [] }) });
      fetchWithAuth.mockImplementation((url: string, reqOpts?: { method?: string }) => {
        if (url === '/sso/providers' && reqOpts?.method === 'POST') return Promise.resolve(jsonRes({ data: { id: 'new-1' } }));
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        return Promise.resolve(jsonRes({ data: [] }));
      });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Add provider')).toBeTruthy());
      fireEvent.click(screen.getByText('Add provider'));

      const nameInput = await screen.findByLabelText(/provider name/i);
      fireEvent.change(nameInput, { target: { value: 'New IdP' } });
      fireEvent.click(enforceToggle());
      fireEvent.click(screen.getByTestId('provider-save'));

      await waitFor(() => {
        const createCall = fetchWithAuth.mock.calls.find(
          (c) => c[0] === '/sso/providers' && (c[1] as { method?: string })?.method === 'POST'
        );
        expect(createCall).toBeTruthy();
      });
      expect(fetchWithAuth.mock.calls.find((c) => c[0] === PREFLIGHT_URL)).toBeUndefined();
      expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
    });

    it('does not preflight or warn when enabling enforcement on an INACTIVE provider (activation is the guarded moment)', async () => {
      routeWithPreflight({
        provider: { enforceSSO: false, status: 'inactive' },
        preflight: preflightPayload([{ id: 'u-1', email: 'a@example.com', name: 'A' }])
      });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const toggle = await waitFor(() => enforceToggle());
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId('provider-save'));

      await waitFor(() => {
        const patchCall = fetchWithAuth.mock.calls.find(
          (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
        );
        expect(patchCall).toBeTruthy();
        const body = JSON.parse((patchCall![1] as { body: string }).body);
        expect(body).not.toHaveProperty('acknowledgeLockout');
      });
      expect(fetchWithAuth.mock.calls.find((c) => c[0] === PREFLIGHT_URL)).toBeUndefined();
      expect(screen.queryByTestId('enforce-lockout-modal')).toBeNull();
    });

    it('does not preflight an edit that keeps enforcement already on', async () => {
      routeWithPreflight({
        provider: { enforceSSO: true },
        preflight: preflightPayload([{ id: 'u-1', email: 'a@example.com', name: 'A' }])
      });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await screen.findByRole('button', { name: /save changes/i });
      fireEvent.click(screen.getByTestId('provider-save'));

      await waitFor(() => {
        const patchCall = fetchWithAuth.mock.calls.find(
          (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
        );
        expect(patchCall).toBeTruthy();
      });
      expect(fetchWithAuth.mock.calls.find((c) => c[0] === PREFLIGHT_URL)).toBeUndefined();
    });

    it('activating an enforcing provider preflights and sends acknowledgeLockout on confirm', async () => {
      routeWithPreflight({
        provider: { enforceSSO: true, status: 'inactive' },
        preflight: preflightPayload([{ id: 'u-1', email: 'a@example.com', name: 'A' }])
      });
      render(<SsoProvidersPage />);

      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Activate' }));

      await screen.findByTestId('enforce-lockout-modal');
      fireEvent.click(screen.getByTestId('enforce-lockout-ack'));
      fireEvent.click(screen.getByTestId('enforce-lockout-confirm'));

      await waitFor(() => {
        const statusCall = fetchWithAuth.mock.calls.find(
          (c) => c[0] === '/sso/providers/pp-1/status' && (c[1] as { method?: string })?.method === 'POST'
        );
        expect(statusCall).toBeTruthy();
        const body = JSON.parse((statusCall![1] as { body: string }).body);
        expect(body).toMatchObject({ status: 'active', acknowledgeLockout: true });
      });
    });
  });

  it('PATCHes trustsIdpMfa=false when an already-trusting provider is turned OFF', async () => {
    routeEditableProvider(true);
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    const toggle = await screen.findByTestId('provider-trusts-idp-mfa');
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId('provider-save'));

    await waitFor(() => {
      const patchCall = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH'
      );
      expect(patchCall).toBeTruthy();
      const body = JSON.parse((patchCall![1] as { body: string }).body);
      expect(body.trustsIdpMfa).toBe(false);
    });
  });

  // 2026-08-28 pre-release sweep: save/delete/toggle all succeeded at the API
  // with no visible confirmation, and delete/toggle bypassed runAction
  // entirely. Every mutation must surface its outcome via a toast.
  describe('outcome toasts', () => {
    it('shows a success toast after saving an edited provider', async () => {
      fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/providers/pp-1' && (!opts || !opts.method)) {
          return Promise.resolve(jsonRes({
            data: {
              name: 'Team Login', type: 'oidc', preset: '', issuer: 'https://idp.example.com',
              clientId: 'client-1', scopes: 'openid profile email',
              attributeMapping: { email: 'email', name: 'name' },
              autoProvision: true, defaultRoleId: '', allowedDomains: '',
              enforceSSO: false, hasClientSecret: true
            }
          }));
        }
        if (url === '/sso/providers/pp-1' && opts?.method === 'PATCH') {
          return Promise.resolve(jsonRes({ data: PARTNER_PROVIDER }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });

      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await screen.findByRole('button', { name: /save changes/i });
      fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

      await waitFor(() => {
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      });
    });

    it('shows a success toast after deleting a provider', async () => {
      fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/providers/pp-1' && opts?.method === 'DELETE') {
          return Promise.resolve(jsonRes({ data: { success: true } }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });

      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete provider' }));

      await waitFor(() => {
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      });
    });

    it('shows a success toast after toggling a provider status', async () => {
      fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/providers/pp-1/status' && opts?.method === 'POST') {
          return Promise.resolve(jsonRes({ data: { ...PARTNER_PROVIDER, status: 'inactive' } }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });

      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Deactivate' }));

      await waitFor(() => {
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      });
    });
  });
  // #7252: a partner admin in the All-organizations view clicked Create and got
  // a bare "Organization ID required" — the form defaulted to an org-owned
  // provider with no org to own it.
  describe('creating a provider in the All-organizations view (#7252)', () => {
    function routeCreate(post: Response) {
      fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
        if (url === '/sso/providers' && opts?.method === 'POST') return Promise.resolve(post);
        if (url === '/sso/providers?scope=partner') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/sso/presets') return Promise.resolve(jsonRes({ data: [] }));
        if (url === '/roles') return Promise.resolve(jsonRes({ data: [] }));
        return Promise.resolve(jsonRes({ data: [] }));
      });
    }

    async function openCreateForm() {
      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Add provider')).toBeTruthy());
      fireEvent.click(screen.getByText('Add provider'));
      await screen.findByTestId('sso-provider-owner');
      fireEvent.change(screen.getByLabelText(/Provider name/i), { target: { value: 'Authentik' } });
    }

    function postBody() {
      const call = fetchWithAuth.mock.calls.find(
        (c) => c[0] === '/sso/providers' && (c[1] as { method?: string })?.method === 'POST'
      );
      return call ? JSON.parse((call[1] as { body: string }).body) : undefined;
    }

    it('creates a partner-wide provider by default for a full-partner admin', async () => {
      orgScopeRef.current = FLEET_SCOPE;
      authUserRef.current = { canManagePartnerWide: true };
      routeCreate(jsonRes({ data: { ...PARTNER_PROVIDER, status: 'inactive' } }, true, 201));
      await openCreateForm();

      expect((screen.getByTestId('sso-provider-owner-org') as HTMLInputElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /create provider/i }));

      await waitFor(() => expect(postBody()).toBeTruthy());
      expect(postBody()).toMatchObject({ ownerScope: 'partner', type: 'oidc' });
    });

    it('treats an absent canManagePartnerWide (pre-/users/me session) as capable', async () => {
      orgScopeRef.current = FLEET_SCOPE;
      authUserRef.current = {};
      routeCreate(jsonRes({ data: { ...PARTNER_PROVIDER, status: 'inactive' } }, true, 201));
      await openCreateForm();

      const partnerRadio = screen.getByTestId('sso-provider-owner-partner') as HTMLInputElement;
      expect(partnerRadio.disabled).toBe(false);
      expect(partnerRadio.checked).toBe(true);
      expect(screen.queryByTestId('sso-provider-owner-blocked')).toBeNull();
    });

    it('never sends a create for a selected-org partner user with no org selected', async () => {
      orgScopeRef.current = FLEET_SCOPE;
      authUserRef.current = { canManagePartnerWide: false };
      routeCreate(jsonRes({ data: PARTNER_PROVIDER }, true, 201));
      await openCreateForm();

      expect(screen.getByTestId('sso-provider-owner-blocked')).toBeTruthy();
      const create = screen.getByRole('button', { name: /create provider/i }) as HTMLButtonElement;
      expect(create.disabled).toBe(true);
      fireEvent.submit(create.closest('form')!);
      await new Promise((r) => setTimeout(r, 50));
      expect(postBody()).toBeUndefined();
    });

    it('turns the API\'s organization-required refusal into an actionable toast', async () => {
      // Org view, so the form allows an org-owned create; the server still
      // could not resolve an org (e.g. the selection went stale).
      routeCreate(
        jsonRes(
          {
            error: 'Organization ID required',
            code: 'sso_provider_org_required',
          },
          false,
          400
        )
      );
      await openCreateForm();
      fireEvent.click(screen.getByRole('button', { name: /create provider/i }));

      await waitFor(() =>
        expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
      );
      const toast = showToastMock.mock.calls.find((c) => c[0]?.type === 'error')![0];
      expect(toast.message).toMatch(/select an organization in the organization switcher/i);
      expect(toast.message).not.toBe('Organization ID required');
    });
  });
});

describe('SsoProvidersPage per-provider redirect URI', () => {
  const OWN = 'https://breeze.example.test/api/v1/sso/callback/pp-1';
  beforeEach(() => {
    fetchWithAuth.mockReset();
    showToastMock.mockClear();
    getJwtClaims.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    orgScopeRef.current = ORG_SCOPE;
    authUserRef.current = {};
    window.history.replaceState(null, '', '/settings/sso');
  });

  it("shows the provider's own redirect URI when editing a provider", async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
      if (url === '/sso/providers/pp-1') {
        return Promise.resolve(jsonRes({
          data: {
            ...PARTNER_PROVIDER,
            hasClientSecret: true,
            callback: {
              redirectUriMode: 'shared',
              providerCallbackUrl: OWN,
              sharedCallbackUrl: 'https://breeze.example.test/api/v1/sso/callback',
              sharedCallbackCutoff: null,
            },
          },
        }));
      }
      return Promise.resolve(jsonRes({ data: [] }));
    });
    render(<SsoProvidersPage />);

    await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    expect(await screen.findByTestId('sso-callback-provider-url')).toHaveTextContent(OWN);
    expect(screen.getByTestId('sso-callback-switch')).toBeInTheDocument();
  });

  describe('changing the issuer of a provider', () => {
    const NEW_ISSUER = 'https://other-idp.example.com';
    function routeProvider(redirectUriMode: 'shared' | 'per_provider') {
      fetchWithAuth.mockImplementation((url: string, opts?: { method?: string }) => {
        if (url === '/sso/providers') return Promise.resolve(jsonRes({ data: [PARTNER_PROVIDER] }));
        if (url === '/sso/providers/pp-1' && (!opts || !opts.method)) {
          return Promise.resolve(jsonRes({
            data: {
              ...PARTNER_PROVIDER,
              issuer: 'https://idp.example.com',
              clientId: 'client-1',
              scopes: 'openid profile email',
              attributeMapping: { email: 'email', name: 'name' },
              defaultRoleId: '',
              allowedDomains: '',
              hasClientSecret: true,
              callback: {
                redirectUriMode,
                providerCallbackUrl: OWN,
                sharedCallbackUrl: 'https://breeze.example.test/api/v1/sso/callback',
                sharedCallbackCutoff: null,
              },
            },
          }));
        }
        if (url === '/sso/providers/pp-1' && opts?.method === 'PATCH') {
          return Promise.resolve(jsonRes({ data: PARTNER_PROVIDER }));
        }
        return Promise.resolve(jsonRes({ data: [] }));
      });
    }
    const patchCalls = () => fetchWithAuth.mock.calls.filter(
      (c) => c[0] === '/sso/providers/pp-1' && (c[1] as { method?: string })?.method === 'PATCH',
    );
    async function openEditAndSave(issuer?: string) {
      render(<SsoProvidersPage />);
      await waitFor(() => expect(screen.getByText('Team Login')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const save = await screen.findByRole('button', { name: /save changes/i });
      await waitFor(() => expect((document.getElementById('provider-issuer') as HTMLInputElement).value)
        .toBe('https://idp.example.com'));
      if (issuer !== undefined) {
        fireEvent.change(document.getElementById('provider-issuer')!, { target: { value: issuer } });
      }
      fireEvent.click(save);
    }

    it('asks for confirmation, naming the own redirect URI, before saving a provider on the shared one', async () => {
      routeProvider('shared');
      await openEditAndSave(NEW_ISSUER);

      const dialog = await screen.findByTestId('sso-repoint-confirm-dialog');
      expect(dialog).toHaveTextContent(OWN);
      expect(dialog).toHaveTextContent(/register/i);
      expect(patchCalls()).toHaveLength(0);

      fireEvent.click(screen.getByTestId('sso-repoint-confirm'));

      await waitFor(() => expect(patchCalls()).toHaveLength(1));
      const body = JSON.parse((patchCalls()[0]![1] as { body: string }).body);
      expect(body.issuer).toBe(NEW_ISSUER);
    });

    it('sends nothing when the administrator cancels', async () => {
      routeProvider('shared');
      await openEditAndSave(NEW_ISSUER);

      const dialog = await screen.findByTestId('sso-repoint-confirm-dialog');
      fireEvent.click(within(dialog.closest('[role="dialog"]') ?? dialog).getByRole('button', { name: /cancel/i }));

      await waitFor(() => expect(screen.queryByTestId('sso-repoint-confirm-dialog')).toBeNull());
      expect(patchCalls()).toHaveLength(0);
    });

    it('saves without asking when the issuer is unchanged', async () => {
      routeProvider('shared');
      await openEditAndSave();

      await waitFor(() => expect(patchCalls()).toHaveLength(1));
      expect(screen.queryByTestId('sso-repoint-confirm-dialog')).toBeNull();
    });

    it('saves without asking when the provider already uses its own redirect URI', async () => {
      routeProvider('per_provider');
      await openEditAndSave(NEW_ISSUER);

      await waitFor(() => expect(patchCalls()).toHaveLength(1));
      expect(screen.queryByTestId('sso-repoint-confirm-dialog')).toBeNull();
    });
  });

  it('reports a passed test sign-in on return and clears it from the address bar', async () => {
    window.history.replaceState(null, '', '/settings/sso?ssoCallbackTest=passed');
    routes({ org: jsonRes({ data: [PARTNER_PROVIDER] }) });
    render(<SsoProvidersPage />);

    expect(await screen.findByTestId('sso-callback-test-result')).toHaveTextContent(/succeeded/i);
    expect(window.location.search).toBe('');
  });

  it('reports a failed test sign-in on return', async () => {
    window.history.replaceState(null, '', '/settings/sso?ssoCallbackTest=failed');
    routes({ org: jsonRes({ data: [PARTNER_PROVIDER] }) });
    render(<SsoProvidersPage />);

    expect(await screen.findByTestId('sso-callback-test-result')).toHaveTextContent(/failed/i);
  });
});

describe('SsoProvidersPage says what happened', () => {
  const CUSTOMER_PROVIDER = { ...PARTNER_PROVIDER, id: 'cp-1', name: 'Acme Okta', partnerId: null, orgId: 'org-9', orgName: 'Acme Corp', status: 'inactive' as const };
  const details = (over: Record<string, unknown> = {}) => ({
    ...CUSTOMER_PROVIDER, preset: '', issuer: 'https://idp.example.com', clientId: 'client-1', scopes: 'openid profile email',
    attributeMapping: { email: 'email', name: 'name' }, allowedDomains: '', hasClientSecret: true, defaultRoleId: 'role-9', ...over,
  });
  let testAnswer: Response;
  let provider: Record<string, unknown>;

  beforeEach(() => {
    fetchWithAuth.mockReset();
    getJwtClaims.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    orgScopeRef.current = FLEET_SCOPE;
    authUserRef.current = {};
    provider = CUSTOMER_PROVIDER;
    testAnswer = jsonRes({ success: true, checked: 'issuer', message: 'Issuer reached; sign-in not tested' });
    fetchWithAuth.mockImplementation(async (url: string, opts?: { method?: string }) => {
      if (url === '/sso/providers?scope=all') return jsonRes({ data: provider.orgId ? [provider] : [] });
      if (url === '/sso/providers?scope=partner') return jsonRes({ data: provider.partnerId ? [provider] : [] });
      if (url.endsWith('/test')) return testAnswer;
      if (url === `/sso/providers/${provider.id}` && !opts?.method) return jsonRes({ data: details(provider) });
      if (url === '/roles?orgId=org-9') return jsonRes({ data: [{ id: 'role-9', name: 'Acme Staff', scope: 'organization' }] });
      return jsonRes({ data: [] });
    });
  });
  afterEach(() => { orgScopeRef.current = ORG_SCOPE; });

  const openEdit = async () => {
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    return screen.findByRole('button', { name: /save changes/i });
  };

  it('with all organizations in view, lists the providers of customers with their organization', async () => {
    render(<SsoProvidersPage />);
    expect(await screen.findByText('Acme Okta')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Acme Corp' })).toBeTruthy();
    expect(screen.queryByText(/No SSO providers configured/)).toBeNull();
  });

  it('with all organizations in view, a failed list is an error, not "none"', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (url.startsWith('/sso/providers') ? jsonRes({ error: 'x' }, false, 400) : jsonRes({ data: [] })));
    render(<SsoProvidersPage />);
    expect(await screen.findByText(/Failed to fetch SSO providers/)).toBeTruthy();
    expect(screen.queryByText(/No SSO providers configured/)).toBeNull();
  });

  it("reads the roles of the provider's organization before it is edited", async () => {
    await openEdit();
    expect((screen.getByLabelText(/Default role/i) as HTMLSelectElement).selectedOptions[0]!.textContent).toBe('Acme Staff');
  });

  it('a partner-wide provider is saved without auto-provisioning and default role', async () => {
    provider = { ...PARTNER_PROVIDER, orgId: null };
    fireEvent.click(await openEdit());
    const patch = await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((c) => (c[1] as { method?: string })?.method === 'PATCH');
      expect(call).toBeTruthy();
      return JSON.parse((call![1] as { body: string }).body);
    });
    expect(patch).not.toHaveProperty('autoProvision');
    expect(patch).not.toHaveProperty('defaultRoleId');
  });

  it('shows the test result inside the form, keeps what was typed and says the saved settings were tested', async () => {
    await openEdit();
    const name = screen.getByLabelText(/Provider name/i) as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Typed but not saved' } });
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }));
    const result = await screen.findByTestId('sso-form-test-result');
    expect(result.textContent).toMatch(/Issuer reached/);
    expect(result.textContent).toMatch(/saved settings/i);
    expect((screen.getByLabelText(/Provider name/i) as HTMLInputElement).value).toBe('Typed but not saved');
  });

  it('a passed test says the issuer was reached and sign-in was not tested', async () => {
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    const result = await screen.findByTestId('sso-test-result');
    expect(result.textContent).toMatch(/Issuer reached/);
    expect(result.textContent).toMatch(/not tested/i);
    expect(screen.queryByText(/Connection successful|configuration is valid/i)).toBeNull();
  });

  it('a provider without an issuer: nothing was tested', async () => {
    testAnswer = jsonRes({ success: false, code: 'sso_test_no_issuer', error: 'x' }, false, 400);
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    expect((await screen.findByTestId('sso-test-result')).textContent).toMatch(/Nothing was tested/);
  });

  it('only a failure of the issuer is reported as one', async () => {
    testAnswer = jsonRes({ error: 'MFA verification required' }, false, 403);
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    const refused = await screen.findByTestId('sso-test-result');
    expect(refused.textContent).toMatch(/The test did not run/);
    expect(refused.textContent).toMatch(/MFA verification required/);
    expect(refused.textContent).not.toMatch(/issuer/i);
  });

  it('an issuer that does not answer is named as the reason', async () => {
    testAnswer = jsonRes({ success: false, code: 'sso_test_issuer_unreachable', error: 'no answer' }, false, 400);
    render(<SsoProvidersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    expect((await screen.findByTestId('sso-test-result')).textContent).toMatch(/issuer could not be read/i);
  });

  describe('late answers', () => {
    const SECOND = { ...CUSTOMER_PROVIDER, id: 'cp-2', name: 'Beta Entra' };
    const held: Record<string, (res: Response) => void> = {};
    beforeEach(() => {
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (url === '/sso/providers?scope=all') return jsonRes({ data: [CUSTOMER_PROVIDER, SECOND] });
        if (url === '/sso/providers/cp-1' || url === '/sso/providers/cp-1/test') {
          return new Promise<Response>((resolve) => { held[url] = resolve; });
        }
        if (url === '/sso/providers/cp-2') return jsonRes({ data: details({ id: 'cp-2', name: 'Beta Entra' }) });
        return jsonRes({ data: [] });
      });
    });

    it('the details of a provider clicked earlier do not replace the form of the one clicked last', async () => {
      render(<SsoProvidersPage />);
      const [first, second] = await screen.findAllByRole('button', { name: 'Edit' });
      fireEvent.click(first!);
      fireEvent.click(second!);
      await waitFor(() => expect((screen.getByLabelText(/Provider name/i) as HTMLInputElement).value).toBe('Beta Entra'));
      await act(async () => { held['/sso/providers/cp-1']!(jsonRes({ data: details() })); });
      expect((screen.getByLabelText(/Provider name/i) as HTMLInputElement).value).toBe('Beta Entra');
    });

    it('a test result does not appear over the form of another provider', async () => {
      render(<SsoProvidersPage />);
      fireEvent.click((await screen.findAllByRole('button', { name: 'Test' }))[0]!);
      fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1]!);
      await screen.findByLabelText(/Provider name/i);
      await act(async () => { held['/sso/providers/cp-1/test']!(jsonRes({ success: true })); });
      expect(screen.queryByTestId('sso-test-result')).toBeNull();
      expect((screen.getByLabelText(/Provider name/i) as HTMLInputElement).value).toBe('Beta Entra');
    });
  });
});
