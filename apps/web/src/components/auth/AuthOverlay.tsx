import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { apiLogout, apiPrepareCfTerminalLogout, beginSessionReconnect, bootstrapFromCfAccessRedirect, mintBearerForSignOut, bootstrapFromSsoCode, ensureServiceManagementMode, ensureSessionPermissions, markSsoExchangeFailed, restoreAccessTokenFromCookieDetailed, retrySessionReconnectNow, setThrottleMaskMounted, settleSsoLoginGate, SSO_EXCHANGE_FAILED_LOGIN_PATH, useAuthStore } from '../../stores/auth';
import { getJwtClaims } from '../../lib/authScope';
import { verdictOfRefreshOutcome } from '../../lib/refreshVerdict';
import { useFeaturesStore, usePartnerPreviewsForSession } from '../../stores/featuresStore';
import { Loader2 } from 'lucide-react';
import { navigateTo } from '../../lib/navigation';
import * as Sentry from '@sentry/astro';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { replaceUrl } from '../../lib/replaceUrl';

const CF_ACCESS_LOGIN_PARAM = 'cf-access-login';
const SSO_CODE_FRAGMENT_PREFIX = 'ssoCode=';

// SSO callback token handoff (#3700): after a successful IdP login the API
// redirects here with a one-time token-exchange grant in the URL FRAGMENT
// (`/#ssoCode=<grant>`) — fragments never reach the server, so the grant can't
// land in access logs or Referer headers. Consuming it strips the fragment
// from the address bar immediately (before the async exchange settles) so the
// single-use grant can't be re-triggered by a reload or copied out of the URL.
//
// `present` is reported separately from `code` because the caller must be able
// to tell "no SSO handoff happened" apart from "there WAS a handoff and the
// grant was unusable" (truncated by a chat/mail client, bad percent-encoding).
// The latter still deserves the sso_exchange_failed notice — collapsing both
// to null would bounce a real-but-corrupt handoff to a bare, unexplained
// /login, which is the support dead-end this feature exists to remove.
type SsoCodeFragment = { present: false } | { present: true; code: string | null };

function consumeSsoCodeFragment(): SsoCodeFragment {
  if (typeof window === 'undefined') return { present: false };
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash.startsWith(SSO_CODE_FRAGMENT_PREFIX)) return { present: false };
  const raw = hash.slice(SSO_CODE_FRAGMENT_PREFIX.length).split('&')[0] ?? '';
  replaceUrl(window.location.pathname + window.location.search);
  let code: string | null;
  try {
    code = decodeURIComponent(raw) || null;
  } catch {
    code = null;
  }
  return { present: true, code };
}

function consumeCfAccessLoginParam(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  if (params.get(CF_ACCESS_LOGIN_PARAM) !== 'success') return false;
  params.delete(CF_ACCESS_LOGIN_PARAM);
  const cleanSearch = params.toString();
  const cleanUrl =
    window.location.pathname +
    (cleanSearch ? `?${cleanSearch}` : '') +
    window.location.hash;
  replaceUrl(cleanUrl);
  return true;
}

