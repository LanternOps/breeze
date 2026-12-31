import { getCurrentDbAccessContext } from '../db';
import type { ClaimReleaseContext } from './commandDispatch';

/**
 * Where a push that failed gives its command back. A claim joins the
 * transaction that is open around it, so while one is held here it still holds
 * the command. Call this outside any context that is opened for the release alone.
 */
export function claimReleaseContext(): ClaimReleaseContext {
  return getCurrentDbAccessContext() ? 'same_transaction' : 'later';
}
