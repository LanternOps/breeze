/**
 * The device groups the signed-in user shows on their dashboard (#13139),
 * stored at `users.preferences.dashboardGroups` (`{ v: 1, groupIds }`). These
 * routes are the only writers of that key: `PATCH /users/me` drops it.
 *
 * | Route | Answer |
 * |---|---|
 * | GET  `/me/preferences/dashboard-groups` | `{ data: DashboardGroup[] }`, stored order, readable groups only; writes nothing |
 * | PUT  `/me/preferences/dashboard-groups/:groupId` | `{ data: { groupIds } }`; 404 DEVICE_GROUP_NOT_FOUND, 409 DASHBOARD_GROUPS_LIMIT, 400 PREFERENCES_TOO_LARGE |
 * | DELETE `/me/preferences/dashboard-groups/:groupId` | `{ data: { groupIds } }`; idempotent, reads no group |
 *
 * "Readable" is what the device list applies to a named group
 * (`readableGroupIds`), so a group shown here is one whose Devices list the
 * user can open. A stored group the user can no longer read is left out of the
 * read, without an error, and a PUT removes it in the same statement.
 *
 * Every write is one `UPDATE` of the caller's row whose new value is computed
 * from that row (`services/userPreferencesSql.ts`), so concurrent writers to
 * this key or to other keys do not overwrite each other.
 *
 * Mounted under `/users` BEFORE `userRoutes`, so the partner user-management
 * gate there does not apply. The row written is always `auth.user.id`.
 */
import { Hono, type Context } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  dashboardGroupsPreferenceSchema,
  ERROR_CODES,
  MAX_DASHBOARD_GROUPS,
  type DashboardGroup,
} from '@breeze/shared';
import { db } from '../db';
import { deviceGroups, users } from '../db/schema';
import { jsonError } from '../lib/jsonError';
import { zValidator } from '../lib/validation';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { readableGroupIds } from '../services/deviceListQuery/groups';
import { redactsPartnerGroup } from '../services/deviceGroupReadAccess';
import { groupEvaluationState } from '../services/deviceGroupEvaluationState';
import {
  dashboardGroupsWithinCap,
  preferencesWithDashboardGroups,
  preferencesWithinCap,
} from '../services/userPreferencesSql';

export const userDashboardGroupRoutes = new Hono();

const PATH = '/me/preferences/dashboard-groups';
const paramSchema = z.object({ groupId: z.string().guid() });

// authMiddleware is attached per route: a router-wide `use('*')` mounted at
// `/users` would also run for every route of `userRoutes`. A group the user
// cannot list devices for is of no use on the dashboard, so every route asks
// for the device list's own scope and permission (`devices/queryCounts.ts`).
const gates = [
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
] as const;

function caller(c: Context) {
  return {
    auth: c.get('auth') as AuthContext,
    permissions: c.get('permissions') as UserPermissions | undefined,
  };
}

/** The stored ids, lower-cased; a value the schema refuses reads as none. `null` when the row is missing. */
async function storedGroupIds(userId: string): Promise<string[] | null> {
  const [row] = await db.select({ preferences: users.preferences }).from(users).where(eq(users.id, userId));
  if (!row) return null;
  const prefs = row.preferences;
  const value = prefs !== null && typeof prefs === 'object' && !Array.isArray(prefs)
    ? (prefs as Record<string, unknown>).dashboardGroups
    : undefined;
  const parsed = dashboardGroupsPreferenceSchema.safeParse(value);
  return parsed.success ? parsed.data.groupIds.map((id) => id.toLowerCase()) : [];
}

const storedIdsColumn = sql<string[]>`${users.preferences} -> 'dashboardGroups' -> 'groupIds'`;

