/**
 * Tool Catalog W03 (#5215 / #5218) — read-only Flows API.
 *
 *   GET /api/v1/flows        list (orgId?, status?, archived?, limit?, offset?)
 *   GET /api/v1/flows/:id    one flow + a live re-validation against the
 *                            owner's current catalog
 *
 * Drafts are written through the `draft_flow` AI tool and, since Flows
 * completion W01b (#12435), through POST / and PUT /:id over the same
 * `saveDraftFlow`; enable, pause and runs are W04. Reach is the caller's RLS context (flows_isolation
 * plus the SELECT-only partner-wide branch). 404 for everything when
 * FLOWS_ENABLED is off (after auth, so an unauthenticated probe still gets
 * the uniform 401 every router returns).
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  FLOW_ARCHIVED_FILTERS,
  FLOW_RUN_STATUSES,
  flowDraftCreateRequestSchema,
  flowDraftDeleteRequestSchema,
  flowDraftUpdateRequestSchema,
  flowDraftValidateRequestSchema,
  flowEnableRequestSchema,
  flowManualRunRequestSchema,
  type FlowValidationResult,
} from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { flowsEnabled } from '../config/env';
import { authMiddleware, isInteractiveUserSession, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { getFlow, listFlows, saveDraftFlow } from '../services/flows/service';
import { archiveFlow, unarchiveFlow, type ArchiveFlowResult } from '../services/flows/archive';
import { deleteDraftFlow, type DeleteDraftFlowResult } from '../services/flows/deleteDraft';
import { isOwnerAccessDeniedMessage, validateFlowDraft } from '../services/flows/draftValidation';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { cancelFlowRun, getFlowRun, getFlowRunStep, listFlowRuns, startManualRun } from '../services/flows/runService';
import { disableFlow, enableFlow } from '../services/flows/versions';
import { createOrRotateWebhookSecret } from '../services/flows/webhook/secret';
import { listWebhookDeliveries } from '../services/flows/webhook/deliveries';
import { runBodiesRestricted } from '../services/flows/runBodyAccess';
import { decodeFlowRunsCursor } from '../services/flows/runsCursor';
import { registerFlowLimitsRoutes } from './flowLimits';
import { flowConversionRoutes } from './flowConversions';
import { registerFlowBulkRoutes } from './flowsBulk';

export const flowsRoutes = new Hono();

// Auth first (routerAuthGate.contract.test.ts: a bare request is a 401 on
// every mounted router), then the kill switch, then the permission.
flowsRoutes.use('*', authMiddleware);
flowsRoutes.use('*', requireScope('organization', 'partner', 'system'));
flowsRoutes.use('*', async (c, next) => {
  if (!flowsEnabled()) return c.json({ error: 'Not found' }, 404);
  await next();
});
flowsRoutes.use('*', requirePermission('automations', 'read'));

// W05 (#5220): GET/PUT /limits. Registered before `/:id` so the literal path
// never reaches the uuid param schema.
registerFlowLimitsRoutes(flowsRoutes);

// W06 (#5221): legacy Job → flow conversions. Mounted before `/:id` for the
// same reason; inherits the auth, kill switch and automations.read above.
flowsRoutes.route('/conversions', flowConversionRoutes);

// #7947 W6a: POST /bulk (enable, disable, delete draft on many flows). A
// literal path, registered before every `/:id` route for the same reason.
registerFlowBulkRoutes(flowsRoutes);

// ── Flows completion W01b (#12435): REST drafts ────────────────────────────
// POST / and PUT /:id over the same `saveDraftFlow` the draft_flow tool calls;
// POST /validate over `validateFlowDraft` (the same validation, no write).
// The gate is automations.write WITHOUT requireMfa() (Decision P8, OD2 option
// i): a draft runs nothing, and enable already requires MFA and an interactive
// session. So these routes must never use `requireAutomationWrite` below, and
// each gate is written inline (aiGuardrails.routeBinding.contract.test.ts reads
// it from the route call). Registered before every `/:id` route, after the
// literal `/limits` and `/conversions` paths so `PUT /:id` never swallows them.

type DraftStatus = 400 | 403 | 404 | 409 | 422;
type DeleteDraftFlowFailure = Extract<DeleteDraftFlowResult, { ok: false }>;

const DRAFT_STATUS: Record<string, DraftStatus> = {
  flow_not_found: 404,
  flow_not_draft: 409,
  flow_archived: 409,
  version_conflict: 409,
  slug_unavailable: 409,
  slug_conflict: 409,
  invalid_slug: 422,
};

/** Plan Decision P13: one table for every draft failure. The error code is checked before the validation. */
function draftFailure(c: Context, result: { error?: string; validation?: FlowValidationResult }) {
  const { error, validation } = result;
  if (error === undefined) return c.json({ error: 'invalid', validation }, 422);
  if (error === PARTNER_WIDE_WRITE_DENIED_MESSAGE) return c.json({ error: 'partner_wide_forbidden' }, 403);
  const status = DRAFT_STATUS[error];
  if (status !== undefined) return c.json(validation ? { error, validation } : { error }, status);
  // Any other message is an owner-resolution refusal (draftValidation.ts names the access-denied ones).
  return c.json({ error: 'owner_invalid', message: error }, isOwnerAccessDeniedMessage(error) ? 403 : 400);
}

