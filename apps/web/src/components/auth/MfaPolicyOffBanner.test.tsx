import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MfaPolicyOffBanner, { PARTNER_SETTINGS_SAVED_EVENT } from './MfaPolicyOffBanner';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/lib/i18n', () => ({ default: {} }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

type BannerUser = {
  id: string;
  canManagePartnerWide?: boolean;
  permissions?: Array<{ resource: string; action: string }>;
} | null;

// PATCH /orgs/partners/me requires organizations:write (#10295).
const ORGS_WRITE = [{ resource: 'organizations', action: 'write' }];
type Scope = 'system' | 'partner' | 'organization' | null;

const state = vi.hoisted(() => ({
  user: null as BannerUser,
  claims: { status: 'resolved', claims: { scope: 'partner' as Scope, orgId: null, partnerId: 'p1' } } as
    | { status: 'unresolved' }
    | { status: 'resolved'; claims: { scope: Scope; orgId: string | null; partnerId: string | null } },
}));

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector?: (s: { user: BannerUser }) => unknown) => {
      const s = { user: state.user };
      return selector ? selector(s) : s;
    },
    { getState: () => ({ user: state.user }) },
  ),
}));

vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => state.claims,
}));

import { invalidatePartnersMe } from '@/lib/api/partnersMe';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const DISMISS_KEY = 'breeze.mfaPolicyOffBannerDismissedOn';
const TEST_ID = 'mfa-policy-off-banner';

const partnerResponse = (requireMfa: boolean | undefined): Response =>
  ({
    ok: true,
    status: 200,
    json: async () => ({
      id: 'p1',
      name: 'Acme MSP',
      settings: requireMfa === undefined ? {} : { security: { requireMfa } },
    }),
  }) as unknown as Response;

function todayKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

