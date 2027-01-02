import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  apiLogout: vi.fn(),
  apiPrepare: vi.fn(),
  localLogout: vi.fn(),
  accessToken: 'access-old' as string | null,
  permissions: undefined as Array<{ resource: string; action: string }> | undefined,
  user: {
    id: 'user-1', name: 'User One', email: 'user@example.com', mfaEnabled: false,
    avatarUrl: '/api/v1/users/user-1/avatar?v=1',
  } as { id: string; name: string; email: string; mfaEnabled: boolean; avatarUrl: string } | null,
  isAuthenticated: true,
}));
vi.mock('../../stores/auth', () => {
  const state = () => ({
    user: authState.user && { ...authState.user, permissions: authState.permissions },
    isAuthenticated: authState.isAuthenticated,
  });
  // Selector-aware like the real zustand hook: usePermissions() selects
  // `s.user?.permissions` (#6396).
  const useAuthStore = Object.assign(
    (selector?: (s: ReturnType<typeof state>) => unknown) => (selector ? selector(state()) : state()),
    {
      getState: () => ({
        logout: authState.localLogout,
        tokens: authState.accessToken ? { accessToken: authState.accessToken } : null,
      }),
    },
  );
  return {
    useAuthStore,
    apiLogout: authState.apiLogout,
    apiPrepareCfTerminalLogout: authState.apiPrepare,
    fetchWithAuth: vi.fn(),
  };
});

const featureState = vi.hoisted(() => ({ cfEnabled: false, load: vi.fn(), features: {} as Record<string, boolean> }));
vi.mock('../../stores/featuresStore', () => {
  const useFeaturesStore = Object.assign(
    (selector: (state: unknown) => unknown) => selector({ features: featureState.features, load: featureState.load }),
    { getState: () => ({ cfAccessLogin: { enabled: featureState.cfEnabled } }) },
  );
  return { useFeaturesStore };
});

vi.mock('../../stores/aiStore', () => ({ useAiStore: () => ({ isOpen: false, toggle: vi.fn() }) }));
vi.mock('../../stores/helpStore', () => ({ useHelpStore: () => ({ isOpen: false, toggle: vi.fn() }) }));
const reply = vi.hoisted(() => ({
  carried: null as { ticketId: string } | null, claimed: null as string | null,
  pageTicketId: null as string | null, unread: 0,
}));
const dock = vi.hoisted(() => ({ active: null as string | null, claim: vi.fn(), release: vi.fn() }));
vi.mock('../../stores/ticketSessionStore', () => ({
  useTicketSessionStore: (select: (state: typeof reply) => unknown) => select(reply),
}));
vi.mock('../../stores/dockStore', () => ({
  useDockStore: (select: (state: typeof dock) => unknown) => select(dock),
  claimDock: dock.claim, releaseDock: dock.release,
}));
const uiState = vi.hoisted(() => ({ isMobileMenuOpen: false, toggleMobileMenu: vi.fn() }));
vi.mock('../../stores/uiStore', () => ({ useUiStore: () => uiState }));
vi.mock('./OrgSwitcher', () => ({ default: () => null }));
vi.mock('./NotificationCenter', () => ({ default: () => null }));
vi.mock('../time/TimerWidget', () => ({ default: () => null }));
vi.mock('./CommandPalette', () => ({ default: () => null }));
vi.mock('../support/SupportModal', () => ({ default: () => null }));
vi.mock('../../lib/avatarBlobCache', () => ({ useAvatarBlobUrl: (url: string | null) => url }));
vi.mock('../../lib/appearance', () => ({
  readDensity: () => 'comfortable',
  readThemePreference: () => 'system',
  subscribeDensity: () => () => undefined,
  subscribeTheme: () => () => undefined,
  writeDensity: vi.fn(),
  writeThemePreference: vi.fn(),
}));
vi.mock('../../lib/userPreferences', () => ({ saveUserPreferences: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const navigationState = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../../lib/navigation', () => ({ navigateTo: navigationState.navigate }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const scopeState = vi.hoisted(() => ({ scope: 'partner' as 'partner' | 'organization' | 'system' | null }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: scopeState.scope, orgId: null, partnerId: null } }),
  getJwtClaims: () => ({ scope: scopeState.scope, orgId: null, partnerId: null }),
}));

import Header from './Header';
import { guardUnsavedWork } from '../../lib/unsavedWork';