const idParamSchema = z.object({ id: z.string().uuid() });

flowsRoutes.post('/', requirePermission('automations', 'write'), zValidator('json', flowDraftCreateRequestSchema), async (c) => {
  const result = await saveDraftFlow(c.get('auth'), c.req.valid('json'));
  if (!result.saved) return draftFailure(c, result);
  return c.json({ flow: result.flow, validation: result.validation }, 201);
});

// Writes nothing, so the router's automations.read is its whole gate. A
// validate call is never a 422: `validation.valid` says whether it passed.
flowsRoutes.post('/validate', zValidator('json', flowDraftValidateRequestSchema), async (c) => {
  const result = await validateFlowDraft(c.get('auth'), c.req.valid('json'));
  if (result.ok) return c.json({ validation: result.validation });
  if (result.error === 'flow_not_found') return c.json({ error: 'flow_not_found' }, 404);
  return c.json({ error: 'owner_invalid', message: result.message }, result.accessDenied ? 403 : 400);
});

flowsRoutes.put(
  '/:id',
  requirePermission('automations', 'write'),
  zValidator('param', idParamSchema),
  zValidator('json', flowDraftUpdateRequestSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const result = await saveDraftFlow(c.get('auth'), { ...c.req.valid('json'), flowId: id });
    if (!result.saved) return draftFailure(c, result);
    return c.json({ flow: result.flow, validation: result.validation });
  },
);

