import { create } from 'zustand';
import { signupIntentSchema, type SignOutTrigger, type SignupIntent } from '@breeze/shared';
import { createJSONStorage, persist } from 'zustand/middleware';
import {
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON
} from '@simplewebauthn/browser';
import { extractApiError } from '@/lib/apiError';
import { runLogoutHooks, runSignOutPressedHooks } from './logoutHooks';
// #9427 W3: stores register through ./logoutHooks directly (see that module).
export { registerLogoutHook } from './logoutHooks';
import { resetPartnerCurrencyCache } from '@/lib/partnerCurrencyCache';
import { resetEntitlementsCache } from '@/lib/entitlementsCache';
import { resetPartnerPreviewsCache, setPartnerPreviewsSignedIn } from '@/lib/partnerPreviewsCache';
import { AUTH_BINDING_BOOTSTRAP_PATH, ensureBrowserAuthBinding, resetBrowserAuthBindingBootstrap } from '@/lib/authBinding';
import { resetApproximateTotalCache } from '@/lib/approximateTotalCache';
import { clearSsoReauthGrant } from '@/lib/ssoReauthGrant';
import { clearRememberedEnrollmentArtifacts } from '@/lib/rememberedEnrollmentArtifacts';
import { claimUnansweredActions, clearUnansweredActions } from '@/lib/unansweredActions';
import { clearTicketComposerDrafts } from '@/lib/ticketComposerDrafts';
import { clearAlertsList, setAlertsListOwner } from '@/lib/alertsListAddress';
import { totpEnrolledAfterPrimaryChange } from '@/lib/mfaFactorState';
import { getSafeNext, loginPathWithNext } from '@/lib/authNext';
import { isGlobalScopeRoute } from '@/lib/routeScope';
import { throttleRetryDelayMs } from '@/lib/throttleRetry';
import {
  classifyRefreshStatus,
  reconnectDelayMs,
  RETRY_JITTER_FACTOR,
  verdictOfRefreshOutcome,
  withRetryJitter,
} from '@/lib/refreshVerdict';
import {
  parseMfaChallengeResponse,
  type MfaChallenge,
  type MfaMethod,
  type MfaPrimaryMethod,
} from '@/lib/mfaChallenge';
export type { MfaAllowedMethods, MfaChallenge, MfaMethod, MfaPrimaryMethod } from '@/lib/mfaChallenge';
import {
  applyAppearancePreferences,
  applyResolvedLocalePreferences,
  type Density,
  type FontPreference,
  type LocalePreference,
  type TimeFormatPreference,
  type ThemePreference,
} from '@/lib/appearance';

export interface UserPreferences {
  theme?: ThemePreference;
  density?: Density;
  font?: FontPreference;
  timeFormat?: TimeFormatPreference;
  locale?: LocalePreference;
  /**
   * #3389: the technician's preferred remote-access provider. An ID only — it
   * SELECTS from the tenant's configured providers and never supplies a URL
   * template, password or custom-field key, which is what keeps the launcher's
   * post-substitution scheme guard meaningful. An unknown or since-disabled id
   * falls back to the tenant default server-side rather than failing a launch.
   */
  remoteAccessProviderId?: string;
  /**
   * #9348 (WCAG 2.1.4): single-character keyboard shortcuts (`g`/`c` chords,
   * `/`, `?`, `[`, ticket-queue keys). Absent = on; only `false` disables.
   */
  characterKeyShortcuts?: boolean;
}

/** A single permission grant ({ resource, action }), mirroring the API. */
export interface Permission {
  resource: string;
  action: string;
}

export interface User {
  id: string;
  email: string;
  name: string;
  mfaEnabled: boolean;
  mfaMethod?: MfaMethod | null;
  avatarUrl?: string;
  requiresSetup?: boolean;
  // True only for platform operators. Gates platform-admin-only nav (e.g.
  // account-deletion-requests) so ordinary users don't trigger its 403 badge
  // fetch. Absent/false for partner & org users.
  isPlatformAdmin?: boolean;
  // Effective permission grants from the user's role, surfaced by /users/me so
  // the UI can hide nav/actions the user can't use. UX only — the server still
  // enforces every route. Absent on sessions persisted before this field.
  permissions?: Permission[];
  // #3262: whether the user may create/modify partner-wide ("All organizations")
  // state — false for partner users with org_access = 'selected'. Surfaced by
  // /users/me so owner-scope pickers don't offer an option the server will 403.
  // UX only — the server still gates every partner-wide write. Absent on
  // sessions persisted before this field (treat absent as capable; the server
  // enforces regardless).
  canManagePartnerWide?: boolean;
  // #4018: whether the account has a password set. False for an SSO-provisioned
  // (JIT) account, which therefore cannot satisfy any password step-up — UI that
  // would otherwise tell such a user to "set up MFA and sign in again" has to
  // point them at their identity provider instead.
  //
  // Populated by `GET /users/me` (routes/users.ts), which is what
  // completeBootstrapLogin stores wholesale and what fetchAndApplyPreferences
  // merges below. Still OPTIONAL because a session persisted before the field
  // existed has no value until its next /users/me refresh: treat absent as
  // UNKNOWN, never as "has a password" — always compare with `=== false`, never
  // `!user?.hasPassword`.
  hasPassword?: boolean;
  // #10650: whether an authenticator app (TOTP) is enrolled — as the primary
  // (`mfaMethod: 'totp'`) or as the BACKUP beside a primary passkey
  // (`mfaMethod: 'passkey'`). `mfaMethod` alone cannot say which, because it
  // only names the primary. Populated by `GET /users/me`; absent on sessions
  // persisted before the field. Compare with `=== true`: absent means unknown,
  // and the UI must not offer an authenticator proof it cannot vouch for.
  totpEnrolled?: boolean;
  preferences?: UserPreferences;
}

export interface Tokens {
  accessToken: string;
  expiresInSeconds: number;
}

export type MfaAccountState =
  | { mfaEnabled: true; mfaMethod: MfaPrimaryMethod }
  | { mfaEnabled: false; mfaMethod: null };

/**
 * Why the app bounced the user to /login. Rendered as `?reason=<code>` by
 * handleSessionExpired() and turned into copy by LoginPage.
 */
export type SessionExpiredReason = 'session-expired' | 'idle' | 'origin-rejected';

interface AuthState {
  user: User | null;
  tokens: Tokens | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  mfaPending: boolean;
  mfaTempToken: string | null;
  // Set by handleSessionExpired() just before logout() so UI (the expiry
  // overlay, login-page notice) can render a reason in the same tick the nav
  // collapses. NOT persisted — see partialize below — a stale reason must
  // never survive a reload.
  //
  // 'origin-rejected' is NOT an expiry at all: the API refused the request's
  // Origin (403 "Invalid request origin"), so no session could be minted from
  // this address in the first place. It shares this field because the eviction
  // and redirect are identical — only the copy the user needs differs.
  sessionExpiredReason: SessionExpiredReason | null;
  // Epoch ms until which POST /auth/refresh is rate-limited for this user
  // (issue #3696). Non-null means "the session is FINE, the server is just
  // throttling us" — the opposite of sessionExpiredReason. AuthOverlay renders
  // a non-destructive waiting mask while it is set, so a throttled page can
  // never paint as an empty-but-loaded page. NOT persisted: a stale throttle
  // must never survive a reload.
  authThrottledUntil: number | null;
  // Epoch ms of the next attempt to renew the session while POST /auth/refresh
  // gives no verdict (a 503, a network failure: #13507) and the page has no
  // access token. Like authThrottledUntil it means "the session is fine";
  // AuthOverlay shows a "reconnecting" mask while it is set and the boot guards
  // do not redirect. NOT persisted.
  authReconnectAt: number | null;
  sessionGeneration: number;
  // The sign-in answer carries no preferences. True from a sign-in without them
  // until GET /users/me answered: until then "none" is not known to be the
  // person's. Stored the other way round, as `preferencesRead`: that read can be
  // cut off by the page it opens, and an entry without the field was not read.
  preferencesUnread: boolean;

  // Actions
  setUser: (user: User | null) => void;
  setTokens: (tokens: Tokens | null) => void;
  setMfaPending: (pending: boolean, tempToken?: string) => void;
  setLoading: (loading: boolean) => void;
  login: (user: User, tokens: Tokens) => void;
  logout: () => void;
  updateUser: (user: Partial<User>) => void;
  commitMfaEnrollmentIfCurrent: (generation: number, method: MfaPrimaryMethod, tokens?: Tokens) => boolean;
  commitMfaDisableIfCurrent: (generation: number, tokens?: Tokens) => boolean;
  commitMfaStateIfCurrent: (generation: number, mfa: MfaAccountState, tokens?: Tokens) => boolean;
  commitReissuedSessionIfCurrent: (generation: number, tokens: Tokens) => boolean;
  setAuthThrottledUntil: (until: number | null) => void;
}

type PersistedAuthState = Pick<AuthState, 'user' | 'isAuthenticated'> & { preferencesRead?: boolean };

// Guards handleSessionExpired() below against double-redirects when parallel
// requests both 401 at once. Reset on login() so a later re-login (or a fresh
// test) can trigger it again in the same JS context.
let sessionExpiryInFlight = false;

const lacksPreferences = (user: User | null | undefined): boolean => user != null && user.preferences === undefined;

function storedUserId(entry: string | null): string | null {
  try {
    return JSON.parse(entry ?? 'null')?.state?.user?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * The browser's storage, except that a write it refuses (full, or forbidden) does
 * not throw. The middleware writes after every change, so a session that was
 * renewed already would otherwise count as not renewed.
 */
function forgivingStorage() {
  const { localStorage } = window;
  let told = false;
  // Whose entry this tab last loaded or stored. Any other one is another tab's.
  let own: string | null = null;
  return {
    getItem: (name: string) => {
      const entry = localStorage.getItem(name);
      own = storedUserId(entry);
      return entry;
    },
    removeItem: (name: string) => localStorage.removeItem(name),
    setItem: (name: string, value: string) => {
      try {
        localStorage.setItem(name, value);
        own = storedUserId(value);
      } catch (err) {
        if (!told) console.warn('[auth] this browser refuses to store the session', err);
        told = true;
        if (own === storedUserId(value)) return;
        // The next page opens with what is stored, so the person this tab replaces or
        // signs out must go. What another tab stored since stays.
        if (own !== null && storedUserId(localStorage.getItem(name)) === own) localStorage.removeItem(name);
        own = null;
      }
    },
  };
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      tokens: null,
      isAuthenticated: false,
      isLoading: true,
      mfaPending: false,
      mfaTempToken: null,
      sessionExpiredReason: null,
      authThrottledUntil: null,
      authReconnectAt: null,
      sessionGeneration: 0,
      preferencesUnread: false,

      setUser: (user) => {
        // Another user on this document: the previous partner's previews go now.
        if (get().user?.id !== user?.id) resetPartnerPreviewsCache();
        // Also when the page opens: another tab may have changed the user.
        if (user) claimUnansweredActions(user.id);
        set((state) => ({
          user,
          isAuthenticated: !!user,
          sessionGeneration: state.user?.id === user?.id
            ? state.sessionGeneration
            : state.sessionGeneration + 1,
          preferencesUnread: state.user?.id === user?.id ? state.preferencesUnread : lacksPreferences(user),
        }));
      },

      setAuthThrottledUntil: (until) => set({ authThrottledUntil: until }),

      setTokens: (tokens) => set({ tokens }),

      setMfaPending: (pending, tempToken) => set({
        mfaPending: pending,
        mfaTempToken: tempToken || null
      }),

      setLoading: (loading) => set({ isLoading: loading }),

      login: (user, tokens) => {
        // Re-login clears any stale expiry state and re-arms
        // handleSessionExpired for the new session.
        sessionExpiryInFlight = false;
        // Same reasoning for the SSO failure reason (#3704): a session that
        // just logged in must not inherit a previous attempt's verdict.
        ssoExchangeFailed = false;
        // A fresh login makes any pending throttle-recovery reload stale —
        // the session is already restored, don't reload out from under it.
        cancelThrottleReload();
        stopSessionReconnect();
        // Preview features switched on for the previous partner never carry
        // into this session, even before its own read answers.
        resetPartnerPreviewsCache();
        // A tab can reach the sign-in page without logout().
        claimUnansweredActions(user.id);
        set((state) => ({
          user,
          tokens,
          isAuthenticated: true,
          isLoading: false,
          mfaPending: false,
          mfaTempToken: null,
          sessionExpiredReason: null,
          authThrottledUntil: null,
          authReconnectAt: null,
          sessionGeneration: state.sessionGeneration + 1,
          preferencesUnread: lacksPreferences(user),
        }));
      },

      // Deliberately does NOT clear `sessionExpiredReason`: handleSessionExpired
      // sets the reason and then calls this, and AuthOverlay's expiry mask must
      // keep rendering until the hard redirect completes. The reason is cleared
      // by login() and by the next page load (it isn't persisted).
      logout: () => {
        // A partner switch in the same tab must never render the previous
        // partner's currency (lib/usePartnerCurrency caches per page).
        resetPartnerCurrencyCache();
        // Same for the partner's plan entitlements (hooks/useEntitlement).
        resetEntitlementsCache();
        // And the preview features switched on for this partner (#13604).
        resetPartnerPreviewsCache();
        // #13084: sign-out does not reload the page; the next sign-in on this
        // document sets up a binding again instead of trusting the old one.
        resetBrowserAuthBindingBootstrap();
        // Reporting totals are converted into the VIEWER's partner reporting
        // currency (lib/useApproximateTotal), so they must not outlive the
        // session either.
        resetApproximateTotalCache();
        // #8862: the profile page's stashed SSO re-auth grant is bound to this
        // session; never let the next sign-in on this tab restore it.
        clearSsoReauthGrant();
        // #10923: the Add Device modal's remembered tokens and links are live
        // enrollment credentials, and sign-out does not unload this tab.
        clearRememberedEnrollmentArtifacts();
        // Unsent ticket replies and internal notes belong to this user; the
        // next sign-in on this tab must not find them in the composer.
        clearTicketComposerDrafts();
        // The address of the alerts list, with this user's search and filter.
        clearAlertsList();
        // Virtual machine actions and restores that had no answer yet.
        clearUnansweredActions();
        // An evicted session must never come back via a stray throttle-recovery
        // reload — the redirect to /login owns navigation from here.
        cancelThrottleReload();
        // Nor via a reconnect attempt that was waiting to run (#13507).
        stopSessionReconnect();
        set((state) => ({
          user: null,
          tokens: null,
          isAuthenticated: false,
          mfaPending: false,
          mfaTempToken: null,
          // An evicted session is not "waiting out a throttle" — drop the mask
          // so the expiry overlay/redirect is what the user sees (#3696).
          authThrottledUntil: null,
          authReconnectAt: null,
          sessionGeneration: state.sessionGeneration + 1,
          preferencesUnread: false,
        }));
      },

      updateUser: (updates) => set((state) => ({
        user: state.user ? { ...state.user, ...updates } : null
      })),

      /**
       * Adopt a replacement session an authenticated endpoint handed back after
       * rotating the user's own authority (#4480: POST /auth/mfa/recovery-codes
       * bumps mfa_epoch and revokes every refresh family, then re-issues for the
       * caller). Unlike commitMfaEnrollmentIfCurrent this asserts nothing about
       * the user record — only the tokens move.
       *
       * Fenced on `sessionGeneration`: a logout or re-login that raced the
       * request has already bumped it, and pushing a token into THAT session
       * would resurrect an evicted one.
       */
      commitReissuedSessionIfCurrent: (generation, tokens) => {
        let committed = false;
        set((state) => {
          if (
            state.sessionGeneration !== generation
            || !state.isAuthenticated
            || !state.user
          ) return state;
          committed = true;
          return { tokens };
        });
        return committed;
      },

      commitMfaEnrollmentIfCurrent: (generation, method, tokens) => {
        let committed = false;
        set((state) => {
          if (
            state.sessionGeneration !== generation
            || !state.isAuthenticated
            || !state.user
          ) return state;
          committed = true;
          const next = { mfaEnabled: true, mfaMethod: method } as const;
          return {
            ...(tokens ? { tokens } : {}),
            user: {
              ...state.user,
              ...next,
              totpEnrolled: totpEnrolledAfterPrimaryChange(next, state.user.totpEnrolled),
            },
          };
        });
        return committed;
      },

      commitMfaDisableIfCurrent: (generation, tokens) => {
        let committed = false;
        set((state) => {
          if (
            state.sessionGeneration !== generation
            || !state.isAuthenticated
            || !state.user
          ) return state;
          committed = true;
          return {
            ...(tokens ? { tokens } : {}),
            user: { ...state.user, mfaEnabled: false, mfaMethod: null, totpEnrolled: false },
          };
        });
        return committed;
      },

      commitMfaStateIfCurrent: (generation, mfa, tokens) => {
        let committed = false;
        set((state) => {
          if (
            state.sessionGeneration !== generation
            || !state.isAuthenticated
            || !state.user
          ) return state;
          committed = true;
          return {
            ...(tokens ? { tokens } : {}),
            user: {
              ...state.user,
              ...mfa,
              totpEnrolled: totpEnrolledAfterPrimaryChange(mfa, state.user.totpEnrolled),
            },
          };
        });
        return committed;
      },
    }),
    {
      name: 'breeze-auth',
      storage: createJSONStorage<PersistedAuthState>(forgivingStorage),
      version: 2,
      partialize: (state): PersistedAuthState => ({
        user: state.user,
        isAuthenticated: state.isAuthenticated,
        preferencesRead: !state.preferencesUnread,
      }),
      migrate: (persistedState): PersistedAuthState => {
        const nextState = (persistedState ?? {}) as Partial<PersistedAuthState> & { tokens?: unknown };
        // Access tokens stay in memory only. Refresh cookies restore them after reload.
        delete nextState.tokens;
        return {
          user: nextState.user ?? null,
          isAuthenticated:
            typeof nextState.isAuthenticated === 'boolean'
              ? nextState.isAuthenticated
              : nextState.user != null,
        };
      },
      // Everything a page load changes is changed here: the middleware does not
      // write what this returns, so a browser that refuses to store still loads.
      merge: (persisted, current) => {
        const stored = persisted as PersistedAuthState | undefined;
        const user = stored ? stored.user : current.user;
        return {
          ...current,
          user,
          isAuthenticated: !!user,
          isLoading: false,
          // An entry can hold the preferences of one list alone (a save after a
          // failed read), so preferences there do not mean the account was read.
          preferencesUnread: stored ? user != null && stored.preferencesRead !== true : current.preferencesUnread,
        };
      },
      onRehydrateStorage: () => (state) => {
        // Also when the page opens: another tab may have changed the user.
        if (state?.user) claimUnansweredActions(state.user.id);
      }
    }
  )
);

