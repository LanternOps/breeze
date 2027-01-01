import { useCallback, useEffect, useRef, useState } from 'react';
import { NavigationContainer, DefaultTheme as NavDefaultTheme } from '@react-navigation/native';
import { AccessibilityInfo, Alert, AppState, Platform, Pressable, Text, View } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';
import * as Sentry from '@sentry/react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAppSelector, useAppDispatch, store } from '../store';
import {
  setCredentials,
  logout,
  setApproverRegistration,
  clearAuthenticatorRegisterGrant,
} from '../store/authSlice';
import { getStoredToken, getStoredUser } from '../services/auth';
import { getCurrentUser, onDeviceBlocked, onSessionEnded } from '../services/api';
import {
  createSessionRevalidator,
  type RevalidationState,
} from '../services/sessionRevalidation';
import {
  createBannerAnnouncer,
  isReconnectBannerVisible,
  wireRevalidatorLifecycle,
} from '../services/sessionLifecycle';
import { subscribeRefreshed } from '../services/tokenRefresh';
import { resetTruncationTracking } from '../services/truncationReporting';
import { spacing, type } from '../theme';
import { identify as analyticsIdentify, reset as analyticsReset } from '../lib/analytics';
import {
  getOnboardingCompleted,
  setOnboardingCompleted,
} from '../services/onboarding';
import { ensureApproverDevice } from '../services/approverDevice';
import { AuthNavigator } from './AuthNavigator';
import { MainNavigator } from './MainNavigator';
import { ApprovalGate } from './ApprovalGate';
import { PushTapRouter } from './PushTapRouter';
import {
  blockedDeviceText,
  keepSessionOnRefusedAddress,
  wireSessionSignals,
  type DeviceBlock,
} from './sessionSignals';
import { flushPendingNavigation, navigationRef } from './navigationRef';
import { OnboardingScreen } from '../screens/onboarding/OnboardingScreen';
import { Spinner } from '../components/Spinner';
import { palette } from '../theme';
import { MfaEnrollmentRequiredScreen } from '../screens/auth/MfaEnrollmentRequiredScreen';

/**
 * Upper bound on how long the native splash may stay up waiting for boot.
 * Boot is local-storage-only now, so exceeding this means something is wrong —
 * better to show the app (and whatever error state it is in) than to sit on a
 * splash that looks like a frozen launch.
 */
const SPLASH_MAX_HOLD_MS = 4000;

