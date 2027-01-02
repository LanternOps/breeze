import { ERROR_CODES } from '@breeze/shared';
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceGroupMemberships, deviceGroups, devices, organizations } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';

/** Partner-owned definitions have no owning organization. */
export function isPartnerOwnedGroup(g: { orgId: string | null }): boolean {
  return g.orgId === null;
}

/**
 * Owner predicate for un-aliased membership/group joins. The scalar subquery
 * keeps this independent of any organizations join in the surrounding query.
 */
export function groupOwnerMatchesMembershipOrg(): SQL {
  return sql`(${deviceGroups.orgId} = ${deviceGroupMemberships.orgId}
    OR (${deviceGroups.orgId} IS NULL AND ${deviceGroups.partnerId} =
      (SELECT ${organizations.partnerId} FROM ${organizations}
       WHERE ${organizations.id} = ${deviceGroupMemberships.orgId})))`;
}

/**
 * Owner predicate for a statement that selects from `devices` and joins
 * `device_groups`: an org group shares the device's org, a partner group
 * belongs to the partner of the device's org. For a caller that selects the
 * devices the shared member reader returned (`executionGroupMembers.ts`). The
 * scalar subquery keeps it independent of any organizations join around it.
 */
export function groupOwnerMatchesDeviceOrg(): SQL {
  return sql`(${deviceGroups.orgId} = ${devices.orgId}
    OR (${deviceGroups.orgId} IS NULL AND ${deviceGroups.partnerId} =
      (SELECT ${organizations.partnerId} FROM ${organizations}
       WHERE ${organizations.id} = ${devices.orgId})))`;
}

/**
 * Which of `ids` name a partner-owned group, ignoring unknown ids and repeats.
 *
 * Why not the caller's RLS: organization-session JWTs carry no partner id
 * (`middleware/auth.ts`), so the SELECT-only partner branch never matches and a
 * request-scoped read returns [] for an org user — the write would then store
 * the id silently.
 *
 * So the read runs in system scope, but is pinned to the CALLER's own
 * partner(s): the context's partner ids plus the partners of its orgs. A group
 * of another partner is filtered out exactly like an unknown id (same []), so
 * the helper is no cross-tenant existence oracle. Only the caller's own ids
 * come back; no row data leaves the query. A system-scope caller (worker) is
 * unconstrained; a call with no ambient context cannot be scoped and returns [].
 */
export async function findPartnerOwnedGroupIds(ids: readonly string[]): Promise<string[]> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return [];
  const ctx = getCurrentDbAccessContext();
  if (!ctx) return [];

  const base = and(inArray(deviceGroups.id, uniqueIds), isNull(deviceGroups.orgId));
  if (ctx.scope === 'system') {
    // Already system-scoped: read straight through (no second pooled connection).
    const rows = await db.select({ id: deviceGroups.id }).from(deviceGroups).where(base);
    return [...new Set(rows.map((row) => row.id))];
  }

  const partnerIds = [...new Set([
    ...(ctx.accessiblePartnerIds ?? []),
    ...(ctx.currentPartnerId ? [ctx.currentPartnerId] : []),
  ])];
  const orgIds = [...new Set([
    ...(ctx.accessibleOrgIds ?? []),
    ...(ctx.orgId ? [ctx.orgId] : []),
  ])];
  if (partnerIds.length === 0 && orgIds.length === 0) return [];

  const ownPartner = or(
    partnerIds.length > 0 ? inArray(deviceGroups.partnerId, partnerIds) : undefined,
    orgIds.length > 0
      ? inArray(
        deviceGroups.partnerId,
        db.select({ partnerId: organizations.partnerId }).from(organizations).where(inArray(organizations.id, orgIds)),
      )
      : undefined,
  );
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    db.select({ id: deviceGroups.id }).from(deviceGroups).where(and(base, ownPartner))));
  return [...new Set(rows.map((row) => row.id))];
}

/**
 * Which of `ids` name a partner-owned group of `partnerId`, ignoring unknown
 * ids, repeats and every other partner's groups.
 *
 * For readers that act for one organization with no caller to pin the lookup
 * to: the saved-filter conversion job (system scope, where the unpinned
 * lookup above would see every partner) and its classification read. The
 * caller passes the organization's own partner, read from that organization's
 * row. A request-scoped caller reads in system scope pinned to that partner,
 * as the lookup above does.
 *
 * A value that is not a UUID names no group (a group NAME saved into a rule,
 * #8760; the filter engine drops it the same way), so it is dropped here
 * instead of raising 22P02 against the uuid column.
 */