// An entry that cannot be read is not merged, and no callback of the middleware can
// repair that: while the module loads, `useAuthStore` does not exist yet.
if (typeof window !== 'undefined' && useAuthStore.getState().isLoading) {
  useAuthStore.getState().setLoading(false);
}

// The features store reads the signed-in state from lib/partnerPreviewsCache
// (#13604), so it never requests GET /config/preview-features while signed out
// and never imports this store. Covers rehydration, login, logout and setUser.
setPartnerPreviewsSignedIn(useAuthStore.getState().isAuthenticated);
useAuthStore.subscribe((state) => setPartnerPreviewsSignedIn(state.isAuthenticated));

// The remembered address of the alerts list belongs to the signed-in user.
setAlertsListOwner(useAuthStore.getState().user?.id ?? null);
useAuthStore.subscribe((state) => setAlertsListOwner(state.user?.id ?? null));

// Org-context injection — orgStore registers a provider to avoid circular imports
let _getOrgId: (() => string | null) | null = null;
export function registerOrgIdProvider(fn: () => string | null) {
  _getOrgId = fn;
}

/**
 * Pure read of the org selection `orgStore` persists ('breeze-org', zustand
 * persist envelope). Used only until orgStore registers its provider. Mirrors
 * the provider: null on global-scope routes and when All-orgs is selected.
 */
function readPersistedOrgId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    if (isGlobalScopeRoute(window.location.pathname)) return null;
    const raw = window.localStorage.getItem('breeze-org');
    if (!raw) return null;
    const state = (JSON.parse(raw) as { state?: { currentOrgId?: unknown; allOrgs?: unknown } } | null)?.state;
    if (!state || state.allOrgs === true) return null;
    return typeof state.currentOrgId === 'string' && state.currentOrgId ? state.currentOrgId : null;
  } catch {
    return null;
  }
}

/**
 * The organization `fetchWithAuth` injects as `orgId` when a request names
 * none: the header selection on an organization-scoped route, null in the
 * All-organizations view and on global (catalog) routes.
 */
export function getAmbientOrgId(): string | null {
  return _getOrgId ? _getOrgId() : readPersistedOrgId();
}

// API helper functions
// In development, set PUBLIC_API_URL=http://localhost:3001. In production behind a
// reverse proxy (Caddy), leave it empty so requests use relative paths (/api/v1/...).
const API_HOST = import.meta.env.PUBLIC_API_URL || '';
const CSRF_HEADER_NAME = 'x-breeze-csrf';
const CSRF_COOKIE_NAME = 'breeze_csrf_token';

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') {
    return null;
  }

  const target = `${name}=`;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(target)) {
      const value = trimmed.slice(target.length);
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }

  return null;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function resolveApiHost(): string {
  if (!API_HOST) {
    return '';
  }

  if (typeof window === 'undefined') {
    return API_HOST;
  }

  try {
    const parsed = new URL(API_HOST, window.location.origin);
    const windowHostname = window.location.hostname;

    // Keep localhost dev sessions same-site even when PUBLIC_API_URL points to
    // a different host (for example a LAN/Tailscale IP).
    if (isLoopbackHostname(windowHostname) && parsed.hostname !== windowHostname) {
      parsed.hostname = windowHostname;
      return parsed.origin;
    }

    if (isLoopbackHostname(parsed.hostname) && parsed.hostname !== window.location.hostname) {
      parsed.hostname = window.location.hostname;
    }
    return parsed.origin;
  } catch {
    return API_HOST;
  }
}

// Helper to build full API URL - converts /path to /api/v1/path
function buildApiUrl(path: string): string {
  // If already a full URL, return as-is
  if (path.startsWith('http://') || path.startsWith('https://')) {
    return path;
  }

  // Ensure path starts with /
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  // A path already under an API slot prefix (/i/<slot>/api/v1/...) is complete.
  if (/^\/i\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\/api\/v1\//.test(normalizedPath)) {
    return `${resolveApiHost()}${normalizedPath}`;
  }

  // Remove only the exact "/api" or "/api/v1" prefix boundary to avoid
  // both "/api/v1/api/..." and "/api/v1/v1/..." while preserving legitimate
  // paths like "/api-keys". The "/api/v1/" case matters for server-stored
  // URLs (e.g. users.avatar_url = "/api/v1/users/:id/avatar") that the SPA
  // round-trips through buildApiUrl.
  const cleanPath = normalizedPath === '/api'
    ? ''
    : normalizedPath === '/api/v1'
      ? ''
      : normalizedPath.startsWith('/api/v1/')
        ? normalizedPath.slice(7)
        : normalizedPath.startsWith('/api/')
          ? normalizedPath.slice(4)
          : normalizedPath;

  const apiHost = resolveApiHost();
  return `${apiHost}/api/v1${cleanPath}`;
}

/**
 * Resolve the absolute origin (scheme + host) that serves the API, for building
 * user-facing copyable URLs (e.g. inbound webhook endpoints to paste into a
 * third-party integration). Unlike `resolveApiHost`, this never returns an empty
 * string: in production `PUBLIC_API_URL` is blank (relative paths behind Caddy),
 * so it falls back to the current page origin, which is region-correct
 * (us.2breeze.app / eu.2breeze.app). Returns '' only during SSR with no host.
 */
export function resolveApiOrigin(): string {
  const apiHost = resolveApiHost();
  if (apiHost) return apiHost;
  if (typeof window !== 'undefined') return window.location.origin;
  return '';
}

// The verdict requestTokenRefresh/requestTokenRefreshShared reach, threaded
// through to callers that need to distinguish "no verdict yet, retry later"
// (transient) from "verdict reached, session is dead" (auth-failed) — see
// restoreAccessTokenFromCookieDetailed below. Every internal caller in this
// file discriminates on `kind`; the only place the distinction is collapsed is
// `restoreAccessTokenFromCookie`, which flattens it to a boolean for callers
// that only care about restored-or-not.
type RefreshOutcome =
  | { kind: 'restored'; tokens: Tokens }
  // `originRejected` marks the sub-case where the refresh was refused because
  // of WHERE the browser is, not because of the cookie it sent — see the 403
  // branch in refreshFetchOnce. Still an eviction; only the reason differs.
  | { kind: 'auth-failed'; originRejected?: boolean }
  | { kind: 'transient' }
  // The server rate-limited POST /auth/refresh (429). Like 'transient' this is
  // NOT a verdict on the refresh cookie — but unlike a gateway blip it comes
  // with a known wait, and retrying before that wait elapses is guaranteed to
  // fail AND costs another slot in the server's sliding window. Kept separate
  // so callers can wait it out instead of evicting a healthy session (#3696).
  | { kind: 'throttled'; retryAfterMs: number };

const REFRESH_LOCK_NAME = 'breeze-token-refresh';

async function fetchAuthIssuerWithBindingRetry(
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('x-breeze-auth-transition', 'v1');
  const capableInit = { ...init, headers };
  const first = await fetch(input, capableInit);
  if (first.status !== 428) return first;
  return fetch(input, capableInit);
}

// #13084: the first issuer POST of a page (password sign-in, invite acceptance,
// email verification) sets up the browser auth binding first, so the API
// answers it on the first try instead of with a 428 and a second request, both
// of which its limiters count. Bounded and never throws: on a failed or slow
// bootstrap the POST goes out anyway and the 428 retry above still applies.
function ensureAuthBindingForIssuerPost(): Promise<void> {
  return ensureBrowserAuthBinding(buildApiUrl(AUTH_BINDING_BOOTSTRAP_PATH));
}

// One low-level /auth/refresh attempt. Returns the new tokens on success, or a
// discriminated result so the caller can tell three cases apart:
//   - raced:     a benign concurrent race (server reason 'refresh_raced',
//                #1107) — the winning sibling already rotated the SHARED refresh
//                cookie and the server deliberately did NOT clear it or kill the
//                session family, so an immediate retry picks up the fresh cookie.
//   - transient: a gateway/network blip (5xx, offline, timeout) — no verdict
//                was reached on the refresh cookie, so the session is very
//                likely still valid and this should be retried with backoff
//                rather than evicting the user (QA 2026-07-08: a single 502 on
//                /auth/refresh hard-logged-out the SPA mid-session).
//   - throttled: a 429 from the per-user refresh limiter, carrying the number
//                of ms to wait. Split out from `transient` in #3696 because the
//                two need OPPOSITE handling: a blip should be retried right
//                away, a throttle must NOT be (see requestTokenRefresh).
//   - originRejected: a hard failure too, but caused by the browser's Origin
//                not being allowed (403 "Invalid request origin"), not by the
//                refresh cookie. Same eviction, different explanation.
//   - neither:   a hard failure (expired/reused refresh cookie, real 401/403) —
//                the session is unrecoverable and the caller must evict.
type RefreshFetchResult = {
  tokens: Tokens | null;
  raced: boolean;
  transient: boolean;
  throttledForMs?: number;
  originRejected?: boolean;
  // A 409: retried inside the ladder like a race, but a refusal if it is
  // still the answer when the ladder ends (#13507).
  conflict?: boolean;
};

// The exact body the API's cookie-CSRF guard answers with when the request's
// Origin isn't in CORS_ALLOWED_ORIGINS (apps/api/src/routes/auth/helpers.ts,
// validateCookieCsrfRequest). Matched on the BODY, not the bare 403: other
// 403s on this endpoint are genuine auth failures and must keep the generic
// expiry copy.
const ORIGIN_REJECTED_ERROR = 'Invalid request origin';

// Fallback wait when a 429 arrives without a usable Retry-After/retryAfter —
// matches the server's default 60s window (apps/api/src/services/rate-limit.ts,
// getRefreshRateWindowSeconds).
const DEFAULT_REFRESH_RETRY_AFTER_MS = 60_000;
// Never wait longer than this on a single throttle, however large a
// Retry-After the server (or a proxy in front of it) sends. A hostile or
// misconfigured value must not wedge the tab indefinitely.
const MAX_REFRESH_RETRY_AFTER_MS = 90_000;

// RETRY_JITTER_FACTOR and withRetryJitter live in lib/refreshVerdict, shared
// with the reconnect schedule (#3984, #13507): a throttled fleet must not wake
// in lockstep, and retrying before the server's window elapses earns another
// 429, so jitter only ever adds time.

// The pre-jitter ceiling parseRetryAfterMs clamps to, chosen so base +
// up-to-25% jitter never exceeds MAX_REFRESH_RETRY_AFTER_MS. Clamping to
// MAX_REFRESH_RETRY_AFTER_MS itself and jittering AFTER would let the result
// exceed the documented ceiling, AND would collapse every value at/above the
// ceiling to the exact same ceiling deadline pre-jitter — recreating the
// lockstep problem for precisely the hostile/misconfigured Retry-After values
// this ceiling exists to bound.
const MAX_REFRESH_RETRY_BASE_MS = Math.floor(MAX_REFRESH_RETRY_AFTER_MS / (1 + RETRY_JITTER_FACTOR));