export function RootNavigator() {
  const dispatch = useAppDispatch();
  const { token, user, mfaEnrollmentRequired } = useAppSelector((state) => state.auth);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [deviceBlock, setDeviceBlock] = useState<DeviceBlock | null>(null);
  // Cold-start revalidation (#13507): its state drives the "can't reach your
  // server" banner; the ref lets the banner's Retry reach the running instance.
  const [revalidation, setRevalidation] = useState<RevalidationState>({ status: 'ok' });
  const revalidatorRef = useRef<ReturnType<typeof createSessionRevalidator> | null>(null);
  // Removes the revalidator's AppState and refreshed-token listeners.
  const revalidatorLifecycleRef = useRef<(() => void) | null>(null);
  const stopRevalidator = useCallback(() => {
    revalidatorRef.current?.stop();
    revalidatorRef.current = null;
    revalidatorLifecycleRef.current?.();
    revalidatorLifecycleRef.current = null;
  }, []);

  useEffect(() => {
    // The server ended this session, or blocked this phone. `logout()` signs
    // out at once, without waiting for the network, and is always the
    // INVOLUNTARY kind: the unsent time-entry backlog is kept
    // (services/auth.ts).
    return wireSessionSignals({
      subscribeEnded: onSessionEnded,
      subscribeBlocked: onDeviceBlocked,
      getSession: () => store.getState().auth,
      signOut: (ended) => dispatch(logout(ended)),
      showBlocked: (block) => {
        setDeviceBlock(block);
        AccessibilityInfo.announceForAccessibility('This device has been deactivated');
      },
    });
  }, [dispatch]);
  // null while we're still reading the persisted flag. Defaults to "completed"
  // (true) on read errors so a corrupted AsyncStorage never traps users.
  const [hasOnboarded, setHasOnboarded] = useState<boolean | null>(null);

  // Attribute Sentry events to the signed-in user. Cleared on sign-out so
  // crashes after logout are not falsely attributed to the previous account.
  // PostHog identify/reset mirror this so analytics events join the right
  // person on the server side.
  useEffect(() => {
    if (user) {
      Sentry.setUser({ id: user.id, email: user.email });
      analyticsIdentify(user.id, { email: user.email, name: user.name });
    } else {
      Sentry.setUser(null);
      analyticsReset();
      // Same reason, one layer down: the truncation tracker is module scope and
      // outlives the session, so a previous account's "already reported" state
      // would silently swallow the FIRST report for the next one — and the
      // login screen can point at a different server entirely.
      resetTruncationTracking();
    }
  }, [user]);

  // Once we're authenticated (fresh login or restored session), silently make
  // this phone an approver. Idempotent + fails open — never blocks the UI and
  // never prompts for biometrics here (the first real approval is the first
  // Face ID, which also activates the key server-side).
  //
  // "Fails open" must not mean "fails invisibly": we record the outcome so
  // ApprovalGate can warn when registration failed, otherwise every approval
  // from this phone is silently capped at L1.
  // `active` is not an optimisation: checkAuth dispatches setCredentials twice
  // on a cold start (cached user, then the fresh one from /auth/me), so this
  // effect re-runs with a new `user` identity while the first registration call
  // is still in flight. Without the guard the slower call wins, and worse — a
  // call started for user A can resolve after A signed out and B signed in,
  // writing A's outcome into B's session.
  useEffect(() => {
    if (!token || !user || mfaEnrollmentRequired) return;
    let active = true;
    // #2707 read-and-clear: take the login-minted grant OUT of Redux before the
    // async attempt. The grant is deliberately NOT in this effect's deps — the
    // effect re-fires on every `user` identity change (checkAuth double-fires on
    // cold start), and a replayed single-use grant would 403 and overwrite a
    // successful registration with `failed`.
    const registerGrant = store.getState().auth.authenticatorRegisterGrantId;
    if (registerGrant) dispatch(clearAuthenticatorRegisterGrant());
    void ensureApproverDevice(undefined, registerGrant ?? undefined).then((outcome) => {
      if (!active) return;
      // #5162: computed ONCE and reused for both telemetry and the dispatched
      // state below. A prior version of the 'registered-but-unattested' branch
      // computed a locally-scoped `reason` (with the iOS-legacy-path fallback)
      // that fed ONLY Sentry.captureMessage, while the dispatch below read
      // `outcome.reason` directly — so `legacy_path_on_ios` (the one case
      // approverBannerCopy.ts has copy for) never reached the banner. Do not
      // reintroduce that split.
      let dispatchedReason: string | null = 'reason' in outcome ? (outcome.reason ?? null) : null;
      if (outcome.status === 'failed') {
        // Telemetry only, so a silent registration failure is at least visible
        // in Sentry — this is otherwise invisible until the user reports it.
        // NEVER include the grant value here; it's a single-use credential.
        Sentry.captureMessage('approver-device registration failed', {
          level: 'warning',
          tags: { area: 'approver-device-registration', reason: outcome.reason },
        });
      } else if (outcome.status === 'registered' && !outcome.attested) {
        // #1374 W05: registered, but NOT at L4. Two causes, both worth a
        // signal because the phone otherwise looks fully set up:
        //  - `attestation_rejected_by_server`: App Attest ran and the server
        //    stored the row as `unattested` (wrong appattest-environment, stale
        //    server, revoked cert) — /verify 201s either way.
        //  - no reason on iOS: the native attestation module was not linked or
        //    failed to load, so the legacy path ran on hardware that supports
        //    L4. Expected in Expo Go; a regression in a dev-client/TestFlight
        //    build.
        const reason = outcome.reason ?? (Platform.OS === 'ios' ? 'legacy_path_on_ios' : null);
        if (reason) {
          Sentry.captureMessage('approver-device registered without attestation', {
            level: 'warning',
            tags: { area: 'approver-device-registration', reason },
          });
        }
        dispatchedReason = reason;
      } else if (registerGrant && outcome.status === 'already_registered' && !outcome.attested) {
        // A fresh sign-in should have replaced this phone's unattested key and
        // did not. Without a grant this is a resting state that recurs on every
        // launch, so it is not reported.
        Sentry.captureMessage('approver-device re-attestation failed', {
          level: 'warning',
          tags: { area: 'approver-device-registration', reason: outcome.reason },
        });
      }
      dispatch(
        setApproverRegistration({
          status: outcome.status === 'already_registered' ? 'registered' : outcome.status,
          reason: dispatchedReason,
          // #5162 (#1374 W07): carry `attested` through so ApprovalGate can
          // show the 'unattested' banner instead of reading this as a fully
          // L4-capable device. MUST include `already_registered`, not just
          // `registered` — `already_registered` is the outcome on every launch
          // after the first (CRED_ID_KEY short-circuits before any network
          // call), so omitting it here would make the banner disappear the
          // moment the user closes and reopens the app, even though nothing
          // about the device's attestation changed.
          attested:
            outcome.status === 'registered' || outcome.status === 'already_registered'
              ? outcome.attested
              : null,
        })
      );
    });
    return () => {
      active = false;
    };
  }, [token, user, mfaEnrollmentRequired, dispatch]);

  useEffect(() => {
    /**
     * Re-validate a restored session against the server. Deliberately NOT
     * awaited by `checkAuth` — see the comment there.
     *
     * A refusal (401/403: the refresh itself was refused) signs out. A refresh
     * that gave no verdict (it answered 503 or 429, or nothing arrived) keeps
     * the stored credentials and retries with capped backoff, then waits for
     * the banner's Retry (#13507). Other failures, and a refused network
     * address, leave the cached
     * credentials in place; the user can still operate offline-friendly
     * surfaces (approvals via push, cached state).
     */
    function revalidate(storedToken: string) {
      stopRevalidator();
      // Screen readers hear the banner once when it appears, not every retry.
      const announceBanner = createBannerAnnouncer(
        (message) => AccessibilityInfo.announceForAccessibility(message),
        "Can't reach your server. You're still signed in.",
      );
      const revalidator = createSessionRevalidator({
        fetchUser: keepSessionOnRefusedAddress(getCurrentUser),
        // Refresh the cached user with whatever the server returned
        // (name / email / role may have changed since last login).
        onUser: (fresh) => dispatch(setCredentials({ token: storedToken, user: fresh })),
        // The synchronous logout action advances generation and enqueues the
        // complete secure wipe before publishing signed-out Redux state.
        onRefused: () => dispatch(logout({
          notice: 'session_ended',
          email: store.getState().auth.user?.email ?? null,
        })),
        onState: (next) => {
          announceBanner(next);
          // A check between retries keeps the banner up instead of flashing it.
          setRevalidation((prev) =>
            next.status === 'checking' && isReconnectBannerVisible(prev) ? prev : next,
          );
        },
      });
      revalidatorRef.current = revalidator;
      // The banner follows reality: back in the foreground it tries at once,
      // and any refresh that mints a token clears it.
      revalidatorLifecycleRef.current = wireRevalidatorLifecycle({
        revalidator,
        addAppStateListener: (handler) => AppState.addEventListener('change', handler),
        subscribeRefreshed,
      });
      revalidator.start();
    }

    async function checkAuth() {
      try {
        const [storedToken, storedUser, onboardingDone] = await Promise.all([
          getStoredToken(),
          getStoredUser(),
          getOnboardingCompleted(),
        ]);
        setHasOnboarded(onboardingDone);

        if (!storedToken || !storedUser) {
          dispatch(logout());
          return;
        }

        // Hydrate from storage and let the UI mount IMMEDIATELY. Validation
        // against /auth/me runs detached in the background: awaiting it here
        // is what made cold start feel like a hang, because the whole tree
        // stayed behind a spinner until a network round-trip completed (and
        // fetches have a timeout but it is still seconds on a bad link).
        // A session that turns out to be revoked flips to AuthNavigator a
        // moment later via the `logout()` in `revalidate`.
        dispatch(setCredentials({ token: storedToken, user: storedUser }));
        void revalidate(storedToken);
      } catch (error) {
        console.error('Error checking auth:', error);
        dispatch(logout());
      } finally {
        setIsCheckingAuth(false);
      }
    }

    checkAuth();
    return stopRevalidator;
  }, [dispatch, stopRevalidator]);

  // Signed out (by any path): stop retrying and drop the banner.
  useEffect(() => {
    if (token) return;
    stopRevalidator();
    setRevalidation({ status: 'ok' });
  }, [token, stopRevalidator]);

  // Boot gate: local storage reads only, so this clears in milliseconds.
  // `auth.isLoading` is deliberately NOT part of it — it is also true during an
  // interactive login, and including it replaced the whole LoginScreen with a
  // full-screen spinner on every sign-in attempt (LoginScreen has its own
  // in-button spinner for that).
  const booting = isCheckingAuth || hasOnboarded === null;

  // Hand off from the native splash only once there is a real frame to show, so
  // the user never sees a bare spinner on a dark screen. The timeout is a
  // safety net: if boot somehow never completes, an app stuck on the splash is
  // indistinguishable from a crash, so uncover it and let the in-app spinner
  // (or an error state) be visible instead.
  useEffect(() => {
    if (!booting) {
      SplashScreen.hideAsync().catch(() => {});
      return;
    }
    const t = setTimeout(() => {
      SplashScreen.hideAsync().catch(() => {});
    }, SPLASH_MAX_HOLD_MS);
    return () => clearTimeout(t);
  }, [booting]);

  const navigationTheme = {
    ...NavDefaultTheme,
    dark: true,
    colors: {
      ...NavDefaultTheme.colors,
      primary: palette.brand.base,
      background: palette.dark.bg0,
      card: palette.dark.bg1,
      text: palette.dark.textHi,
      border: palette.dark.border,
      notification: palette.deny.base,
    },
  };

  const handleOnboardingComplete = useCallback(() => {
    // Persist first so a quick second mount doesn't replay the flow, then
    // flip the in-memory flag to advance into MainNavigator.
    setOnboardingCompleted().catch(() => {
      // Best-effort; the in-memory transition still happens below.
    });
    setHasOnboarded(true);
  }, []);

  if (deviceBlock) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: 'center',
          alignItems: 'center',
          padding: spacing[6],
          backgroundColor: palette.dark.bg0,
        }}
      >
        <Text style={[type.title, { color: palette.dark.textHi, textAlign: 'center' }]}>
          This device has been deactivated
        </Text>
        <Text
          style={[
            type.bodyMd,
            {
              color: palette.dark.textMd,
              textAlign: 'center',
              marginTop: spacing[3],
            },
          ]}
        >
          {blockedDeviceText(deviceBlock)}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            Alert.alert(
              'Sign back in',
              'You will need to re-pair this device after signing in.',
              [{ text: 'OK' }],
            );
            setDeviceBlock(null);
          }}
          style={({ pressed }) => ({
            marginTop: spacing[6],
            paddingHorizontal: spacing[5],
            paddingVertical: spacing[3],
            borderRadius: 12,
            backgroundColor: pressed ? palette.brand.deep : palette.brand.base,
          })}
        >
          <Text style={[type.bodyMd, { color: '#fff' }]}>Sign in</Text>
        </Pressable>
      </View>
    );
  }

  if (booting) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: 'center',
          alignItems: 'center',
          backgroundColor: palette.dark.bg0,
        }}
      >
        <Spinner size={28} color={palette.brand.base} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
    {token && (revalidation.status === 'retrying' || revalidation.status === 'paused') ? (
      <ReconnectBanner
        state={revalidation}
        onRetry={() => revalidatorRef.current?.retryNow()}
      />
    ) : null}
    <NavigationContainer theme={navigationTheme} ref={navigationRef} onReady={flushPendingNavigation}>
      {/* Mandatory MFA enrollment outranks everything, ticket taps included:
          PushTapRouter is not mounted in that branch, so a buffered tap waits
          rather than navigating past the gate. */}
      {mfaEnrollmentRequired ? (
        <MfaEnrollmentRequiredScreen />
      ) : token ? (
        hasOnboarded ? (
          // PushTapRouter is a SIBLING of ApprovalGate, never a child (#4336).
          // ApprovalGate renders <ApprovalScreen /> INSTEAD of its children
          // while an approval is focused, so nesting the router would tear its
          // notification subscriptions down for the whole approval lifecycle
          // and silently stop routing ticket taps. It stays inside the
          // authenticated + onboarded branch so a tap never navigates a
          // signed-out container.
          <>
            <PushTapRouter />
            <ApprovalGate>
              <MainNavigator />
            </ApprovalGate>
          </>
        ) : (
          <OnboardingScreen onComplete={handleOnboardingComplete} />
        )
      ) : (
        <AuthNavigator />
      )}
    </NavigationContainer>
    </View>
  );
}

