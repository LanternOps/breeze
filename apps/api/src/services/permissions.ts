import { db, getCurrentDbAccessContext, runAfterDbContextExit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { partnerUsers, organizationUsers, users } from '../db/schema';
import { eq, and } from 'drizzle-orm';
import { getRedis } from './redis';
import { PERMISSION_GRANTS } from '@breeze/shared';
import { permissionGrantMatches } from './permissionMatching';
import { normalizeSiteAllowlist } from './siteAllowlist';
import { getRolePermissionGrants } from './roleInheritance';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  PERMISSIONS_EPOCH_RECHECK_MS,
  forgetPermissionsEpoch,
  notePermissionsEpoch,
  seenPermissionsEpoch,
} from './permissionsEpochSeen';

/**
 * Request-scoped "never serve this user's permissions from cache". Used for a
 * partner service principal's MCP request (middleware/
 * partnerServicePrincipalMcpAuth.ts): its owner gate
 * (services/partnerServicePrincipalOwnerAuthority.ts) reads permissions
 * uncached, and every per-tool check later in the SAME request
 * (aiGuardrails.checkPermissionRequirements and the tools' own
 * getUserPermissions(auth.user.id) reads) must see that same fresh state, not
 * an in-process entry that a lost cross-process invalidation left stale. The
 * fresh result is written back to the cache, which also heals the stale entry.
 */
const uncachedPermissionsFor = new AsyncLocalStorage<{ userId: string }>();

export function runWithUncachedPermissionsFor<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return uncachedPermissionsFor.run({ userId }, fn);
}

export interface Permission {
  resource: string;
  action: string;
}

export interface UserPermissions {
  permissions: Permission[];
  partnerId: string | null;
  orgId: string | null;
  roleId: string;
  scope: 'system' | 'partner' | 'organization';
  orgAccess?: 'all' | 'selected' | 'none';
  allowedOrgIds?: string[];
  allowedSiteIds?: string[];
}

type PermissionCacheVersions = {
  globalVersion: string;
  userVersion: string;
};

type PermissionCacheEntry = {
  userPerms: UserPermissions;
  expiresAt: number;
  versions: PermissionCacheVersions | null;
  /** `users.permissions_epoch` read before the entry was loaded; null when it was not known. */
  permissionsEpoch: number | null;
  /** When the entry was loaded, or last compared with the epoch. */
  checkedAt: number;
};

// Local hot cache. Two versions guard an entry. The Redis counters tell the
// other processes at once, but such a message can be lost. The permissions epoch
// is durable: a request of the user brings its current value along
// (permissionsEpochSeen.ts), and an entry nobody compared for
// PERMISSIONS_EPOCH_RECHECK_MS is compared before it is used again.
const permissionCache = new Map<string, PermissionCacheEntry>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const PERMISSION_CACHE_GLOBAL_VERSION_KEY = 'permission-cache:version';
const PERMISSION_CACHE_USER_VERSION_PREFIX = 'permission-cache:user-version:';

function userPermissionVersionKey(userId: string): string {
  return `${PERMISSION_CACHE_USER_VERSION_PREFIX}${userId}`;
}

async function getPermissionCacheVersions(userId: string): Promise<PermissionCacheVersions | null> {
  const redis = getRedis();
  if (!redis) return null;

  try {
    const [globalVersion, userVersion] = await redis.mget(
      PERMISSION_CACHE_GLOBAL_VERSION_KEY,
      userPermissionVersionKey(userId),
    );
    return {
      globalVersion: globalVersion ?? '0',
      userVersion: userVersion ?? '0',
    };
  } catch (error) {
    console.error('[permissions] Redis permission-cache version read failed:', error);
    return null;
  }
}

/** Shared invalidation generation for private, permission-bound cursors. Null fails closed. */
export async function getPermissionAuthorityVersion(userId: string): Promise<string | null> {
  const versions = await getPermissionCacheVersions(userId);
  return versions ? JSON.stringify([versions.globalVersion, versions.userVersion]) : null;
}

function cacheVersionsMatch(
  cached: PermissionCacheVersions | null,
  current: PermissionCacheVersions | null,
): boolean {
  if (!cached || !current) return cached === current;
  return cached.globalVersion === current.globalVersion
    && cached.userVersion === current.userVersion;
}

