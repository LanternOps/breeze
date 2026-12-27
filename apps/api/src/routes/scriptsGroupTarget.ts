/**
 * `POST /scripts/group-target/preview`: what a script run on the named device
 * groups takes at this moment, for a dialog to show before the person confirms.
 *
 * Same callers as `POST /scripts/:id/execute` (scope, `scripts.execute`, MFA)
 * and the same resolution, so a group the run refuses is refused here with the
 * same status, code and `groupIds`. No device, and more devices than one run
 * takes, are answered 200 with their number. Nothing runs and nothing is stored.
 *
 * The answer's `count` and `previewDigest` go back with the run as
 * `confirmedCount` and `previewDigest`.
 *
 * Mounted by `routes/scripts.ts` behind its `authMiddleware`.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { scriptRunGroupTargetSchema } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { previewScriptRunGroups } from '../services/scriptRunGroupPreview';

export const scriptsGroupTargetRoutes = new Hono();

const previewBodySchema = z.object({ target: scriptRunGroupTargetSchema });

scriptsGroupTargetRoutes.post(
  '/preview',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SCRIPTS_EXECUTE.resource, PERMISSIONS.SCRIPTS_EXECUTE.action),
  requireMfa(),
  zValidator('json', previewBodySchema),
  async (c) => {
    const result = await previewScriptRunGroups({
      auth: c.get('auth') as AuthContext,
      permissions: c.get('permissions') as UserPermissions | undefined,
      target: c.req.valid('json').target,
    });
    if (!result.ok) {
      return c.json({
        error: result.error,
        code: result.code,
        ...(result.groupIds ? { groupIds: result.groupIds } : {}),
      }, result.status);
    }
    return c.json({ data: result.preview });
  },
);