/**
 * Seconds-to-wait from a 429, preferring the standard `Retry-After` header and
 * falling back to the JSON `retryAfter` field the API also sends. Clamped into
 * a sane range so neither a `0` (retry immediately — the very hammering being
 * rejected) nor an absurd value can be honoured literally. Deliberately NOT
 * jittered here — jitter is applied once, at the single call site below, so
 * this stays a pure parse+clamp and the jitter itself can be tested/reasoned
 * about independently (#3984).
 */
function parseRetryAfterMs(response: Response, body: { retryAfter?: unknown } | null): number {
  // Optional chaining: `headers` is absent on partially-stubbed Response
  // objects (test doubles, some fetch polyfills), and a throw here would turn a
  // recoverable throttle into an unhandled rejection on the recovery path.
  const header = response.headers?.get('Retry-After') ?? null;
  const fromHeader = header !== null ? Number(header) : NaN;
  const fromBody = typeof body?.retryAfter === 'number' ? body.retryAfter : NaN;
  const seconds = Number.isFinite(fromHeader) && fromHeader > 0
    ? fromHeader
    : Number.isFinite(fromBody) && fromBody > 0
      ? fromBody
      : NaN;
  if (!Number.isFinite(seconds)) {
    // Reaching here means a 429 arrived with NO usable wait: a proxy/CDN
    // stripping Retry-After, or a server regression. The default keeps the
    // client correct, but silently guessing the window would hide the cause —
    // and if the operator has retuned AUTH_REFRESH_RATE_WINDOW_SECONDS the
    // guess is simply wrong. Make it visible.
    console.warn(
      '[auth] /auth/refresh returned 429 with no usable Retry-After; ' +
        `falling back to ${DEFAULT_REFRESH_RETRY_AFTER_MS}ms`
    );
    return Math.min(MAX_REFRESH_RETRY_BASE_MS, DEFAULT_REFRESH_RETRY_AFTER_MS);
  }
  return Math.min(MAX_REFRESH_RETRY_BASE_MS, Math.max(1_000, Math.round(seconds * 1_000)));
}

async function refreshFetchOnce(): Promise<RefreshFetchResult> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const csrfToken = readCookie(CSRF_COOKIE_NAME);
  if (csrfToken) {
    headers.set(CSRF_HEADER_NAME, csrfToken);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  let refreshResponse: Response;
  try {
    refreshResponse = await fetchAuthIssuerWithBindingRetry(buildApiUrl('/auth/refresh'), {
      method: 'POST',
      headers,
      credentials: 'include',
      body: JSON.stringify({}),
      signal: controller.signal,
    });
  } catch {
    // Network error, offline, or the 8s abort fired — no HTTP status reached
    // the client, so the refresh cookie is untouched. Retryable.
    return { tokens: null, raced: false, transient: true };
  } finally {
    clearTimeout(timeout);
  }

  // Every status goes through the one shared classification (#13507), so the
  // heartbeat, foreground requests and the boot guards cannot drift apart.
  // The body-based sub-cases below (a lost race, a rate limit's wait, an
  // origin refusal) only refine it.
  const verdict = classifyRefreshStatus(refreshResponse.status);

  if (verdict === 'refreshed') {
    const { tokens } = await refreshResponse.json().catch(() => ({ tokens: undefined })) as { tokens?: Tokens };
    return { tokens: tokens?.accessToken ? tokens : null, raced: false, transient: false };
  }

  if (refreshResponse.status === 401) {
    const body = await refreshResponse.json().catch(() => null) as { reason?: string } | null;
    if (body?.reason === 'refresh_raced') {
      return { tokens: null, raced: true, transient: false };
    }
  }

  // Same benign race, second shape. #4097's per-binding issuance lease
  // (apps/api/src/services/authBrowserTransition.ts) rejects the LOSER of two
  // concurrent refreshes with a retryable AuthIssuanceConflictError, flattened
  // to a bare 409 with no `reason` — no verdict was reached on the refresh
  // cookie, so this is the raced path, not an expired session. An org switch
  // hits it every time (reload → bootstrap refresh racing the pre-reload one
  // the unload aborted client-side but the server is still executing).
  //
  // classifyRefreshStatus reads a 409 as a refusal: on this endpoint the 409s
  // that outlast a retry mean a sign-out won (a binding with its logout
  // pending). So it is retried here like a race, and requestTokenRefresh
  // takes it as final when it is still the answer at the end of the ladder.
  if (refreshResponse.status === 409) {
    return { tokens: null, raced: true, transient: false, conflict: true };
  }

  // 429 means the rate limiter rejected the request before the refresh cookie
  // was ever evaluated, so no verdict was reached and the session is very
  // likely still valid (#3041, #3696).
  //
  // Reported as its own kind rather than folded into `transient`: the server
  // told us exactly how long to wait, and an immediate retry both cannot
  // succeed and burns another slot in the server's sliding window (rejected
  // requests are still ZADDed), which deepens the throttle.
  if (refreshResponse.status === 429) {
    const body = await refreshResponse.json().catch(() => null) as { retryAfter?: unknown } | null;
    return {
      tokens: null,
      raced: false,
      transient: false,
      // Jitter applied once, here, so it covers every consumer of
      // `throttledForMs`/`retryAfterMs` uniformly (#3984).
      throttledForMs: withRetryJitter(parseRetryAfterMs(refreshResponse, body)),
    };
  }

  // Any other answer without a verdict (a 503 while the store behind refresh
  // is unavailable, a gateway 502/504, a 408): retryable, not an auth failure.
  // The cookie is kept and presented again on the next attempt.
  if (verdict === 'no_verdict') {
    return { tokens: null, raced: false, transient: true };
  }

  // A 403 "Invalid request origin" is a CONFIGURATION verdict, not a session
  // verdict: the request was rejected on its Origin header before the refresh
  // cookie was evaluated, so retrying (from this address) can only fail again.
  // It still evicts — no access token can be minted here — but the user needs
  // to be told about CORS_ALLOWED_ORIGINS / PUBLIC_APP_URL, not about their
  // password. Self-hosters hit this on every login when they reach the
  // dashboard at an address the API was never told about (an SSH tunnel's
  // https://localhost:8443 against a CORS_ALLOWED_ORIGINS of https://localhost).
  if (refreshResponse.status === 403) {
    const body = await refreshResponse.json().catch(() => null) as { error?: string } | null;
    if (body?.error === ORIGIN_REJECTED_ERROR) {
      return { tokens: null, raced: false, transient: false, originRejected: true };
    }
  }

  // 'refused': a definitive answer about the session.
  return { tokens: null, raced: false, transient: false };
}

// Serialize refresh across tabs AND across reloads via the Web Locks API.
// Multiple browser contexts share one refresh cookie jar; without a lock they
// can fire concurrent rotations that replay each other's just-revoked jti and
// (pre-#1107) tripped reuse-detection, logging everyone out on a hard refresh.
// Falls back to a direct call where Web Locks are unavailable (older browsers).
async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { locks?: LockManager }).locks
    : undefined;
  if (!locks?.request) {
    return fn();
  }
  return locks.request(REFRESH_LOCK_NAME, fn) as Promise<T>;
}

// A single transient gateway/network blip must not boot the user mid-session
// (QA 2026-07-08), so transient refresh failures get a bounded exponential
// backoff. Kept small: enough to ride out a one-off 502, not so many that a
// genuinely dead session hangs the UI before eviction. Worst added wait ~0.9s.
const MAX_TRANSIENT_REFRESH_RETRIES = 2;
const TRANSIENT_REFRESH_BASE_DELAY_MS = 300;

