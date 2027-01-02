import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ConsentForm from './ConsentForm';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const interactionFixture = (
  overrides: Partial<{
    partners: { partnerId: string; partnerName: string; effectiveScopes?: string[] }[];
    scopes: string[];
    display_name: string;
    redirect_uri: string;
    redirect_origin: string;
    client_id: string;
    registration: 'metadata_document' | 'dynamic';
    client_id_host: string | null;
    redirect_host: string;
    localhost_redirect: boolean;
  }> = {},
) => ({
  uid: 'uid-1',
  client: {
    client_id: overrides.client_id ?? 'client_abc',
    display_name: overrides.display_name ?? 'Claude',
    verification: 'unverified' as const,
    redirect_uri: overrides.redirect_uri ?? 'https://claude.ai/api/mcp/auth_callback',
    redirect_origin: overrides.redirect_origin ?? 'https://claude.ai',
    registration: overrides.registration ?? ('dynamic' as const),
    client_id_host: overrides.client_id_host ?? null,
    redirect_host: overrides.redirect_host ?? 'claude.ai',
    localhost_redirect: overrides.localhost_redirect ?? false,
  },
  scopes: overrides.scopes ?? ['mcp:read', 'mcp:write'],
  resource: 'https://us.2breeze.app/mcp/server',
  partners: overrides.partners ?? [{ partnerId: 'p1', partnerName: 'Acme MSP' }],
});