// Single owner of the "the SSO handoff is terminally dead, bounce with the
// specific notice" redirect. Every failure path below routes through here so
// the ordering can't drift apart between them.
//
// The problem (#3704): settling the gate releases every refresh queued behind
// it, and a dead-cookie refresh's 401 evicts via handleSessionExpired, whose
// `window.location.replace(…&reason=session-expired)` is a HARD navigation —
// it aborts an in-flight soft one and overwrites the URL. The user then reads
// "Your session expired", which points away from SSO and invites an infinite
// retry loop, since signing in again just re-runs the same broken SSO round
// trip. `navigateTo` is an async page transition, so issuing it un-awaited and
// settling on the next line handed that race to the eviction every time.
//
// TWO mechanisms close it, because neither is sufficient alone:
//
//  1. Order. Awaiting the navigation means that by the time the gate opens the
//     address bar is already on /login, where handleSessionExpired's own
//     pathname guard makes its redirect a no-op. This holds whenever navigateTo
//     completes a real Astro soft transition — `navigate()` resolves only after
//     `history.replaceState` has moved the URL — which is the live path here,
//     since AuthOverlay only ever renders under layouts that mount
//     <ClientRouter />.
//  2. Precedence. It does NOT hold on navigateTo's own fallback: when the
//     transition throws, it fires `window.location.replace` and returns, having
//     merely QUEUED a hard navigation, so the address bar has not moved yet and
//     the guard in (1) misses. markSsoExchangeFailed() covers that gap by
//     making the eviction redirect to the same URL instead of racing it.
//
// The eviction itself is still correct and still runs — the SSO exchange really
// did fail. Only its generic *reason* was wrong.
//
// `finally`, not a plain sequence: waiting on the navigation must not become a
// new way to deadlock. If it throws, the queued refreshes still have to be
// released rather than hang on the gate's 15s timeout backstop.
async function redirectToSsoExchangeFailed(): Promise<void> {
  // Claimed BEFORE the navigation is issued, so an eviction that somehow beats
  // us to the address bar still carries the SSO reason.
  markSsoExchangeFailed();
  try {
    await navigateTo(SSO_EXCHANGE_FAILED_LOGIN_PATH, { replace: true });
  } catch (err) {
    // Deliberately narrow, and NOT dead code: navigateTo already absorbs a
    // failed transition and falls back to window.location internally, so
    // reaching here means that fallback ALSO threw — the document has no
    // working navigation left. Retrying it here would fail for the same
    // reason, so the remaining recovery is the eviction above (which now
    // carries the SSO reason) and the 10s safety net. Report it: this branch
    // should never fire, and if it does we want to know rather than infer it
    // from a support ticket about a stuck spinner.
    console.warn('[AuthOverlay] SSO error redirect failed', err);
    Sentry.captureMessage('[AuthOverlay] SSO error redirect failed — no working navigation path', {
      level: 'warning',
      extra: { message: err instanceof Error ? err.message : String(err) },
    });
  } finally {
    settleSsoLoginGate();
  }
}

type MaskSignOutResult = { kind: 'complete' } | { kind: 'navigating' } | { kind: 'partial'; message: string };

/**
 * "Sign out" on a waiting mask: the same server sign-out the header menu uses
 * (CF Access terminal logout when it is on, apiLogout otherwise), bounded by
 * their own timeouts. The mask shows only when the page has no access token,
 * so one refresh is tried for a bearer first. Local state is cleared either
 * way; `partial` means the server sign-out could not be confirmed.
 */
async function signOutFromMask(): Promise<MaskSignOutResult> {
  const bearer = await mintBearerForSignOut();
  if (useFeaturesStore.getState().cfAccessLogin?.enabled) {
    const outcome = await apiPrepareCfTerminalLogout('user_request', bearer);
    if (outcome.kind === 'ready') {
      window.location.assign(outcome.navigationUrl);
      return { kind: 'navigating' };
    }
    return { kind: 'partial', message: outcome.message };
  }
  const outcome = await apiLogout('user_request', bearer);
  return outcome.kind === 'complete' ? { kind: 'complete' } : { kind: 'partial', message: outcome.message };
}