async function requestTokenRefresh(): Promise<RefreshOutcome> {
  return withRefreshLock(async () => {
    let transientRetries = 0;
    // Whether the latest failed answer was a 409 (see refreshFetchOnce).
    let lastWasConflict = false;
    for (;;) {
      const result = await refreshFetchOnce();
      lastWasConflict = !!result.conflict;
      if (result.tokens) return { kind: 'restored', tokens: result.tokens };

      // Rate-limited. Return IMMEDIATELY — do not spend the transient-retry
      // budget. The whole backoff ladder below completes in ~0.9s, always
      // inside the server's 60s window, so every retry is a guaranteed 429 that
      // additionally consumes a slot in the sliding window (#3696). Waiting out
      // the throttle is the caller's job (requestTokenRefreshShared), which can
      // show the user why the page is waiting.
      if (result.throttledForMs !== undefined) {
        return { kind: 'throttled', retryAfterMs: result.throttledForMs };
      }

      if (result.raced) {
        // Benign race (#1107): a sibling context won the rotation. Give the
        // winner's rotated cookie a beat to settle in the shared jar, then
        // retry exactly once. The retry sends the now-current cookie.
        await new Promise((resolve) => setTimeout(resolve, 200));
        const retry = await refreshFetchOnce();
        if (retry.tokens) return { kind: 'restored', tokens: retry.tokens };
        lastWasConflict = !!retry.conflict;
        if (retry.throttledForMs !== undefined) {
          return { kind: 'throttled', retryAfterMs: retry.throttledForMs };
        }
        // If the race-retry hit a transient blip — or raced AGAIN — fall
        // through to the backoff path below; otherwise the session is
        // genuinely gone. A second consecutive race is still not a verdict on
        // the refresh cookie: the fixed 200ms above simply wasn't long enough
        // for the winner's issuance transaction to commit and release the
        // #4097 lease (reachable under DB/pool contention), and evicting there
        // was the same org-switch logout, just rarer. Deliberately reuses the
        // existing bounded ladder rather than adding a second counter — the
        // whole loop stays capped at MAX_TRANSIENT_REFRESH_RETRIES passes.
        if (!retry.transient && !retry.raced) {
          return { kind: 'auth-failed', originRejected: retry.originRejected };
        }
      } else if (!result.transient) {
        // Hard failure (expired/reused refresh cookie, real 401/403): the
        // session is unrecoverable — evict.
        return { kind: 'auth-failed', originRejected: result.originRejected };
      }

      // Transient gateway/network failure. Retry with bounded exponential
      // backoff before giving up and letting the caller evict the session.
      if (transientRetries >= MAX_TRANSIENT_REFRESH_RETRIES) {
        // A 409 that outlasted the whole ladder is a definitive answer: a
        // sign-out won (classifyRefreshStatus, #13507).
        if (lastWasConflict && classifyRefreshStatus(409) === 'refused') return { kind: 'auth-failed' };
        return { kind: 'transient' };
      }
      const delay = TRANSIENT_REFRESH_BASE_DELAY_MS * 2 ** transientRetries;
      transientRetries += 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  });
}

let tokenRefreshInFlight: Promise<RefreshOutcome> | null = null;

// ---- SSO login gate (#3700) -------------------------------------------------
//
// When the page loads with `#ssoCode=` in the fragment, an SSO token exchange
// is about to run — but it only starts once AuthOverlay mounts and its 50ms
// rehydrate timer fires. Sibling islands (such as Header)
// race ahead of that: with a stale persisted `isAuthenticated: true` and a
// DEAD refresh cookie (exactly the state an enforce-SSO-locked-out user is
// in), their first fetchWithAuth/restore call fails the cookie refresh and
// hard-evicts to /login, abandoning the single-use grant mid-exchange.
//
// The gate is armed SYNCHRONOUSLY at module load (before any island effect can
// run) and makes every refresh attempt wait until the exchange settles. After
// a successful exchange the refresh cookie is fresh, so the queued refreshes
// succeed; after a failed one they proceed to their normal eviction path. The
// timeout is a deadlock backstop for the pathological case where nothing ever
// consumes the fragment (e.g. the landing page renders no AuthOverlay).
const SSO_LOGIN_GATE_TIMEOUT_MS = 15_000;
let ssoLoginGate: Promise<void> | null = null;
let ssoLoginGateSettle: (() => void) | null = null;
let ssoLoginGateTimer: ReturnType<typeof setTimeout> | null = null;

export function armSsoLoginGate(): void {
  if (ssoLoginGate) return;
  ssoLoginGate = new Promise<void>((resolve) => {
    ssoLoginGateSettle = resolve;
  });
  ssoLoginGateTimer = setTimeout(() => {
    console.warn('[ssoLoginGate] timed out waiting for the SSO exchange to settle');
    settleSsoLoginGate();
  }, SSO_LOGIN_GATE_TIMEOUT_MS);
}

/** Release refreshes held by the gate. Safe to call when no gate is armed. */
export function settleSsoLoginGate(): void {
  if (ssoLoginGateTimer) {
    clearTimeout(ssoLoginGateTimer);
    ssoLoginGateTimer = null;
  }
  ssoLoginGateSettle?.();
  ssoLoginGateSettle = null;
  ssoLoginGate = null;
}

/**
 * Where a terminally failed SSO exchange sends the user.
 *
 * Exported so AuthOverlay's redirect and handleSessionExpired's eviction land
 * on the BYTE-IDENTICAL URL. That is what makes it harmless for either of them
 * to win the race between the two (#3704) — see markSsoExchangeFailed below.
 */
export const SSO_EXCHANGE_FAILED_LOGIN_PATH = '/login?error=sso_exchange_failed';

let ssoExchangeFailed = false;

/**
 * Record that the `#ssoCode` exchange has terminally failed (#3704).
 *
 * Settling the gate releases every refresh queued behind it, and those
 * refreshes 401 against the very cookie whose deadness sent the user through
 * SSO in the first place. Their eviction is CORRECT — the session really is
 * gone — but its generic `reason=session-expired` is the wrong explanation:
 * it points away from SSO and invites an infinite retry loop, since signing in
 * again just re-runs the same broken SSO round trip.
 *
 * AuthOverlay orders the two so the specific redirect commits first, which on
 * its own is enough whenever `navigateTo` completes a real soft transition.
 * This flag is what makes the outcome correct even when that ordering
 * guarantee does NOT hold — `navigateTo` falls back to a fire-and-forget
 * `window.location.replace`, which merely QUEUES a hard navigation and then
 * resolves, so the address bar has not moved yet when the gate opens. Rather
 * than suppress the eviction (which would strand the user if the SSO redirect
 * never lands), we make it carry the same destination: whichever navigation
 * wins, the user gets the same specific explanation.
 *
 * Cleared by login(), and — more importantly — by ANY refresh that mints an
 * access token (see requestTokenRefreshWaitingOutThrottle): a proven-live
 * session must never carry a previous attempt's SSO verdict into an unrelated
 * eviction later in the same document.
 */
export function markSsoExchangeFailed(): void {
  ssoExchangeFailed = true;
}

// Optional chaining: tests (and some embedders) stub `window.location` with a
// partial object, and this runs at module load where a throw breaks every
// importer of the store.
if (typeof window !== 'undefined' && window.location?.hash?.startsWith('#ssoCode=')) {
  armSsoLoginGate();
}
// ----------------------------------------------------------------------------

// A throttled refresh is waited out at most this many times before the caller
// is told the refresh is still throttled. One wait is enough to clear a full
// server window; more would let a genuinely wedged client hang for minutes.
const MAX_THROTTLE_WAITS = 1;

// Single owner of the "throttle outlasted the bounded in-memory wait above"
// recovery action (#3984). Before this, AuthThrottledMask (AuthOverlay.tsx)
// independently counted down to its OWN `window.location.reload()` using the
// same `authThrottledUntil` deadline this module publishes — so the mask's
// reload and this module's own retry-in-progress fired at the same instant,
// and the reload usually preempted the retry, wasting it. Only this module
// schedules a reload now; the mask is pure display.
//
// A reload (not an in-place retry) is deliberate: the web app is an Astro MPA
// whose access token lives in memory only, and AuthOverlay's own recovery
// effect runs once per mount — a fresh document is what re-arms it.
let throttleReloadTimer: ReturnType<typeof setTimeout> | null = null;

// Gate: only reload on a page that actually renders AuthThrottledMask (i.e.
// mounts AuthOverlay). Pages that handle `AuthThrottledError` with their own
// non-destructive UI instead — `ForcedMfaSetupPage` on `AuthLayout`, which
// mounts no AuthOverlay by design and shows a "still signed in, please wait"
// message with no reload — must never have that work discarded by a reload
// they never opted into. AuthThrottledMask toggles this on mount/unmount.
let throttleMaskMounted = false;

export function setThrottleMaskMounted(mounted: boolean): void {
  throttleMaskMounted = mounted;
}

function scheduleThrottleReload(waitMs: number): void {
  if (typeof window === 'undefined') return;
  if (throttleReloadTimer) clearTimeout(throttleReloadTimer);
  throttleReloadTimer = setTimeout(() => {
    throttleReloadTimer = null;
    // A newer refresh cycle (a concurrent fetchWithAuth call, or
    // AdminSessionManager's keepalive) may have started — and be in its OWN
    // bounded in-memory wait — since this timer was armed. That cycle owns
    // the next decision (it will call scheduleThrottleReload/
    // cancelThrottleReload itself once it settles); reloading here would
    // discard ITS in-progress retry, recreating the exact race this module
    // exists to remove.
    if (tokenRefreshInFlight) return;
    // Only reload if a mask is actually visible to explain it, and the
    // throttle is still actually blocking the page. A background keepalive
    // refresh (AdminSessionManager) can get throttled while the access token
    // is still valid and every data call is still succeeding — reloading
    // there would discard unsaved work to "recover" a session that was never
    // impaired.
    if (throttleMaskMounted && !useAuthStore.getState().tokens?.accessToken) {
      window.location.reload();
    }
  }, waitMs);
}

function cancelThrottleReload(): void {
  if (throttleReloadTimer) {
    clearTimeout(throttleReloadTimer);
    throttleReloadTimer = null;
  }
}

/**
 * Wait out a `429` on /auth/refresh and try once more (#3696).
 *
 * A throttle is NOT a verdict on the refresh cookie — the session is fine, the
 * server is just rationing. Evicting here is what turned normal sidebar
 * navigation into a forced logout. Instead we publish `authThrottledUntil` so
 * AuthOverlay can mask the page with an honest "waiting" state (which also
 * makes the silent-broken-page variant impossible: the page can never look
 * loaded-but-empty while this is set), sleep for the server-supplied window,
 * and retry.
 *
 * Bounded by MAX_THROTTLE_WAITS and by the clamp in parseRetryAfterMs, so the
 * worst case is one bounded wait, never an indefinite hang.
 */
async function requestTokenRefreshWaitingOutThrottle(): Promise<RefreshOutcome> {
  let outcome = await requestTokenRefresh();

  for (let waits = 0; waits < MAX_THROTTLE_WAITS; waits += 1) {
    if (outcome.kind !== 'throttled') break;
    const waitMs = outcome.retryAfterMs;
    useAuthStore.getState().setAuthThrottledUntil(Date.now() + waitMs);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    outcome = await requestTokenRefresh();
  }

  // Still throttled after the bounded wait: leave the mask up (with the fresh
  // deadline) so the user keeps seeing WHY the page is stuck rather than a
  // page that looks loaded but has no data. It is cleared by login(), by
  // logout(), and by the next successful refresh.
  if (outcome.kind === 'throttled') {
    useAuthStore.getState().setAuthThrottledUntil(Date.now() + outcome.retryAfterMs);
    // The in-memory bounded wait above is exhausted — schedule the ONE
    // automatic recovery action left (see comment on scheduleThrottleReload).
    scheduleThrottleReload(outcome.retryAfterMs);
  } else {
    // Any other verdict (restored, auth-failed, transient) ends the throttle —
    // drop the mask so a wait we entered above can never outlive its cause.
    useAuthStore.getState().setAuthThrottledUntil(null);
    cancelThrottleReload();
  }

  // A minted access token proves the session is alive, so a previous SSO
  // exchange failure is no longer the reason for anything (#3704). Clearing it
  // in login() alone is NOT enough: every cookie-based recovery path lands on
  // setTokens() without ever calling login(), so the verdict would outlive its
  // cause and mislabel an unrelated eviction — an idle timeout hours later
  // reported as "SSO sign-in failed", with its `next` deep link dropped too.
  // Every refresh in the app funnels through here, so this is the one place
  // that catches all of them.
  if (outcome.kind === 'restored') {
    ssoExchangeFailed = false;
    // A live session: the next 401 may refresh at once again (#13507).
    closeNoVerdictWindow();
  }

  return outcome;
}

async function requestTokenRefreshShared(): Promise<RefreshOutcome> {
  // Hold every refresh while an SSO exchange is (about to be) in flight — a
  // dead-cookie verdict reached mid-exchange evicts the session and abandons
  // the grant. See the SSO login gate block above.
  if (ssoLoginGate) {
    await ssoLoginGate;
  }

  if (tokenRefreshInFlight) {
    return tokenRefreshInFlight;
  }

  tokenRefreshInFlight = requestTokenRefreshWaitingOutThrottle().finally(() => {
    tokenRefreshInFlight = null;
  });

  return tokenRefreshInFlight;
}

/**
 * Resolve when any in-flight token refresh has settled. Used by reload-class
 * code paths (OrgSwitcher, SiteSwitcher) to avoid the post-reload page racing
 * the pre-reload page on the same refresh cookie jti — see #950.
 *
 * The v0.67.0 launch-readiness security sweep (#900) introduced NX-claim
 * refresh-token reuse-detection: only ONE concurrent /auth/refresh wins;
 * the loser gets 401 AND has its refresh cookie cleared. If OrgSwitcher
 * fires window.location.reload() while a refresh is mid-flight, the
 * post-reload page hydrates fresh, its Astro islands fire /auth/refresh,
 * lose the race, get the cookie cleared, and the user is bounced to /login.
 *
 * Returns immediately if no refresh is in flight. Swallows refresh errors —
 * we only care about serialization; if the pre-reload refresh failed, the
 * post-reload page will get its own fresh attempt with no race.
 */
export async function waitForPendingRefresh(): Promise<void> {
  if (tokenRefreshInFlight) {
    try {
      await tokenRefreshInFlight;
    } catch {
      // Intentionally swallowed — see comment above.
    }
  }
}

/**
 * Like `restoreAccessTokenFromCookie`, but surfaces WHY a refresh didn't
 * restore a session instead of collapsing everything to `false`. Callers that
 * need to react differently to "session is dead" vs. "couldn't reach a
 * verdict, try again later" (the AdminSessionManager heartbeat, #Task-3) use
 * this; callers that only care about restored-or-not keep using the boolean
 * wrapper below.
 */
export async function restoreAccessTokenFromCookieDetailed(): Promise<'restored' | 'auth-failed' | 'origin-rejected' | 'transient' | 'throttled'> {
  const { sessionGeneration } = useAuthStore.getState();
  try {
    const outcome = await requestTokenRefreshShared();
    // A sign-out or a new sign-in while this was under way: not this session's token any more.
    if (outcome.kind === 'restored' && useAuthStore.getState().sessionGeneration === sessionGeneration) {
      useAuthStore.getState().setTokens(outcome.tokens);
      // Whoever refreshed, the page has a token again: nothing is left to reconnect (#13522).
      stopSessionReconnect();
    }
    // Reported separately from 'auth-failed' so callers that evict can pass the
    // reason on to handleSessionExpired. Callers that only branch on 'restored'
    // or 'throttled' are unaffected: this is still a dead end.
    if (outcome.kind === 'auth-failed' && outcome.originRejected) return 'origin-rejected';
    return outcome.kind;
  } catch (err) {
    // Unexpected throw, not a verdict from the server — treat as transient so
    // callers retry rather than treat an unrelated exception as proof the
    // session is dead. refreshFetchOnce already absorbs network/HTTP failures
    // internally, so anything landing here is genuinely unexpected (Web Locks
    // unavailable/rejected, a regression upstream) and worth a log line.
    console.warn(
      '[restoreAccessTokenFromCookieDetailed] unexpected error during refresh; treating as transient',
      err
    );
    return 'transient';
  }
}

// ---- Reconnect while refresh gives no verdict (#13507) ---------------------
//
// A page that has no access token (a boot or a reload) and whose refresh gave
// no verdict keeps the session and keeps trying: attempt N waits
// reconnectDelayMs(N) (1s doubling, capped at 30s), only while the tab is
// visible, and resumes at once when it becomes visible again. A restored
// token ends it; a definitive refusal evicts; a rate limit hands over to the
// throttle recovery above, which owns that wait. Each attempt is one call to
// requestTokenRefreshShared, so it shares the bounded in-attempt retries, the
// cross-tab lock and the in-flight refresh with every other caller.
let reconnectActive = false;
let reconnectAttempt = 0;

// The foreground side of the same schedule (#13507). A page that still holds
// an (expired) access token gets 401s from every poller; without this, each
// 401 would start its own bounded refresh, so an outage would cost every open
// tab about three refresh requests per poll. After a refresh with no verdict
// on that path, the window stays open for reconnectDelayMs(attempt); requests
// inside it fail as temporary without refreshing, and the first 401 after it
// closes tries again. Any minted token, a login and a logout close it.
let noVerdictUntil = 0;
let noVerdictAttempt = 0;

function noVerdictWindowOpen(): boolean {
  return useAuthStore.getState().authReconnectAt !== null || Date.now() < noVerdictUntil;
}

function openNoVerdictWindow(): void {
  // Concurrent callers share one in-flight refresh; only the first opens it.
  if (Date.now() < noVerdictUntil) return;
  noVerdictUntil = Date.now() + reconnectDelayMs(noVerdictAttempt);
  noVerdictAttempt += 1;
}

function closeNoVerdictWindow(): void {
  noVerdictUntil = 0;
  noVerdictAttempt = 0;
}
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectRunning = false;
let reconnectVisibilityListener: (() => void) | null = null;

function documentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function scheduleReconnectAttempt(): void {
  if (!reconnectActive) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const delay = reconnectDelayMs(reconnectAttempt);
  useAuthStore.setState({ authReconnectAt: Date.now() + delay });
  // Hidden: wait for the visibility listener instead of spending attempts on
  // a tab nobody is looking at.
  if (documentHidden()) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void runReconnectAttempt();
  }, delay);
}

async function runReconnectAttempt(): Promise<void> {
  if (!reconnectActive || reconnectRunning) return;
  reconnectRunning = true;
  let outcome: RefreshOutcome;
  try {
    outcome = await requestTokenRefreshShared();
  } catch (err) {
    console.warn('[auth] reconnect attempt failed unexpectedly; retrying later', err);
    outcome = { kind: 'transient' };
  } finally {
    reconnectRunning = false;
  }
  if (!reconnectActive) return;

  if (outcome.kind === 'restored') {
    stopSessionReconnect();
    useAuthStore.getState().setTokens(outcome.tokens);
    return;
  }
  if (outcome.kind === 'throttled') {
    // requestTokenRefreshWaitingOutThrottle has published authThrottledUntil
    // and scheduled its recovery; one owner per wait.
    stopSessionReconnect();
    return;
  }
  if (verdictOfRefreshOutcome(outcome.kind) === 'refused') {
    stopSessionReconnect();
    handleSessionExpired(expiryReasonFor(outcome));
    return;
  }
  reconnectAttempt += 1;
  scheduleReconnectAttempt();
}

/**
 * Keep trying to renew a session whose refresh gave no verdict. Idempotent:
 * every guard that sees the same outcome may call it.
 */
export function beginSessionReconnect(): void {
  if (reconnectActive) return;
  const state = useAuthStore.getState();
  if (!state.isAuthenticated || state.tokens?.accessToken) return;
  reconnectActive = true;
  reconnectAttempt = 0;
  if (typeof document !== 'undefined') {
    reconnectVisibilityListener = () => {
      if (!reconnectActive) return;
      if (documentHidden()) {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        return;
      }
      if (!reconnectTimer && !reconnectRunning) void runReconnectAttempt();
    };
    document.addEventListener('visibilitychange', reconnectVisibilityListener);
  }
  scheduleReconnectAttempt();
}

/** The "Retry now" action on the reconnecting mask: attempt at once. */
export function retrySessionReconnectNow(): void {
  if (!reconnectActive || reconnectRunning) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  void runReconnectAttempt();
}

/** Stop reconnecting and drop the mask. Called on success, verdict, login and logout. */
export function stopSessionReconnect(): void {
  closeNoVerdictWindow();
  reconnectActive = false;
  reconnectAttempt = 0;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (reconnectVisibilityListener && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', reconnectVisibilityListener);
  }
  reconnectVisibilityListener = null;
  // Called from inside the store's own login()/logout() too, which set the
  // field themselves; the store exists by the time anything can call this.
  if (typeof useAuthStore !== 'undefined' && useAuthStore.getState().authReconnectAt !== null) {
    useAuthStore.setState({ authReconnectAt: null });
  }
}
// ----------------------------------------------------------------------------

const SIGN_OUT_LOCK_WAIT_MS = 2_000;

/**
 * For "Sign out" on a waiting mask (reconnecting or throttled), which shows
 * only when the page holds no access token, while /auth/logout needs one.
 * Stops the reconnect loop and any throttle-recovery reload, then makes ONE
 * refresh attempt (no ladder, no throttle wait) and returns the token if one
 * was minted. The caller hands it to apiLogout / apiPrepareCfTerminalLogout,
 * which evict locally either way. Not stored: the session is ending.
 *
 * The refresh lock may be held by an attempt that hangs on a server that is
 * down. Sign-out waits for it only SIGN_OUT_LOCK_WAIT_MS, then goes on without
 * a bearer (#13522); the queued refresh then does nothing when its turn comes.
 */