export async function findPartnerOwnedGroupIdsOfPartner(ids: readonly string[], partnerId: string): Promise<string[]> {
  const uniqueIds = [...new Set(ids)].filter((id) => PG_UUID_REGEX.test(id));
  if (uniqueIds.length === 0) return [];
  const ctx = getCurrentDbAccessContext();
  if (!ctx) throw new Error('Group filter reference validation requires a database access context');
  const read = () => db.select({ id: deviceGroups.id }).from(deviceGroups)
    .where(and(inArray(deviceGroups.id, uniqueIds), isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId)));
  const rows = ctx.scope === 'system' ? await read() : await runOutsideDbContext(() => withSystemDbAccessContext(read));
  return [...new Set(rows.map((row) => row.id))];
}

/**
 * Which of `ids` any device group holds, whatever its owner.
 *
 * UNSCOPED: the read runs in system scope across ALL owners (every
 * organization and every partner), whatever the caller's scope, and returns
 * existence only (no row data; values that are not UUIDs are never taken).
 *
 * Give it ONLY server-generated ids, never an id taken from a request. With
 * caller-chosen ids it would tell the caller whether a device group exists in
 * another tenant. Its callers pass saved filter ids, which the server
 * generates: the saved-filter conversion's id check (`checkConvertedOrgGroup`,
 * in the job's system scope) and the unconverted list (a request, which
 * reaches it as it reaches `findPartnerOwnedGroupIdsOfPartner` above), so the
 * list, the report and the conversion agree on an id another organization
 * holds.
 */
export async function deviceGroupIdsTakenByAnyOwner(ids: readonly string[]): Promise<Set<string>> {
  const uniqueIds = [...new Set(ids)].filter((id) => PG_UUID_REGEX.test(id));
  if (uniqueIds.length === 0) return new Set();
  const ctx = getCurrentDbAccessContext();
  if (!ctx) throw new Error('Device group id check requires a database access context');
  const read = () => db.select({ id: deviceGroups.id }).from(deviceGroups).where(inArray(deviceGroups.id, uniqueIds));
  const rows = ctx.scope === 'system' ? await read() : await runOutsideDbContext(() => withSystemDbAccessContext(read));
  return new Set(rows.map((row) => row.id));
}

/**
 * The one sentence every target surface answers with when it refuses a
 * partner-wide group. It does not list the surfaces that accept them: that
 * list grows (configuration policies, partner-wide automations, fleet-scope
 * script runs) and a sentence that names it goes stale.
 */
export const PARTNER_GROUP_TARGET_UNSUPPORTED_MESSAGE = 'Partner-wide device groups cannot be used as a target here';

export function partnerGroupTargetRefusal(ids: string[]): {
  error: string; code: 'PARTNER_GROUP_TARGET_UNSUPPORTED'; groupIds: string[];
} {
  return {
    error: `${PARTNER_GROUP_TARGET_UNSUPPORTED_MESSAGE} (${ids.join(', ')})`,
    code: ERROR_CODES.PARTNER_GROUP_TARGET_UNSUPPORTED,
    groupIds: ids,
  };
}

export const PARTNER_GROUP_READ_ONLY_BODY = {
  error: 'Partner-wide device groups are read-only here',
  code: ERROR_CODES.PARTNER_GROUP_READ_ONLY,
};

/**
 * The AI assistant's refusal for any mutation of a partner-wide group. Unlike
 * the REST body it names where the change CAN be made, so the model can relay
 * a next step instead of a dead end: a partner admin with access to all
 * organizations edits or deletes the group on the Device Groups page (All orgs
 * filter); membership is filter-driven and never changed by hand.
 */
export const PARTNER_GROUP_AI_READ_ONLY_BODY = {
  error: 'Partner-wide device groups are read-only for the AI assistant. A partner administrator with access to all organizations can rename, change the filter of, or delete this group in Device Groups → All orgs. Its members come from its filter and cannot be added or removed by hand.',
  code: ERROR_CODES.PARTNER_GROUP_READ_ONLY,
};

export interface GroupOrgMembershipPair {
  groupId: string;
  orgId: string;
}

/** All partner rows precede every advisory lock and every membership write. */
export async function acquirePartnerGroupRowLocks(groupIds: readonly string[]): Promise<void> {
  const ids = [...new Set(groupIds)];
  if (ids.length === 0) return;
  await db.execute(sql`SELECT id FROM device_groups
    WHERE id = ANY(ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::uuid[])
      AND org_id IS NULL AND partner_id IS NOT NULL
    ORDER BY id FOR KEY SHARE`);
}

/**
 * Every distinct (group, org) key of `pairs`, as PostgreSQL's signed 64-bit
 * hash. Org-owned and partner-owned groups share this key space: a group id
 * names one group whatever its owner.
 */
function membershipLockKeys(pairs: readonly GroupOrgMembershipPair[]): SQL {
  const unique = new Map(pairs.map((pair) => [`${pair.groupId}:${pair.orgId}`, pair]));
  const values = [...unique.values()].map(({ groupId, orgId }) => sql`(${groupId}::uuid, ${orgId}::uuid)`);
  return sql`SELECT DISTINCT hashtextextended(
    'device_group_membership:' || group_id::text || ':' || org_id::text, 0) AS key
    FROM (VALUES ${sql.join(values, sql`, `)}) AS pairs(group_id, org_id)`;
}

