/**
 * `POST /groups/execution-verdicts`: what an execution feature does with each
 * chosen device group, for a target picker to show before a save (feature
 * #13824, contract C1). The answer comes from the execution-target judge the
 * execution paths use (`resolveExecutionSafeGroupIds`, which calls
 * `judgeGroupGraph` once for every requested group), read in the caller's DB
 * context with the whole-group member check.
 *
 * Mounted by `routes/groups.ts` (before `/:id`), behind its `authMiddleware`.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { and, inArray, sql } from 'drizzle-orm';
import {
  MAX_GROUP_EXECUTION_VERDICT_IDS,
  type GroupExecutionSummary,
  type GroupExecutionVerdict,
} from '@breeze/shared';
import { db } from '../db';
import { deviceGroupMemberships, deviceGroups } from '../db/schema';
import { requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { zValidator } from '../lib/validation';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { canReadGroup, memberOrgCondition } from '../services/deviceGroupReadAccess';
import { groupSiteAllowed } from '../services/groupSiteAccess';
import { resolveExecutionSafeGroupIds, type RefusedExecutionGroup } from '../services/executionTargetGating';
import { refusalDisclosureFor, shownRefusal, type RefusalDisclosure } from '../services/groupRefusalDisclosure';
import { policyAssignmentEffect } from '../services/configPolicyGroupGating';

export const groupsExecutionRoutes = new Hono();

const requireGroupRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);

export const executionVerdictsBodySchema = z.object({
  groupIds: z.array(z.string().guid()).min(1).max(MAX_GROUP_EXECUTION_VERDICT_IDS),
  policyId: z.string().guid().optional(),
});

/** A group the caller cannot read, or that does not exist: the same answer, so nothing says which. */
const UNAVAILABLE: GroupExecutionSummary = { source: 'refused', reason: 'unavailable', memberCount: 0 };

/** The requested ids the caller may read, as the group read routes decide it (org, partner and site axes). */
async function readableGroupIds(ids: string[], auth: AuthContext, perms: UserPermissions | undefined): Promise<string[]> {
  const rows = await db
    .select({ id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, siteId: deviceGroups.siteId })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, ids));
  const readable: string[] = [];
  for (const row of rows) {
    if (await canReadGroup(row, auth) && groupSiteAllowed(row, perms)) readable.push(row.id.toLowerCase());
  }
  return readable;
}

/** Stored members per group, counting only the organizations the caller can access. One statement. */
async function memberCounts(ids: string[], auth: AuthContext): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ groupId: deviceGroupMemberships.groupId, count: sql<number>`count(*)` })
    .from(deviceGroupMemberships)
    .where(and(inArray(deviceGroupMemberships.groupId, ids), memberOrgCondition(auth)))
    .groupBy(deviceGroupMemberships.groupId);
  return new Map(rows.map((row) => [row.groupId.toLowerCase(), Number(row.count)]));
}

/** The summary of a group the caller can read, from the gate's refusal (none: allowed), as the caller may see it. */
export function executionSummary(
  refusal: RefusedExecutionGroup | undefined,
  memberCount: number,
  disclosure: RefusalDisclosure,
): GroupExecutionSummary {
  if (!refusal) return { source: 'members', memberCount };
  const shown = shownRefusal(refusal, disclosure);
  return {
    source: 'refused',
    reason: shown.reason,
    ...(shown.reason === 'refused_fields' ? { fields: shown.fields } : {}),
    ...(shown.causeGroupId ? { causeGroupId: shown.causeGroupId } : {}),
    memberCount,
  };
}

groupsExecutionRoutes.post(
  '/execution-verdicts',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('json', executionVerdictsBodySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { groupIds, policyId } = c.req.valid('json');

    // Read first: an unreadable policy answers before any group is judged.
    const effect = policyId ? await policyAssignmentEffect(policyId, auth) : undefined;
    if (effect === null) return c.json({ error: 'Policy not found' }, 404);

    // One answer per distinct id (compared lower-case), keyed by the id as first sent.
    const sent = new Map<string, string>();
    for (const id of groupIds) if (!sent.has(id.toLowerCase())) sent.set(id.toLowerCase(), id);
    const requested = [...sent.keys()];
    const readable = await readableGroupIds(requested, auth, perms);
    const { refusedGroups } = await resolveExecutionSafeGroupIds(readable, { members: { scope: 'group' } });
    const refusals = new Map(refusedGroups.map((group) => [group.id.toLowerCase(), group]));
    const disclosure = await refusalDisclosureFor(refusedGroups, auth, perms);
    const counts = await memberCounts(readable, auth);
    const readableSet = new Set(readable);

    const data: GroupExecutionVerdict[] = requested.map((key) => {
      const groupId = sent.get(key)!;
      const execution = readableSet.has(key)
        ? executionSummary(refusals.get(key), counts.get(key) ?? 0, disclosure)
        : UNAVAILABLE;
      if (!effect) return { groupId, execution };
      return { groupId, execution, policyEffect: execution.source === 'members' ? effect.whenAllowed : effect.whenRefused };
    });
    return c.json({ data });
  },
);