export async function mintBearerForSignOut(): Promise<string | undefined> {
  runSignOutPressedHooks();
  stopSessionReconnect();
  cancelThrottleReload();
  const held = useAuthStore.getState().tokens?.accessToken;
  if (held) return held;
  let turn: 'waiting' | 'mine' | 'given_up' = 'waiting';
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      withRefreshLock(async () => {
        if (turn === 'given_up') return undefined;
        turn = 'mine';
        return (await refreshFetchOnce()).tokens?.accessToken ?? undefined;
      }),
      new Promise<undefined>((resolve) => {
        giveUp = setTimeout(() => {
          // Its own request is under way and has its own time limit.
          if (turn === 'mine') return;
          turn = 'given_up';
          resolve(undefined);
        }, SIGN_OUT_LOCK_WAIT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(giveUp);
  }
}

export async function restoreAccessTokenFromCookie(): Promise<boolean> {
  return (await restoreAccessTokenFromCookieDetailed()) === 'restored';
}

/**
 * Bootstraps the auth store after a Cloudflare Access redirect login.
 *
 * The server's GET /api/v1/auth/cf-access-login endpoint mints a Breeze
 * session and sets the HttpOnly refresh cookie, but there's no JSON body
 * for the SPA to consume since it's a 302 redirect. This helper completes
 * the handshake:
 *
 *   1. Trade the refresh cookie for a fresh access token (`/auth/refresh`)
 *   2. Fetch the user record (`/users/me`) with that token
 *   3. Populate the store via `login(user, tokens)`
 *
 * Returns true if the store was populated; false if any step failed (the
 * caller should fall back to the regular login form).
 */
export async function bootstrapFromCfAccessRedirect(): Promise<boolean> {
  const outcome = await requestTokenRefreshShared();
  if (outcome.kind !== 'restored' || !outcome.tokens.accessToken) return false;
  return completeBootstrapLogin(outcome.tokens);
}

/**
 * Bootstraps the auth store after an SSO (OIDC/SAML) redirect login (#3700).
 *
 * The SSO callback mints a one-time token-exchange grant and redirects to the
 * app with `#ssoCode=<grant>` in the fragment (never a query param, so the
 * grant is not sent to the server or logged in access logs). AuthOverlay
 * consumes the fragment and calls this helper, which:
 *
 *   1. Trades the grant for an access token via POST `/sso/exchange` (which
 *      also sets the HttpOnly refresh cookie server-side)
 *   2. Fetches the user record (`/users/me`) with that token
 *   3. Populates the store via `login(user, tokens)`
 *
 * Returns true if the store was populated; false if any step failed (the
 * caller should bounce to /login with an error notice). The grant is
 * single-use and short-lived, so a failed exchange is not retryable — the
 * user re-initiates SSO login instead. One partial-success shape to know
 * about: if the exchange succeeded but the /users/me step failed, the
 * HttpOnly refresh cookie IS already set, so the /login page's cookie-restore
 * path may sign the user in without any re-initiation.
 */
export async function bootstrapFromSsoCode(code: string): Promise<boolean> {
  let exchangeResponse: Response;
  try {
    exchangeResponse = await fetch(buildApiUrl('/sso/exchange'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ code }),
      // Bounded so a black-holed request settles before AuthOverlay's 10s
      // safety net fires its bare (error-less) /login redirect.
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn('[bootstrapFromSsoCode] /sso/exchange request failed', err);
    return false;
  }

  if (!exchangeResponse.ok) {
    console.warn('[bootstrapFromSsoCode] /sso/exchange rejected', exchangeResponse.status);
    return false;
  }

  const data = (await exchangeResponse.json().catch(() => null)) as
    | { accessToken?: string; expiresInSeconds?: number }
    | null;
  if (!data?.accessToken) {
    console.warn('[bootstrapFromSsoCode] /sso/exchange returned no access token');
    return false;
  }

  return completeBootstrapLogin({
    accessToken: data.accessToken,
    expiresInSeconds: data.expiresInSeconds ?? 900,
  });
}

// Shared tail of the redirect-login bootstraps (CF Access, SSO): fetch the
// user record with the freshly-minted access token and populate the store.
async function completeBootstrapLogin(tokens: Tokens): Promise<boolean> {
  let meResponse: Response;
  try {
    meResponse = await fetch(buildApiUrl('/users/me'), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn('[completeBootstrapLogin] /users/me request failed', err);
    return false;
  }

  if (!meResponse.ok) {
    console.warn('[completeBootstrapLogin] /users/me rejected', meResponse.status);
    return false;
  }

  // .catch: a 200 with a non-JSON body (proxy/CDN interstitial) must resolve
  // to a clean `false` — an uncaught rejection here escapes both bootstrap
  // callers' .then chains, and the user hangs on the overlay spinner until
  // the 10s safety net drops them on a bare /login with no error notice.
  const user = (await meResponse.json().catch(() => null)) as User | null;
  if (!user || !user.id) return false;

  useAuthStore.getState().login(user, tokens);

  // Mirror what LoginPage does after a successful password login: pull
  // /users/me into the store and apply the theme to the DOM. Without
  // this, dark mode reverts to default and the onboarding tour reads
  // an empty preferences object on first render.
  await fetchAndApplyPreferences();
  return true;
}

// Default request timeout for JSON API calls. Uploads get a much longer ceiling
// (see UPLOAD_TIMEOUT_MS) because large installer files take far longer to send.
const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/**
 * Thrown by `fetchWithAuth` when the store claims to be authenticated but the
 * refresh cookie can no longer mint an access token, so there is no Bearer to
 * attach. Rather than fire a knowingly-unauthenticated request (which the API
 * answers with a confusing "Missing or invalid authorization header" 401),
 * `fetchWithAuth` clears the session, redirects to /login, and throws this so
 * callers can short-circuit. Callers that already special-case auth failures
 * can `instanceof`-check it; most callers can ignore it (the page is navigating
 * away to /login anyway).
 */
export class AuthSessionExpiredError extends Error {
  constructor(message = 'Session expired') {
    super(message);
    this.name = 'AuthSessionExpiredError';
  }
}

/**
 * Thrown by `fetchWithAuth` when the bootstrap refresh could not mint an access
 * token because the server is RATE-LIMITING /auth/refresh — the session itself
 * is fine (issue #3696).
 *
 * Deliberately NOT a subclass of `AuthSessionExpiredError`: dozens of callers
 * do `if (err instanceof AuthSessionExpiredError) return;` on the (correct)
 * assumption that the page is already navigating to /login. Inheriting that
 * would make every one of them swallow a throttle silently and render an empty
 * page — the exact "looks loaded, has no data" failure this fix exists to
 * remove. Callers that don't know this type instead fall through to their
 * normal error UI.
 *
 * SCOPE, precisely: on pages rendered by `DashboardLayout.astro` (and the
 * `/account/*` pages) `authThrottledUntil` also puts AuthOverlay's waiting mask
 * on top, so the throttle is impossible to miss. `pages/remote/**` (the
 * full-screen remote-access viewers) now mount AuthOverlay too (#3984) — a
 * throttle over a live video/terminal session forces a reload (see
 * `scheduleThrottleReload`), which re-mints any single-use session ticket on
 * reconnect, an accepted tradeoff for making the throttle visible/recoverable
 * there at all. The forced-MFA enrollment page (`AuthLayout.astro`) is the
 * one bare-shell exception: it mounts no AuthOverlay by design, so no mask
 * and no automatic reload ever happen there (`throttleMaskMounted` gates the
 * store's reload on a mask actually being on screen) — `ForcedMfaSetupPage`
 * instead handles this type explicitly with its own non-destructive "still
 * signed in, please wait" copy, so a throttle mid-enrollment can never
 * silently discard a typed code.
 */
export class AuthThrottledError extends Error {
  readonly retryAt: number;
  constructor(retryAt: number, message = 'Too many session refreshes — retrying shortly') {
    super(message);
    this.name = 'AuthThrottledError';
    this.retryAt = retryAt;
  }
}

/**
 * Thrown by `fetchWithAuth` when the session could not be renewed because
 * POST /auth/refresh gave no verdict: it answered 503 (or another 5xx), or no
 * answer arrived at all, through every bounded retry (#13507). The session and
 * its cookie are kept and the next request tries the refresh again, so the
 * failure is temporary.
 *
 * Carries `status = 503` so error UIs that read a status (`lib/errorMessages`,
 * `runAction`, which toasts its `errorFallback` for any thrown error) present
 * it as a temporary server-side condition, never as an expired session.
 * Deliberately NOT a subclass of `AuthSessionExpiredError`, for the same
 * reason as `AuthThrottledError`: callers that return early on that type would
 * swallow the failure silently.
 */
export class AuthRefreshUnavailableError extends Error {
  readonly status = 503;
  constructor(message = 'Could not renew the session right now. You are still signed in; try again in a moment.') {
    super(message);
    this.name = 'AuthRefreshUnavailableError';
  }
}

/**
 * Reason code for an eviction caused by a failed refresh: an origin rejection
 * has its own notice, every other refusal is a plain expiry. Only a refusal
 * evicts (#13507).
 */
function expiryReasonFor(outcome: RefreshOutcome): SessionExpiredReason {
  return outcome.kind === 'auth-failed' && outcome.originRejected
    ? 'origin-rejected'
    : 'session-expired';
}

/**
 * Single entry point for "the session is unrecoverable, evict and redirect."
 * Both fetchWithAuth expiry paths (dead refresh cookie on bootstrap, and a
 * 401 that survives a refresh-and-retry) funnel through here so idle-timeout
 * and future callers get identical behavior.
 *
 * Idempotent: concurrent 401s from parallel requests must not double-redirect.
 * The in-flight flag resets on login() so a later re-login (or the next test)
 * can trigger it again.
 */
export function handleSessionExpired(reason: SessionExpiredReason = 'session-expired'): void {
  if (sessionExpiryInFlight) return;
  sessionExpiryInFlight = true;

  // Set before logout() so UI (the expiry overlay) can render a mask in the
  // same tick the nav state collapses.
  useAuthStore.setState({ sessionExpiredReason: reason });
  useAuthStore.getState().logout();

  if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
    // A terminally failed SSO exchange outranks the generic expiry these
    // refreshes report (#3704): it is the actual reason the session is dead,
    // and it is the only one of the two the user can act on. Landing on the
    // exact URL AuthOverlay is already navigating to makes it irrelevant which
    // of the two wins. Dropping `next` is safe precisely BECAUSE the verdict is
    // cleared by any successful refresh: it can only still be set while the SSO
    // bounce is the live cause, and that handoff has no deep link to preserve.
    if (ssoExchangeFailed) {
      window.location.replace(SSO_EXCHANGE_FAILED_LOGIN_PATH);
      return;
    }
    const url = loginPathWithNext();
    window.location.replace(`${url}${url.includes('?') ? '&' : '?'}reason=${reason}`);
  }
}

export interface FetchWithAuthOptions extends RequestInit {
  /**
   * Skip the automatic refresh-and-replay on a 401. Opt-in, for the rare
   * request whose body is SINGLE-USE: `/mobile/approvals/:id/approve` carries a
   * WebAuthn assertion that the server consumes (and may reject with 401
   * `assertion_failed`). Replaying it re-sends an already-burned assertion,
   * which can only fail again. Callers that set this get the raw 401 and must
   * handle it themselves (e.g. runAction's `treatUnauthorizedAsError`).
   */
  skipUnauthorizedRetry?: boolean;
  /**
   * Skip the automatic `?orgId=` injection below. Opt-in, for the rare
   * partner-scope read that is deliberately CROSS-ORG whatever the switcher
   * says: the API treats an absent orgId as "all accessible orgs", so injecting
   * the switcher's active org would narrow it to one org. Callers that set this
   * own their org scoping entirely. A list that should follow the switcher
   * needs no option: the ambient org is already null on "All organizations".
   */
  skipOrgIdInjection?: boolean;
  /**
   * Pin this request to an explicit org, ignoring the ambient switcher scope.
   * For URL-pinned surfaces — the organization RECORD page (#5075) renders one
   * org chosen by the path while the switcher may sit on a different org (or
   * on All organizations), so ambient injection would fetch the wrong tenant's
   * rows into a page that names another customer.
   *
   * `undefined` = inject the ambient scope (the default, unchanged);
   * `string` = force this org; `null` = inject nothing (same as
   * `skipOrgIdInjection`, which is kept as the readable alias for the
   * deliberately cross-org reads).
   */
  orgIdOverride?: string | null;
  /**
   * Called directly before each request leaves: after the wait for a token, and
   * again before a replay. What it throws is thrown to the caller, and nothing
   * is sent. For work that can be stopped while it waits.
   */
  beforeSend?: () => void;
  /** The status of each answer, also of one that is replayed and that the caller never sees. */
  onAnswer?: (status: number) => void;
}

/**
 * The `?orgId=` rewrite, split out from `fetchWithAuth` so the precedence rules
 * are testable without the token/refresh machinery around them.
 *
 * Relative URLs only — `buildApiUrl` prepends the API origin afterwards. The
 * fragment is sliced off first: it never reaches the server, and a path like
 * `/tickets/new#orgId=x` (a UI deep link) must not read as "the URL already
 * names an org".
 *
 * A URL that explicitly names a DIFFERENT org than the caller's override
 * throws. Silently preferring either one would send a request whose org is not
 * what one of the two call sites believes it is — a wrong-tenant read, which
 * is worth a loud failure in dev rather than a plausible-looking page.
 */
export function applyOrgId(
  rawUrl: string,
  o: { skipOrgIdInjection?: boolean; orgIdOverride?: string | null; ambient: string | null },
): string {
  const hashIdx = rawUrl.indexOf('#');
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = base.indexOf('?');
  const path = qIdx >= 0 ? base.slice(0, qIdx) : base;
  const params = new URLSearchParams(qIdx >= 0 ? base.slice(qIdx + 1) : '');
  const existing = params.get('orgId');

  // Pin-and-skip are contradictory instructions, and skip silently winning is
  // how an org-pinned surface loses its pin: `makeOrgFetch` merges an
  // `orgIdOverride` into whatever init the caller passed, so a caller that
  // adds `skipOrgIdInjection` un-pins a tenant-scoped read with no error. Same
  // reasoning as the URL-vs-override conflict below — refuse rather than
  // silently choose.
  if (typeof o.orgIdOverride === 'string' && o.skipOrgIdInjection) {
    throw new Error(`fetchWithAuth: orgIdOverride=${o.orgIdOverride} conflicts with skipOrgIdInjection`);
  }

  if (o.orgIdOverride === null || o.skipOrgIdInjection) {
    // The caller owns its scoping entirely.
  } else if (typeof o.orgIdOverride === 'string') {
    if (existing && existing !== o.orgIdOverride) {
      throw new Error(`fetchWithAuth: URL orgId=${existing} conflicts with orgIdOverride=${o.orgIdOverride}`);
    }
    params.set('orgId', o.orgIdOverride);
  } else if (!existing && o.ambient) {
    params.set('orgId', o.ambient);
  }

  const qs = params.toString();
  return `${path}${qs ? `?${qs}` : ''}${hash}`;
}

export async function fetchWithAuth(rawUrl: string, options: FetchWithAuthOptions = {}): Promise<Response> {
  // Custom options are destructured OUT here: everything left in `init` is a
  // real RequestInit and is what every `fetch` below spreads. An unknown key in
  // a RequestInit is silently ignored by the platform, so leaking these would
  // fail invisibly rather than loudly.
  const { skipOrgIdInjection, skipUnauthorizedRetry, orgIdOverride, beforeSend, onAnswer, ...init } = options;

  // Auto-inject orgId from the org store so partner/system users always scope API calls.
  // Astro islands hydrate independently: a page island can reach this before the
  // header island has imported orgStore (which registers the provider). Fall back
  // to a side-effect-free read of the persisted selection (no orgStore import, so
  // no store bootstrap or network) so the first request is scoped (#9642).
  const ambient = getAmbientOrgId();
  const url = applyOrgId(rawUrl, { skipOrgIdInjection, orgIdOverride, ambient });

  const { tokens: initialTokens, isAuthenticated, setTokens } = useAuthStore.getState();
  let tokens = initialTokens;
  const previousAccessToken = tokens?.accessToken ?? null;

  // During app bootstrap we can have a persisted authenticated user but no in-memory access token yet.
  // Recover from refresh cookie first to avoid firing unauthenticated API calls.
  //
  // This is the ONLY token-recovery point for pages rendered outside the
  // dashboard shell — most importantly the forced-MFA enrollment page
  // (`/auth/mfa/setup`, AuthLayout), which has no dashboard shell to
  // proactively call restoreAccessTokenFromCookie() on mount. That page is
  // always reached via a full-page navigation (`window.location.href`), so the
  // in-memory access token is always gone and enrollment depends entirely on
  // this refresh succeeding here.
  if (!tokens?.accessToken && isAuthenticated) {
    // While the store is reconnecting (#13507) the loop owns every attempt:
    // fail at once instead of adding refresh requests outside its schedule.
    if (useAuthStore.getState().authReconnectAt !== null) {
      throw new AuthRefreshUnavailableError();
    }
    const outcome = await requestTokenRefreshShared();
    if (outcome.kind === 'restored') {
      setTokens(outcome.tokens);
      tokens = outcome.tokens;
    } else {
      // The session claims to be authenticated but the refresh cookie can no
      // longer mint an access token (rotated/revoked/expired, or — as seen in
      // the 0.83.0 forced-MFA enrollment regression — the rotated cookie failed
      // to round-trip so every subsequent /auth/refresh replays a revoked jti
      // and 401s). Falling through here would fire the request with NO
      // Authorization header, and the API answers 401 "Missing or invalid
      // authorization header" — a confusing dead end that strands the user on
      // the forced-MFA page (its only recovery is a clean re-login).
      //
      // Fail closed instead: clear the dead session and bounce to /login so the
      // user re-authenticates and re-enters the flow with a fresh token. This
      // does NOT weaken auth — protected endpoints (including /auth/mfa/setup)
      // still require a valid Bearer; we simply refuse to send a request we know
      // can't carry one.
      //
      // A THROTTLE is not an expiry (#3696). requestTokenRefreshShared already
      // waited out the server's window once and it is still rationing, so the
      // refresh cookie has never been judged — evicting here would sign out a
      // perfectly good session (and lie about why). Keep the session, keep
      // AuthOverlay's waiting mask up, and let the caller fail this one request.
      if (outcome.kind === 'throttled') {
        throw new AuthThrottledError(
          useAuthStore.getState().authThrottledUntil ?? Date.now() + outcome.retryAfterMs
        );
      }

      // No verdict either (#13507): the bounded retries ended without one (a
      // 503 while the store behind refresh is unavailable, or no answer at
      // all). Keep the session, keep reconnecting in the background (the
      // AuthOverlay mask shows it), and fail this one request as temporary.
      if (verdictOfRefreshOutcome(outcome.kind) === 'no_verdict') {
        beginSessionReconnect();
        throw new AuthRefreshUnavailableError();
      }

      handleSessionExpired(expiryReasonFor(outcome));
      throw new AuthSessionExpiredError();
    }
  }

  const headers = new Headers(init.headers);

  if (tokens?.accessToken) {
    headers.set('Authorization', `Bearer ${tokens.accessToken}`);
  }

  // Don't force a JSON content-type on FormData uploads — the browser must set
  // `multipart/form-data` itself so it can append the boundary. Forcing JSON
  // here strips the boundary and the server can't parse the body (avatar upload).
  // Also don't clobber a caller-provided Content-Type (e.g. `application/octet-stream`
  // for raw chunk PUTs) — only default to JSON when the caller set none.
  if (!(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  // Use caller-provided signal or create a default timeout to prevent indefinite hangs.
  // FormData bodies are file uploads (software installers can be hundreds of MB); a 30s
  // cap aborts an in-flight upload the server then completes anyway, surfacing the
  // confusing "signal is aborted without reason" DOMException even though the file
  // landed (issue #1601). Give uploads a much longer ceiling while keeping it bounded.
  const externalSignal = init.signal;
  const timeoutMs = init.body instanceof FormData ? UPLOAD_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const controller = !externalSignal ? new AbortController() : null;
  const timeout = controller
    ? setTimeout(
        () =>
          controller.abort(
            new DOMException(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, 'TimeoutError'),
          ),
        timeoutMs,
      )
    : null;
  const signal = externalSignal ?? controller!.signal;

  const send = async (request: RequestInit): Promise<Response> => {
    beforeSend?.();
    const answer = await fetch(buildApiUrl(url), request);
    onAnswer?.(answer.status);
    return answer;
  };
  let response: Response;
  try {
    response = await send({ ...init, headers, credentials: 'include', signal });
  } catch (err) {
    if (timeout) clearTimeout(timeout);
    throw err;
  }
  if (timeout) clearTimeout(timeout);

  // If unauthorized, attempt cookie-backed refresh once (unless the caller's
  // body is single-use and must never be replayed — see skipUnauthorizedRetry).
  if (response.status === 401 && !skipUnauthorizedRetry) {
    // Inside an open no-verdict window (#13507) no refresh is sent; the
    // request may still replay with a token another caller minted meanwhile.
    const outcome: RefreshOutcome | null = noVerdictWindowOpen() ? null : await requestTokenRefreshShared();
    if (outcome?.kind === 'restored') {
      setTokens(outcome.tokens);

      // Retry original request with new token
      headers.set('Authorization', `Bearer ${outcome.tokens.accessToken}`);
      response = await send({ ...init, headers, credentials: 'include', signal });
    } else {
      // If another in-flight request already refreshed state, retry once with latest token.
      const latestToken = useAuthStore.getState().tokens?.accessToken;
      if (latestToken && latestToken !== previousAccessToken) {
        headers.set('Authorization', `Bearer ${latestToken}`);
        response = await send({ ...init, headers, credentials: 'include', signal });
      } else {
        // Refresh failed and no newer token exists.
        //
        // A THROTTLE is not an expiry (#3696): the server never judged the
        // refresh cookie, so there is nothing to evict on. Throw rather than
        // fall through and return the original 401 — `lib/errorMessages.ts`
        // classifies a 401 Response as "Session expired", so returning it would
        // put the same false copy in every widget's error card. The typed error
        // is unrecognised by callers (deliberately — see AuthThrottledError) and
        // AuthOverlay's waiting mask owns the visible state.
        if (outcome === null) {
          throw new AuthRefreshUnavailableError();
        }
        if (outcome.kind === 'throttled') {
          throw new AuthThrottledError(
            useAuthStore.getState().authThrottledUntil ?? Date.now() + outcome.retryAfterMs
          );
        }
        // No verdict at all (#13507): same reasoning. The session and the
        // access token in memory stay, and the window above opens, so the
        // next attempt follows the backoff schedule. Thrown, not the 401, for
        // the same copy reason as above.
        if (verdictOfRefreshOutcome(outcome.kind) === 'no_verdict') {
          openNoVerdictWindow();
          throw new AuthRefreshUnavailableError();
        }
        // A refusal: the session is over. Still return the 401 below —
        // callers may inspect it, and the page is navigating away.
        handleSessionExpired(expiryReasonFor(outcome));
      }
    }
  }

  // If the partner is inactive, redirect to the account inactive page.
  // This catches any API call that hits the server-side partner guard.
  if (response.status === 403) {
    try {
      const cloned = response.clone();
      const body = await cloned.json();
      if (body?.code === 'PARTNER_INACTIVE') {
        const path = window.location.pathname;
        if (!path.startsWith('/account/') && !path.startsWith('/login')) {
          window.location.href = '/account/inactive';
        }
      }
    } catch {
      // Not JSON or parse failed — treat as normal 403
    }
  }

  // 428 Precondition Required → role-level force_mfa gate fired. The user
  // must enroll MFA before they can hit any protected endpoint (except
  // the small allowlist on the API side: logout, /users/me, MFA setup).
  // Bounce them to the forced-enrollment page unless they're already on it.
  if (response.status === 428 && typeof window !== 'undefined') {
    try {
      const cloned = response.clone();
      const body = await cloned.json();
      if (body?.error === 'mfa_enrollment_required') {
        const path = window.location.pathname;
        if (path !== '/auth/mfa/setup') {
          window.location.href = '/auth/mfa/setup?forced=1';
        }
      } else if (body?.reason === 'auth_binding_rotation_required') {
        // The server already installed the replacement `breeze_auth_binding`
        // cookie on THIS response (Set-Cookie) before answering 428 — the
        // browser's cookie jar picks it up automatically on the next fetch
        // via `credentials: 'include'`. So the fix is a bare replay of the
        // exact same request, once. If the replay 428s again, fall through
        // and hand it back to the caller exactly like any other error.
        response = await send({ ...init, headers, credentials: 'include', signal });
      }
    } catch {
      // Not JSON or parse failed — surface as a normal 428 to caller
    }
  }

  // 429 on a READ: the condition clears on its own, so wait out the advertised
  // window (bounded + jittered) and retry once instead of handing the caller a
  // failure (#11195). Safe methods only — a mutation is never replayed. A
  // second 429, a missing/oversized wait, or an aborted signal falls through to
  // the caller, whose error UI reads a 429 as "Please wait".
  const method = (init.method ?? 'GET').toUpperCase();
  if (response.status === 429 && (method === 'GET' || method === 'HEAD') && !signal.aborted) {
    const waitMs = await throttleRetryDelayMs(response);
    if (waitMs !== null && !signal.aborted) {
      const stillLive = await new Promise<boolean>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve(false);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve(true);
        }, waitMs);
        signal.addEventListener('abort', onAbort, { once: true });
        // Aborted during the body read above: the event already fired.
        if (signal.aborted) onAbort();
      });
      if (stillLive) {
        // The first fetch's timeout timer is spent; give the retry its own so a
        // stalled connection cannot hang it, and pick up any token refreshed
        // while we waited.
        const retryTimeout = new AbortController();
        const retryTimer = setTimeout(
          () => retryTimeout.abort(new DOMException(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, 'TimeoutError')),
          timeoutMs,
        );
        const retrySignal = externalSignal
          ? AbortSignal.any([externalSignal, retryTimeout.signal])
          : retryTimeout.signal;
        const freshToken = useAuthStore.getState().tokens?.accessToken;
        if (freshToken) headers.set('Authorization', `Bearer ${freshToken}`);
        void response.body?.cancel().catch(() => {});
        try {
          response = await send({ ...init, headers, credentials: 'include', signal: retrySignal });
        } finally {
          clearTimeout(retryTimer);
        }
      }
    }
  }

  return response;
}