/**
 * Takes the (group, org) membership keys of `pairs` in ONE statement, in
 * ascending signed bigint order, the order every holder of more than one key
 * uses (#13917). The lock call sits in the output list of a query ordered by
 * the key, so PostgreSQL evaluates it row by row after the sort: a waiter
 * holds exactly the keys below the one it waits for.
 *
 * Per-device writers hold the keys of their candidate groups shared, so they
 * commute. A whole-group writer holds its groups' keys exclusively: a
 * partner-wide group's evaluation ONE key; an org group save the keys of the
 * saved group and the groups that reference it, all taken in this one call.
 * Compute and acquire the complete set before touching memberships, logs or
 * devices, and never after an export lock.
 */
export async function acquireGroupOrgMembershipLocks(
  pairs: readonly GroupOrgMembershipPair[],
  mode: 'shared' | 'exclusive',
): Promise<void> {
  if (pairs.length === 0) return;
  const lock = mode === 'shared' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await db.execute(sql`SELECT ${lock}(keys.key) FROM (${membershipLockKeys(pairs)}) AS keys ORDER BY keys.key`);
}

/**
 * The exclusive keys of `pairs` without waiting: true when this transaction
 * now holds every one of them. On false some may be held; the caller rolls
 * back. For a writer that already holds a lock a key holder may wait on.
 */
export async function tryAcquireGroupOrgMembershipLocksExclusive(
  pairs: readonly GroupOrgMembershipPair[],
): Promise<boolean> {
  return tryAcquireGroupOrgMembershipLocks(pairs, sql`pg_try_advisory_xact_lock`);
}

/**
 * The shared keys of `pairs` without waiting, for a per-device job that
 * already holds keys and learns of more groups after its read phase
 * (deviceMembershipReferences.ts): it cannot wait for them in key order, so a
 * miss means a writer holds one exclusively and the job rolls back and retries.
 * True when this transaction now holds every one; on false some may be held.
 */
export async function tryAcquireGroupOrgMembershipLocksShared(
  pairs: readonly GroupOrgMembershipPair[],
): Promise<boolean> {
  return tryAcquireGroupOrgMembershipLocks(pairs, sql`pg_try_advisory_xact_lock_shared`);
}

async function tryAcquireGroupOrgMembershipLocks(pairs: readonly GroupOrgMembershipPair[], lock: SQL): Promise<boolean> {
  if (pairs.length === 0) return true;
  const [row] = await db.execute<{ locked: boolean }>(sql`SELECT coalesce(bool_and(attempts.locked), true) AS locked
    FROM (SELECT ${lock}(keys.key) AS locked FROM (${membershipLockKeys(pairs)}) AS keys ORDER BY keys.key) AS attempts`);
  return row?.locked === true;
}

/**
 * Match org-move/merge order: export admission must precede membership rows.
 * Every membership writer takes it before its first membership write, so two
 * writers never hold a row the other is waiting to write. `executor` is the
 * caller's transaction or savepoint when it has one.
 */
export async function acquireMembershipExportOrgLock(
  orgId: string,
  executor: { execute(query: SQL): Promise<unknown> } = db,
): Promise<void> {
  await executor.execute(sql`SELECT public.breeze_partner_export_lock_orgs_exclusive(ARRAY[${orgId}]::uuid[])`);
}

/** Resolve only the caller's own organization under its existing RLS context. */
export async function resolveOrgSessionPartnerId(orgId: string): Promise<string | null> {
  const [org] = await db.select({ partnerId: organizations.partnerId }).from(organizations)
    .where(eq(organizations.id, orgId)).limit(1);
  return org?.partnerId ?? null;
}

export type OrgSessionPartnerGroupRow = Pick<typeof deviceGroups.$inferSelect,
  'id' | 'partnerId' | 'name' | 'type' | 'createdAt' | 'updatedAt'>;

/**
 * OD5 read view only. Callers resolve partnerId from their own org first.
 * Filters and evaluation metadata never leave the database in this projection.
 */
export async function readPartnerGroupsForOrgSession(
  partnerId: string, opts: { groupId?: string },
): Promise<OrgSessionPartnerGroupRow[]> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() => db.select({
    id: deviceGroups.id, partnerId: deviceGroups.partnerId, name: deviceGroups.name,
    type: deviceGroups.type, createdAt: deviceGroups.createdAt, updatedAt: deviceGroups.updatedAt,
  }).from(deviceGroups).where(and(
    isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId),
    opts.groupId ? eq(deviceGroups.id, opts.groupId) : undefined,
  ))));
}