/** One primary-key read in system scope: the epoch is a property of the identity, not tenant data. */
async function readPermissionsEpoch(userId: string): Promise<number | null> {
  const read = async (): Promise<number | null> => {
    const [row] = await db
      .select({ permissionsEpoch: users.permissionsEpoch })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return typeof row?.permissionsEpoch === 'number' ? row.permissionsEpoch : null;
  };
  const epoch = getCurrentDbAccessContext()?.scope === 'system'
    ? await read()
    : await runOutsideDbContext(() => withSystemDbAccessContext(read));
  notePermissionsEpoch(userId, epoch);
  return epoch;
}

/** Whether the entry still matches the durable version. Reads Postgres only when nobody has lately. */
async function matchesPermissionsEpoch(userId: string, entry: PermissionCacheEntry): Promise<boolean> {
  const seen = seenPermissionsEpoch(userId);
  if (seen && seen.at >= entry.checkedAt) {
    if (entry.permissionsEpoch !== seen.epoch) return false;
    entry.checkedAt = seen.at;
  }
  if (Date.now() - entry.checkedAt <= PERMISSIONS_EPOCH_RECHECK_MS) return true;

  const live = await readPermissionsEpoch(userId);
  if (live === null || entry.permissionsEpoch !== live) return false;
  entry.checkedAt = Date.now();
  return true;
}

async function bumpSharedPermissionCacheVersion(userId?: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;

  const key = userId
    ? userPermissionVersionKey(userId)
    : PERMISSION_CACHE_GLOBAL_VERSION_KEY;

  try {
    await redis.incr(key);
  } catch (error) {
    console.error('[permissions] Redis permission-cache invalidation failed:', error);
  }
}

/**
 * The synthetic role id reported for a platform admin on a system-scope token.
 * Deliberately not a UUID: there is no `roles` row behind it — the grant is the
 * platform-admin flag itself, not a role assignment.
 */
export const PLATFORM_ADMIN_ROLE_ID = 'platform-admin';

/** Wildcard grant. Matched by permissionGrantMatches on both axes. */
const PLATFORM_ADMIN_GRANTS: Permission[] = [{ resource: '*', action: '*' }];

/**
 * #5733 — resolve permissions for the LOGIN-PRODUCED system-scope shape:
 * `scope: 'system'` with NEITHER partnerId NOR orgId on the token.
 *
 * Login mints system scope ONLY for a user with no partner_users and no
 * organization_users row (routes/auth/helpers.ts resolveCurrentUserTokenContext),
 * so the membership-keyed resolver below had nothing to look up: it returned
 * null and requirePermission answered 403 "No permissions found" on EVERY
 * requirePermission-gated route that also admits requireScope(... 'system').
 * Those system branches were unreachable in production.
 *
 * A system-scope token that DOES carry a partnerId or orgId is deliberately
 * excluded: per the #5071 contract, when such a token has a membership the
 * membership's grants still govern, so it falls through to the membership
 * resolver below exactly as before this fix (pinned by
 * siteAggregateScope.integration.test.ts RMM-QA-221). Widening the bypass to
 * that shape would let a platform admin's no-read partner role read anyway.
 *
 * The grant is authorised by a LIVE `users.is_platform_admin` read, never by
 * the token's own `scope` claim — authMiddleware's SR2-02 check does the same
 * thing one layer up, and this must hold for any caller that reaches
 * getUserPermissions without it. A non-platform-admin system token still
 * resolves to null → 403, unchanged.
 *
 * Deliberately NOT cached: a demotion must take effect on the next request
 * rather than after the 5-minute permission-cache TTL. It is one PK-keyed read.
 *
 * `users` is FORCE-RLS and dual-axis, so a context that cannot see the row
 * would filter it to 0 rows and fail a live platform admin closed. Resolving
 * an identity flag is not a tenant-data question — escalate to a fresh system
 * transaction when the ambient context is not already system-scoped, and
 * runOutsideDbContext FIRST (withDbAccessContext no-ops while a context is
 * active, so the reverse order silently keeps the narrower context). The read
 * is equality-keyed on the caller's own userId, so the escalation can only
 * surface that one pinned row.
 */
