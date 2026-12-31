/**
 * POST /flows/bulk (#7947 W6a): Enable, Disable, Archive, Unarchive or Delete
 * draft on many flows in one request, through the services the row routes call
 * (POST /flows/:id/enable, /disable, /archive and /unarchive, DELETE /flows/:id).
 *
 * Request-level checks, each answered before any flow is touched, in the row
 * routes' order. The flows router has already run auth, scope, the FLOWS_ENABLED
 * kill switch and automations.read. Then:
 *  1. the row action's permission: automations.write, or automations.delete
 *     for delete_draft (the action is read from the body
 *     for this alone; a body without a known action is 400);
 *  2. requireMfa(), once;
 *  3. enable only: an interactive user session, refused once with the row
 *     route's body, not per flow;
 *  4. the body: schema and the FLOW_BULK_MAX cap.
 *
 * Then 200 with one outcome per flow. Each flow runs in its own short RLS
 * transaction (lib/bulkOps.ts runBulkItems), so the service sees exactly what
 * the row route sees: the flow's CURRENT row under the caller's RLS context,
 * the partner-wide reach rule, and for enable the enabling user's live
 * delegation ceiling (a site-limited caller is refused per flow) and the full
 * validation. A flow the caller cannot reach is NOT_FOUND, whether missing or
 * another tenant's. There is no organization pin: a flow carries its own owner,
 * as on the row routes, so the all-organizations view behaves like a row action.
 *
 * Audit: each service's own row (flow.enable, flow.disable, flow.archive,
 * flow.unarchive, flow.draft.delete) with the request's `batchId` in `details`. The service hands the event back
 * (`onAudit`) inside the flow's transaction and `runBulkItems`' onItemCommitted
 * writes it right after that transaction commits, before the next flow starts
 * (#14729): a request that stops partway leaves an audit row for every flow it
 * already changed, and a refused or failed flow, including one whose commit
 * fails, writes none.
 */
import type { Context, Hono, Next } from 'hono';
import { z } from 'zod';
import { FLOW_BULK_MAX, type BulkItemsResult, type FlowArchiveBulkCode, type FlowBulkCode } from '@breeze/shared';
import { BulkItemRefusal, runBulkItems } from '../lib/bulkOps';
import { formatZodError } from '../lib/validation';
import {
  dbAccessContextFromAuth,
  isInteractiveUserSession,
  requireMfa,
  requirePermission,
  type AuthContext,
} from '../middleware/auth';
import { markPermissionGate } from '../middleware/permissionGate';
import { requestLikeFromSnapshot, writeAuditEventAsync, type AuditEventInput } from '../services/auditEvents';
import { archiveFlow, unarchiveFlow, type ArchiveFlowOptions, type ArchiveFlowResult } from '../services/flows/archive';
import { deleteDraftFlow, type DeleteDraftFlowResult } from '../services/flows/deleteDraft';
import { disableFlow, enableFlow, type DisableFlowResult, type EnableFlowResult } from '../services/flows/versions';

export const FLOW_BULK_ACTIONS = ['enable', 'disable', 'archive', 'unarchive', 'delete_draft'] as const;
export type FlowBulkAction = (typeof FLOW_BULK_ACTIONS)[number];

const versionField = z.number().int().min(1);
const idField = z.string().uuid();

/**
 * Enable and delete_draft carry each flow's version as listed: a flow changed
 * since is VERSION_CONFLICT. A disable stops whatever is live and checks no
 * version, as the row route does; a listed version is accepted and ignored.
 * So do archive and unarchive.
 */
export const flowBulkRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('enable'),
    items: z.array(z.strictObject({ id: idField, expectedVersion: versionField })).min(1).max(FLOW_BULK_MAX),
  }),
  z.strictObject({
    action: z.literal('disable'),
    items: z.array(z.strictObject({ id: idField, expectedVersion: versionField.optional() })).min(1).max(FLOW_BULK_MAX),
  }),
  z.strictObject({
    action: z.enum(['archive', 'unarchive']),
    items: z.array(z.strictObject({ id: idField, expectedVersion: versionField.optional() })).min(1).max(FLOW_BULK_MAX),
  }),
  z.strictObject({
    action: z.literal('delete_draft'),
    items: z.array(z.strictObject({ id: idField, expectedVersion: versionField })).min(1).max(FLOW_BULK_MAX),
  }),
]);
export type FlowBulkRequest = z.infer<typeof flowBulkRequestSchema>;

