import type { MiddlewareHandler } from 'hono';
import { isFeatureKey, type FeatureKey } from '@breeze/shared';
import { isFeatureVisible } from '../services/featureMaturity';
import { notFoundResponse } from './notFoundResponse';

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
 * When `key` is hidden and not previewed, answers exactly what the app answers for a path no
 * route matches (`notFoundResponse`, index.ts `app.notFound`), so a hidden route cannot be told
 * apart from a missing one; otherwise next(). Never consults permissions. Place it before any
 * permission gate, so a hidden feature never shows up as a 403. On a router that exists only for
 * the feature (its whole index.ts mount is owned), place it before authentication too, so a caller
 * without credentials gets the same 404 as an address no router owns; inside a router shared with
 * visible functionality, after authentication, which answers 401 for every path under that prefix
 * (featureMaturityRoutes.contract.test.ts enforces both).
 *
 * On a router mounted at a shared prefix (or at '/' of a parent router), attach this inline on
 * each route, never with `use('*')`: Hono copies a sub-router's `use('*')` onto the parent
 * prefix, where it would 404 every sibling route.
 */
export function requireFeature(key: FeatureKey): MiddlewareHandler {
  const middleware: MiddlewareHandler = async (c, next) => {
    if (!isFeatureVisible(key)) return notFoundResponse(c);
    await next();
  };
  Object.defineProperty(middleware, FEATURE_GATE, { value: key });
  return middleware;
}
