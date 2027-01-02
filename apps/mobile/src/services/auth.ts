import * as SecureStore from 'expo-secure-store';
import * as Sentry from '@sentry/react-native';
import type { User } from './api';
import { APPROVAL_CACHE_KEY, clearApprovalCacheOrThrow } from './approvalCache';
import { APP_LOCK_STATE_KEY } from './appLockState';
import { CSRF_TOKEN_KEY, clearCsrfToken } from './csrfToken';
import { ARRIVAL_MEMORY_KEY, clearArrivalMemory } from './arrivalMemory';
import { LOCAL_TIMER_KEY, clearLocalTimer } from './localTimer';
import { AI_MODEL_PREF_KEY, clearAiModelPref } from './aiModelPrefs';
import { LOCATION_SITES_CACHE_KEY, clearLocationSitesOrThrow } from './locationSitesCache';
import { QUEUE_KEY, clearQueueForSignOut } from './timeEntryQueue';
import { clearWorkTypeCache } from './workTypes';
import { TICKET_DRAFTS_KEY, clearTicketDrafts } from '../screens/tickets/ticketDrafts';
import {
  AUTH_TOKEN_KEY,
  AUTH_USER_KEY,
  NATIVE_AUTH_BINDING_KEY,
} from './authSessionKeys';

const BIOMETRIC_ENABLED_KEY = 'breeze_biometric_enabled';

/**
 * Store the authentication token securely
 */
export async function storeToken(token: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(AUTH_TOKEN_KEY, token, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } catch (error) {
    console.error('Error storing token:', error);
    throw new Error('Failed to store authentication token');
  }
}

/**
 * Retrieve the stored authentication token
 */
export async function getStoredToken(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(AUTH_TOKEN_KEY);
  } catch (error) {
    console.error('Error retrieving token:', error);
    return null;
  }
}

/** The signed binding that names this phone's session, or null. Never throws. */
export async function readNativeAuthBinding(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(NATIVE_AUTH_BINDING_KEY);
  } catch (error) {
    // The server sign-out needs it, so a failed read is reported.
    Sentry.captureException(error, {
      tags: { area: 'auth-logout-api' },
      extra: { stage: 'read-binding' },
    });
    return null;
  }
}

/**
 * Store user data securely
 */