userDashboardGroupRoutes.get(PATH, ...gates, async (c) => {
  const { auth, permissions } = caller(c);
  const ids = await storedGroupIds(auth.user.id);
  if (ids === null) return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  const readable = await readableGroupIds(db, auth, permissions, ids);
  const shown = ids.filter((id) => readable.has(id));
  if (shown.length === 0) return c.json({ data: [] satisfies DashboardGroup[] });

  const rows = await db
    .select({
      id: deviceGroups.id,
      name: deviceGroups.name,
      orgId: deviceGroups.orgId,
      siteId: deviceGroups.siteId,
      type: deviceGroups.type,
      filterConditions: deviceGroups.filterConditions,
      filterRevision: deviceGroups.filterRevision,
      evaluatedRevision: deviceGroups.evaluatedRevision,
      evaluatedAt: deviceGroups.evaluatedAt,
      evaluationFailedOrgs: deviceGroups.evaluationFailedOrgs,
      evaluationFailedAt: deviceGroups.evaluationFailedAt,
    })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, shown));
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));

  const data: DashboardGroup[] = [];
  for (const id of shown) {
    const row = byId.get(id);
    // Deleted between the two reads: left out like any unreadable group.
    if (!row) continue;
    data.push({
      id: row.id,
      name: row.name,
      ownerScope: row.orgId === null ? 'partner' : 'organization',
      orgId: row.orgId,
      siteId: row.siteId,
      type: row.type,
      evaluation: redactsPartnerGroup(row, auth) ? null : groupEvaluationState(row),
    });
  }
  return c.json({ data });
});

userDashboardGroupRoutes.put(PATH + '/:groupId', ...gates, zValidator('param', paramSchema), async (c) => {
  const { auth, permissions } = caller(c);
  const groupId = c.req.valid('param').groupId.toLowerCase();
  const stored = (await storedGroupIds(auth.user.id)) ?? [];
  const readable = await readableGroupIds(db, auth, permissions, [...new Set([groupId, ...stored])]);
  if (!readable.has(groupId)) {
    return jsonError(c, 404, ERROR_CODES.DEVICE_GROUP_NOT_FOUND, 'Device group not found');
  }

  // A stored group the user can no longer read does not hold a slot.
  const remove = stored.filter((id) => !readable.has(id));
  const next = preferencesWithDashboardGroups({ add: groupId, remove });
  const groupsFit = dashboardGroupsWithinCap(next);
  const bytesFit = preferencesWithinCap(next);
  // A refused write is explained by the same conditions, evaluated on the row
  // as it is now. When neither refuses it, another write changed the row in
  // between, and the write is tried once more.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [updated] = await db
      .update(users)
      .set({ preferences: next })
      .where(and(eq(users.id, auth.user.id), bytesFit, groupsFit))
      .returning({ groupIds: storedIdsColumn });
    if (updated) return c.json({ data: { groupIds: updated.groupIds } });

    const [refused] = await db
      .select({ groupsFit: sql<boolean>`${groupsFit}`, bytesFit: sql<boolean>`${bytesFit}` })
      .from(users)
      .where(eq(users.id, auth.user.id));
    if (!refused) return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
    if (!refused.groupsFit) {
      return jsonError(c, 409, ERROR_CODES.DASHBOARD_GROUPS_LIMIT, `Your dashboard shows up to ${MAX_DASHBOARD_GROUPS} device groups. Remove one first.`);
    }
    if (!refused.bytesFit) {
      return jsonError(c, 400, ERROR_CODES.PREFERENCES_TOO_LARGE, 'preferences payload too large (64KB max)');
    }
  }
  throw new Error('dashboard group write was refused twice by a row that fits both caps');
});

userDashboardGroupRoutes.delete(PATH + '/:groupId', ...gates, zValidator('param', paramSchema), async (c) => {
  const { auth } = caller(c);
  const groupId = c.req.valid('param').groupId.toLowerCase();
  const [updated] = await db
    .update(users)
    .set({ preferences: preferencesWithDashboardGroups({ remove: [groupId] }) })
    .where(eq(users.id, auth.user.id))
    .returning({ groupIds: storedIdsColumn });
  if (!updated) return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  return c.json({ data: { groupIds: updated.groupIds } });
});
