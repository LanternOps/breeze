/**
 * `POST /groups/execution-verdicts`: what an execution feature does with each
 * chosen device group, for a target picker to show before a save (feature
 * #13824, contract C1). The answer is the shared summary
 * (`services/groupExecutionSummary.ts`): the execution-target judge the
 * execution paths use, once for every requested group, read in the caller's
 * DB context with the whole-group member check.
 *
 * Mounted by `routes/groups.ts` (before `/:id`), behind its `authMiddleware`.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { inArray } from 'drizzle-orm';
import { MAX_GROUP_EXECUTION_VERDICT_IDS, type GroupExecutionVerdict } from '@breeze/shared';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import { requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { zValidator } from '../lib/validation';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { canReadGroup } from '../services/deviceGroupReadAccess';
import { groupSiteAllowed } from '../services/groupSiteAccess';
import { summarizeGroupExecution, UNAVAILABLE_EXECUTION } from '../services/groupExecutionSummary';
import { policyAssignmentEffect } from '../services/configPolicyGroupGating';

export const groupsExecutionRoutes = new Hono();

const requireGroupRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);

export const executionVerdictsBodySchema = z.object({
  groupIds: z.array(z.string().guid()).min(1).max(MAX_GROUP_EXECUTION_VERDICT_IDS),
  policyId: z.string().guid().optional(),
});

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
    const summaries = await summarizeGroupExecution(readable, auth, perms);

    const data: GroupExecutionVerdict[] = requested.map((key) => {
      const groupId = sent.get(key)!;
      const execution = summaries.get(key) ?? UNAVAILABLE_EXECUTION;
      if (!effect) return { groupId, execution };
      // A reviewed group runs execution-gated features on its admitted devices.
      return { groupId, execution, policyEffect: execution.source === 'refused' ? effect.whenRefused : effect.whenAllowed };
    });
    return c.json({ data });
  },
);
