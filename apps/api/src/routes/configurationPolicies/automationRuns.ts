import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import type { AuthContext } from '../../middleware/auth';
import { requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import {
  CONFIG_POLICY_RUN_PAGE_DEFAULT,
  CONFIG_POLICY_RUN_PAGE_MAX,
  listConfigPolicyAutomationRuns,
  readableConfigPolicy,
} from '../../services/configPolicyAutomationRuns';

export const automationRunRoutes = new Hono();

// The policy's own read (as GET /:id) plus the automation read the run detail
// route asks for.
const requireConfigPolicyRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireAutomationRead = requirePermission(PERMISSIONS.AUTOMATIONS_READ.resource, PERMISSIONS.AUTOMATIONS_READ.action);

const idParamSchema = z.object({ id: z.string().guid() });
const listQuerySchema = z.object({
  itemKey: z.string().guid().optional(),
  cursor: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(CONFIG_POLICY_RUN_PAGE_MAX).default(CONFIG_POLICY_RUN_PAGE_DEFAULT),
});

// GET /:id/automation-runs — the runs of a policy's automations, newest first,
// or of one automation item (`itemKey`) under every policy the caller can read
// that runs it. 404 when the caller cannot read the policy.
automationRunRoutes.get(
  '/:id/automation-runs',
  requireScope('organization', 'partner', 'system'),
  requireConfigPolicyRead,
  requireAutomationRead,
  zValidator('param', idParamSchema),
  zValidator('query', listQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');
    const reader = { ...auth, allowedSiteIds: permissions?.allowedSiteIds };

    const policy = await readableConfigPolicy(id, reader);
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);

    const result = await listConfigPolicyAutomationRuns(reader, {
      policyId: policy.id,
      ...(query.itemKey ? { itemKey: query.itemKey } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });
    if (result === 'invalid_cursor') {
      // Also answered when the cursor's run has aged out of retention: the
      // client starts again from the first page.
      return c.json({ error: 'The cursor is not a run of this list', code: 'invalid_cursor' }, 400);
    }
    return c.json({
      data: result.data,
      pagination: { limit: query.limit, nextCursor: result.nextCursor },
      // #13838: covered and dropped occurrences per trigger and day, last 7 days.
      triggerCounters: result.triggerCounters,
    });
  },
);
