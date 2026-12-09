import type { Context, MiddlewareHandler } from 'hono';
import { PARTNER_PREVIEWABLE_FEATURE_KEYS, isFeatureAvailable, isFeatureKey, type FeatureKey } from '@breeze/shared';
import { isFeatureVisible } from '../services/featureMaturity';
import { previewKeysForPartner, previewPartnerIdForAuth } from '../services/partnerFeaturePreviews';
import type { AuthContext } from './auth';
import { notFoundResponse } from './notFoundResponse';
import { quietPreviewPartnerId } from './quietPreviewIdentity';

/**
 * Marker carried by `requireFeature` middleware, read by
 * featureMaturityRoutes.contract.test.ts (same pattern as middleware/permissionGate.ts).
 */
export const FEATURE_GATE = Symbol.for('breeze.featureGate');

/** The feature a `requireFeature` middleware guards, or undefined if it is not one. */
export function featureGateKey(middleware: unknown): FeatureKey | undefined {
  if (typeof middleware !== 'function') return undefined;
  const key = (middleware as unknown as Record<symbol, unknown>)[FEATURE_GATE];
  return isFeatureKey(key) ? key : undefined;
}

/**
 * The partner whose previews apply to this request: from the auth context when authentication
 * already ran (a router shared with visible functionality), otherwise read quietly from the
 * Bearer token (a router that exists only for the feature, checked before authentication).
 */
async function callerPreviewPartnerId(c: Context): Promise<string | null> {
  const auth = c.get('auth') as AuthContext | undefined;
  return auth ? previewPartnerIdForAuth(auth) : quietPreviewPartnerId(c);
}

/**
 * Lets a request through only when `key` is available to the caller, and otherwise answers
 * exactly what the app answers for a path no route matches (`notFoundResponse`, index.ts
 * `app.notFound`), so a hidden route cannot be told apart from a missing one. The order:
 *
 *   1. GA, beta, and a hidden key previewed for the whole server (BREEZE_PREVIEW_FEATURES):
 *      next(), with no identity read.
 *   2. A hidden key that is not partner-previewable (PARTNER_PREVIEWABLE_FEATURE_KEYS): not found.
 *   3. The caller's partner: `previewPartnerIdForAuth(auth)` when an auth context exists (partner
 *      and organization scope; null for system scope), otherwise `quietPreviewPartnerId(c)`,
 *      which verifies the token without any of authMiddleware's side effects.
 *   4. No partner, or a partner without the grant: not found. A granted partner: next().
 *
 * So on a router that exists only for the feature, a caller without credentials, a caller whose
 * token fails verification and a signed-in caller whose partner has no grant all get the same
 * answer as an address no router owns; only a granted partner's caller reaches authentication,
 * which then answers as usual. A key previewed for the whole server keeps the normal 401.
 *
 * Never consults permissions. Place it before any permission gate, so a hidden feature never
 * shows up as a 403. On a router that exists only for the feature (its whole index.ts mount is
 * owned), place it before authentication too; inside a router shared with visible functionality,
 * after authentication, which answers 401 for every path under that prefix
 * (featureMaturityRoutes.contract.test.ts enforces both).
 *
 * On a router mounted at a shared prefix (or at '/' of a parent router), attach this inline on
 * each route, never with `use('*')`: Hono copies a sub-router's `use('*')` onto the parent
 * prefix, where it would 404 every sibling route.
 */
export function requireFeature(key: FeatureKey): MiddlewareHandler {
  const middleware: MiddlewareHandler = async (c, next) => {
    if (isFeatureVisible(key)) {
      await next();
      return;
    }
    // Read the list binding at call time (tests replace it).
    if (!(PARTNER_PREVIEWABLE_FEATURE_KEYS as readonly string[]).includes(key)) return notFoundResponse(c);
    const partnerId = await callerPreviewPartnerId(c);
    if (partnerId === null) return notFoundResponse(c);
    if (!isFeatureAvailable(key, await previewKeysForPartner(partnerId))) return notFoundResponse(c);
    await next();
  };
  Object.defineProperty(middleware, FEATURE_GATE, { value: key });
  return middleware;
}