describe('Header terminal logout UX', () => {
  let assign: ReturnType<typeof vi.fn>;
  let originalLocation: Location;

  beforeEach(() => {
    Object.assign(reply, { carried: null, claimed: null, pageTicketId: null, unread: 0 });
    dock.active = null;
    dock.claim.mockReset();
    dock.release.mockReset();
    authState.apiLogout.mockReset();
    authState.apiPrepare.mockReset();
    authState.localLogout.mockReset();
    navigationState.navigate.mockReset();
    authState.accessToken = 'access-old';
    authState.user = {
      id: 'user-1', name: 'User One', email: 'user@example.com', mfaEnabled: false,
      avatarUrl: '/api/v1/users/user-1/avatar?v=1',
    };
    authState.isAuthenticated = true;
    featureState.cfEnabled = false;
    assign = vi.fn();
    originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: 'http://localhost:3000', href: 'http://localhost:3000/',
        pathname: '/', search: '', hash: '', assign,
      },
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('toggles a carried reply, showing live and unread together', () => {
    const { rerender } = render(<Header />);
    expect(screen.queryByTestId('ticket-reply-toggle')).toBeNull();
    reply.carried = { ticketId: 't1' };
    rerender(<Header />);
    const toggle = screen.getByTestId('ticket-reply-toggle');
    expect(toggle).toHaveAccessibleName('layout.header.ticketReply');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('ticket-reply-unread-dot')).toBeNull();
    fireEvent.click(toggle);
    expect(dock.claim).toHaveBeenCalledWith('ticketReply');
    dock.active = 'ticketReply';
    reply.unread = 2;
    reply.claimed = 't2';
    rerender(<Header />);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('ticket-reply-unread-dot')).toHaveClass('bg-primary');
    expect(screen.queryByTestId('ticket-reply-live-dot')).toBeNull();
    reply.claimed = 't1';
    rerender(<Header />);
    expect(screen.getByTestId('ticket-reply-live-dot')).toHaveClass('bg-success');
    // Live and unread at once: a reply arriving while another tool is shown still shows.
    expect(screen.getByTestId('ticket-reply-unread-dot')).toHaveClass('bg-primary');
    fireEvent.click(toggle);
    expect(dock.release).toHaveBeenCalledWith('ticketReply');
    authState.isAuthenticated = false;
    rerender(<Header />);
    expect(screen.queryByTestId('ticket-reply-toggle')).toBeNull();
  });

  it('opens the carried ticket from a different ticket page', () => {
    reply.carried = { ticketId: 't1' };
    reply.pageTicketId = 't2';
    render(<Header />);
    fireEvent.click(screen.getByTestId('ticket-reply-toggle'));
    expect(navigationState.navigate).toHaveBeenCalledWith('/tickets/t1');
    expect(dock.claim).not.toHaveBeenCalled();
  });

  function signOut() {
    const rendered = render(<Header />);
    fireEvent.click(screen.getByLabelText('layout.header.accountMenu'));
    fireEvent.click(screen.getByText('layout.header.signOut'));
    return rendered;
  }

  it.each(['accountMenu', 'theme'])('a press into Help closes the menu of %s', async (menu) => {
    render(<><Header /><iframe title="Help" /></>);
    const button = screen.getByLabelText(`layout.header.${menu}`);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    screen.getByTitle('Help').focus();
    fireEvent.blur(window);
    await waitFor(() => expect(button).toHaveAttribute('aria-expanded', 'false'));
  });

  // #9840 W5: e2e-tests/pages/BasePage.ts signs out by these ids (testid-only suite).
  it('the account menu trigger and its Sign out item carry the ids BasePage.signOut uses', async () => {
    render(<Header />);
    expect(screen.getByTestId('account-menu-button')).toBe(screen.getByLabelText('layout.header.accountMenu'));
    fireEvent.click(screen.getByTestId('account-menu-button'));
    expect(screen.getByTestId('account-menu-sign-out')).toHaveTextContent('layout.header.signOut');
    fireEvent.click(screen.getByTestId('account-menu-sign-out'));
    await waitFor(() => expect(authState.apiLogout).toHaveBeenCalled());
  });

  it('never navigates to a ticketless GET when Cloudflare preparation fails and offers retry', async () => {
    featureState.cfEnabled = true;
    authState.apiPrepare.mockResolvedValue({ kind: 'partial', message: 'Durable preparation failed.' });

    signOut();

    expect(await screen.findByTestId('logout-failure')).toHaveTextContent('Durable preparation failed.');
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('logout-retry'));
    await waitFor(() => expect(authState.apiPrepare).toHaveBeenCalledTimes(2));
    // The person asked, also on the retry.
    expect(authState.apiPrepare.mock.calls.map(([trigger]) => trigger)).toEqual(['user_request', 'user_request']);
    expect(assign).not.toHaveBeenCalled();
  });

  it('navigates only to the server-issued validated ticket URL after Cloudflare preparation', async () => {
    featureState.cfEnabled = true;
    authState.apiPrepare.mockResolvedValue({
      kind: 'ready',
      navigationUrl: '/api/v1/auth/cf-access-logout?ticket=signed.ticket',
    });

    signOut();

    await waitFor(() => expect(assign).toHaveBeenCalledWith(
      '/api/v1/auth/cf-access-logout?ticket=signed.ticket',
    ));
    expect(assign).not.toHaveBeenCalledWith('/api/v1/auth/cf-access-logout');
  });

  it('asks about unsaved work before the session ends, and keeps it when the person stays', async () => {
    authState.apiLogout.mockResolvedValue({ kind: 'complete' });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const release = guardUnsavedWork({ dirty: () => true, question: () => 'Leave?' });

    signOut();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(authState.apiLogout).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByText('layout.header.signOut'));
    await waitFor(() => expect(navigationState.navigate).toHaveBeenCalledWith('/login', { replace: true }));
    expect(authState.apiLogout).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(2);
    release();
  });

  it('surfaces ordinary durable failure as partial sign-out instead of claiming completion', async () => {
    authState.apiLogout.mockResolvedValue({ kind: 'partial', message: 'Server sign-out is incomplete.' });

    signOut();

    expect(await screen.findByTestId('logout-failure')).toHaveTextContent('Server sign-out is incomplete.');
    expect(navigationState.navigate).not.toHaveBeenCalled();
  });

  it('does not restore the retained identity when retrying after failed sign-out', async () => {
    let resolveRetry!: (outcome: { kind: 'complete' }) => void;
    authState.apiLogout
      .mockImplementationOnce(async () => {
        authState.user = null;
        authState.isAuthenticated = false;
        return { kind: 'partial', message: 'Server sign-out is incomplete.' };
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRetry = resolve;
      }));

    const rendered = signOut();

    expect(await screen.findByTestId('logout-failure')).toHaveTextContent('Server sign-out is incomplete.');
    rendered.rerender(<Header />);
    fireEvent.click(screen.getByTestId('logout-retry'));
    await waitFor(() => expect(authState.apiLogout).toHaveBeenCalledTimes(2));
    expect(authState.apiLogout.mock.calls.map(([trigger]) => trigger)).toEqual(['user_request', 'user_request']);

    expect(screen.getByText('layout.header.guest')).toBeInTheDocument();
    expect(screen.queryByText('User One')).not.toBeInTheDocument();

    resolveRetry({ kind: 'complete' });
    await waitFor(() => expect(navigationState.navigate).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it('keeps the signed-in identity visible until navigation finishes after local sign-out', async () => {
    let resolveLogout!: (outcome: { kind: 'complete' }) => void;
    authState.apiLogout.mockImplementation(() => new Promise((resolve) => {
      resolveLogout = resolve;
    }));

    const rendered = signOut();
    await waitFor(() => expect(authState.apiLogout).toHaveBeenCalled());

    authState.user = null;
    authState.isAuthenticated = false;
    rendered.rerender(<Header />);

    expect(screen.getByText('User One')).toBeInTheDocument();
    expect(screen.queryByText('layout.header.guest')).not.toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'User One' })[0]).toHaveAttribute(
      'src', '/api/v1/users/user-1/avatar?v=1',
    );

    resolveLogout({ kind: 'complete' });
    await waitFor(() => expect(navigationState.navigate).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it('expires the component-local bearer and routes retry to safe reauthentication', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    featureState.cfEnabled = true;
    authState.apiPrepare.mockImplementation(async () => {
      authState.accessToken = null;
      return { kind: 'partial', message: 'Durable preparation failed.' };
    });

    signOut();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('logout-failure')).toBeInTheDocument();
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 30_000)).toHaveLength(1);

    act(() => { vi.advanceTimersByTime(30_000); });
    fireEvent.click(screen.getByTestId('logout-retry'));
    await act(async () => { await Promise.resolve(); });

    expect(authState.apiPrepare).toHaveBeenCalledTimes(1);
    expect(navigationState.navigate).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('allows at most two terminal attempts before routing to safe reauthentication', async () => {
    featureState.cfEnabled = true;
    authState.apiPrepare.mockImplementation(async () => {
      authState.accessToken = null;
      return { kind: 'partial', message: 'Durable preparation failed.' };
    });

    signOut();
    fireEvent.click(await screen.findByTestId('logout-retry'));

    await waitFor(() => expect(navigationState.navigate).toHaveBeenCalledWith(
      '/login', { replace: true },
    ));
    expect(authState.apiPrepare).toHaveBeenCalledTimes(2);
  });

  it('clears the bearer deadline immediately after terminal preparation succeeds', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    featureState.cfEnabled = true;
    authState.apiPrepare.mockResolvedValue({
      kind: 'ready',
      navigationUrl: '/api/v1/auth/cf-access-logout?ticket=signed.ticket',
    });

    signOut();
    await act(async () => { await Promise.resolve(); });

    expect(assign).toHaveBeenCalled();
    const deadlineCall = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 30_000);
    expect(deadlineCall).toBeGreaterThanOrEqual(0);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(setTimeoutSpy.mock.results[deadlineCall]?.value);
  });

  it('clears the component-local bearer deadline when Header unmounts', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    authState.apiLogout.mockImplementation(async () => {
      authState.accessToken = null;
      return { kind: 'partial', message: 'Server sign-out is incomplete.' };
    });

    const rendered = signOut();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('logout-failure')).toBeInTheDocument();
    const deadlineCall = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 30_000);
    expect(deadlineCall).toBeGreaterThanOrEqual(0);

    rendered.unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(setTimeoutSpy.mock.results[deadlineCall]?.value);
  });
});

