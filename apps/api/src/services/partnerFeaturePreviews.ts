/**
 * Preview features per partner (#13604; spec docs/superpowers/specs/api-platform/
 * 2026-12-08-partner-preview-features-design.md §4.3–§4.4).
 *
 * The effective preview set for a tenant is the server-wide list (BREEZE_PREVIEW_FEATURES)
 * ∪ the keys a platform administrator switched on for that tenant's partner, kept only while
 * the key is still hidden and listed in PARTNER_PREVIEWABLE_FEATURE_KEYS. The filter runs at
 * read time, so a graduated key or a key removed from the list needs no invalidation.
 *
 * The tenant is always the partner that owns the data, from verified context or a
 * platform-admin route parameter, never a value from the client.
 *
 * Cache: per partner, 60 s TTL, cleared on every API process through the cluster cache bus
 * after a write commits (same pattern as services/entitlements.ts). Unlike entitlements, a
 * failed read means "no grants": it answers the server-wide set, is reported at most once a
 * minute per partner, and is not stored. Nothing is served stale.
 *
 * Every read and write runs in its own system context outside the request context
 * (runOutsideDbContext + withSystemDbAccessContext), and every catch sits outside it.
 */
import { and, eq } from 'drizzle-orm';
import {
  HIDDEN_FEATURE_KEYS,
  PARTNER_PREVIEWABLE_FEATURE_KEYS,
  effectivePreviewKeys,
  isHiddenFeatureKey,
  type HiddenFeatureKey
} from '@breeze/shared';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { partnerFeaturePreviews } from '../db/schema/partnerFeaturePreviews';
import type { AuthContext } from '../middleware/auth';
import { createReportThrottle } from '../utils/reportThrottle';
import { getClusterCacheBus } from './clusterCacheBus';
import { registerClusterCache } from './clusterCacheRegistry';
import { previewedFeatureKeys } from './featureMaturity';
import { partnerIdForDevice, partnerIdForOrg } from './partnerTrust';
import { captureException } from './sentry';

export const PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS = 60_000;
export const PARTNER_FEATURE_PREVIEW_CLUSTER_CACHE_NAME = 'partner-feature-previews';

export interface PartnerPreviewGrant {
  key: HiddenFeatureKey;
  reason: string;
  enabledBy: string | null;
  enabledAt: Date;
}

type GrantRow = { featureKey: string; reason: string; enabledBy: string | null; enabledAt: Date };

const GRANT_COLUMNS = {
  featureKey: partnerFeaturePreviews.featureKey,
  reason: partnerFeaturePreviews.reason,
  enabledBy: partnerFeaturePreviews.enabledBy,
  enabledAt: partnerFeaturePreviews.enabledAt
};

/** Hidden and listed as partner-previewable. Reads the list binding at call time. */
function isPreviewableNow(key: string): key is HiddenFeatureKey {
  return isHiddenFeatureKey(key) && PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key);
}

function toGrant(row: GrantRow, key: HiddenFeatureKey): PartnerPreviewGrant {
  return { key, reason: row.reason, enabledBy: row.enabledBy, enabledAt: row.enabledAt };
}