const listQuerySchema = z.object({
  orgId: z.string().uuid().optional(),
  status: z.enum(['draft', 'enabled', 'paused', 'disabled']).optional(),
  /** Without it archived flows (#14905) are left out, of the total too. */
  archived: z.enum(FLOW_ARCHIVED_FILTERS).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

flowsRoutes.get('/', zValidator('query', listQuerySchema), async (c) => {
  const auth = c.get('auth');
  const q = c.req.valid('query');
  return c.json(await listFlows(auth, { orgId: q.orgId, status: q.status, archived: q.archived, limit: q.limit, offset: q.offset }));
});

flowsRoutes.get('/:id', zValidator('param', idParamSchema), async (c) => {
  const auth = c.get('auth');
  const { id } = c.req.valid('param');
  const found = await getFlow(auth, id);
  if (!found) return c.json({ error: 'Flow not found' }, 404);
  return c.json(found);
});

// Delete a never-published, never-converted, never-run draft. Unlike the draft
// writes, delete needs automations.delete AND requireMfa() (spec §3.2, OD2).
// Written inline for the same binding-contract reason as above.
const DELETE_STATUS: Record<DeleteDraftFlowFailure['error'], DraftStatus> = {
  flow_not_found: 404,
  partner_wide_forbidden: 403,
  version_conflict: 409,
  flow_has_history: 409,
};

flowsRoutes.delete(
  '/:id',
  requirePermission('automations', 'delete'),
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', flowDraftDeleteRequestSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const result = await deleteDraftFlow(c.get('auth'), id, c.req.valid('json').expectedVersion);
    if (result.ok) return c.body(null, 204);
    const { ok: _ok, ...body } = result;
    return c.json(body, DELETE_STATUS[result.error]);
  },
);

// ── W04 (#5219): enable / disable, manual runs, run ledger, cancel ─────────
// No shadowing between `/runs/:runId…` and `/:id…`: Hono's `:id` matches ONE
// path segment, so `GET /:id` never sees `/runs/<uuid>` (two segments), and a
// literal `GET /runs` would 400 on the uuid param schema anyway. Declaration
// order is not what keeps them apart.
//
// Every write is gated like the automations/scripts write routes: the
// permission first, then `requireMfa()` (an MFA-unsatisfied session is 403
// MFA_REQUIRED; an automation principal is refused by the same gate).

const requireAutomationWrite = [requirePermission('automations', 'write'), requireMfa()] as const;
const runIdParamSchema = z.object({ runId: z.string().uuid() });
const stepParamSchema = z.object({ runId: z.string().uuid(), stepRowId: z.string().uuid() });
// `cursor` (a page's `startCursor` / `nextCursor`) pages by a stable key; `offset` still works, alone.
const runsQuerySchema = z.object({
  status: z.enum(FLOW_RUN_STATUSES).optional(),
  orgId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  cursor: z.string().transform((token, ctx) => {
    const cursor = decodeFlowRunsCursor(token);
    if (cursor) return cursor;
    ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
    return z.NEVER;
  }).optional(),
  /** `true` leaves the count out: `total` and `newer` are then null. */
  skipCount: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
}).refine((q) => q.cursor === undefined || q.offset === undefined, { message: 'Use cursor or offset, not both', path: ['offset'] });

type Status = 403 | 404 | 409 | 422 | 429;

const ENABLE_STATUS: Record<string, Status> = {
  flow_not_found: 404,
  version_conflict: 409,
  already_enabled: 409,
  flow_archived: 409,
  slug_unavailable: 409,
  partner_wide_forbidden: 403,
  interactive_session_required: 403,
  delegation_scope_restricted: 403,
  event_dispatch_not_durable: 422,
  foreach_concurrency_not_available: 422,
  pre_approval_not_eligible: 422,
  permission_missing: 422,
  invalid: 422,
  // W5 (#5220, Decision 3): a webhook flow needs a secret before it can go live.
  webhook_secret_missing: 422,
  // W5 PR B (#5220, Decision 13): an org flow's ai step needs an AI budget that can be spent.
  ai_budget_unavailable: 422,
  // W06 (#5221) B3: a shadow conversion's draft goes live only through POST /conversions/:id/switch.
  flow_conversion_not_switched: 409,
};
const DISABLE_STATUS: Record<string, Status> = { flow_not_found: 404, not_enabled: 409, partner_wide_forbidden: 403, delegation_scope_restricted: 403 };
const CANCEL_STATUS: Record<string, Status> = { run_not_found: 404, already_terminal: 409, delegation_scope_restricted: 403 };
const RUN_STATUS: Record<string, Status> = {
  flow_not_found: 404,
  not_enabled: 409,
  flow_archived: 409,
  // W06 (#5221) B4: the flow's conversion was reverted; it admits nothing new.
  flow_conversion_reverted: 409,
  not_manual: 409,
  org_required: 422,
  org_forbidden: 403,
  interactive_user_required: 403,
  delegation_scope_restricted: 403,
  inputs_invalid: 422,
  permission_missing: 422,
  flow_queue_full: 429,
  // W5 (#5220, Decision 15): monthly caps refuse visibly; the flow stays enabled.
  flow_monthly_cap_reached: 429,
  owner_monthly_cap_reached: 429,
};

/** `{ ok:false, error, ...details }` becomes `{ error, ...details }` with the mapped status (unmapped codes: 422). */
function failure(c: Context, table: Record<string, Status>, result: { ok: false; error: string }) {
  const { ok: _ok, ...body } = result;
  return c.json(body, table[result.error] ?? 422);
}

flowsRoutes.get('/runs/:runId', zValidator('param', runIdParamSchema), async (c) => {
  const { runId } = c.req.valid('param');
  const run = await getFlowRun(c.get('auth'), runId, { stepBodies: 'none' });
  if (!run) return c.json({ error: 'Run not found' }, 404);
  return c.json(run);
});

flowsRoutes.get('/runs/:runId/steps/:stepRowId', zValidator('param', stepParamSchema), async (c) => {
  const { runId, stepRowId } = c.req.valid('param');
  const step = await getFlowRunStep(c.get('auth'), runId, stepRowId);
  if (!step) return c.json({ error: 'Step not found' }, 404);
  return c.json(step);
});

flowsRoutes.post('/runs/:runId/cancel', ...requireAutomationWrite, zValidator('param', runIdParamSchema), async (c) => {
  const { runId } = c.req.valid('param');
  const result = await cancelFlowRun(c.get('auth'), runId);
  if (!result.ok) return failure(c, CANCEL_STATUS, result);
  return c.json({ status: result.status });
});

flowsRoutes.get('/:id/runs', zValidator('param', idParamSchema), zValidator('query', runsQuerySchema), async (c) => {
  const { id } = c.req.valid('param');
  const q = c.req.valid('query');
  return c.json(await listFlowRuns(c.get('auth'), { flowId: id, orgId: q.orgId, status: q.status, limit: q.limit, offset: q.offset, cursor: q.cursor, ...(q.skipCount ? { skipCount: true } : {}) }));
});

flowsRoutes.post(
  '/:id/runs',
  ...requireAutomationWrite,
  zValidator('param', idParamSchema),
  zValidator('json', flowManualRunRequestSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const result = await startManualRun(auth, id, c.req.valid('json'), isInteractiveUserSession(auth) ? 'ui' : 'api');
    if (!result.ok) return failure(c, RUN_STATUS, result);
    return c.json({ runId: result.runId, duplicate: result.duplicate, preApprovalsHonored: result.preApprovalsHonored }, 202);
  },
);

flowsRoutes.post(
  '/:id/enable',
  ...requireAutomationWrite,
  zValidator('param', idParamSchema),
  zValidator('json', flowEnableRequestSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const result = await enableFlow(c.get('auth'), id, c.req.valid('json'));
    if (!result.ok) return failure(c, ENABLE_STATUS, result);
    return c.json(result);
  },
);

// ── W05 (#5220): the webhook secret, revealed once (Decision 3) ───────────
// Create or rotate. The plaintext is in this response only (the
// routes/apiKeys.ts reveal-once pattern); rotation cuts the old secret off at
// once. `no-store` on every outcome so no cache keeps a reveal.
const WEBHOOK_SECRET_STATUS: Record<string, Status> = {
  flow_not_found: 404,
  not_webhook: 409,
  flow_archived: 409,
  interactive_session_required: 403,
  partner_wide_forbidden: 403,
  delegation_scope_restricted: 403,
  permission_missing: 422,
  // #10270: the draft's steps no longer resolve, so the minter cannot be checked against them.
  draft_unresolvable: 409,
};

flowsRoutes.post('/:id/webhook-secret', ...requireAutomationWrite, zValidator('param', idParamSchema), async (c) => {
  const { id } = c.req.valid('param');
  c.header('Cache-Control', 'no-store');
  const result = await createOrRotateWebhookSecret(c.get('auth'), id);
  if (!result.ok) return failure(c, WEBHOOK_SECRET_STATUS, result);
  return c.json({
    secret: result.secret,
    fingerprint: result.fingerprint,
    rotatedAt: result.rotatedAt,
    warning: 'Store this secret now. It will not be shown again.',
  });
});

// ── W05 (#5220): the webhook delivery log (Decision 2) ─────────────────────
// Caller context: RLS (the conditional connection_health_incidents policy)
// shows an org token only its org's rows, never a partner-level one. A flow
// the caller cannot see is a 404; a site-limited or device-bound caller gets
// the rows without the sender-supplied identifiers (delivery id, resolver
// value): the run-body read ceiling.
const deliveriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.string().datetime({ offset: true }).optional(),
});