// #6396: the Breeze AI button is gated on ai_sessions:use so a role that
// cannot open a chat session (Org Viewer, billing roles) does not get a button
// that only ever 403s. UX only — the route re-checks the permission.
describe('Header Breeze AI button gating (#6396)', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
  });
  afterEach(() => { authState.permissions = undefined; });

  it('hides the button when the user lacks ai_sessions:use', async () => {
    authState.permissions = [{ resource: 'organizations', action: 'write' }];
    render(<Header />);
    await waitFor(() => expect(screen.getByLabelText('layout.header.accountMenu')).toBeInTheDocument());
    expect(screen.queryByLabelText('layout.header.ai')).toBeNull();
  });

  it('shows the button when the user holds ai_sessions:use', async () => {
    authState.permissions = [{ resource: 'ai_sessions', action: 'use' }];
    render(<Header />);
    await waitFor(() => expect(screen.getByLabelText('layout.header.ai')).toBeInTheDocument());
  });

  it('shows the button for a wildcard admin', async () => {
    authState.permissions = [{ resource: '*', action: '*' }];
    render(<Header />);
    await waitFor(() => expect(screen.getByLabelText('layout.header.ai')).toBeInTheDocument());
  });

  // DockShell knows the buttons by this mark, and by nothing else.
  it('marks the buttons that show and hide a tool of the dock, and no other', async () => {
    authState.permissions = [{ resource: 'ai_sessions', action: 'use' }];
    Object.assign(reply, { carried: { ticketId: 't1' } });
    const { container } = render(<Header />);
    await waitFor(() => expect(screen.getByLabelText('layout.header.ai')).toBeInTheDocument());
    expect([...container.querySelectorAll('header [data-dock-toggle]')].map((el) => el.getAttribute('aria-label')))
      .toEqual(['layout.header.ai', 'layout.header.help', 'layout.header.ticketReply']);
    Object.assign(reply, { carried: null });
  });

  // #10107: the AI and Help side panels dock at `top-16` (RIGHT_DOCK_PANEL_CLASS
  // in rightDockPanel.ts) so they start below this header. Change the two
  // together, or the panels cover the bell, theme and account menu again.
  it('is h-16, the offset the right-docked side panels start at (#10107)', async () => {
    const { container } = render(<Header />);
    await waitFor(() => expect(screen.getByLabelText('layout.header.accountMenu')).toBeInTheDocument());
    expect(container.querySelector('header')?.className.split(/\s+/)).toContain('h-16');
  });
});