async function resolveSystemScopePermissions(userId: string): Promise<UserPermissions | null> {
  const readIsPlatformAdmin = async (): Promise<boolean> => {
    const [row] = await db
      .select({ isPlatformAdmin: users.isPlatformAdmin })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.isPlatformAdmin === true;
  };

  const ambient = getCurrentDbAccessContext();
  const isPlatformAdmin = ambient?.scope === 'system'
    ? await readIsPlatformAdmin()
    : await runOutsideDbContext(() => withSystemDbAccessContext(readIsPlatformAdmin));

  if (!isPlatformAdmin) {
    // Mirrors authMiddleware's SR2-02 rejection log (`system_scope_demoted`),
    // which covers the same condition one layer up. Reaching THIS branch means
    // the demotion landed inside the request — between authMiddleware's live
    // read and this one — so it is a narrow TOCTOU race that deserves the same
    // diagnostic trail rather than a silent 403.
    console.warn('[permissions] denied system-scope token', {
      reason: 'system_scope_not_platform_admin',
      userId,
    });
    return null;
  }

  return {
    permissions: PLATFORM_ADMIN_GRANTS.map((grant) => ({ ...grant })),
    partnerId: null,
    orgId: null,
    roleId: PLATFORM_ADMIN_ROLE_ID,
    scope: 'system',
  };
}

export async function getUserPermissions(
  userId: string,
  context: { partnerId?: string; orgId?: string; scope?: 'system' | 'partner' | 'organization' },
  options?: { bypassCache?: boolean },
): Promise<UserPermissions | null> {
  // #5733 — the login-produced system shape carries no partnerId/orgId to key a
  // membership read on. Handled entirely by the platform-admin branch, ahead of
  // the cache: the grant is re-derived from the live users row on every call
  // (see the helper's note). A system token that DOES carry an axis keeps the
  // membership-resolved answer — see the helper's doc comment (#5071).
  if (context.scope === 'system' && !context.partnerId && !context.orgId) {
    return resolveSystemScopePermissions(userId);
  }

  const cacheKey = userId + ':' + (context.partnerId || '') + ':' + (context.orgId || '');
  // #12956 W03b (B6): an uncached read touches no cache metadata at all. Its
  // caller (the unattended claim) holds the kill row's share lock, so a slow
  // or failing Redis must not stand between it and the database answer.
  const bypassCache = options?.bypassCache === true;
  const versions = bypassCache ? null : await getPermissionCacheVersions(userId);
  const cached = bypassCache ? undefined : permissionCache.get(cacheKey);

  const forceFresh = uncachedPermissionsFor.getStore()?.userId === userId;
  if (
    !bypassCache
    && !forceFresh
    && cached
    && cached.expiresAt > Date.now()
    && cacheVersionsMatch(cached.versions, versions)
    && await matchesPermissionsEpoch(userId, cached)
  ) {
    return cached.userPerms;
  }
  // Taken before the reads below: a change that commits between them makes the
  // entry look older than it is, never newer.
  const loadedAt = Date.now();
  const seen = seenPermissionsEpoch(userId);
  const permissionsEpoch = seen && loadedAt - seen.at <= PERMISSIONS_EPOCH_RECHECK_MS ? seen.epoch : null;

  // The membership/role reads below hit RLS-protected tables (organization_users,
  // partner_users, role_permissions). If they run under a context that can't SEE the
  // role row, forced RLS silently filters them to 0 rows → a spurious `null`
  // (→ 403 / "no role assigned") instead of the real permission set. Resolving a
  // user's role is an IDENTITY question, not a tenant-data one, so it must not be
  // filtered by the request's tenant visibility. Two failure classes:
  //   - #1375/#1448: NO ambient context (contextless pay-link route) → bare breeze_app
  //     pool, RLS denies, cold-cache 403.
  //   - #2019: a NARROWER ambient context — an org-scoped MCP/API-key request runs
  //     inside withDbAccessContext with scope='organization' + accessiblePartnerIds=[]
  //     (apiKeyAuth withholds partner-axis visibility from manual keys). A Partner
  //     Admin's role lives in partner_users (FORCE-RLS gated by
  //     breeze_has_partner_access() → false for an empty partner allowlist) → the role
  //     row is filtered to 0 rows → every tools/call dies "no role assigned".
  //
  // Fix: resolve each axis under a context that can read it, escalating to a fresh
  // system transaction ONLY for the axis the ambient context is blind to. `canSee`
  // mirrors breeze_has_org_access / breeze_has_partner_access exactly, so an allowlist
  // hit ⇒ RLS returns the row (reuse the ambient txn — zero extra connection); a miss
  // (or no ambient context) ⇒ escalate. Because the reads are equality-keyed by the
  // explicit userId + orgId/partnerId args, a system-scope read can only surface that
  // one pinned row or nothing — never another user's/tenant's row — so over-escalation
  // is at worst a perf miss, never a leak. Escalation runs only on a cache MISS, and
  // only for the blind axis: org-members and same-tenant callers keep reusing their
  // request transaction (no extra pooled connection on the hot path — the #1105 class).
  //
  // withDbAccessContext early-returns (no-op) when a context is already active, so
  // withSystemDbAccessContext alone can't widen a narrower ambient context — we must
  // runOutsideDbContext FIRST to exit it, then open a fresh system-scoped transaction.
  const ambient = getCurrentDbAccessContext();
  const canSee = (axis: 'org' | 'partner', id: string): boolean => {
    if (!ambient) return false; // contextless → must escalate
    if (ambient.scope === 'system') return true; // system reads every row
    const ids = axis === 'org' ? ambient.accessibleOrgIds : ambient.accessiblePartnerIds;
    return ids?.includes(id) ?? false;
  };
  const runForAxis = <T>(visible: boolean, fn: () => Promise<T>): Promise<T> =>
    visible ? fn() : runOutsideDbContext(() => withSystemDbAccessContext(fn));

  const buildPerms = async (
    roleId: string,
    scope: 'partner' | 'organization',
    extra: Pick<UserPermissions, 'orgAccess' | 'allowedOrgIds' | 'allowedSiteIds'>,
  ): Promise<UserPermissions> => {
    // #9600: a role grants its own rows plus its "Inherit From" ancestors'.
    // The walk is cycle-safe, depth-bounded and refuses any ancestor outside
    // the role's own scope and tenant (services/roleInheritance.ts). It runs
    // inside runForAxis, under the same context that just read the
    // membership, so it can see the member's role; a role that is not
    // visible there reads its own rows only, as before inheritance.
    const rolePerms = await getRolePermissionGrants(roleId);
    return {
      permissions: rolePerms,
      partnerId: context.partnerId || null,
      orgId: context.orgId || null,
      roleId,
      scope,
      ...extra,
    };
  };

  // Org-axis first (org membership takes precedence over partner membership).
  const resolveOrgAxis = async (): Promise<UserPermissions | null> => {
    const [orgUser] = await db
      .select()
      .from(organizationUsers)
      .where(and(eq(organizationUsers.userId, userId), eq(organizationUsers.orgId, context.orgId!)))
      .limit(1);
    // No membership row, or one without a usable role, means "nothing on this
    // axis" — fall through to the partner axis (mirrors the original
    // `if (orgUser) roleId = ...; if (!roleId && partnerId) ...` precedence).
    if (!orgUser?.roleId) return null;
    return buildPerms(orgUser.roleId, 'organization', {
      allowedSiteIds: orgUser.siteIds || undefined,
    });
  };

  const resolvePartnerAxis = async (): Promise<UserPermissions | null> => {
    const [partnerUser] = await db
      .select()
      .from(partnerUsers)
      .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, context.partnerId!)))
      .limit(1);
    if (!partnerUser?.roleId) return null;
    return buildPerms(partnerUser.roleId, 'partner', {
      orgAccess: partnerUser.orgAccess,
      allowedOrgIds: partnerUser.orgIds || undefined,
    });
  };

  let userPerms: UserPermissions | null = null;
  if (context.orgId) {
    userPerms = await runForAxis(canSee('org', context.orgId), resolveOrgAxis);
  }
  if (!userPerms && context.partnerId) {
    userPerms = await runForAxis(canSee('partner', context.partnerId), resolvePartnerAxis);
  }

  if (!userPerms) {
    return null;
  }

  // Cache the result
  if (!options?.bypassCache) {
    permissionCache.set(cacheKey, {
      userPerms,
      expiresAt: Date.now() + CACHE_TTL,
      versions,
      permissionsEpoch,
      checkedAt: loadedAt,
    });
  }

  return userPerms;
}