export default function AuthOverlay() {
  const { t } = useTranslation('auth');
  const { isAuthenticated, isLoading, tokens, sessionExpiredReason, authThrottledUntil, authReconnectAt } = useAuthStore();
  const permissionsUnknown = useAuthStore((s) => !!s.user && !Array.isArray(s.user.permissions));
  const sessionGeneration = useAuthStore((s) => s.sessionGeneration);
  const [isChecking, setIsChecking] = useState(true);
  const [isRecovering, setIsRecovering] = useState(false);
  const [recoverAttempted, setRecoverAttempted] = useState(false);
  const [cfBootstrapAttempted, setCfBootstrapAttempted] = useState(false);
  const [ssoBootstrapAttempted, setSsoBootstrapAttempted] = useState(false);
  const [fadeState, setFadeState] = useState<'visible' | 'fading' | 'hidden'>('visible');
  // A sign-out started from a waiting mask. While set, this component owns the
  // navigation: the redirect branch and the safety net stay dormant so a
  // partial sign-out's message is not replaced by a bare /login.
  const [maskSignOut, setMaskSignOut] = useState<null | { phase: 'pending' } | { phase: 'partial'; message: string }>(null);
  const maskSignOutRef = useRef(false);

  const handleMaskSignOut = () => {
    if (maskSignOutRef.current && maskSignOut?.phase === 'pending') return;
    maskSignOutRef.current = true;
    setMaskSignOut({ phase: 'pending' });
    void signOutFromMask()
      .catch((): MaskSignOutResult => ({
        kind: 'partial',
        message: 'Your local session was cleared, but server sign-out could not be confirmed.',
      }))
      .then((result) => {
        if (result.kind === 'complete') {
          void navigateTo('/login', { replace: true });
        } else if (result.kind === 'partial') {
          setMaskSignOut({ phase: 'partial', message: result.message });
        }
      });
  };

  useEffect(() => {
    // Give the store time to rehydrate from localStorage
    const timer = setTimeout(() => {
      setIsChecking(false);
    }, 50);

    return () => clearTimeout(timer);
  }, []);

  // Safety net: if the overlay is still visible after 10 seconds, force redirect to login.
  // This prevents the user from being stuck on "Loading..." indefinitely.
  useEffect(() => {
    const safetyTimer = setTimeout(() => {
      const state = useAuthStore.getState();
      // A mask's sign-out owns the navigation.
      if (maskSignOutRef.current) return;
      // CONSTRAINT: same invariant as the redirect branch below — once
      // `handleSessionExpired` owns the navigation this must stay dormant, or
      // its soft nav races the hard redirect and drops `next`/`reason`.
      if (state.sessionExpiredReason) return;
      // A rate-limited refresh legitimately takes longer than this timer
      // (the server's window is 60s). Bouncing to /login here would reinstate
      // exactly the forced logout #3696 removes — the throttle mask below just
      // reflects the wait; the auth store (not this timer) owns automatic
      // recovery (#3984).
      if (state.authThrottledUntil && state.authThrottledUntil > Date.now()) return;
      // Same for a refresh that gave no verdict (#13507): the store keeps
      // reconnecting for as long as the tab is visible.
      if (state.authReconnectAt !== null) return;
      if (!state.isAuthenticated || !state.tokens?.accessToken) {
        redirectToLogin();
      }
    }, 10_000);

    return () => clearTimeout(safetyTimer);
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (isChecking || isLoading) return;

    // Fast path: tokens were rehydrated from localStorage — no network needed.
    // A leftover `#ssoCode=` fragment (e.g. a re-visited SSO redirect while
    // already signed in) is stripped without an exchange: the live session wins
    // and the stale single-use grant must not linger in the address bar.
    if (isAuthenticated && tokens?.accessToken) {
      if (consumeSsoCodeFragment().present) settleSsoLoginGate();
      return;
    }

    // SSO redirect bootstrap (#3700): the SSO callback completed the IdP login
    // and handed us a one-time exchange grant in the fragment. Trade it for
    // tokens before any other recovery path — it represents a FRESH login, so
    // it outranks both the CF Access param and a possibly-dead refresh cookie
    // from a previous session (which is exactly the state a user locked out by
    // enforce-SSO arrives in). Runs once per overlay mount. Every outcome must
    // settleSsoLoginGate(), or refreshes queued behind the gate hang until its
    // timeout.
    if (!ssoBootstrapAttempted) {
      const fragment = consumeSsoCodeFragment();
      if (fragment.present && !fragment.code) {
        // A handoff arrived but the grant is unusable (empty or malformed
        // percent-encoding — typically a truncated link). Surface the same
        // notice as a failed exchange instead of falling through to the bare
        // /login redirect below, which would be undiagnosable from a support
        // ticket: the evidence was just stripped from the address bar.
        setSsoBootstrapAttempted(true);
        // Same reasoning as the failed-exchange path below: isRecovering stays
        // true so the effect re-run's bare `/login` branch can't race this
        // redirect and strip the error param.
        setIsRecovering(true);
        console.warn('[AuthOverlay] malformed ssoCode fragment; bouncing to login');
        void redirectToSsoExchangeFailed();
        return () => { cancelled = true; };
      }
      if (fragment.present && fragment.code) {
        setSsoBootstrapAttempted(true);
        setIsRecovering(true);
        void bootstrapFromSsoCode(fragment.code)
          .catch((err) => {
            // bootstrapFromSsoCode resolves false on every expected failure;
            // a rejection is a genuine bug, but it must still surface the
            // error redirect rather than stranding the user on the spinner.
            console.warn('[AuthOverlay] unexpected SSO bootstrap rejection', err);
            return false;
          })
          .then((ok) => {
            if (!ok) {
              // NOT gated on `cancelled`: the setSsoBootstrapAttempted /
              // setIsRecovering calls above re-run this effect immediately,
              // which flips `cancelled` on the old closure long before the
              // exchange settles — gating here would silently swallow the
              // failure redirect. isRecovering also deliberately stays true:
              // dropping it re-arms the final !isAuthenticated branch, whose
              // bare `/login` redirect races this one and strips the error
              // param. The navigation below unmounts the overlay anyway.
              // Gate settles once that navigation has COMMITTED — merely
              // issuing it first is not enough, see
              // redirectToSsoExchangeFailed (#3704).
              void redirectToSsoExchangeFailed();
              return;
            }
            settleSsoLoginGate();
            // Ungated on purpose (`cancelled` is always true by now, see
            // above): the overlay still hides via shouldHide regardless, but
            // isRecovering must drop so the slow-path branch isn't suppressed
            // for the rest of the session.
            setIsRecovering(false);
          });
        return () => { cancelled = true; };
      }
    }

    // CF Access redirect bootstrap: the server's GET /api/v1/auth/cf-access-login
    // endpoint sets a refresh cookie and redirects here with ?cf-access-login=success.
    // The SPA has no in-memory session yet, so trade the cookie for tokens and fetch
    // the user before falling through to the normal "no session, redirect to /login"
    // path. This runs once per overlay mount.
    if (!isAuthenticated && !cfBootstrapAttempted) {
      const shouldBootstrap = consumeCfAccessLoginParam();
      if (shouldBootstrap) {
        setCfBootstrapAttempted(true);
        setIsRecovering(true);
        void bootstrapFromCfAccessRedirect().then((ok) => {
          if (cancelled) return;
          setIsRecovering(false);
          if (!ok) {
            void navigateTo('/login?error=cf-access', { replace: true });
          }
        });
        return () => { cancelled = true; };
      }
    }

    // Slow path: authenticated but no token (e.g. first load after login on
    // another tab). `!isRecovering` keeps it out of the stale-persisted-auth +
    // fresh-#ssoCode state: while the SSO exchange is in flight this branch
    // would otherwise race it with a dead-cookie refresh whose failure
    // redirects to a bare /login mid-exchange.
    if (isAuthenticated && !tokens?.accessToken && !recoverAttempted && !isRecovering) {
      setRecoverAttempted(true);
      setIsRecovering(true);

      void restoreAccessTokenFromCookieDetailed().then((outcome) => {
        // Not gated on `cancelled`: the setRecoverAttempted/setIsRecovering
        // calls above re-run this effect at once, which flips `cancelled` on
        // this closure long before the refresh settles (the SSO branch has the
        // same note). Gating here made every outcome but a restored token a
        // no-op until a safety timer fired (#13507). Setting state after an
        // unmount is a no-op.
        setIsRecovering(false);

        // 'throttled' (#3696) is NOT a dead session — the server rate-limited
        // /auth/refresh and never judged the cookie. Bouncing to /login here is
        // the forced-logout bug. The throttle mask below takes over: it shows
        // why the page is waiting and retries when the window elapses.
        if (outcome === 'throttled') return;

        // Any other answer without a verdict (a 503, no answer at all: #13507)
        // keeps the session too. The store reconnects with capped backoff and
        // the reconnecting mask below shows it.
        const verdict = verdictOfRefreshOutcome(outcome);
        if (verdict === 'no_verdict') {
          beginSessionReconnect();
          return;
        }

        if (verdict === 'refused') {
          redirectToLogin();
        }
      });

      return () => { cancelled = true; };
    }

    if (isRecovering) {
      return () => { cancelled = true; };
    }

    // CONSTRAINT: this is a SECOND redirect path, and it must stay dormant once
    // `handleSessionExpired` owns the navigation. That helper flips
    // `isAuthenticated` to false (via logout()) synchronously before its
    // `window.location.replace('/login?next=…&reason=…')`, which re-runs this
    // effect; an ungated soft `navigateTo('/login')` here races the hard
    // redirect and, when it wins, lands the user on a bare /login with no
    // notice and no deep link. `sessionExpiredReason` is the flag that the
    // expiry flow is in progress — never drop this guard.
    if (!isAuthenticated && !sessionExpiredReason && maskSignOut === null) {
      redirectToLogin();
    }

    return () => { cancelled = true; };
  }, [isAuthenticated, isLoading, isChecking, tokens, recoverAttempted, isRecovering, cfBootstrapAttempted, ssoBootstrapAttempted, sessionExpiredReason, maskSignOut]);

  // #9927 / #9586: a session whose stored user has no permission list (signup
  // auto-login, forced-MFA hand-off, a blob persisted before /users/me
  // answered) would keep every permission-gated nav item hidden until the next
  // login-page sign-in. Once the access token is in hand, read /users/me once
  // per session; the store helper owns the once-per-session guard.
  const hasAccessToken = !!tokens?.accessToken;
  useEffect(() => {
    if (isLoading || !isAuthenticated || !hasAccessToken || !permissionsUnknown) return;
    void ensureSessionPermissions();
  }, [isLoading, isAuthenticated, hasAccessToken, permissionsUnknown, sessionGeneration]);

  // An organization user learns the partner's Service Management mode from
  // /users/me (partner users: /orgs/partners/me, in the Sidebar). The store
  // helper owns the once-per-session guard.
  useEffect(() => {
    if (isLoading || !isAuthenticated || !hasAccessToken || permissionsUnknown) return;
    if (getJwtClaims().scope === 'organization') void ensureServiceManagementMode();
  }, [isLoading, isAuthenticated, hasAccessToken, permissionsUnknown, sessionGeneration]);

  // #13604: the partner's preview features, read once per signed-in identity from the shell, so
  // the preview hint cookie is written on the first page after sign-in whatever that page is.
  usePartnerPreviewsForSession(!isLoading && isAuthenticated && hasAccessToken);

  // Authenticated with token — fade out then unmount
  const shouldHide = !isChecking && !isLoading && isAuthenticated && !!tokens?.accessToken;

  useEffect(() => {
    if (shouldHide && fadeState === 'visible') {
      // Start fade-out on next frame so the browser paints opacity:1 first
      requestAnimationFrame(() => setFadeState('fading'));
    }
  }, [shouldHide, fadeState]);

  // Session expiry mask. Checked BEFORE the `fadeState === 'hidden'` early
  // return: by the time a session expires the overlay has long since faded out
  // and unmounted itself, and `handleSessionExpired()` has already gutted the
  // store — without this branch the user stares at an empty sidebar and blank
  // widgets until the browser finishes the redirect. Purely cosmetic: the
  // navigation is `window.location.replace` inside `handleSessionExpired`, this
  // component must never navigate on its own.
  // A mask's sign-out that could not be confirmed on the server: the same
  // words the header uses for a partial sign-out.
  if (maskSignOut?.phase === 'partial') {
    return (
      <section
        data-testid="mask-signout-partial"
        className="fixed inset-0 z-50 flex items-center justify-center bg-background px-4"
        aria-live="polite"
      >
        <div className="w-full max-w-md rounded-lg border bg-card p-6 text-center shadow-lg">
          <h1 className="text-lg font-semibold">Signed out on this device</h1>
          <p className="mt-2 text-sm text-muted-foreground">{maskSignOut.message}</p>
          <div className="mt-4 flex items-center justify-center gap-4">
            <button
              type="button"
              data-testid="mask-signout-retry"
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
              onClick={handleMaskSignOut}
            >
              Retry server sign-out
            </button>
            <button
              type="button"
              data-testid="mask-signout-continue"
              className="text-sm text-muted-foreground underline underline-offset-4"
              onClick={() => void navigateTo('/login', { replace: true })}
            >
              {t('common.goToSignIn', { defaultValue: 'Go to sign in' })}
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (maskSignOut?.phase === 'pending') {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" aria-hidden="true" />
      </div>
    );
  }

  if (sessionExpiredReason) {
    return (
      <div
        data-testid="session-expired-overlay"
        className="fixed inset-0 z-50 flex items-center justify-center bg-background"
      >
        <div className="text-center">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
          <p className="mt-4 text-sm text-muted-foreground">
            {t('common.sessionExpiredRedirecting', {
              defaultValue: 'Your session has expired — redirecting to sign in…',
            })}
          </p>
        </div>
      </div>
    );
  }

  // Refresh-throttle mask (#3696). Rendered AFTER the expiry branch (a real
  // expiry always wins) but BEFORE the `fadeState === 'hidden'` early return,
  // for the same reason the expiry mask is: by the time a mid-session refresh
  // gets throttled this overlay has faded out and unmounted, and without this
  // branch the user sees a fully-painted page whose every data call 401'd with
  // no explanation — the silent variant of this bug, which is worse than the
  // logout because it looks like real (empty) data.
  //
  // Non-destructive by construction: the session is untouched, nothing is
  // logged out, and recovery is automatic.
  //
  // Gated on there being no usable access token, and that gate is load-bearing.
  // The justification above only holds when the token is gone — that is what
  // makes the data calls 401. A throttle can also arrive on a refresh the user
  // never needed: AdminSessionManager runs a keepalive `refreshAccessToken()`
  // on an interval while `isAuthenticated` (AdminSessionManager.tsx:308-320),
  // so a 429 there lands while the access token is still valid and every data
  // call is still succeeding. Masking that session would be wrong on its own,
  // and the store's own throttle recovery (`scheduleThrottleReload`, #3984)
  // ends with `window.location.reload()` — so an unconditional branch would
  // throw away unsaved work to "recover" a session that was never impaired.
  // (The store re-checks this same condition before it actually reloads, but
  // this branch must stay in sync with it regardless.) See #3696 review.
  if (authThrottledUntil !== null && !tokens?.accessToken) {
    return <AuthThrottledMask retryAt={authThrottledUntil} onSignOut={handleMaskSignOut} />;
  }

  // Reconnecting mask (#13507): refresh gave no verdict and the page has no
  // access token. Same placement and gate as the throttle mask, for the same
  // reasons; the store owns the attempts.
  if (authReconnectAt !== null && !tokens?.accessToken) {
    return <AuthReconnectingMask nextAttemptAt={authReconnectAt} onSignOut={handleMaskSignOut} />;
  }

  if (fadeState === 'hidden') {
    return null;
  }

  if (shouldHide) {
    return (
      <div
        className={`fixed inset-0 z-50 flex items-center justify-center bg-background transition-opacity duration-300 pointer-events-none ${fadeState === 'fading' ? 'opacity-0' : 'opacity-100'}`}
        onTransitionEnd={() => setFadeState('hidden')}
      />
    );
  }

  // Still initializing or recovering — show overlay
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
      <div className="text-center">
        <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
        <p className="mt-4 text-sm text-muted-foreground">
          {isChecking || isLoading || isRecovering
            ? t('common.loading', { defaultValue: 'Loading...' })
            : t('common.redirectingToLogin', { defaultValue: 'Redirecting to login...' })}
        </p>
      </div>
    </div>
  );
}