describe('Header mobile menu button', () => {
  afterEach(() => { uiState.isMobileMenuOpen = false; });

  it('is a collapsed disclosure for the navigation drawer', async () => {
    render(<Header />);
    const button = await screen.findByTestId('mobile-menu-toggle');
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveAccessibleName('layout.header.openMenu');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveAttribute('aria-controls');
  });

  it('reports the drawer it controls while the drawer is open', async () => {
    uiState.isMobileMenuOpen = true;
    render(<Header />);
    const button = await screen.findByTestId('mobile-menu-toggle');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-controls', 'mobile-nav-drawer');
  });
});

// The billing portal (POST /billing/portal) is open to partner and system
// sessions only, so an organization session is not offered a menu item that
// would always answer 403. Contact support stays open to every scope.
describe('Header account menu: Billing item by scope', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
    featureState.features = { billing: true, support: true };
    authState.permissions = [{ resource: 'billing', action: 'manage' }];
  });
  afterEach(() => { featureState.features = {}; scopeState.scope = 'partner'; authState.permissions = undefined; });

  const openMenu = () => {
    render(<Header />);
    fireEvent.click(screen.getByLabelText('layout.header.accountMenu'));
  };

  it('does not offer Billing to an organization session, and keeps Contact support', () => {
    scopeState.scope = 'organization';
    openMenu();
    expect(screen.queryByText('layout.header.billing')).toBeNull();
    expect(screen.getByText('layout.header.contactSupport')).toBeInTheDocument();
  });

  it.each(['partner', 'system'] as const)('offers Billing to a %s session', (scope) => {
    scopeState.scope = scope;
    openMenu();
    expect(screen.getByText('layout.header.billing')).toBeInTheDocument();
  });

  it.each([
    ['holds no billing:manage', [{ resource: 'organizations', action: 'read' }]],
    ['has permissions that are not known yet', undefined],
  ])('does not offer Billing to somebody who %s', (_, permissions) => {
    authState.permissions = permissions;
    openMenu();
    expect(screen.queryByText('layout.header.billing')).toBeNull();
    expect(screen.getByText('layout.header.contactSupport')).toBeInTheDocument();
  });
});

