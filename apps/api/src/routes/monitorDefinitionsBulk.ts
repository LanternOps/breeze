/**
 * POST /monitor-definitions/bulk (#7947 W7a): enable, disable or delete many
 * monitor definitions in one request.
 *
 * Request-level checks are the row routes' (PATCH and DELETE
 * /monitor-definitions/:id), in this order and answered once: scope,
 * alerts.write, MFA, the site-ceiling gate (a monitor compiles into an
 * automation that runs on every device an org-wide policy reaches, so a
 * site- or device-limited caller may not change one), then the body (schema
 * and the MONITOR_BULK_MAX cap). After that the answer is 200 with one outcome
 * per monitor.
 *
 * Each monitor runs in its own transaction (runBulkItems) through the row
 * routes' service calls, which read the definition's CURRENT owner under the
 * caller's scope and RLS and judge ownership against it: a monitor the caller
 * cannot read, missing or another tenant's, is NOT_FOUND; one it can read but
 * not write (an organization caller on a partner-wide monitor, a partner
 * caller without full organization access on one) is OWNERSHIP_FORBIDDEN.
 * No organization has to be chosen first: the ids carry their owners, as on
 * the row routes, so the all-organizations view works per monitor.
 *
 * Audit: the row routes' `monitor.update` / `monitor.delete`, one per changed
 * monitor, with the request's `details.batchId`. It is written by
 * `runBulkItems`' onItemCommitted right after that monitor's transaction
 * commits and before the next monitor starts (#14729), so a request that
 * stops partway leaves an audit row for every monitor it already changed. A
 * refused or failed monitor, including one whose commit fails, writes none.
 */
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { MONITOR_BULK_MAX } from '@breeze/shared';
import { ConfigPolicyCodeAuthoringError } from '../services/configPolicyCodeAuthoring';
import type { BulkItemsResult, MonitorBulkCode } from '@breeze/shared/types';
import { BulkItemRefusal, runBulkItems } from '../lib/bulkOps';
import { formatZodError } from '../lib/validation';
import {
  dbAccessContextFromAuth,
  requireMfa,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../middleware/auth';
import { writeRouteAuditAsync, type RouteAuditInput } from '../services/auditEvents';
import {
  deleteMonitorDefinition,
  getMonitorDefinition,
  MonitorHasDependentsError,
  MonitorNotFoundError,
  MonitorOwnershipError,
  MonitorValidationError,
  setMonitorDefinitionEnabled,
} from '../services/monitors/monitorService';
import { PERMISSIONS } from '../services/permissions';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';

export type MonitorBulkResult = BulkItemsResult<string, MonitorBulkCode>;

export const monitorDefinitionBulkSchema = z.object({
  action: z.enum(['enable', 'disable', 'delete']),
  // Lower-cased so one monitor written in two letter cases is folded to one item.
  ids: z.array(z.string().uuid().transform((id) => id.toLowerCase())).min(1).max(MONITOR_BULK_MAX),
}).strict();

async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/** The row routes' 4xx service errors, as this monitor's skip code; anything else is rethrown (failed). */
function refusalFor(error: unknown): BulkItemRefusal<MonitorBulkCode> | null {
  if (error instanceof MonitorNotFoundError) return new BulkItemRefusal('NOT_FOUND');
  if (error instanceof MonitorOwnershipError) return new BulkItemRefusal('OWNERSHIP_FORBIDDEN');
  // Its responses run a script, a command or an install the caller may not run.
  if (error instanceof ConfigPolicyCodeAuthoringError) return new BulkItemRefusal('OWNERSHIP_FORBIDDEN');
  if (error instanceof MonitorHasDependentsError) return new BulkItemRefusal('MONITOR_HAS_DEPENDENTS');
  if (error instanceof MonitorValidationError) return new BulkItemRefusal('VALIDATION_FAILED');
  return null;
}

/** Registers the route on the /monitor-definitions router (its authMiddleware applies). */
export function registerMonitorDefinitionBulkRoutes(routes: Hono): void {
  routes.post(
    '/bulk',
    requireScope('organization', 'partner', 'system'),
    requirePermission(PERMISSIONS.ALERTS_WRITE.resource, PERMISSIONS.ALERTS_WRITE.action),
    requireMfa(),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      if (!canMutateOrgWideGovernance(auth)) {
        return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
      }
      const parsed = monitorDefinitionBulkSchema.safeParse(await readJsonBody(c));
      if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
      const { action, ids } = parsed.data;

      // Each monitor's audit is built in its transaction and written by
      // onItemCommitted once that transaction has committed.
      const pendingAudits = new Map<string, RouteAuditInput>();
      const result = await runBulkItems<string, MonitorBulkCode>(
        dbAccessContextFromAuth(auth),
        ids,
        (id) => id,
        async (id, batchId) => {
          try {
            if (action === 'delete') {
              const existing = await getMonitorDefinition(id, auth);
              await deleteMonitorDefinition(id, auth);
              pendingAudits.set(id, {
                orgId: existing?.orgId ?? undefined,
                action: 'monitor.delete',
                resourceType: 'monitor_definition',
                resourceId: id,
                resourceName: existing?.name,
                details: { batchId },
              });
              return { outcome: 'succeeded' };
            }
            const enabled = action === 'enable';
            const { monitor, changed } = await setMonitorDefinitionEnabled(id, enabled, auth);
            if (!changed) return { outcome: 'unchanged' };
            pendingAudits.set(id, {
              orgId: monitor.orgId ?? undefined,
              action: 'monitor.update',
              resourceType: 'monitor_definition',
              resourceId: monitor.id,
              resourceName: monitor.name,
              details: { batchId, enabled },
            });
            return { outcome: 'succeeded' };
          } catch (error) {
            throw refusalFor(error) ?? error;
          }
        },
        {
          onItemCommitted: async (id, itemResult) => {
            const audit = pendingAudits.get(id);
            pendingAudits.delete(id);
            if (audit && itemResult.outcome === 'succeeded') await writeRouteAuditAsync(c, audit);
          },
        },
      );

      return c.json(result);
    },
  );
}