export function hasPermission(
  userPerms: UserPermissions,
  resource: string,
  action: string
): boolean {
  return userPerms.permissions.some(
    p => permissionGrantMatches(p, resource, action)
  );
}

// Gates who may decide (approve/deny) a pending action-intent approval
// (§4, 2026-07-18-action-intents-approval-layer-design.md). `userPerms` is
// already resolved per-org/per-partner by getUserPermissions(userId, {orgId})
// — mirrors every other hasPermission(userPerms, resource, action) call site
// (e.g. aiToolsTicketing.ts) — so this helper does not take a separate orgId;
// callers resolve org-scoped perms first, same as the rest of the module.
export function userCanDecideApprovals(userPerms: UserPermissions): boolean {
  return hasPermission(userPerms, PERMISSIONS.APPROVALS_DECIDE.resource, PERMISSIONS.APPROVALS_DECIDE.action);
}

export function canAccessOrg(
  userPerms: UserPermissions,
  orgId: string
): boolean {
  // Organization users can only access their own org
  if (userPerms.scope === 'organization') {
    return userPerms.orgId === orgId;
  }

  // Partner users depend on orgAccess setting
  if (userPerms.scope === 'partner') {
    if (userPerms.orgAccess === 'all') return true;
    if (userPerms.orgAccess === 'none') return false;
    if (userPerms.orgAccess === 'selected') {
      return userPerms.allowedOrgIds?.includes(orgId) || false;
    }
  }

  // System scope has full access
  return true;
}