// The lists behind both ask for organizations:read; service principals of the
// partner are refused to an organization session.
describe('Header account menu: API keys and service principals', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
  });
  afterEach(() => { authState.permissions = undefined; scopeState.scope = 'partner'; });

  const offered = () => {
    render(<Header />);
    fireEvent.click(screen.getByLabelText('layout.header.accountMenu'));
    expect(screen.getByText('account.nav.devices')).toBeInTheDocument();
    return ['layout.header.apiKeys', 'layout.header.partnerServicePrincipals'].filter((key) => screen.queryByText(key));
  };

  it.each(['partner', 'system'] as const)('are both there for a %s session with organizations:read', (scope) => {
    scopeState.scope = scope;
    authState.permissions = [{ resource: 'organizations', action: 'read' }];
    expect(offered()).toHaveLength(2);
  });

  it.each(['organization', null] as const)('leave only the API keys for a session of scope %s', (scope) => {
    scopeState.scope = scope;
    authState.permissions = [{ resource: 'organizations', action: 'read' }];
    expect(offered()).toEqual(['layout.header.apiKeys']);
  });

  it.each([
    ['without organizations:read', [{ resource: 'devices', action: 'read' }]],
    ['while the permissions are not known', undefined],
  ])('are not there %s', (_, permissions) => {
    authState.permissions = permissions;
    expect(offered()).toEqual([]);
  });
});

describe('Header account menu: the audit trail', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
  });
  afterEach(() => { authState.permissions = undefined; });

  const openMenu = () => {
    render(<Header />);
    fireEvent.click(screen.getByLabelText('layout.header.accountMenu'));
  };

  it('is called what its page is called', () => {
    authState.permissions = [{ resource: 'audit', action: 'read' }];
    openMenu();
    expect(screen.getByText('nav.auditTrail').closest('a')).toHaveAttribute('href', '/audit');
  });

  it('is not offered to someone the server refuses it to', () => {
    authState.permissions = [{ resource: 'devices', action: 'read' }];
    openMenu();
    expect(screen.getByTestId('account-menu-sign-out')).toBeInTheDocument();
    expect(screen.queryByText('nav.auditTrail')).toBeNull();
  });
});