type ApiAuthSuccess = {
  success: boolean;
  user?: User;
  tokens?: Tokens;
  requiresSetup?: boolean;
  error?: string;
  // #4067: present when the completed step was the link-on-first-SSO-login
  // ceremony — the sanitized post-login relay target from the SSO initiation.
  redirectPath?: string;
};

export type PasskeyRegistrationOptions = PublicKeyCredentialCreationOptionsJSON;
export type PasskeyAuthenticationOptions = PublicKeyCredentialRequestOptionsJSON;
export type PasskeyRegistrationResponse = RegistrationResponseJSON;
export type PasskeyAuthenticationResponse = AuthenticationResponseJSON;

export async function createPasskeyCredential(
  optionsJSON: PasskeyRegistrationOptions
): Promise<PasskeyRegistrationResponse> {
  return startRegistration({ optionsJSON });
}

export async function getPasskeyCredential(
  optionsJSON: PasskeyAuthenticationOptions
): Promise<PasskeyAuthenticationResponse> {
  return startAuthentication({ optionsJSON });
}

export async function apiLogin(email: string, password: string): Promise<{
  success: boolean;
  mfaRequired?: boolean;
  challenge?: MfaChallenge;
  tempToken?: string;
  mfaMethod?: MfaMethod;
  passkeyAvailable?: boolean;
  phoneLast4?: string | null;
  user?: User;
  tokens?: Tokens;
  requiresSetup?: boolean;
  error?: string;
}> {
  try {
    await ensureAuthBindingForIssuerPost();
    const response = await fetchAuthIssuerWithBindingRetry(buildApiUrl('/auth/login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, password })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Login failed') };
    }

    if (data.mfaRequired) {
      const challenge = parseMfaChallengeResponse(data);
      if (!challenge) {
        return { success: false, error: 'Invalid MFA challenge response' };
      }
      return {
        success: true,
        mfaRequired: true,
        challenge,
        tempToken: challenge.tempToken,
        mfaMethod: challenge.primary,
        // #2153: whether a passkey can be used as an alternate factor for this
        // login even when the primary method is totp/sms.
        passkeyAvailable: challenge.allowedMethods.passkey,
        phoneLast4: challenge.phoneLast4
      };
    }

    const user = data.user ? { ...data.user, requiresSetup: !!data.requiresSetup } : data.user;

    return {
      success: true,
      user,
      tokens: data.tokens,
      requiresSetup: !!data.requiresSetup,
      ...(typeof data.redirectPath === 'string' ? { redirectPath: data.redirectPath } : {})
    };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiVerifyMFA(
  code: string,
  tempToken: string,
  method?: Exclude<MfaMethod, 'passkey'>,
): Promise<ApiAuthSuccess> {
  try {
    const response = await fetchAuthIssuerWithBindingRetry(buildApiUrl('/auth/mfa/verify'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ code, tempToken, method })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'MFA verification failed') };
    }

    const user = data.user ? { ...data.user, requiresSetup: !!data.requiresSetup } : data.user;

    return {
      success: true,
      user,
      tokens: data.tokens,
      requiresSetup: !!data.requiresSetup,
      ...(typeof data.redirectPath === 'string' ? { redirectPath: data.redirectPath } : {})
    };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiVerifyPasskeyMFA(tempToken: string): Promise<ApiAuthSuccess> {
  try {
    const optionsResponse = await fetch(buildApiUrl('/auth/mfa/passkey/options'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ tempToken })
    });

    const optionsData = await optionsResponse.json();

    if (!optionsResponse.ok) {
      return { success: false, error: extractApiError(optionsData, 'Failed to start passkey verification') };
    }

    const optionsJSON = optionsData.options ?? optionsData.optionsJSON;
    const credential = await getPasskeyCredential(optionsJSON);

    const verifyResponse = await fetchAuthIssuerWithBindingRetry(buildApiUrl('/auth/mfa/passkey/verify'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ tempToken, credential })
    });

    const verifyData = await verifyResponse.json();

    if (!verifyResponse.ok) {
      return { success: false, error: extractApiError(verifyData, 'Passkey verification failed') };
    }

    const user = verifyData.user
      ? { ...verifyData.user, requiresSetup: !!verifyData.requiresSetup }
      : verifyData.user;

    return {
      success: true,
      user,
      tokens: verifyData.tokens,
      requiresSetup: !!verifyData.requiresSetup,
      ...(typeof verifyData.redirectPath === 'string' ? { redirectPath: verifyData.redirectPath } : {})
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'NotAllowedError') {
      return { success: false, error: 'Passkey verification was canceled or timed out' };
    }
    console.warn('[apiVerifyPasskeyMFA] passkey MFA verification failed:', error);
    return { success: false, error: 'Network error' };
  }
}