/**
 * Shown while cold-start revalidation cannot reach a verdict (#13507). The
 * session is kept, so the copy says the person is still signed in.
 */
function ReconnectBanner({
  state,
  onRetry,
}: {
  state: Extract<RevalidationState, { status: 'retrying' | 'paused' }>;
  onRetry: () => void;
}) {
  const insets = useSafeAreaInsets();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (state.status !== 'retrying') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [state]);
  const seconds = state.status === 'retrying'
    ? Math.max(0, Math.ceil((state.nextAttemptAt - now) / 1000))
    : null;

  return (
    <View
      testID="session-reconnect-banner"
      style={{
        paddingTop: insets.top + spacing[2],
        paddingBottom: spacing[3],
        paddingHorizontal: spacing[4],
        backgroundColor: palette.dark.bg1,
        borderBottomWidth: 1,
        borderBottomColor: palette.dark.border,
        flexDirection: 'row',
        alignItems: 'center',
      }}
    >
      <View style={{ flex: 1 }}>
        <Text style={[type.bodyMd, { color: palette.dark.textHi }]}>
          Can't reach your server
        </Text>
        <Text style={[type.bodyMd, { color: palette.dark.textMd, marginTop: spacing[1] }]}>
          {seconds !== null
            ? `You're still signed in. Trying again in ${seconds}s…`
            : "You're still signed in. Tap Retry to try again."}
        </Text>
      </View>
      <Pressable
        testID="session-reconnect-retry"
        accessibilityRole="button"
        onPress={onRetry}
        style={({ pressed }) => ({
          marginLeft: spacing[3],
          paddingHorizontal: spacing[4],
          paddingVertical: spacing[2],
          borderRadius: 10,
          backgroundColor: pressed ? palette.brand.deep : palette.brand.base,
        })}
      >
        <Text style={[type.bodyMd, { color: '#fff' }]}>Retry</Text>
      </Pressable>
    </View>
  );
}