/** Every item code this route answers. */
type Code = FlowBulkCode | FlowArchiveBulkCode;
export type FlowBulkResult = BulkItemsResult<string, Code>;

type ItemOutcome = { outcome: 'succeeded' | 'unchanged'; code?: Code };
type Refusal = { outcome: 'skipped' | 'unchanged'; code: Code };

// One entry per service refusal, so a new service error fails the typecheck
// here until someone decides its bulk code. `null`: answered at the request,
// never expected per flow (counted `failed` if it ever is).
const ENABLE_REFUSALS: Record<Extract<EnableFlowResult, { ok: false }>['error'], Refusal | null> = {
  flow_not_found: { outcome: 'skipped', code: 'NOT_FOUND' },
  version_conflict: { outcome: 'skipped', code: 'VERSION_CONFLICT' },
  already_enabled: { outcome: 'unchanged', code: 'ALREADY_ENABLED' },
  partner_wide_forbidden: { outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
  delegation_scope_restricted: { outcome: 'skipped', code: 'DELEGATION_SCOPE_RESTRICTED' },
  slug_unavailable: { outcome: 'skipped', code: 'SLUG_UNAVAILABLE' },
  flow_archived: { outcome: 'skipped', code: 'FLOW_ARCHIVED' },
  flow_conversion_not_switched: { outcome: 'skipped', code: 'CONVERSION_NOT_SWITCHED' },
  // The 422s of the row route's ENABLE_STATUS (routes/flows.ts).
  invalid: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  permission_missing: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  pre_approval_not_eligible: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  event_dispatch_not_durable: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  foreach_concurrency_not_available: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  webhook_secret_missing: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  ai_budget_unavailable: { outcome: 'skipped', code: 'VALIDATION_FAILED' },
  interactive_session_required: null,
};

const DISABLE_REFUSALS: Record<Extract<DisableFlowResult, { ok: false }>['error'], Refusal> = {
  flow_not_found: { outcome: 'skipped', code: 'NOT_FOUND' },
  not_enabled: { outcome: 'unchanged', code: 'NOT_ENABLED' },
  partner_wide_forbidden: { outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
  delegation_scope_restricted: { outcome: 'skipped', code: 'DELEGATION_SCOPE_RESTRICTED' },
};

const ARCHIVE_REFUSALS: Record<Extract<ArchiveFlowResult, { ok: false }>['error'], Refusal> = {
  flow_not_found: { outcome: 'skipped', code: 'NOT_FOUND' },
  partner_wide_forbidden: { outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
  delegation_scope_restricted: { outcome: 'skipped', code: 'DELEGATION_SCOPE_RESTRICTED' },
  flow_not_disabled: { outcome: 'skipped', code: 'FLOW_NOT_DISABLED' },
  flow_has_no_history: { outcome: 'skipped', code: 'FLOW_HAS_NO_HISTORY' },
};

/** The two archive actions: the service, and the code of a flow that already is as asked. */
const ARCHIVE_ACTIONS: Record<'archive' | 'unarchive', {
  run: (auth: AuthContext, flowId: string, opts: ArchiveFlowOptions) => Promise<ArchiveFlowResult>;
  repeated: Code;
}> = {
  archive: { run: (...args) => archiveFlow(...args), repeated: 'ALREADY_ARCHIVED' },
  unarchive: { run: (...args) => unarchiveFlow(...args), repeated: 'NOT_ARCHIVED' },
};

const DELETE_REFUSALS: Record<Extract<DeleteDraftFlowResult, { ok: false }>['error'], Refusal> = {
  flow_not_found: { outcome: 'skipped', code: 'NOT_FOUND' },
  partner_wide_forbidden: { outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
  version_conflict: { outcome: 'skipped', code: 'VERSION_CONFLICT' },
  flow_has_history: { outcome: 'skipped', code: 'FLOW_HAS_HISTORY' },
};

/** A service `{ ok: false, error }` as the item's outcome: a thrown BulkItemRefusal when skipped. */
function refused(refusal: Refusal | null | undefined, error: string): ItemOutcome {
  if (!refusal) throw new Error(`flows bulk: unexpected per-item refusal ${error}`);
  if (refusal.outcome === 'skipped') throw new BulkItemRefusal<Code>(refusal.code);
  return { outcome: 'unchanged', code: refusal.code };
}

const ACTION_PERMISSION: Record<FlowBulkAction, 'write' | 'delete'> = {
  enable: 'write',
  disable: 'write',
  archive: 'write',
  unarchive: 'write',
  delete_draft: 'delete',
};

const actionOnlySchema = z.object({ action: z.enum(FLOW_BULK_ACTIONS) });

async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/** Step 1: the row action's permission, chosen by the body's action (Hono caches the parsed body for the handler). */
const requireActionPermission = markPermissionGate(async (c: Context, next: Next) => {
  const parsed = actionOnlySchema.safeParse(await readJsonBody(c));
  if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
  return requirePermission('automations', ACTION_PERMISSION[parsed.data.action])(c, next);
}, 'automations.write|automations.delete');

/** Registers POST /bulk on the flows router; call before any `/:id` route. */
export function registerFlowBulkRoutes(routes: Hono): void {
  routes.post('/bulk', requireActionPermission, requireMfa(), async (c) => {
    const auth = c.get('auth') as AuthContext;
    const body = await readJsonBody(c);
    if (actionOnlySchema.safeParse(body).data?.action === 'enable' && !isInteractiveUserSession(auth)) {
      return c.json({ error: 'interactive_session_required' }, 403);
    }
    const parsed = flowBulkRequestSchema.safeParse(body);
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const request = parsed.data;
    const ctx = dbAccessContextFromAuth(auth);
    const byId = (item: { id: string }) => item.id;
    // Each flow's audit is built in its transaction and written by
    // onItemCommitted once that transaction has committed, exactly as the
    // service would have written it.
    const pendingAudits = new Map<string, AuditEventInput>();
    const onAudit = (id: string) => (event: AuditEventInput) => { pendingAudits.set(id, event); };
    const audited = {
      onItemCommitted: async (item: { id: string }, itemResult: { outcome: 'succeeded' | 'unchanged' }) => {
        const event = pendingAudits.get(item.id);
        pendingAudits.delete(item.id);
        if (event && itemResult.outcome === 'succeeded') await writeAuditEventAsync(requestLikeFromSnapshot({}), event);
      },
    };

    let result: BulkItemsResult<{ id: string }, Code>;
    if (request.action === 'enable') {
      result = await runBulkItems<{ id: string; expectedVersion: number }, Code>(ctx, request.items, byId, async (item, batchId) => {
        const r = await enableFlow(auth, item.id, { expectedVersion: item.expectedVersion, preApprovedStepIds: [] }, { auditDetails: { batchId }, onAudit: onAudit(item.id) });
        return r.ok ? { outcome: 'succeeded' } : refused(ENABLE_REFUSALS[r.error], r.error);
      }, audited);
    } else if (request.action === 'disable') {
      result = await runBulkItems<{ id: string }, Code>(ctx, request.items, byId, async (item, batchId) => {
        const r = await disableFlow(auth, item.id, { auditDetails: { batchId }, onAudit: onAudit(item.id) });
        return r.ok ? { outcome: 'succeeded' } : refused(DISABLE_REFUSALS[r.error], r.error);
      }, audited);
    } else if (request.action === 'archive' || request.action === 'unarchive') {
      const { run, repeated } = ARCHIVE_ACTIONS[request.action];
      result = await runBulkItems<{ id: string }, Code>(ctx, request.items, byId, async (item, batchId) => {
        const r = await run(auth, item.id, { auditDetails: { batchId }, onAudit: onAudit(item.id) });
        if (!r.ok) return refused(ARCHIVE_REFUSALS[r.error], r.error);
        return r.changed ? { outcome: 'succeeded' } : { outcome: 'unchanged', code: repeated };
      }, audited);
    } else {
      result = await runBulkItems<{ id: string; expectedVersion: number }, Code>(ctx, request.items, byId, async (item, batchId) => {
        const r = await deleteDraftFlow(auth, item.id, item.expectedVersion, { auditDetails: { batchId }, onAudit: onAudit(item.id) });
        return r.ok ? { outcome: 'succeeded' } : refused(DELETE_REFUSALS[r.error], r.error);
      }, audited);
    }

    const response: FlowBulkResult = {
      ...result,
      results: result.results.map(({ id, ...rest }) => ({ id: id.id, ...rest })),
    };
    return c.json(response);
  });
}