// ── #4067: link-on-first-SSO-login ceremony ─────────────────────────────────
// The SSO callback parked the verified IdP identity server-side and bound the
// ceremony to this browser via an HttpOnly cookie scoped to the API's
// /sso/link endpoints (the API owns the exact path), so both calls just need
// credentials: 'include'.

export async function apiSsoLinkPending(): Promise<
  | { success: true; email: string; providerName: string | null }
  | { success: false; expired: boolean; error?: string }
> {
  try {
    const response = await fetch(buildApiUrl('/sso/link/pending'), {
      method: 'GET',
      credentials: 'include'
    });
    const data = await response.json();
    if (!response.ok) {
      return { success: false, expired: response.status === 404, error: extractApiError(data, 'Ceremony unavailable') };
    }
    return { success: true, email: String(data.email ?? ''), providerName: data.providerName ?? null };
  } catch {
    return { success: false, expired: false, error: 'Network error' };
  }
}

export type SsoLinkConfirmResult =
  | { state: 'mfa'; challenge: MfaChallenge }
  | { state: 'complete'; user: User; tokens: Tokens; requiresSetup: boolean; redirectPath?: string }
  | { state: 'failed'; reason: 'expired' | 'identity_in_use' | 'completion_failed' | 'other'; error?: string };

export async function apiSsoLinkConfirm(password: string): Promise<SsoLinkConfirmResult> {
  try {
    const response = await fetch(buildApiUrl('/sso/link/confirm'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ password })
    });
    const data = await response.json();

    if (!response.ok) {
      if (response.status === 409) return { state: 'failed', reason: 'identity_in_use' };
      if (data?.error === 'sso_link_expired') return { state: 'failed', reason: 'expired' };
      if (data?.error === 'completion_failed') return { state: 'failed', reason: 'completion_failed' };
      return { state: 'failed', reason: 'other', error: extractApiError(data, 'Confirmation failed') };
    }

    if (data.mfaRequired) {
      const challenge = parseMfaChallengeResponse(data);
      if (!challenge) {
        return { state: 'failed', reason: 'other', error: 'Confirmation failed' };
      }
      return { state: 'mfa', challenge };
    }

    if (data.user && data.tokens) {
      return {
        state: 'complete',
        user: data.user,
        tokens: data.tokens,
        requiresSetup: !!data.requiresSetup,
        ...(typeof data.redirectPath === 'string' ? { redirectPath: data.redirectPath } : {})
      };
    }

    // 200 without a recognizable shape — API drift; surface, don't strand.
    return { state: 'failed', reason: 'other', error: 'Confirmation failed' };
  } catch {
    return { state: 'failed', reason: 'other', error: 'Network error' };
  }
}

// An error body may offer a recoverable next step as `{ actionUrl, actionLabel }`.
// Only absolute http(s) URLs are accepted: the value is rendered as an href, so a
// `javascript:`/`data:` scheme must never survive even though the only producer
// today is our own API reading an operator-set env var.
function errorAction(data: unknown): { url: string; label: string } | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { actionUrl, actionLabel } = data as { actionUrl?: unknown; actionLabel?: unknown };
  if (typeof actionUrl !== 'string' || typeof actionLabel !== 'string' || !actionLabel.trim()) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(actionUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  return { url: parsed.href, label: actionLabel };
}

// SR2-21: register-partner is now email-first. The endpoint creates NOTHING and
// returns a uniform `{ success: true, message }` whether or not the address
// already has an account (anti-enumeration). No `user`/`partner`/`tokens`/
// `redirectUrl` — the account is created and the session minted only at
// verify-email time (see apiVerifyEmail). Callers must not branch on the body.
export async function apiRegisterPartner(
  companyName: string,
  email: string,
  password: string,
  name: string,
  signupIntent?: SignupIntent
): Promise<
  | { success: true; message: string }
  | { success: false; error: string; action?: { url: string; label: string } }
> {
  try {
    const response = await fetch(buildApiUrl('/auth/register-partner'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ companyName, email, password, name, acceptTerms: true, ...(signupIntent ? { signupIntent } : {}) })
    });

    const data = await response.json();

    if (!response.ok) {
      // A rejection may carry a recoverable next step (BUSINESS_EMAIL_REQUIRED
      // returns a scheduling link). Dropping it would leave the copy telling
      // the user to "schedule a call" with nothing to click. This is a failure
      // shape only — it never runs on the success path, so it cannot
      // reintroduce the enumeration branch SR2-21 removed.
      return { success: false, error: extractApiError(data, 'Registration failed'), action: errorAction(data) };
    }

    return { success: true, message: data.message };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

// The server-side revoke is best-effort; client-side eviction must never be
// gated on it. Without a bound, a hung /auth/logout strands the idle-timeout
// flow forever: AdminSessionManager awaits this before handleSessionExpired(),
// so the modal sits on "Signing you out…" and idleLogoutInFlightRef
// permanently gates both the heartbeat and the countdown tick. 8s matches
// refreshFetchOnce above.
const LOGOUT_TIMEOUT_MS = 8000;

/** What a partial sign-out could not confirm; this browser's session is gone either way. */
export type UnconfirmedSignOut = 'server' | 'cloudflare';

export type LogoutOutcome =
  | Readonly<{ kind: 'complete' }>
  | Readonly<{ kind: 'partial'; unconfirmed: UnconfirmedSignOut }>;

export type CfTerminalLogoutPreparationOutcome =
  | Readonly<{ kind: 'ready'; navigationUrl: string }>
  | Readonly<{ kind: 'partial'; unconfirmed: UnconfirmedSignOut }>;

function evictLocalAuthState(): void {
  // #9427 W3: clear runtime AI state (workspace tabs, attach readers) BEFORE
  // any storage removal, or a persist write would put the old tabs back.
  runLogoutHooks();
  useAuthStore.getState().logout();
  try {
    localStorage.removeItem('breeze-auth');
    localStorage.removeItem('breeze-org');
    localStorage.removeItem('breeze-ai-chat');
    localStorage.removeItem('breeze-workspace');
  } catch {
    // localStorage may be unavailable
  }
}