/** Stored rows → grants that still count, in registry order. */
function liveGrants(rows: readonly GrantRow[]): PartnerPreviewGrant[] {
  const byKey = new Map<string, GrantRow>();
  for (const row of rows) if (isPreviewableNow(row.featureKey)) byKey.set(row.featureKey, row);
  const out: PartnerPreviewGrant[] = [];
  for (const key of HIDDEN_FEATURE_KEYS) {
    const row = byKey.get(key);
    if (row) out.push(toGrant(row, key));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cache (raw rows; filtered on every read)
// ---------------------------------------------------------------------------

type CacheEntry = { rows: readonly GrantRow[]; fetchedAt: number };

const cache = new Map<string, CacheEntry>();
type InFlight = { promise: Promise<readonly GrantRow[]>; generation: number };
const inflight = new Map<string, InFlight>();
let generation = 0;
const readFailureThrottle = createReportThrottle(60_000);
const lookupFailureThrottle = createReportThrottle(60_000);

function invalidateLocal(partnerId?: string): void {
  generation += 1;
  if (partnerId === undefined) {
    cache.clear();
    inflight.clear();
  } else {
    cache.delete(partnerId);
    inflight.delete(partnerId);
  }
}

registerClusterCache({
  name: PARTNER_FEATURE_PREVIEW_CLUSTER_CACHE_NAME,
  invalidate: (key?: string) => invalidateLocal(key)
});

/** Drop the local entry (or all) and tell every other API process to do the same. Never throws. */
export function invalidatePartnerFeaturePreviewCache(partnerId?: string): void {
  invalidateLocal(partnerId);
  void getClusterCacheBus().publish(PARTNER_FEATURE_PREVIEW_CLUSTER_CACHE_NAME, partnerId ?? null);
}

function inSystemContext<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

function loadRows(partnerId: string): Promise<readonly GrantRow[]> {
  // async so a synchronous throw on the way in becomes a rejection the caller catches.
  return (async () => inSystemContext(
    () => db.select(GRANT_COLUMNS).from(partnerFeaturePreviews).where(eq(partnerFeaturePreviews.partnerId, partnerId)),
    'partnerFeaturePreviews.read'
  ))();
}

/**
 * Cached grants for one partner, filtered to keys that are hidden and partner-previewable,
 * in registry order. [] on a read failure (reported, not stored). Never throws.
 */
export async function partnerPreviewGrants(partnerId: string): Promise<readonly PartnerPreviewGrant[]> {
  // Nothing can count while the list is empty: skip the read.
  if (PARTNER_PREVIEWABLE_FEATURE_KEYS.length === 0) return [];

  const entry = cache.get(partnerId);
  if (entry && Date.now() - entry.fetchedAt < PARTNER_FEATURE_PREVIEW_CACHE_TTL_MS) return liveGrants(entry.rows);

  let flight = inflight.get(partnerId);
  if (!flight) {
    const promise = loadRows(partnerId);
    const tracked: InFlight = { promise, generation };
    flight = tracked;
    inflight.set(partnerId, tracked);
    void promise.finally(() => {
      if (inflight.get(partnerId) === tracked) inflight.delete(partnerId);
    }).catch(() => undefined);
  }

  let rows: readonly GrantRow[];
  try {
    rows = await flight.promise;
  } catch (err) {
    if (readFailureThrottle.shouldReport(partnerId)) {
      console.error(`[partnerFeaturePreviews] could not read preview grants for partner ${partnerId}; using the server-wide set`, err);
      captureException(err, undefined, { subsystem: 'partnerFeaturePreviews' });
    }
    return [];
  }

  // An invalidate that landed mid-read means these rows may predate the write:
  // return them to this caller, but never store them.
  if (generation === flight.generation) cache.set(partnerId, { rows, fetchedAt: Date.now() });
  return liveGrants(rows);
}

/**
 * previewedFeatureKeys() ∪ the given grants, in registry order. For a caller that already holds
 * a partner's grants and must answer keys consistent with them (one read, one answer).
 */
export function previewKeysForGrants(grants: readonly PartnerPreviewGrant[]): readonly HiddenFeatureKey[] {
  const serverWide = previewedFeatureKeys();
  if (grants.length === 0) return serverWide;
  return effectivePreviewKeys(serverWide, grants.map((g) => g.key), PARTNER_PREVIEWABLE_FEATURE_KEYS);
}

/** previewedFeatureKeys() ∪ the partner's live grants, in registry order. Never throws. */
export async function previewKeysForPartner(partnerId: string | null): Promise<readonly HiddenFeatureKey[]> {
  if (partnerId === null) return previewedFeatureKeys();
  return previewKeysForGrants(await partnerPreviewGrants(partnerId));
}

type PreviewAuth = Pick<AuthContext, 'scope' | 'partnerId'>;

/**
 * The partner whose previews apply to a signed-in caller: `auth.partnerId` for partner and
 * organization scope (an organization session carries its owning partner); null for system
 * scope, which gets the server-wide set unless a handler supplies an organization or device.
 */
export function previewPartnerIdForAuth(auth: PreviewAuth): string | null {
  if (auth.scope !== 'partner' && auth.scope !== 'organization') return null;
  return auth.partnerId ?? null;
}

export function previewKeysForAuth(auth: PreviewAuth): Promise<readonly HiddenFeatureKey[]> {
  return previewKeysForPartner(previewPartnerIdForAuth(auth));
}

async function previewKeysForLookup(
  kind: 'organization' | 'device',
  id: string,
  lookup: (id: string) => Promise<string | null>
): Promise<readonly HiddenFeatureKey[]> {
  if (PARTNER_PREVIEWABLE_FEATURE_KEYS.length === 0) return previewedFeatureKeys();
  let partnerId: string | null;
  try {
    partnerId = await lookup(id);
  } catch (err) {
    // Keyed by kind, not id: during an outage every device would otherwise report on its own.
    if (lookupFailureThrottle.shouldReport(kind)) {
      console.error(`[partnerFeaturePreviews] could not resolve the partner of ${kind} ${id}; using the server-wide set`, err);
      captureException(err, undefined, { subsystem: 'partnerFeaturePreviews' });
    }
    return previewedFeatureKeys();
  }
  return previewKeysForPartner(partnerId);
}

/** The effective set for an organization's owning partner. A null id or a failed lookup gives the server-wide set. */
export function previewKeysForOrg(orgId: string | null): Promise<readonly HiddenFeatureKey[]> {
  if (orgId === null) return Promise.resolve(previewedFeatureKeys());
  return previewKeysForLookup('organization', orgId, partnerIdForOrg);
}

/** The effective set for a device's owning partner. A failed lookup gives the server-wide set. */
export function previewKeysForDevice(deviceId: string): Promise<readonly HiddenFeatureKey[]> {
  return previewKeysForLookup('device', deviceId, partnerIdForDevice);
}

// ---------------------------------------------------------------------------
// Writes (system context; callers own authorization and audit)
// ---------------------------------------------------------------------------

/**
 * Switch `key` on for `partnerId`. Idempotent: the first grant's reason and time stand,
 * and a repeat returns that grant as `before`. Refuses a key that is not partner-previewable.
 * Invalidates the cache after commit.
 */
export async function enablePartnerFeaturePreview(input: {
  partnerId: string;
  key: HiddenFeatureKey;
  reason: string;
  enabledBy: string;
}): Promise<{ before: PartnerPreviewGrant | null }> {
  if (!isPreviewableNow(input.key)) {
    throw new Error(`Feature ${input.key} is not partner-previewable`);
  }
  return inSystemContext(async () => {
    const inserted = await db
      .insert(partnerFeaturePreviews)
      .values({ partnerId: input.partnerId, featureKey: input.key, reason: input.reason, enabledBy: input.enabledBy })
      .onConflictDoNothing({ target: [partnerFeaturePreviews.partnerId, partnerFeaturePreviews.featureKey] })
      .returning(GRANT_COLUMNS);
    let before: PartnerPreviewGrant | null = null;
    if (inserted.length === 0) {
      const [existing] = await db
        .select(GRANT_COLUMNS)
        .from(partnerFeaturePreviews)
        .where(and(eq(partnerFeaturePreviews.partnerId, input.partnerId), eq(partnerFeaturePreviews.featureKey, input.key)))
        .limit(1);
      before = existing ? toGrant(existing, input.key) : null;
    }
    runAfterDbContextCommit('partnerFeaturePreviews.invalidate', () => invalidatePartnerFeaturePreviewCache(input.partnerId));
    return { before };
  }, 'partnerFeaturePreviews.write');
}

/**
 * Switch `key` off for `partnerId` (deletes the row). Accepts any hidden key, so a row whose
 * key is no longer previewable can still be removed. A repeat returns `before: null`.
 * Invalidates the cache after commit.
 */
export async function disablePartnerFeaturePreview(input: {
  partnerId: string;
  key: HiddenFeatureKey;
}): Promise<{ before: PartnerPreviewGrant | null }> {
  return inSystemContext(async () => {
    const [deleted] = await db
      .delete(partnerFeaturePreviews)
      .where(and(eq(partnerFeaturePreviews.partnerId, input.partnerId), eq(partnerFeaturePreviews.featureKey, input.key)))
      .returning(GRANT_COLUMNS);
    runAfterDbContextCommit('partnerFeaturePreviews.invalidate', () => invalidatePartnerFeaturePreviewCache(input.partnerId));
    return { before: deleted ? toGrant(deleted, input.key) : null };
  }, 'partnerFeaturePreviews.write');
}

export function __resetPartnerFeaturePreviewCacheForTests(): void {
  cache.clear();
  inflight.clear();
  generation = 0;
  readFailureThrottle.reset();
  lookupFailureThrottle.reset();
}