function redirectToLogin() {
  void navigateTo('/login', { replace: true });
}

/**
 * Shown while POST /auth/refresh is rate-limited (#3696). The session is fine —
 * this is a wait, not an eviction — so the copy must not say "expired".
 *
 * Purely a display: the countdown is cosmetic. The actual recovery reload is
 * owned and scheduled by the auth store (`scheduleThrottleReload`, #3984) once
 * its own bounded in-memory retry is exhausted — a full reload rather than an
 * in-place retry because the web app is an Astro MPA whose access token is
 * memory-only, so a fresh document is what re-runs the bootstrap refresh. This
 * component used to independently reload at the end of its OWN countdown,
 * racing the store's own retry-in-progress at the same deadline; the reload
 * usually won, wasting the store's retry. Never re-add an automatic action
 * here — the store is the single owner of recovery.
 *
 * Also tells the store (`setThrottleMaskMounted`) that a mask is actually on
 * screen: the store's reload only fires while this is true, so a page that
 * handles `AuthThrottledError` without ever mounting this mask (e.g.
 * `ForcedMfaSetupPage`) never gets a reload it didn't ask for.
 */
/**
 * While a full-page mask is up, the page underneath is out of reach: every
 * sibling of the mask's ancestors up to <body> becomes `inert` (no focus, no
 * clicks, hidden from assistive tech), and focus moves to the mask's first
 * action. Attributes this hook did not add are left alone on cleanup.
 */