flowsRoutes.get('/:id/webhook-deliveries', zValidator('param', idParamSchema), zValidator('query', deliveriesQuerySchema), async (c) => {
  const { id } = c.req.valid('param');
  const q = c.req.valid('query');
  const auth = c.get('auth');
  const deliveries = await listWebhookDeliveries(auth, id, { limit: q.limit, before: q.before });
  if (!deliveries) return c.json({ error: 'Flow not found' }, 404);
  // W05 PR D: tells the UI the two identifiers are hidden (not absent), from
  // the same rule the service applied.
  return c.json({ deliveries, identifiersHidden: runBodiesRestricted(auth) });
});

flowsRoutes.post('/:id/disable', ...requireAutomationWrite, zValidator('param', idParamSchema), async (c) => {
  const { id } = c.req.valid('param');
  const result = await disableFlow(c.get('auth'), id);
  if (!result.ok) return failure(c, DISABLE_STATUS, result);
  return c.json(result);
});

// ── Archive (#14905) ───────────────────────────────────────────────────────
// Gated as disable is. A repeat is 200 with `changed: false`.
const ARCHIVE_STATUS: Record<Extract<ArchiveFlowResult, { ok: false }>['error'], Status> = {
  flow_not_found: 404,
  partner_wide_forbidden: 403,
  delegation_scope_restricted: 403,
  flow_not_disabled: 409,
  flow_has_no_history: 409,
};

flowsRoutes.post('/:id/archive', ...requireAutomationWrite, zValidator('param', idParamSchema), async (c) => {
  const { id } = c.req.valid('param');
  const result = await archiveFlow(c.get('auth'), id);
  if (!result.ok) return failure(c, ARCHIVE_STATUS, result);
  return c.json(result);
});

flowsRoutes.post('/:id/unarchive', ...requireAutomationWrite, zValidator('param', idParamSchema), async (c) => {
  const { id } = c.req.valid('param');
  const result = await unarchiveFlow(c.get('auth'), id);
  if (!result.ok) return failure(c, ARCHIVE_STATUS, result);
  return c.json(result);
});
