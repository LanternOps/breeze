/**
 * POST /scripts/bulk (#7947 W5a): delete or re-categorize many scripts in one
 * request, on the shared bulk contract (`BulkItemsResult`).
 *
 * Request-level checks, each answered before anything is written, in the row
 * routes' order: scope; the row action's permission (`scripts.delete` for
 * delete as `DELETE /scripts/:id`, `scripts.write` for set_category as
 * `PUT /scripts/:id`); MFA once for the batch; then the body (schema and the
 * SCRIPT_BULK_MAX cap). After that the answer is 200 with one outcome per
 * script.
 *
 * Each script runs in its own short RLS transaction (`runBulkItems`) through
 * the row routes' own guard and write block (services/scriptWrite.ts), which
 * read the script's current row: a script the caller cannot see is NOT_FOUND
 * whether missing or out of scope, a system script is SYSTEM_SCRIPT_READ_ONLY,
 * a partner-wide script without the partner-wide capability is
 * PARTNER_WIDE_FORBIDDEN, and a script with active executions is not deleted
 * (ACTIVE_EXECUTIONS). Scripts carry an organization, not a site, so there is
 * no site check here, as there is none on the row routes. There is no
 * organization selector either: every id is judged against its own
 * organization, so the all-organizations view needs none.
 *
 * Audit: the row action's own audit (`script.delete`, `script.update`), one
 * per changed script, with the request's `details.batchId`. It is written
 * by `runBulkItems`' onItemCommitted right after that script's transaction
 * commits, and awaited before the next script starts (#14729), so a request
 * that stops partway leaves an audit row for every script it already
 * changed. A refused or failed script, including one whose commit fails,
 * writes none.
 */
import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';
import { SCRIPT_BULK_MAX, type BulkItemsResult, type ScriptBulkCode } from '@breeze/shared';
import { BulkItemRefusal, runBulkItems } from '../lib/bulkOps';
import { formatZodError } from '../lib/validation';
import {
  dbAccessContextFromAuth,
  requireMfa,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../middleware/auth';
import { markPermissionGate } from '../middleware/permissionGate';
import { writeRouteAuditAsync, type RouteAuditInput } from '../services/auditEvents';
import { PERMISSIONS } from '../services/permissions';
import { deleteScript, setScriptCategory } from '../services/scriptWrite';

export type ScriptBulkResult = BulkItemsResult<string, ScriptBulkCode>;

const scriptIdsSchema = z.array(z.string().guid()).min(1).max(SCRIPT_BULK_MAX);

export const scriptsBulkSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('delete'), ids: scriptIdsSchema }).strict(),
  // Same bound as PUT /scripts/:id `category`.
  z.object({ action: z.literal('set_category'), ids: scriptIdsSchema, category: z.string().max(100) }).strict(),
]);

async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/**
 * The row action's permission, picked by `action`. Anything that is not a
 * delete (set_category, or a body that names no known action and is refused
 * by the schema next) needs `scripts.write`, so a malformed body is never
 * answered before a permission check.
 */
const requireActionPermission = markPermissionGate(async (c: Context, next: Next) => {
  const body = await readJsonBody(c);
  const action = body && typeof body === 'object' ? (body as { action?: unknown }).action : undefined;
  const permission = action === 'delete' ? PERMISSIONS.SCRIPTS_DELETE : PERMISSIONS.SCRIPTS_WRITE;
  return requirePermission(permission.resource, permission.action)(c, next);
}, 'scripts.delete (delete) or scripts.write (set_category)');

export const scriptsBulkRoutes = new Hono();

scriptsBulkRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireActionPermission,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const parsed = scriptsBulkSchema.safeParse(await readJsonBody(c));
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const body = parsed.data;

    const auditOrgId = (scriptOrgId: string | null) => scriptOrgId ?? auth.orgId ?? null;
    // Each script's audit is built in its transaction and written by
    // onItemCommitted once that transaction has committed.
    const pendingAudits = new Map<string, RouteAuditInput>();

    const result: ScriptBulkResult = await runBulkItems<string, ScriptBulkCode>(
      dbAccessContextFromAuth(auth),
      body.ids,
      (id) => id.toLowerCase(),
      async (id, batchId) => {
        if (body.action === 'delete') {
          const deleted = await deleteScript(id, auth, { includeDeleted: true });
          if ('refusal' in deleted) throw new BulkItemRefusal<ScriptBulkCode>(deleted.refusal.code, deleted.refusal.error);
          if (deleted.outcome === 'already_deleted') return { outcome: 'unchanged' };
          pendingAudits.set(id, {
            orgId: auditOrgId(deleted.script.orgId),
            action: 'script.delete',
            resourceType: 'script',
            resourceId: deleted.script.id,
            resourceName: deleted.script.name,
            details: { batchId },
          });
          return { outcome: 'succeeded' };
        }

        const changed = await setScriptCategory(id, auth, body.category, auth.user.id);
        if ('refusal' in changed) throw new BulkItemRefusal<ScriptBulkCode>(changed.refusal.code, changed.refusal.error);
        if (changed.outcome === 'unchanged') return { outcome: 'unchanged' };
        pendingAudits.set(id, {
          orgId: auditOrgId(changed.script.orgId),
          action: 'script.update',
          resourceType: 'script',
          resourceId: changed.script.id,
          resourceName: changed.script.name,
          details: { changedFields: ['category'], newVersion: changed.script.version, batchId },
        });
        return { outcome: 'succeeded' };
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