function useMaskFocusAndInertPage(
  maskRef: RefObject<HTMLElement | null>,
  focusRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const mask = maskRef.current;
    if (!mask) return;
    const madeInert: Element[] = [];
    for (let node: Element = mask; node.parentElement && node !== document.body; node = node.parentElement) {
      for (const sibling of Array.from(node.parentElement.children)) {
        if (sibling === node || sibling.hasAttribute('inert')) continue;
        if (sibling.tagName === 'SCRIPT' || sibling.tagName === 'STYLE') continue;
        sibling.setAttribute('inert', '');
        madeInert.push(sibling);
      }
    }
    focusRef.current?.focus();
    return () => {
      for (const el of madeInert) el.removeAttribute('inert');
    };
  }, [maskRef, focusRef]);
}

function AuthThrottledMask({ retryAt, onSignOut }: { retryAt: number; onSignOut: () => void }) {
  const { t } = useTranslation('auth');
  const [secondsLeft, setSecondsLeft] = useState(() =>
    Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))
  );
  const maskRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  useMaskFocusAndInertPage(maskRef, retryRef);

  // Tells the store a mask is actually on screen to explain a reload — see
  // `throttleMaskMounted` in stores/auth.ts. Separate effect (no `retryAt`
  // dependency) so it toggles once per mount/unmount, not once per deadline.
  useEffect(() => {
    setThrottleMaskMounted(true);
    return () => setThrottleMaskMounted(false);
  }, []);

  useEffect(() => {
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      setSecondsLeft(remaining);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);

  return (
    <div
      ref={maskRef}
      data-testid="auth-throttled-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-background"
    >
      <div className="max-w-sm text-center">
        <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
        <p className="mt-4 text-sm font-medium">
          {t('common.refreshThrottledTitle', {
            defaultValue: 'Too many requests — reconnecting',
          })}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          {t('common.refreshThrottledBody', {
            count: secondsLeft,
            defaultValue: "You're still signed in. Retrying in {{count}}s…",
          })}
        </p>
        <div className="mt-4 flex items-center justify-center gap-4">
          <button
            type="button"
            ref={retryRef}
            data-testid="auth-throttled-retry"
            className="text-sm text-primary underline underline-offset-4"
            onClick={() => window.location.reload()}
          >
            {t('common.refreshThrottledRetry', { defaultValue: 'Retry now' })}
          </button>
          {/* Escape hatch: a client stuck in a repeating throttle would
              otherwise have no way out of the mask short of clearing storage.
              Signing out is always available and is never automatic — the
              whole point of #3696 is that WE must not decide to sign them out. */}
          <button
            type="button"
            data-testid="auth-throttled-signout"
            className="text-sm text-muted-foreground underline underline-offset-4"
            onClick={onSignOut}
          >
            {t('common.signOut', { defaultValue: 'Sign Out' })}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Shown while POST /auth/refresh gives no verdict (a 503 while the store behind
 * it is unavailable, or no answer at all: #13507) and the page has no access
 * token. The session is fine, so the copy says so. Pure display: the auth
 * store schedules every attempt (capped backoff, paused while the tab is
 * hidden); "Retry now" asks it to attempt at once.
 */
function AuthReconnectingMask({ nextAttemptAt, onSignOut }: { nextAttemptAt: number; onSignOut: () => void }) {
  const { t } = useTranslation('auth');
  const [secondsLeft, setSecondsLeft] = useState(() =>
    Math.max(0, Math.ceil((nextAttemptAt - Date.now()) / 1000))
  );
  const maskRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  useMaskFocusAndInertPage(maskRef, retryRef);

  useEffect(() => {
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((nextAttemptAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [nextAttemptAt]);

  return (
    <div
      ref={maskRef}
      data-testid="auth-reconnecting-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-reconnecting-title"
      aria-describedby="auth-reconnecting-status"
      className="fixed inset-0 z-50 flex items-center justify-center bg-background"
    >
      <div className="max-w-sm text-center">
        <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" aria-hidden="true" />
        {/* Only the title is live: the countdown below changes every second
            and would otherwise be read out on each tick. */}
        <p
          id="auth-reconnecting-title"
          data-testid="auth-reconnecting-title"
          aria-live="polite"
          className="mt-4 text-sm font-medium"
        >
          {t('common.reconnectingTitle', { defaultValue: 'Reconnecting to the server' })}
        </p>
        <p
          data-testid="auth-reconnecting-countdown"
          aria-hidden="true"
          className="mt-2 text-sm text-muted-foreground"
        >
          {t('common.reconnectingBody', {
            count: secondsLeft,
            defaultValue: "You're still signed in. Trying again in {{count}}s…",
          })}
        </p>
        <p id="auth-reconnecting-status" data-testid="auth-reconnecting-status" className="sr-only">
          {t('common.reconnectingStatus', {
            defaultValue: "You're still signed in. We'll keep trying to reconnect.",
          })}
        </p>
        <div className="mt-4 flex items-center justify-center gap-4">
          <button
            type="button"
            ref={retryRef}
            data-testid="auth-reconnecting-retry"
            className="text-sm text-primary underline underline-offset-4"
            onClick={() => retrySessionReconnectNow()}
          >
            {t('common.refreshThrottledRetry', { defaultValue: 'Retry now' })}
          </button>
          <button
            type="button"
            data-testid="auth-reconnecting-signout"
            className="text-sm text-muted-foreground underline underline-offset-4"
            onClick={onSignOut}
          >
            {t('common.signOut', { defaultValue: 'Sign Out' })}
          </button>
        </div>
      </div>
    </div>
  );
}
