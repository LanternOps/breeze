/**
 * Server side of the feature maturity registry (`@breeze/shared` FEATURE_MATURITY).
 *
 * A hidden feature is unavailable unless the operator lists its key in BREEZE_PREVIEW_FEATURES.
 * The list lifts only the maturity restriction: callers still apply permissions, scopes, MFA
 * and every operational flag.
 *
 * Reads process.env at CALL time (repo convention, see config/env.ts) so a test can flip the
 * variable per case without vi.resetModules(). The parse is memoised on the raw string.
 *
 * Entry-point shapes:
 * - route: `requireFeature(key)` (middleware/requireFeature.ts);
 * - BullMQ processor / scheduler tick / event subscriber: first statement
 *   `if (!isFeatureVisible(key)) return { skipped: 'feature_hidden' as const };`
 *   (workers stay registered: jobs/workerReadinessManifest.ts counts their consumers);
 * - shared service that starts work: `assertFeatureVisible(key)`.
 */
import {
  PREVIEW_FEATURES_ENV,
  isFeatureAvailable,
  parsePreviewFeatures,
  type FeatureKey,
  type HiddenFeatureKey,
} from '@breeze/shared';

let memoRaw: string | undefined;
let memoKeys: readonly HiddenFeatureKey[] = [];

/** Hidden keys this server un-hides, in registry order. */
export function previewedFeatureKeys(): readonly HiddenFeatureKey[] {
  const raw = process.env[PREVIEW_FEATURES_ENV] ?? '';
  if (raw !== memoRaw) {
    memoKeys = Object.freeze([...parsePreviewFeatures(raw).keys]);
    memoRaw = raw;
  }
  return memoKeys;
}

/** GA and beta: true. Hidden: true only when listed in BREEZE_PREVIEW_FEATURES. */
export function isFeatureVisible(key: FeatureKey): boolean {
  return isFeatureAvailable(key, previewedFeatureKeys());
}

export class FeatureHiddenError extends Error {
  readonly code = 'FEATURE_HIDDEN' as const;

  constructor(readonly feature: FeatureKey) {
    super(`Feature ${feature} is not available on this server`);
    this.name = 'FeatureHiddenError';
  }
}

/** Throws FeatureHiddenError when `key` is hidden and not previewed. */
export function assertFeatureVisible(key: FeatureKey): void {
  if (!isFeatureVisible(key)) throw new FeatureHiddenError(key);
}

/** Cache-key component for template caches. '' when nothing is previewed. */
export function featureMaturityGateKey(): string {
  return previewedFeatureKeys().join(',');
}