describe('ConsentForm', () => {
  const originalLocation = window.location;
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...originalLocation, href: 'http://localhost/oauth/consent?uid=uid-1' },
    });
  });

  it('renders client name, scopes, and Approve/Deny once details load', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);

    expect(await screen.findByText(/Claude wants to access your Breeze tenant/)).toBeTruthy();
    expect(screen.getByText(/Read your fleet data/)).toBeTruthy();
    expect(screen.getByText(/Make non-destructive changes/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Approve/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Deny/ })).toBeTruthy();
    expect(screen.queryByLabelText(/Connect to which tenant/)).toBeNull();
  });

  it('leads to the connected apps of the account, in a new tab so that the request stays open', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);
    const link = await screen.findByRole('link', { name: 'Account → Connected apps' });
    expect(link).toHaveAttribute('href', '/account/connected-apps');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.closest('p')).toHaveTextContent('You can revoke this access anytime from Account → Connected apps.');
  });

  it('shows the client_id as a subtitle when client_name differs', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);
    // Heading is the human-readable client_name; the opaque client_id is
    // surfaced underneath so reviewers can still verify which OAuth client
    // is asking — important because client_name is operator-supplied.
    expect(await screen.findByText(/Claude wants to access your Breeze tenant/)).toBeTruthy();
    expect(screen.getByText(/Client ID: client_abc/)).toBeTruthy();
  });

  it('omits the client_id subtitle when client_name fell back to client_id', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(interactionFixture({ display_name: 'client_abc' })),
    );
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/client_abc wants to access your Breeze tenant/)).toBeTruthy();
    expect(screen.queryByText(/Client ID:/)).toBeNull();
  });

  it('labels the integration as unverified (MCP-OAUTH-08)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/Unverified integration/)).toBeTruthy();
    expect(screen.getByText(/self-reported and could impersonate/)).toBeTruthy();
  });

  it('shows the exact callback origin the code will be sent to (MCP-OAUTH-08)', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        interactionFixture({
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback?x=1',
          redirect_origin: 'https://claude.ai',
        }),
      ),
    );
    render(<ConsentForm uid="uid-1" />);
    const origin = await screen.findByTestId('oauth-callback-origin');
    expect(origin.textContent).toBe('https://claude.ai');
  });

  // B-W03 (#6157): Client ID Metadata Document clients.
  const cimdFixture = (extra: Parameters<typeof interactionFixture>[0] = {}) => interactionFixture({
    client_id: 'https://client.example.com/oauth/metadata.json',
    display_name: 'Example Agent',
    registration: 'metadata_document',
    client_id_host: 'client.example.com',
    redirect_uri: 'https://app.example.org/callback',
    redirect_origin: 'https://app.example.org',
    redirect_host: 'app.example.org',
    ...extra,
  });

  it('ConsentForm shows the metadata host line only for metadata_document', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(cimdFixture()));
    const { unmount } = render(<ConsentForm uid="uid-1" />);
    const line = await screen.findByTestId('oauth-metadata-host');
    expect(line.textContent).toContain('client.example.com');
    expect(screen.getByText(/Unverified integration/)).toBeTruthy();
    unmount();

    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);
    await screen.findByText(/Claude wants to access your Breeze tenant/);
    expect(screen.queryByTestId('oauth-metadata-host')).toBeNull();
  });

  it('ConsentForm shows the localhost warning only for metadata_document + localhost_redirect', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(cimdFixture({
      redirect_uri: 'http://127.0.0.1:3000/cb', redirect_origin: 'http://127.0.0.1:3000', redirect_host: '127.0.0.1', localhost_redirect: true,
    })));
    const { unmount } = render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByTestId('oauth-localhost-warning')).toBeTruthy();
    unmount();

    // A DCR client with a loopback callback: no CIMD-specific warning.
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture({
      redirect_uri: 'http://127.0.0.1:3000/cb', redirect_origin: 'http://127.0.0.1:3000', redirect_host: '127.0.0.1', localhost_redirect: true,
    })));
    const second = render(<ConsentForm uid="uid-1" />);
    await screen.findByText(/Claude wants to access your Breeze tenant/);
    expect(screen.queryByTestId('oauth-localhost-warning')).toBeNull();
    second.unmount();

    // A CIMD client with a public https callback: no warning either.
    fetchMock.mockResolvedValueOnce(jsonResponse(cimdFixture()));
    render(<ConsentForm uid="uid-1" />);
    await screen.findByTestId('oauth-metadata-host');
    expect(screen.queryByTestId('oauth-localhost-warning')).toBeNull();
  });

  it('ConsentForm still renders the redirect host prominently', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(cimdFixture()));
    render(<ConsentForm uid="uid-1" />);
    const origin = await screen.findByTestId('oauth-callback-origin');
    expect(origin.textContent).toBe('https://app.example.org');
  });

  it('renders a script-bearing display name as inert escaped text, never markup (MCP-OAUTH-08)', async () => {
    const malicious = '<script>alert(1)</script>Claude';
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture({ display_name: malicious })));
    const { container } = render(<ConsentForm uid="uid-1" />);
    // The literal (unescaped) string appears in the heading as text…
    expect(await screen.findByText(new RegExp('<script>alert\\(1\\)</script>Claude'))).toBeTruthy();
    // …and no real <script> element was injected into the DOM.
    expect(container.querySelector('script')).toBeNull();
  });

  it('fails closed when the callback redirect metadata is missing (MCP-OAUTH-08)', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(interactionFixture({ redirect_uri: '', redirect_origin: '' })),
    );
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/Can't verify the callback destination/)).toBeTruthy();
    // No Approve button in the fail-closed state.
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('shows mcp:execute as a high-risk device action scope', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture({
      scopes: ['openid', 'offline_access', 'mcp:read', 'mcp:write', 'mcp:execute'],
    })));
    render(<ConsentForm uid="uid-1" />);

    const executeScope = await screen.findByText(/Run high-risk actions on devices/);
    expect(executeScope).toBeTruthy();
    expect(executeScope.className).toContain('text-destructive-ink');
  });

  it('shows the tenant picker only when more than one partner is available', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        interactionFixture({
          partners: [
            { partnerId: 'p1', partnerName: 'Acme MSP' },
            { partnerId: 'p2', partnerName: 'Globex IT' },
          ],
        }),
      ),
    );
    render(<ConsentForm uid="uid-1" />);

    const select = (await screen.findByLabelText(/Connect to which tenant/)) as HTMLSelectElement;
    expect(select.value).toBe('p1');
    expect(select.options).toHaveLength(2);
  });

  it('renders the SELECTED partner effectiveScopes, not the top-level requested scopes (design §1)', async () => {
    // details.scopes carries the full client-requested set, but the
    // read-only partner's policy narrows it to mcp:read only. The consent
    // screen must reflect what will ACTUALLY be granted for the selected
    // partner, not the raw request.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        interactionFixture({
          scopes: ['mcp:read', 'mcp:write', 'mcp:execute'],
          partners: [
            { partnerId: 'p1', partnerName: 'Read-Only MSP', effectiveScopes: ['mcp:read'] },
            {
              partnerId: 'p2',
              partnerName: 'Full-Access MSP',
              effectiveScopes: ['mcp:read', 'mcp:write', 'mcp:execute'],
            },
          ],
        }),
      ),
    );
    render(<ConsentForm uid="uid-1" />);

    // p1 (read-only) is selected by default (first partner).
    expect(await screen.findByText(/Read your fleet data/)).toBeTruthy();
    expect(screen.queryByText(/Make non-destructive changes/)).toBeNull();
    expect(screen.queryByText(/Run high-risk actions on devices/)).toBeNull();

    // Switching to the full-access partner reveals the full effective set.
    const select = (await screen.findByLabelText(/Connect to which tenant/)) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'p2' } });

    expect(await screen.findByText(/Make non-destructive changes/)).toBeTruthy();
    expect(screen.getByText(/Run high-risk actions on devices/)).toBeTruthy();
  });

  it('falls back to details.scopes when the selected partner has no effectiveScopes field', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        interactionFixture({
          scopes: ['mcp:read', 'mcp:write'],
          partners: [{ partnerId: 'p1', partnerName: 'Acme MSP' }],
        }),
      ),
    );
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/Read your fleet data/)).toBeTruthy();
    expect(screen.getByText(/Make non-destructive changes/)).toBeTruthy();
  });

  it('navigates to /auth with next= when the API returns 401', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
    render(<ConsentForm uid="uid-1" />);

    const link = (await screen.findByRole('link', { name: /Sign in/ })) as HTMLAnchorElement;
    expect(link.href).toContain('/auth?next=');
    expect(decodeURIComponent(link.href)).toContain('/oauth/consent?uid=uid-1');
    expect(window.location.href).toContain('/auth?next=');
    expect(decodeURIComponent(window.location.href)).toContain('/oauth/consent?uid=uid-1');
  });

  it('shows an expired message when the API returns 404', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 404));
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/Authorization request expired/)).toBeTruthy();
  });

  it('posts approve=true with the chosen partner_id and follows redirectTo', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    fetchMock.mockResolvedValueOnce(jsonResponse({ redirectTo: 'https://client.example/cb?code=abc' }));

    render(<ConsentForm uid="uid-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenLastCalledWith(
        '/oauth/interaction/uid-1/consent',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ partner_id: 'p1', approve: true, mcp_domains: null, mcp_tool_list_mode: null }),
        }),
      );
    });
    await waitFor(() => {
      expect(window.location.href).toBe('https://client.example/cb?code=abc');
    });
  });

  it('posts mcp_domains null by default', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    fetchMock.mockResolvedValueOnce(jsonResponse({ redirectTo: 'https://client.example/cb?code=abc' }));

    render(<ConsentForm uid="uid-1" />);
    expect((await screen.findByTestId('mcp-domains-all') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('mcp-domains-reconnect-note')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
    expect(body).toEqual({ partner_id: 'p1', approve: true, mcp_domains: null, mcp_tool_list_mode: null });
  });

  it('posts the selected list', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    fetchMock.mockResolvedValueOnce(jsonResponse({ redirectTo: 'https://client.example/cb?code=abc' }));

    render(<ConsentForm uid="uid-1" />);
    fireEvent.click(await screen.findByTestId('mcp-domains-selected'));
    // Zero boxes ticked: the picker is invalid, so Approve is disabled.
    expect((screen.getByRole('button', { name: /Approve/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('mcp-domain-tickets'));
    fireEvent.click(screen.getByTestId('mcp-domain-devices'));
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
    expect(body).toEqual({ partner_id: 'p1', approve: true, mcp_domains: ['devices', 'tickets'], mcp_tool_list_mode: null });
  });

  it('posts approve=false on Deny', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    fetchMock.mockResolvedValueOnce(jsonResponse({ redirectTo: 'https://client.example/cb?error=access_denied' }));

    render(<ConsentForm uid="uid-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Deny/ }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenLastCalledWith(
        '/oauth/interaction/uid-1/consent',
        expect.objectContaining({
          body: JSON.stringify({ partner_id: 'p1', approve: false, mcp_domains: null, mcp_tool_list_mode: null }),
        }),
      );
    });
  });

  it('shows the API error message when consent submission fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not a member of this partner' }, 403));

    render(<ConsentForm uid="uid-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }));

    expect(await screen.findByText(/not a member of this partner/)).toBeTruthy();
  });

  it('explains an MFA refusal of the decision instead of a bare status', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403));
    render(<ConsentForm uid="uid-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }));
    expect(await screen.findByText(/Multi-factor authentication is required/)).toBeTruthy();
  });

  it('shows the MFA message up front and offers no decision when the session lacks MFA', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...interactionFixture(), decision_requires_mfa: true }));
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/Multi-factor authentication is required/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Deny/ })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tells a session without MFA what to do next and links to second-factor setup', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...interactionFixture(), decision_requires_mfa: true }));
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/sign in again with your second factor, or set one up first/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Set up a second factor' });
    expect(link.getAttribute('href')).toBe('/auth/mfa/setup');
  });

  it('offers approve and deny when the session has MFA', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...interactionFixture(), decision_requires_mfa: false }));
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByRole('button', { name: /Approve/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Deny/ })).toBeTruthy();
    expect(screen.queryByText(/Multi-factor authentication is required/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Set up a second factor' })).toBeNull();
  });

  describe('request that cannot be completed in this browser', () => {
    const refusal = { message: 'server text', code: 'interaction_not_in_this_browser' };
    const translated = /can't be completed in this browser.*another browser.*replaced by a newer request.*ended or changed/s;

    it('shows the translated explanation when the details request is refused', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(refusal, 403));
      render(<ConsentForm uid="uid-1" />);
      expect(await screen.findByText(translated)).toBeTruthy();
      expect(screen.queryByText(/server text/)).toBeNull();
    });

    it('shows the translated explanation when the decision is refused', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
      fetchMock.mockResolvedValueOnce(jsonResponse(refusal, 403));
      render(<ConsentForm uid="uid-1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Approve/ }));
      expect(await screen.findByText(translated)).toBeTruthy();
      expect(screen.queryByText(/server text/)).toBeNull();
    });
  });

  it('shows the no-tenants state when partners[] is empty', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture({ partners: [] })));
    render(<ConsentForm uid="uid-1" />);
    expect(await screen.findByText(/No tenant available/)).toBeTruthy();
  });

  describe('redirect-loop guard', () => {
    it('shows the redirect-loop hard-stop on the second 401 for the same uid', async () => {
      // First 401 sets the marker and triggers the redirect.
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      const { unmount } = render(<ConsentForm uid="uid-1" />);
      await screen.findByRole('link', { name: /Sign in/ });
      unmount();

      // Second mount with the marker present → hard stop.
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      render(<ConsentForm uid="uid-1" />);
      expect(await screen.findByText(/We can't sign you in/)).toBeTruthy();
      expect(await screen.findByText(/cookies or site storage may be blocked/i)).toBeTruthy();
    });

    it('clears the marker when the second 401 hits, so manual retry succeeds', async () => {
      // Trip the loop.
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      const first = render(<ConsentForm uid="uid-1" />);
      await screen.findByRole('link', { name: /Sign in/ });
      first.unmount();

      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      const second = render(<ConsentForm uid="uid-1" />);
      await screen.findByText(/We can't sign you in/);
      second.unmount();

      // Marker should now be cleared. A third attempt should fall through to
      // the normal redirect (not the hard-stop) because the slot is empty.
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      render(<ConsentForm uid="uid-1" />);
      const link = (await screen.findByRole('link', { name: /Sign in/ })) as HTMLAnchorElement;
      expect(link.href).toContain('/auth?next=');
    });

    it('does not collide across uids — uid-A marker does not trip uid-B', async () => {
      // uid-A first 401 sets marker for uid-A.
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      const a = render(<ConsentForm uid="uid-A" />);
      await screen.findByRole('link', { name: /Sign in/ });
      a.unmount();

      // uid-B first 401 should NOT see the loop guard (different key).
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      render(<ConsentForm uid="uid-B" />);
      const link = (await screen.findByRole('link', { name: /Sign in/ })) as HTMLAnchorElement;
      expect(link.href).toContain('/auth?next=');
      expect(decodeURIComponent(link.href)).toContain('uid=uid-B');
    });

    it('clears the marker on a successful (non-401) interaction load', async () => {
      // Set the marker by tripping a 401.
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      const first = render(<ConsentForm uid="uid-1" />);
      await screen.findByRole('link', { name: /Sign in/ });
      first.unmount();

      // Successful load should clear the marker so future flows start fresh.
      fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
      const second = render(<ConsentForm uid="uid-1" />);
      await screen.findByText(/Claude wants to access your Breeze tenant/);
      second.unmount();

      // Verify the marker is gone — a subsequent 401 should redirect (not hard-stop).
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
      render(<ConsentForm uid="uid-1" />);
      await screen.findByRole('link', { name: /Sign in/ });
      expect(screen.queryByText(/We can't sign you in/)).toBeNull();
    });

    it('treats a sessionStorage failure as a redirect loop (fail-closed)', async () => {
      const originalStorage = window.sessionStorage;
      const throwing = {
        getItem: () => { throw new Error('storage blocked'); },
        setItem: () => { throw new Error('storage blocked'); },
        removeItem: () => { throw new Error('storage blocked'); },
        clear: () => {},
        key: () => null,
        length: 0,
      };
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        value: throwing,
      });

      try {
        fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
        render(<ConsentForm uid="uid-1" />);
        expect(await screen.findByText(/We can't sign you in/)).toBeTruthy();
      } finally {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          value: originalStorage,
        });
      }
    });
  });
});

describe('ConsentForm — MCP tool list mode (#12429)', () => {
  const effective = (mode: 'full' | 'progressive', source: 'credential' | 'deployment_default' = 'credential') => ({ mode, source });
  const partner = (partnerId: string, prior: 'full' | 'progressive' | null, eff: ReturnType<typeof effective>) => ({
    partnerId, partnerName: `Partner ${partnerId}`, prior_mcp_tool_list_mode: prior, effective_mcp_tool_list_mode: eff,
  });
  const select = () => screen.getByTestId('mcp-tool-list-mode') as HTMLSelectElement;
  const line = () => screen.getByTestId('mcp-tool-list-effective').textContent;

  async function open(partners: ReturnType<typeof partner>[], mcp_tool_list_default = 'full') {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...interactionFixture({ partners }), mcp_tool_list_default }));
    fetchMock.mockResolvedValue(jsonResponse({ redirectTo: 'http://localhost/done' }));
    render(<ConsentForm uid="uid-1" />);
    await screen.findByTestId('mcp-tool-list-mode');
  }
  async function submitted(button: RegExp) {
    fireEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    return JSON.parse(String(fetchMock.mock.calls[1]![1]!.body));
  }

  it("starts from the selected partner's prior mode and shows its effective value", async () => {
    await open([partner('p1', 'full', effective('full'))], 'progressive');
    expect(select().value).toBe('full');
    expect(line()).toContain('Full — set on this connection');
    expect(await submitted(/Approve/)).toMatchObject({ approve: true, mcp_tool_list_mode: 'full' });
  });

  it('resets to the other partner\'s prior mode on a partner change (full in A, progressive in B)', async () => {
    await open([partner('A', 'full', effective('full')), partner('B', 'progressive', effective('progressive'))]);
    expect(select().value).toBe('full');
    fireEvent.change(screen.getByLabelText(/Connect to which tenant/), { target: { value: 'B' } });
    expect(select().value).toBe('progressive');
    expect(await submitted(/Approve/)).toMatchObject({ partner_id: 'B', mcp_tool_list_mode: 'progressive' });
  });

  it('a choice made for one partner is not carried to another', async () => {
    await open([partner('A', null, effective('full', 'deployment_default')), partner('B', null, effective('full', 'deployment_default'))]);
    fireEvent.change(select(), { target: { value: 'progressive' } });
    fireEvent.change(screen.getByLabelText(/Connect to which tenant/), { target: { value: 'B' } });
    expect(select().value).toBe('inherit');
    expect(await submitted(/Approve/)).toMatchObject({ partner_id: 'B', mcp_tool_list_mode: null });
  });

  it('no prior connection: inherits, naming the deployment default; denying posts null', async () => {
    await open([partner('p1', null, effective('progressive', 'deployment_default'))], 'progressive');
    expect(select().value).toBe('inherit');
    expect(line()).toContain('Progressive — deployment default');
    fireEvent.change(select(), { target: { value: 'full' } });
    expect(await submitted(/Deny/)).toMatchObject({ approve: false, mcp_tool_list_mode: null });
  });

  it('an older API that sends neither field still renders, inheriting', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);
    await screen.findByTestId('mcp-tool-list-mode');
    expect(select().value).toBe('inherit');
  });
});

describe('ConsentForm by keyboard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps the focus while it sends, sends once, and then puts it on the error and says it', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(jsonResponse(interactionFixture()));
    render(<ConsentForm uid="uid-1" />);
    const approve = await screen.findByRole('button', { name: /Approve/ });
    const region = screen.getAllByRole('alert').find((el) => el.textContent === '')!;
    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    approve.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(approve).toHaveFocus();
    await act(async () => answer(jsonResponse({ message: 'The request is over' }, 400)));
    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toHaveFocus();
    expect(region).toHaveTextContent('The request is over');
  });
});