export function canAccessSite(
  userPerms: Pick<UserPermissions, 'allowedSiteIds'>,
  siteId: string
): boolean {
  // undefined = unrestricted; a malformed (non-array) allowlist fails closed (#6790).
  const allowed = normalizeSiteAllowlist(userPerms.allowedSiteIds);
  if (allowed === undefined) return true;

  return allowed.includes(siteId);
}

/**
 * Called after a user's permission authority may have changed (Wisp W02: the
 * grant lifecycle re-evaluates that user's delegation grants). Registered at
 * boot; see onPermissionAuthorityChanged.
 */
export type PermissionChangeListener = (userId: string) => Promise<void>;

const permissionChangeListeners = new Set<PermissionChangeListener>();

/**
 * Subscribe to per-user authority changes. Every status change, role
 * assignment, org-access change and role-permission edit already passes
 * through `clearPermissionCache(userId)`, so that is the one choke point.
 * Returns the unsubscribe handle.
 */
export function onPermissionAuthorityChanged(listener: PermissionChangeListener): () => void {
  permissionChangeListeners.add(listener);
  return () => {
    permissionChangeListeners.delete(listener);
  };
}

async function runPermissionChangeListeners(userId: string): Promise<void> {
  await Promise.all([...permissionChangeListeners].map(async (listener) => {
    try {
      await listener(userId);
    } catch (err) {
      // A listener must never break the caller's permission change.
      console.error(`[permissions] permission-change listener failed for user ${userId}:`, err);
    }
  }));
}

function notifyPermissionAuthorityChanged(userId: string): Promise<void> | void {
  if (permissionChangeListeners.size === 0) return;
  // Inside a request/worker transaction the change is not committed yet, so a
  // listener reading in its own (system) context would see the OLD state.
  // Defer until the outermost transaction settles; outside any context run now.
  if (getCurrentDbAccessContext()) {
    runAfterDbContextExit('permission-authority-changed', () => runPermissionChangeListeners(userId));
    return;
  }
  return runPermissionChangeListeners(userId);
}

export async function clearPermissionCache(userId?: string): Promise<void> {
  if (userId) {
    // Clear all entries for this user
    for (const key of permissionCache.keys()) {
      if (key.startsWith(userId + ':')) {
        permissionCache.delete(key);
      }
    }
  } else {
    permissionCache.clear();
  }
  forgetPermissionsEpoch(userId);

  await bumpSharedPermissionCacheVersion(userId);
  if (userId) await notifyPermissionAuthorityChanged(userId);
}

// Built-in system permissions. The registry itself lives in @breeze/shared (as
// PERMISSION_GRANTS) so the web UI can type its gate literals against the same
// closed set; aliased here as PERMISSIONS so existing call sites are unchanged.
export const PERMISSIONS = PERMISSION_GRANTS;

export function permissionKey(permission: Permission): string {
  return `${permission.resource}:${permission.action}`;
}

export const KNOWN_PERMISSIONS = Object.freeze(
  Object.values(PERMISSIONS) as Permission[],
);

export const KNOWN_PERMISSION_KEYS = Object.freeze(
  KNOWN_PERMISSIONS.map(permissionKey),
);

export const ASSIGNABLE_PERMISSIONS = Object.freeze(
  KNOWN_PERMISSIONS.filter((permission) => permission.resource !== '*' && permission.action !== '*'),
);

export const ASSIGNABLE_PERMISSION_KEYS = Object.freeze(
  ASSIGNABLE_PERMISSIONS.map(permissionKey),
);

const KNOWN_PERMISSION_KEY_SET = new Set(KNOWN_PERMISSION_KEYS);
const ASSIGNABLE_PERMISSION_KEY_SET = new Set(ASSIGNABLE_PERMISSION_KEYS);

export function isKnownPermission(permission: Permission): boolean {
  return KNOWN_PERMISSION_KEY_SET.has(permissionKey(permission));
}

export function isAssignablePermission(permission: Permission): boolean {
  return ASSIGNABLE_PERMISSION_KEY_SET.has(permissionKey(permission));
}