beforeEach(() => {
  // partners/me reads are shared while in flight (#9172); a test that leaves one
  // pending must not hand it to the next test.
  invalidatePartnersMe();
  state.user = { id: 'user-1', canManagePartnerWide: true, permissions: ORGS_WRITE };
  state.claims = { status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p1' } };
  fetchWithAuthMock.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

describe('MfaPolicyOffBanner', () => {
  it('renders for a partner policy-manager whose partner has requireMfa absent', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(undefined));

    render(<MfaPolicyOffBanner />);

    expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/partners/me');
    expect(screen.getByText('mfaPolicyOffBanner.message')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'mfaPolicyOffBanner.cta' })).toHaveAttribute(
      'href',
      '/settings/partner#security',
    );
  });

  it('on Partner settings itself, the button opens the Security tab', async () => {
    window.history.replaceState({}, '', '/settings/partner#company');
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    const heard = vi.fn();
    window.addEventListener('hashchange', heard);
    render(<MfaPolicyOffBanner placement="page" />);
    // Claimed: left to the router, the address would change without a hashchange.
    expect(fireEvent.click(await screen.findByRole('link'))).toBe(false);
    await waitFor(() => expect(heard).toHaveBeenCalled());
    expect(window.location.hash).toBe('#security');
    window.removeEventListener('hashchange', heard);
  });

  it('renders when requireMfa is explicitly false', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    render(<MfaPolicyOffBanner />);
    expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
  });

  it('renders nothing while the partner enforces single sign-on (#13413)', async () => {
    const partner = { id: 'p1', settings: { security: { requireMfa: false } } };
    const answer = (ssoRequired: boolean) => ({ ok: true, status: 200, json: async () => ({ ...partner, ssoRequired }) }) as unknown as Response;
    fetchWithAuthMock.mockResolvedValueOnce(answer(true));
    render(<MfaPolicyOffBanner />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();

    // Enforcement was turned off again.
    fetchWithAuthMock.mockResolvedValueOnce(answer(false));
    act(() => { window.dispatchEvent(new Event(PARTNER_SETTINGS_SAVED_EVENT)); });
    expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
  });

  it('renders nothing when requireMfa is true', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(true));
    render(<MfaPolicyOffBanner />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('renders nothing (and never fetches) for an organization-scoped session', async () => {
    state.claims = { status: 'resolved', claims: { scope: 'organization', orgId: 'o1', partnerId: 'p1' } };
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('renders nothing (and never fetches) while the scope is still unresolved', async () => {
    state.claims = { status: 'unresolved' };
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('renders nothing (and never fetches) for a partner user who cannot manage partner-wide policies', async () => {
    state.user = { id: 'user-1', canManagePartnerWide: false, permissions: ORGS_WRITE };
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  // #10295: a Partner Viewer has full partner access (canManagePartnerWide) but
  // only organizations:read, so the "Require MFA" CTA leads to a form it cannot save.
  it('renders nothing (and never fetches) for a partner user without organizations:write', async () => {
    state.user = {
      id: 'user-1',
      canManagePartnerWide: true,
      permissions: [{ resource: 'organizations', action: 'read' }],
    };
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('renders nothing (and never fetches) while the permission list has not loaded', async () => {
    state.user = { id: 'user-1', canManagePartnerWide: true };
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('appears once permissions land, and hides again when organizations:write is revoked', async () => {
    state.user = { id: 'user-1', canManagePartnerWide: true };
    fetchWithAuthMock.mockResolvedValue(partnerResponse(undefined));
    const { rerender } = render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();

    state.user = { id: 'user-1', canManagePartnerWide: true, permissions: ORGS_WRITE };
    rerender(<MfaPolicyOffBanner />);
    expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);

    state.user = { id: 'user-1', canManagePartnerWide: true, permissions: [{ resource: 'organizations', action: 'read' }] };
    rerender(<MfaPolicyOffBanner />);
    await waitFor(() => expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument());
  });

  it('renders for a wildcard (*:*) admin grant', async () => {
    state.user = { id: 'user-1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] };
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(undefined));
    render(<MfaPolicyOffBanner />);
    expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
  });

  it('renders nothing when there is no authenticated user', async () => {
    state.user = null;
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('renders nothing when the fetch fails', async () => {
    fetchWithAuthMock.mockResolvedValueOnce({ ok: false, status: 403 } as unknown as Response);
    render(<MfaPolicyOffBanner />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it("dismisses for the day and writes today's date to localStorage", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    render(<MfaPolicyOffBanner />);
    await screen.findByTestId(TEST_ID);

    fireEvent.click(screen.getByLabelText('mfaPolicyOffBanner.dismiss'));

    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
    expect(window.localStorage.getItem(DISMISS_KEY)).toBe(todayKey());
  });

  it('stays hidden for the rest of the day once dismissed today', async () => {
    window.localStorage.setItem(DISMISS_KEY, todayKey());
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    render(<MfaPolicyOffBanner />);
    await act(async () => {});
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('comes back when the stored dismissal date is stale (yesterday)', async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    window.localStorage.setItem(
      DISMISS_KEY,
      `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`,
    );
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    render(<MfaPolicyOffBanner />);
    expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
  });

  it('ignores a stale response that resolves after a newer re-check (latest request wins)', async () => {
    let resolveInitial: (r: Response) => void = () => {};
    fetchWithAuthMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveInitial = resolve; }))
      .mockResolvedValueOnce(partnerResponse(true));
    render(<MfaPolicyOffBanner />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));

    // Save turned MFA on; the re-check resolves first.
    act(() => {
      window.dispatchEvent(new Event(PARTNER_SETTINGS_SAVED_EVENT));
    });
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    await act(async () => {});

    // The slow initial GET (pre-save state: MFA off) lands last.
    await act(async () => {
      resolveInitial(partnerResponse(false));
    });

    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('renders nothing when a 200 response body is not valid JSON', async () => {
    fetchWithAuthMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('bad json'); },
    } as unknown as Response);
    render(<MfaPolicyOffBanner />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('renders nothing when the fetch throws (network error)', async () => {
    fetchWithAuthMock.mockRejectedValueOnce(new TypeError('network down'));
    render(<MfaPolicyOffBanner />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
  });

  it('re-checks and hides after the partner settings page reports a save that turned MFA on', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(partnerResponse(false))
      .mockResolvedValueOnce(partnerResponse(true));
    render(<MfaPolicyOffBanner />);
    await screen.findByTestId(TEST_ID);

    act(() => {
      window.dispatchEvent(new Event(PARTNER_SETTINGS_SAVED_EVENT));
    });

    await waitFor(() => expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument());
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });

  // #9031: the banner sits above the h1 on every page; a live region re-announces
  // on every load, and a stacked CTA made it 80-140px tall.
  it('is not a live region (no role=status/alert)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    render(<MfaPolicyOffBanner />);
    const banner = await screen.findByTestId(TEST_ID);
    expect(banner).not.toHaveAttribute('role', 'status');
    expect(banner).not.toHaveAttribute('role', 'alert');
    expect(banner.getAttribute('aria-live')).toBeNull();
    expect(banner.tagName).toBe('ASIDE');
    expect(banner).toHaveAttribute('aria-label', 'mfaPolicyOffBanner.label');
  });

  it('renders the CTA inline with the message on one row', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(partnerResponse(false));
    render(<MfaPolicyOffBanner />);
    const banner = await screen.findByTestId(TEST_ID);
    const message = screen.getByText('mfaPolicyOffBanner.message');
    const cta = screen.getByRole('link', { name: 'mfaPolicyOffBanner.cta' });
    // Message and CTA are siblings in one wrapping row, not a stacked block.
    expect(cta.parentElement).toBe(message.parentElement);
    expect(message.parentElement?.className).toMatch(/\bflex-wrap\b/);
  });

  describe('route ownership on /settings/partner (#9171)', () => {
    const setPath = (path: string) => window.history.pushState({}, '', path);
    afterEach(() => setPath('/'));

    it('layout instance renders nothing on /settings/partner (the page owns it)', async () => {
      setPath('/settings/partner');
      fetchWithAuthMock.mockResolvedValue(partnerResponse(undefined));
      render(<MfaPolicyOffBanner />);
      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
    });

    it('layout instance hides on soft navigation in and reappears on the way out', async () => {
      setPath('/devices');
      fetchWithAuthMock.mockResolvedValue(partnerResponse(undefined));
      render(<MfaPolicyOffBanner />);
      expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
      act(() => {
        setPath('/settings/partner');
        document.dispatchEvent(new Event('astro:page-load'));
      });
      expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
      act(() => {
        setPath('/devices');
        document.dispatchEvent(new Event('astro:page-load'));
      });
      expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
    });

    it('layout instance picks up a dismissal made on the page copy after soft navigation away', async () => {
      setPath('/devices');
      fetchWithAuthMock.mockResolvedValue(partnerResponse(undefined));
      render(<MfaPolicyOffBanner />);
      expect(await screen.findByTestId(TEST_ID)).toBeInTheDocument();
      act(() => {
        setPath('/settings/partner');
        document.dispatchEvent(new Event('astro:page-load'));
      });
      // Page copy dismissed (it writes the shared per-day key).
      window.localStorage.setItem(DISMISS_KEY, todayKey());
      act(() => {
        setPath('/devices');
        document.dispatchEvent(new Event('astro:page-load'));
      });
      expect(screen.queryByTestId(TEST_ID)).not.toBeInTheDocument();
    });

    it('page placement renders on /settings/partner without the layout margin and shares the dismissal', async () => {
      setPath('/settings/partner');
      fetchWithAuthMock.mockResolvedValue(partnerResponse(undefined));
      render(<MfaPolicyOffBanner placement="page" />);
      const banner = await screen.findByTestId(TEST_ID);
      expect(banner).not.toHaveClass('mb-4');
      fireEvent.click(screen.getByRole('button', { name: 'mfaPolicyOffBanner.dismiss' }));
      expect(window.localStorage.getItem(DISMISS_KEY)).toBe(todayKey());
    });
  });
});