function terminalLogoutHeaders(accessToken: string): Headers {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${accessToken}`,
    'x-breeze-auth-transition': 'v1',
  });
  const csrfToken = readCookie(CSRF_COOKIE_NAME);
  if (csrfToken) headers.set(CSRF_HEADER_NAME, csrfToken);
  return headers;
}

export function validateCfTerminalNavigationUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || typeof window === 'undefined') return null;
  try {
    const url = new URL(raw, window.location.origin);
    if (
      url.origin !== window.location.origin
      || url.username !== ''
      || url.password !== ''
      || url.pathname !== '/api/v1/auth/cf-access-logout'
      || url.hash !== ''
    ) return null;
    const entries = [...url.searchParams.entries()];
    if (entries.length !== 1 || entries[0]?.[0] !== 'ticket' || !entries[0][1]) return null;
    return `${url.pathname}?ticket=${encodeURIComponent(entries[0][1])}`;
  } catch {
    return null;
  }
}

/**
 * Sign out on the server and in this browser. `trigger` says who asked: a
 * sign-out the person pressed also ends their direct remote desktops, one for
 * inactivity does not, because they may be working in one.
 */
export async function apiLogout(
  trigger: SignOutTrigger,
  retainedAccessToken?: string,
): Promise<LogoutOutcome> {
  runSignOutPressedHooks();
  const { tokens } = useAuthStore.getState();
  const accessToken = retainedAccessToken ?? tokens?.accessToken;
  let outcome: LogoutOutcome = {
    kind: 'partial',
    unconfirmed: 'server',
  };

  if (accessToken) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LOGOUT_TIMEOUT_MS);
    try {
      const response = await fetch(buildApiUrl('/auth/logout'), {
        method: 'POST',
        headers: terminalLogoutHeaders(accessToken),
        credentials: 'include',
        body: JSON.stringify({ trigger }),
        signal: controller.signal
      });
      if (response.ok) {
        const body: unknown = await response.json();
        if (
          typeof body === 'object'
          && body !== null
          && !Array.isArray(body)
          && Object.keys(body).length === 1
          && (body as { success?: unknown }).success === true
        ) {
          outcome = { kind: 'complete' };
        }
      }
    } catch (err) {
      // Network error, offline, or the 8s abort fired. Ignored on purpose —
      // the refresh-token family may survive server-side, but the client must
      // still evict. Logged so a systematically failing revoke is diagnosable.
      console.warn('[apiLogout] logout request failed; evicting client session anyway', err);
    } finally {
      clearTimeout(timeout);
    }
  }

  evictLocalAuthState();
  return outcome;
}

export async function apiPrepareCfTerminalLogout(
  trigger: SignOutTrigger,
  retainedAccessToken?: string,
): Promise<CfTerminalLogoutPreparationOutcome> {
  runSignOutPressedHooks();
  const { tokens } = useAuthStore.getState();
  const accessToken = retainedAccessToken ?? tokens?.accessToken;
  let outcome: CfTerminalLogoutPreparationOutcome = {
    kind: 'partial',
    unconfirmed: 'cloudflare',
  };
  if (accessToken) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LOGOUT_TIMEOUT_MS);
    try {
      const response = await fetch(buildApiUrl('/auth/cf-access-logout/prepare'), {
        method: 'POST',
        headers: terminalLogoutHeaders(accessToken),
        credentials: 'include',
        body: JSON.stringify({ trigger }),
        signal: controller.signal,
      });
      if (response.ok) {
        const body = await response.json().catch(() => null) as { navigationUrl?: unknown } | null;
        const navigationUrl = validateCfTerminalNavigationUrl(body?.navigationUrl);
        if (navigationUrl) outcome = { kind: 'ready', navigationUrl };
      }
    } catch (error) {
      console.warn('[apiLogout] Cloudflare terminal preparation failed; evicting locally', error);
    } finally {
      clearTimeout(timeout);
    }
  }
  evictLocalAuthState();
  return outcome;
}

/**
 * Session generation that `ensureSessionPermissions` last asked /users/me for.
 * Keyed on `sessionGeneration`, so every login / logout / user switch re-arms it
 * without a logout hook, and a failed read is not retried in a loop.
 */
let permissionsSelfHealGeneration: number | null = null;

/**
 * #9927 / #9586: the sidebar gates every permission-gated item on
 * `user.permissions` and treats `undefined` as hidden. Some sessions reach the
 * dashboard with a user object that never carried the field — the signup
 * auto-login (`/auth/verify-email` returns a bare user), the forced-MFA
 * hand-off, or a `breeze-auth` blob persisted before /users/me resolved — and
 * nothing re-read /users/me until the next login-page sign-in.
 *
 * Called from the dashboard shell (AuthOverlay). Once the session has an access
 * token and its user still has no permission list, pull /users/me once for this
 * session generation. Missing permissions stay "hidden" until the server
 * answers (a failed read leaves the nav closed); the API still enforces every
 * permission server-side, so this only fixes what the nav shows.
 */
export function ensureSessionPermissions(): Promise<void> {
  const { user, isAuthenticated, tokens, sessionGeneration } = useAuthStore.getState();
  if (!isAuthenticated || !user || !tokens?.accessToken) return Promise.resolve();
  if (Array.isArray(user.permissions)) return Promise.resolve();
  if (permissionsSelfHealGeneration === sessionGeneration) return Promise.resolve();
  permissionsSelfHealGeneration = sessionGeneration;
  return fetchAndApplyPreferences();
}

/** How long a list waits for the account, and how long a running read is worth joining. */
export const ACCOUNT_READ_LIMIT_MS = 5000;

let accountRead: { generation: number; startedAt: number; done: Promise<void> } | null = null;

/** Reads GET /users/me into the signed-in user. Never rejects. */
export function fetchAndApplyPreferences(): Promise<void> {
  const read = { generation: useAuthStore.getState().sessionGeneration, startedAt: Date.now(), done: readAccount((readsStarted += 1)) };
  accountRead = read;
  return read.done.finally(() => {
    if (accountRead === read) accountRead = null;
  });
}

/** Reads the preferences if they are unread, joining a read that began just now. It can take without end. False: they are still not known. */
export async function ensurePreferencesRead(): Promise<boolean> {
  const { user, sessionGeneration, preferencesUnread } = useAuthStore.getState();
  if (preferencesUnread) {
    const joins = accountRead?.generation === sessionGeneration && Date.now() - accountRead.startedAt < ACCOUNT_READ_LIMIT_MS;
    await (accountRead && joins ? accountRead.done : fetchAndApplyPreferences());
  }
  const now = useAuthStore.getState();
  return now.user?.id === user?.id && !now.preferencesUnread;
}

let readsStarted = 0;
let lastAnswered = 0;

async function readAccount(read: number): Promise<void> {
  // Fence on the session: a same-document sign-out followed by another
  // account's sign-in must never receive the previous account's /users/me
  // (permissions, platform-admin flag, preferences, locale).
  const generation = useAuthStore.getState().sessionGeneration;
  try {
    const response = await fetchWithAuth('/users/me');
    if (!response.ok) {
      console.warn(
        `[fetchAndApplyPreferences] GET /users/me returned ${response.status}; locale resolution skipped`
      );
      return;
    }

    const data = await response.json();
    if (useAuthStore.getState().sessionGeneration !== generation) {
      console.warn('[fetchAndApplyPreferences] session changed while /users/me was in flight; response dropped');
      return;
    }
    // A refresh cookie for a different account than the persisted user (another
    // tab signed in elsewhere) must not graft that account's grants onto it.
    const storedUserId = useAuthStore.getState().user?.id;
    if (typeof data.id === 'string' && storedUserId && data.id !== storedUserId) {
      console.warn('[fetchAndApplyPreferences] /users/me answered for a different user; response dropped');
      return;
    }
    if (read < lastAnswered) return; // a read that began later has answered already
    lastAnswered = read;
    // isPlatformAdmin rides along with this refresh: fresh logins carry it in
    // the login payload, but sessions persisted before the field existed only
    // learn it here — without the merge, the platform-admin nav stays hidden
    // until the next re-login.
    if (typeof data.isPlatformAdmin === 'boolean') {
      useAuthStore.getState().updateUser({ isPlatformAdmin: data.isPlatformAdmin });
    }
    // Permissions ride along on the same refresh so sessions persisted before
    // the field existed still pick up their grants without a re-login.
    if (Array.isArray(data.permissions)) {
      useAuthStore.getState().updateUser({ permissions: data.permissions });
    } else if (!Array.isArray(useAuthStore.getState().user?.permissions)) {
      // The nav keeps every permission-gated item hidden in this state (#9927);
      // make that diagnosable instead of a silently empty sidebar.
      console.warn('[fetchAndApplyPreferences] GET /users/me returned no permissions list; gated navigation stays hidden');
    }
    // #4018: same rationale — the password-login path stores `data.user` from
    // /auth/login, which carries no hasPassword, and sessions persisted before
    // the field existed carry none either. This refresh (run on every login and
    // on the SSO bootstrap) is what makes `user.hasPassword === false` a real
    // runtime signal rather than a permanently-absent field.
    if (typeof data.hasPassword === 'boolean') {
      useAuthStore.getState().updateUser({ hasPassword: data.hasPassword });
    }
    if (typeof data.canManagePartnerWide === 'boolean') {
      useAuthStore.getState().updateUser({ canManagePartnerWide: data.canManagePartnerWide });
    }
    // #10650: same rationale as hasPassword — /auth/login's `user` carries no
    // factor detail, so this refresh is what makes the field real.
    if (typeof data.totpEnrolled === 'boolean') {
      useAuthStore.getState().updateUser({ totpEnrolled: data.totpEnrolled });
    }
    if (data.preferences) {
      useAuthStore.getState().updateUser({ preferences: data.preferences });
      applyAppearancePreferences(data.preferences);
    } else if (data.preferences === null) {
      useAuthStore.getState().updateUser({ preferences: undefined });
    }
    // After the preferences, so whoever waits for this finds them. An answer
    // without the field says nothing about them.
    if (data.preferences !== undefined) useAuthStore.setState({ preferencesUnread: false });
    applyResolvedLocalePreferences(data.preferences?.locale, data.partnerDefaultLocale);
  } catch (err) {
    // Non-critical for theme — localStorage still has the cached theme — but this
    // also skips locale resolution, which guards against cross-account locale
    // leakage on shared browsers (see applyResolvedLocalePreferences). Log so that
    // failure isn't silent.
    console.warn('[fetchAndApplyPreferences] failed to fetch /users/me; locale resolution skipped:', err);
  }
}

export async function apiForgotPassword(email: string): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const response = await fetch(buildApiUrl('/auth/forgot-password'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email })
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to send reset email') };
    }

    return { success: true };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

// The code the API puts on its one body for a reset link it will not honour
// (unknown, used, expired, superseded or not issued by it). The body is kept
// identical across those cases on purpose, so the page can only learn "this
// link is dead". Keyed on the code, not the English wording.
const RESET_LINK_INVALID_CODE = 'reset_link_invalid';

export async function apiResetPassword(token: string, password: string): Promise<{
  success: boolean;
  error?: string;
  /** The link itself was refused: the user needs a new one, not a new password. */
  linkInvalid?: boolean;
}> {
  try {
    const response = await fetch(buildApiUrl('/auth/reset-password'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      referrerPolicy: 'no-referrer',
      body: JSON.stringify({ token, password })
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const error = extractApiError(data, 'Failed to reset password');
      return {
        success: false,
        error,
        linkInvalid: response.status === 400
          && typeof data === 'object' && data !== null
          && (data as { code?: unknown }).code === RESET_LINK_INVALID_CODE,
      };
    }

    return { success: true };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiVerifyEmail(token: string, password?: string): Promise<{
  success: boolean;
  error?: 'invalid' | 'expired' | 'consumed' | string;
  partnerId?: string;
  email?: string;
  autoActivated?: boolean;
  // SR2-21 step 2: when the token belongs to a PENDING REGISTRATION, verify-email
  // is the account-creation + session-mint site. A successful completion carries
  // the auto-login `user` + `tokens` (the page calls login() with them). When the
  // address was registered while the link sat in the mailbox, the server returns
  // `{ verified: false, status: 'sign_in' }` — no account is created, direct the
  // holder to sign in.
  user?: User;
  tokens?: Tokens;
  status?: 'sign_in' | 'password_required';
  signupIntent?: SignupIntent;
  redirectUrl?: string;
}> {
  try {
    await ensureAuthBindingForIssuerPost();
    const response = await fetchAuthIssuerWithBindingRetry(buildApiUrl('/auth/verify-email'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ token, password })
    });

    const data = await response.json();
    if (!response.ok) {
      return { success: false, error: data.error, ...(data.status === 'password_required' ? { status: 'password_required' as const } : {}) };
    }

    // Registration-completion path bounced to sign-in (address already taken).
    // 200 body but `verified: false` — surface the status, not success.
    if (data.verified === false && data.status === 'sign_in') {
      const selected = signupIntentSchema.safeParse(data.signupIntent);
      return { success: false, error: 'already_registered', status: 'sign_in', ...(selected.success ? { signupIntent: selected.data } : {}) };
    }

    return {
      success: true,
      partnerId: data.partnerId,
      email: data.email,
      autoActivated: data.autoActivated,
      user: data.user,
      tokens: data.tokens,
      // Where the post-registration hook wants a still-inactive partner to go
      // (hosted: /billing/plans). Runs through the shared open-redirect guard
      // rather than a bare `startsWith('/')`, which would admit the
      // protocol-relative `//evil.com` and the `/\evil.com` form some browsers
      // normalize to it. `navigateTo` re-applies getSafeNext at the sink, so
      // this is defence in depth — but the value this function RETURNS must
      // already be safe, or a future caller that navigates directly inherits a
      // hole from a field that looks validated.
      redirectUrl: typeof data.redirectUrl === 'string'
        ? getSafeNext(data.redirectUrl, '') || undefined
        : undefined,
    };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiResendVerification(): Promise<{ success: boolean; error?: string }> {
  try {
    const response = await fetchWithAuth(buildApiUrl('/auth/resend-verification'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to resend verification email') };
    }
    return { success: true };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiSendSmsMfaCode(tempToken: string): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const response = await fetch(buildApiUrl('/auth/mfa/sms/send'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to send SMS code') };
    }

    return { success: true };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export interface MfaEnrollmentOptions {
  allowedMethods: { totp: boolean; sms: boolean; passkey: boolean };
  phoneConfigured: boolean;
}

export type MfaEnrollmentCompletion =
  | { success: true; recoveryCodes: string[]; tokens: Tokens }
  | { success: false; error: string };

function parseMfaEnrollmentCompletion(data: unknown): MfaEnrollmentCompletion | null {
  if (!data || typeof data !== 'object') return null;
  const value = data as Record<string, unknown>;
  const tokens = value.tokens as Record<string, unknown> | undefined;
  if (
    !Array.isArray(value.recoveryCodes)
    || value.recoveryCodes.some((code) => typeof code !== 'string')
    || !tokens
    || typeof tokens.accessToken !== 'string'
    || typeof tokens.expiresInSeconds !== 'number'
  ) return null;
  return { success: true, recoveryCodes: value.recoveryCodes, tokens: tokens as unknown as Tokens };
}

export async function apiGetMfaEnrollmentOptions(): Promise<
  | { success: true; options: MfaEnrollmentOptions }
  | { success: false; error: string }
> {
  try {
    const response = await fetchWithAuth('/auth/mfa/enrollment-options');
    const data = await response.json().catch(() => null);
    if (!response.ok) return { success: false, error: extractApiError(data, 'Could not load MFA options') };
    if (
      !data
      || typeof data.allowedMethods?.totp !== 'boolean'
      || typeof data.allowedMethods?.sms !== 'boolean'
      || typeof data.allowedMethods?.passkey !== 'boolean'
      || typeof data.phoneConfigured !== 'boolean'
    ) return { success: false, error: 'Invalid MFA enrollment options' };
    return { success: true, options: data as MfaEnrollmentOptions };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiEnableTotpMfa(code: string, currentPassword: string): Promise<MfaEnrollmentCompletion> {
  try {
    const response = await fetchWithAuth('/auth/mfa/enable', {
      method: 'POST',
      // #4470: no `skipUnauthorizedRetry` here any more. The API now answers a
      // rejected TOTP (or a rejected step-up password) with 400 +
      // `code: 'mfa_code_invalid'` / `'invalid_credentials'`, so a typo can no
      // longer reach fetchWithAuth's 401 refresh-and-evict path at all. A 401
      // from this endpoint now means only what it says — the bearer is dead —
      // and refreshing it is the right response. The #4413 stopgap flag is
      // gone with the status it was working around.
      body: JSON.stringify({ code, currentPassword }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) return { success: false, error: extractApiError(data, 'Failed to enable MFA') };
    return parseMfaEnrollmentCompletion(data) ?? { success: false, error: 'Invalid MFA enrollment response' };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiEnrollPasskey(currentPassword: string): Promise<MfaEnrollmentCompletion> {
  try {
    const optionsResponse = await fetchWithAuth('/auth/passkeys/register/options', {
      method: 'POST',
      body: JSON.stringify({ currentPassword }),
    });
    const optionsData = await optionsResponse.json().catch(() => null);
    if (!optionsResponse.ok) {
      return { success: false, error: extractApiError(optionsData, 'Failed to start passkey enrollment') };
    }
    const credential = await createPasskeyCredential(optionsData.options ?? optionsData.optionsJSON);
    const verifyResponse = await fetchWithAuth('/auth/passkeys/register/verify', {
      method: 'POST',
      body: JSON.stringify({ credential }),
    });
    const verifyData = await verifyResponse.json().catch(() => null);
    if (!verifyResponse.ok) {
      return { success: false, error: extractApiError(verifyData, 'Failed to enroll passkey') };
    }
    return parseMfaEnrollmentCompletion(verifyData) ?? { success: false, error: 'Invalid MFA enrollment response' };
  } catch (error) {
    if (error instanceof Error && error.name === 'NotAllowedError') {
      return { success: false, error: 'Passkey enrollment was canceled or timed out' };
    }
    return { success: false, error: 'Network error' };
  }
}

export async function apiVerifyPhone(phoneNumber: string, currentPassword: string): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const response = await fetchWithAuth('/auth/phone/verify', {
      method: 'POST',
      body: JSON.stringify({ phoneNumber, currentPassword })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to send verification code') };
    }

    return { success: true };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

/**
 * #5198: confirming a number that REPLACES the one behind an already-active SMS
 * factor advances `mfa_epoch` and revokes every refresh family — no other
 * session may keep an assurance minted before the factor's material changed —
 * and hands this caller a replacement session in the same response. Adopt it;
 * keeping the pre-swap token means the next request 401s on a stale `mep`, its
 * refresh fails against a revoked family, and the user is bounced to
 * /login?reason=session-expired by the very action they just authenticated for.
 *
 * `reauthRequired` is the honest third state: the server revoked everything but
 * could not install the replacement (or a logout raced us and the store refused
 * the commit), so this session really is dead even though the phone number
 * changed. Initial verification — no active factor yet — replaces nothing and
 * reports neither.
 */
export async function apiConfirmPhone(phoneNumber: string, code: string, currentPassword: string): Promise<{
  success: boolean;
  error?: string;
  reauthRequired?: boolean;
}> {
  // Captured BEFORE the request so a logout that races it is detectable when
  // the replacement comes back.
  const generation = useAuthStore.getState().sessionGeneration;
  try {
    const response = await fetchWithAuth('/auth/phone/confirm', {
      method: 'POST',
      body: JSON.stringify({ phoneNumber, code, currentPassword })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to verify phone') };
    }

    if (data?.sessionReplaced !== true) return { success: true };

    const tokens = data.tokens as Tokens | undefined;
    const adopted = typeof tokens?.accessToken === 'string'
      && useAuthStore.getState().commitReissuedSessionIfCurrent(generation, tokens);
    return { success: true, reauthRequired: !adopted };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiEnableSmsMfa(currentPassword: string): Promise<MfaEnrollmentCompletion> {
  try {
    const response = await fetchWithAuth('/auth/mfa/sms/enable', {
      method: 'POST',
      body: JSON.stringify({ currentPassword })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to enable SMS MFA') };
    }

    return parseMfaEnrollmentCompletion(data) ?? { success: false, error: 'Invalid MFA enrollment response' };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiPreviewInvite(token: string): Promise<{
  success: boolean;
  email?: string;
  name?: string;
  orgName?: string;
  partnerName?: string;
  error?: string;
}> {
  try {
    const response = await fetch(buildApiUrl('/auth/invite/preview'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      referrerPolicy: 'no-referrer',
      body: JSON.stringify({ token }),
    });

    if (!response.ok) {
      return { success: false, error: `Preview unavailable (${response.status})` };
    }

    const data = await response.json();
    return {
      success: true,
      email: data.email,
      name: data.name,
      orgName: data.orgName,
      partnerName: data.partnerName,
    };
  } catch {
    return { success: false, error: 'Network error' };
  }
}

export async function apiAcceptInvite(token: string, password: string): Promise<{
  success: boolean;
  user?: User;
  tokens?: Tokens;
  error?: string;
}> {
  try {
    await ensureAuthBindingForIssuerPost();
    const response = await fetchAuthIssuerWithBindingRetry(buildApiUrl('/auth/accept-invite'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      referrerPolicy: 'no-referrer',
      body: JSON.stringify({ token, password })
    });

    const data = await response.json();

    if (!response.ok) {
      return { success: false, error: extractApiError(data, 'Failed to accept invite') };
    }

    return { success: true, user: data.user, tokens: data.tokens };
  } catch (err) {
    console.error('[apiAcceptInvite] Request failed:', err);
    return { success: false, error: 'Network error' };
  }
}