export async function storeUser(user: User): Promise<void> {
  try {
    await SecureStore.setItemAsync(AUTH_USER_KEY, JSON.stringify(user), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } catch (error) {
    console.error('Error storing user:', error);
    throw new Error('Failed to store user data');
  }
}

/**
 * Retrieve the stored user data
 */
export async function getStoredUser(): Promise<User | null> {
  try {
    const userData = await SecureStore.getItemAsync(AUTH_USER_KEY);
    if (userData) {
      return JSON.parse(userData) as User;
    }
    return null;
  } catch (error) {
    console.error('Error retrieving user:', error);
    return null;
  }
}

/**
 * Error thrown when one or more sensitive entries could not be wiped during
 * `clearAuthData`. Carries the list of keys that survived so callers / Sentry
 * can see exactly what leaked.
 *
 * Only ever constructed for a non-empty failure set — the `[string, ...string[]]`
 * parameter type makes `new SecureWipeError([])` a compile error, so an
 * "empty failure" instance is unrepresentable. We branch on `.name` rather than
 * `instanceof` at call sites because subclass `instanceof` is unreliable across
 * RN/Hermes bundles; `.name` is set explicitly here to keep that contract sound.
 */
export class SecureWipeError extends Error {
  readonly failedKeys: readonly string[];

  constructor(failedKeys: readonly [string, ...string[]], cause?: unknown) {
    super(
      `Failed to wipe sensitive SecureStore entries: ${failedKeys.join(', ')}`,
      cause !== undefined ? { cause } : undefined
    );
    this.name = 'SecureWipeError';
    this.failedKeys = [...failedKeys]; // defensive snapshot — not shared with the Sentry payload
  }
}

/**
 * Clear all authentication data.
 *
 * Also clears the persistent approvals cache (`breeze.approvals.cache.v1`).
 *
 * `deliberate` distinguishes the technician tapping Sign out from an
 * INVOLUNTARY session loss — a 401/403 on the cold-start revalidation, a locked
 * keychain, a device block. Both land here, but only the former may discard
 * unsent work: a technician who worked offline all day and whose token expired
 * would otherwise lose the entire time-entry backlog on relaunch, through no
 * action of their own. It defaults to FALSE so a new call site cannot destroy
 * that backlog by omission; cross-account replay is prevented on every other
 * path by `reconcileQueueOwner` at sign-in.
 * The in-memory Redux reset (store/resettable.ts) drops session state on
 * sign-out, but the approval queue is additionally persisted to SecureStore
 * for offline cold-open. Without clearing it here, the next account signing in
 * on the same device would read the prior session's cached approvals — the
 * same cross-session leak the Redux logout reset in `store/resettable.ts`
 * closes for in-memory state.
 *
 * This is a security teardown, so a *partial* wipe must not be silently
 * swallowed: if a SecureStore delete throws (locked keychain, decrypt failure)
 * the surviving token / cache re-opens the cross-session leak while the user
 * lands on the signed-out screen. We therefore:
 *   - attempt every delete (no short-circuit), via `Promise.allSettled`;
 *   - report any failure to Sentry so it's observable on production builds
 *     where `console.*` goes nowhere a developer sees;
 *   - throw a `SecureWipeError` naming the surviving keys so callers can react
 *     (e.g. retry on next keychain-unlock) instead of assuming a clean wipe.
 */
export async function clearAuthData(
  options: Readonly<{ deliberate?: boolean }> = {}
): Promise<void> {
  // In-memory, synchronous, cannot fail: work types are partner-owned labels,
  // so the next account on this device must not be offered this one's list.
  clearWorkTypeCache();
  const deletions: Array<{ key: string; run: () => Promise<unknown> }> = [
    { key: AUTH_TOKEN_KEY, run: () => SecureStore.deleteItemAsync(AUTH_TOKEN_KEY) },
    { key: AUTH_USER_KEY, run: () => SecureStore.deleteItemAsync(AUTH_USER_KEY) },
    {
      key: NATIVE_AUTH_BINDING_KEY,
      run: () => SecureStore.deleteItemAsync(NATIVE_AUTH_BINDING_KEY),
    },
    { key: APPROVAL_CACHE_KEY, run: () => clearApprovalCacheOrThrow() },
    // The app-lock record is a standing assertion that THIS device is currently
    // unlocked. Left behind, a stale `locked: false` outlives the session it
    // describes: if the token delete below fails, the surviving token restores
    // on the next launch and the leftover record waves it straight past the
    // lock. Deleting is the fail-secure direction — an absent record locks.
    { key: APP_LOCK_STATE_KEY, run: () => SecureStore.deleteItemAsync(APP_LOCK_STATE_KEY) },
    // The CSRF token is account-scoped: leaving it behind would hand the next
    // account a stale double-submit value that fails every write.
    { key: CSRF_TOKEN_KEY, run: () => clearCsrfToken() },
    // A locally-ticking timer is session-owned: left behind, the next account's
    // TimerBar ticks the previous technician's job and stopping it enqueues
    // that work under the new identity. Safe to clear on ANY session end — it
    // holds no unsent work, only an in-progress span the technician can restart.
    { key: LOCAL_TIMER_KEY, run: () => clearLocalTimer() },
    // The last-picked AI chat model is a partner-scoped offering id; the next
    // account on this device starts from its own menu default.
    { key: AI_MODEL_PREF_KEY, run: () => clearAiModelPref() },
    // #8211: partner-owned site names and coordinates, plus which sites this
    // technician dismissed. Both are account-scoped, so the next account on
    // this device must not read them.
    { key: LOCATION_SITES_CACHE_KEY, run: () => clearLocationSitesOrThrow() },
    { key: ARRIVAL_MEMORY_KEY, run: () => clearArrivalMemory() },
    // Unsent time-entry writes ARE unsent work, so they are parked-and-cleared
    // only on a deliberate sign-out (see the doc comment above). The park has
    // to land first: `clearQueueForSignOut` rejects rather than delete rows it
    // could not copy aside, and that reaches the user as a partial wipe.
    ...(options.deliberate === true
      ? [
          { key: QUEUE_KEY, run: () => clearQueueForSignOut() },
          // Typed ticket text is unsent work as well. It names its owner, so
          // after any other session end the same person finds it again.
          { key: TICKET_DRAFTS_KEY, run: () => clearTicketDrafts() },
        ]
      : []),
  ];

  const results = await Promise.allSettled(deletions.map((d) => d.run()));

  const failures = results
    .map((result, i) => ({ result, key: deletions[i].key }))
    .filter(
      (entry): entry is { result: PromiseRejectedResult; key: string } =>
        entry.result.status === 'rejected'
    );

  const [firstFailure, ...restFailures] = failures;
  if (firstFailure === undefined) return;

  // Non-empty by construction (firstFailure is defined), so this satisfies the
  // SecureWipeError `[string, ...string[]]` non-empty tuple contract.
  const failedKeys: [string, ...string[]] = [
    firstFailure.key,
    ...restFailures.map((f) => f.key),
  ];
  const error = new SecureWipeError(failedKeys, firstFailure.result.reason);

  // Surface to telemetry — on a production RN build the per-helper console.*
  // logs go nowhere a developer sees, so without this the partial wipe is
  // invisible. Sentry is initialized in App.tsx.
  Sentry.captureException(error, {
    tags: { area: 'auth-teardown' },
    extra: { failedKeys },
  });

  throw error;
}

/**
 * Check if user is authenticated (has valid token)
 */
export async function isAuthenticated(): Promise<boolean> {
  const token = await getStoredToken();
  return !!token;
}

/**
 * Store the biometric preference
 */
export async function setBiometricPreference(enabled: boolean): Promise<void> {
  try {
    await SecureStore.setItemAsync(BIOMETRIC_ENABLED_KEY, enabled ? 'true' : 'false');
  } catch (error) {
    console.error('Error storing biometric preference:', error);
  }
}

/**
 * Get the biometric preference
 */
export async function getBiometricPreference(): Promise<boolean> {
  try {
    const value = await SecureStore.getItemAsync(BIOMETRIC_ENABLED_KEY);
    return value === 'true';
  } catch (error) {
    console.error('Error retrieving biometric preference:', error);
    return false;
  }
}
