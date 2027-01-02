import * as Sentry from '@sentry/react-native';
import { clearAuthData, readNativeAuthBinding } from './auth';
import {
  advanceSessionGeneration,
  commitIfCurrent,
} from './sessionGeneration';

/** A keychain that never answers must not keep the wipe from running. */
const BINDING_READ_TIMEOUT_MS = 2_000;

export interface SessionInvalidation {
  generation: number;
  /**
   * The ended session's signed binding, read before the wipe deletes it. The
   * server sign-out presents it. Never rejects; null when there is none.
   */
  nativeBinding: Promise<string | null>;
  cleanup: Promise<void | undefined>;
}

function readBindingWithinLimit(): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      Sentry.captureMessage('native binding read timed out at sign-out', {
        level: 'warning',
        tags: { area: 'auth-logout-api' },
      });
      resolve(null);
    }, BINDING_READ_TIMEOUT_MS);
    void readNativeAuthBinding().then((binding) => {
      clearTimeout(timer);
      resolve(binding);
    });
  });
}

/**
 * Synchronously supersede every request/write from the old session, then put
 * the complete secure wipe on the same serialized queue as authority writes.
 *
 * `deliberate` is threaded through to `clearAuthData` and decides whether the
 * unsent time-entry backlog is discarded. It defaults to false: an involuntary
 * session loss (token expiry, locked keychain, device block) must not cost a
 * technician a day of offline work.
 */
export function beginSessionInvalidation(
  options: Readonly<{ deliberate?: boolean }> = {}
): SessionInvalidation {
  const generation = advanceSessionGeneration();
  const nativeBinding = readBindingWithinLimit();
  return {
    generation,
    nativeBinding,
    cleanup: commitIfCurrent(generation, async () => {
      await nativeBinding;
      await clearAuthData(options);
    }),
  };
}
