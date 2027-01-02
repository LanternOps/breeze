import { Hono } from 'hono';
import { eq, desc, sql } from 'drizzle-orm';
import { outputExcerpt } from '@breeze/shared';
import { db } from '../../db';
import { deviceCommands, scriptExecutions, scripts } from '../../db/schema';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { getDeviceWithOrgCheck, canAccessDeviceSite } from './helpers';

export const scriptsRoutes = new Hono();

scriptsRoutes.use('*', authMiddleware);

export function listDeviceScriptExecutions(deviceId: string) {
  return db
    .select({
      id: scriptExecutions.id,
      scriptId: scriptExecutions.scriptId,
      scriptName: scripts.name,
      // #9935 — the script's ownership, so the device Scripts tab can tell a
      // catalog (system) script from its imported org/partner copy, which
      // shares its name. Same row the caller already reads via GET /scripts.
      // NULL for all three when the script has since been deleted.
      scriptIsSystem: scripts.isSystem,
      scriptOrgId: scripts.orgId,
      scriptPartnerId: scripts.partnerId,
      status: scriptExecutions.status,
      exitCode: scriptExecutions.exitCode,
      stdout: scriptExecutions.stdout,
      stderr: scriptExecutions.stderr,
      // #4342 W2 — set when the retention job removed stdout/stderr, so the
      // tab says the output was removed instead of "no output".
      outputPurgedAt: scriptExecutions.outputPurgedAt,
      errorMessage: scriptExecutions.errorMessage,
      // #5318 — the device Scripts tab now renders the same status labels as
      // the scripts pages, which qualify a terminal status with the cancel
      // outcome ("your stop request arrived too late" / "stop failed").
      // Already exposed at this permission level by GET /scripts/executions/:id.
      cancelState: scriptExecutions.cancelState,
      // #13159 — pending/queued here + status cancelled = never reached the device.
      cancelPrevStatus: scriptExecutions.cancelPrevStatus,
      // #4885 — the "Run again" action needs the runtime values the
      // execution was submitted with. Already exposed at the same
      // SCRIPTS_READ permission level by GET /scripts/:id/executions and
      // GET /scripts/executions/:id, so this adds no new exposure — just
      // parity for the device-scoped history list.
      parameters: scriptExecutions.parameters,
      // #4888 — the run context this execution actually used, so the device
      // Scripts tab can show SYSTEM vs the logged-in user instead of leaving
      // the operator to guess. NULL on rows written before the column.
      runAs: scriptExecutions.runAs,
      targetSessionId: scriptExecutions.targetSessionId,
      aiInitiatorKind: scriptExecutions.aiInitiatorKind,
      // Presence only. The ids themselves are an authorization decision, not a
      // projection: an ai_sessions transcript is owner-bound (aiAgent.ts:229),
      // and a device that moved tenants can hold a pointer into the source org.
      // Disclosure happens in GET /devices/:id/ai-origin, per-row, on demand.
      hasAiOrigin: sql<boolean>`(${scriptExecutions.aiSessionId} IS NOT NULL OR ${scriptExecutions.aiAgentRunId} IS NOT NULL)`,
      // #13116 — when a run still waiting for delivery expires undelivered
      // (device_commands.deliver_by, #5128). Correlated subquery in the same
      // statement: no per-row read, same request DB context. NULL once the run
      // is delivered or terminal, and for legacy commands with no deadline.
      deliverBy: sql<string | null>`(
        SELECT ${deviceCommands.deliverBy}
        FROM ${deviceCommands}
        WHERE ${deviceCommands.deviceId} = ${scriptExecutions.deviceId}
          AND ${deviceCommands.type} = 'script'
          AND ${deviceCommands.status} = 'pending'
          AND ${scriptExecutions.status} IN ('pending', 'queued')
          AND ${deviceCommands.payload}->>'executionId' = ${scriptExecutions.id}::text
        LIMIT 1
      )`.mapWith((v) => (v == null ? null : new Date(v as string | Date).toISOString())),
      startedAt: scriptExecutions.startedAt,
      completedAt: scriptExecutions.completedAt,
      createdAt: scriptExecutions.createdAt
    })
    .from(scriptExecutions)
    .leftJoin(scripts, eq(scriptExecutions.scriptId, scripts.id))
    .where(eq(scriptExecutions.deviceId, deviceId))
    .orderBy(desc(scriptExecutions.createdAt))
    .limit(50);
}

// GET /devices/:id/scripts - Get script execution history for a device.
// ?output=excerpt replaces each run's stdout and stderr with its one-line excerpt.
scriptsRoutes.get(
  '/:id/scripts',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SCRIPTS_READ.resource, PERMISSIONS.SCRIPTS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;

    const device = await getDeviceWithOrgCheck(deviceId, auth);
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!canAccessDeviceSite(device, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const executions = await listDeviceScriptExecutions(deviceId);

    if (c.req.query('output') === 'excerpt') {
      return c.json({
        data: executions.map(({ stdout, stderr, ...run }) => ({
          ...run,
          excerpt: outputExcerpt({ stdout, stderr, errorMessage: run.errorMessage })
        }))
      });
    }

    return c.json({ data: executions });
  }
);
