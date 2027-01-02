/**
 * Service deliverable routes (#5573 W01), mounted at `/orgs`:
 *
 *   /orgs/:orgId/deliverables[/:id[/occurrences]]
 *   /orgs/:orgId/deliverables/move
 *   /orgs/:orgId/deliverables/occurrences/reschedule  (bulk, #9314)
 *   /orgs/:orgId/deliverables/occurrences/:oId/{deliver,waive,reopen,reschedule,evidence[/:eId]}
 *
 * A sibling `/orgs` router in the orgSummary / orgArchive style: it owns its
 * own authMiddleware. Gated on `contracts:read` (GET) / `contracts:write`
 * (mutations) — deliverables are a contract-adjacent concept and share the
 * contracts permission family (spec §12). Org access itself is enforced in
 * the service (404 `NOT_FOUND`, never 403, so existence never leaks).
 *
 * Route order matters: the literal `/:orgId/deliverables/occurrences/...`
 * paths are registered BEFORE `/:orgId/deliverables/:id` so "occurrences" is
 * never captured as a deliverable id.
 */
import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';
import { zValidator } from '../lib/validation';
import { authMiddleware, requireScope, requirePermission, type AuthContext } from '../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../services/permissions';
import {
  applyTemplateSetSchema,
  createDeliverableSchema, updateDeliverableSchema, listDeliverablesQuerySchema,
  deliverOccurrenceSchema, waiveOccurrenceSchema, rescheduleOccurrenceSchema,
  bulkRescheduleOccurrencesSchema,
  addEvidenceSchema, listOccurrencesQuerySchema, moveDeliverablesSchema,
} from '@breeze/shared';
import {
  listDeliverables, getDeliverable, createDeliverable, updateDeliverable, deactivateDeliverable, moveDeliverables,
  listOccurrences, deliverOccurrence, waiveOccurrence, reopenOccurrence, rescheduleOccurrence, rescheduleOccurrences,
  addEvidence, removeEvidence, getOccurrenceOr404,
  type DeliverableActor,
  type EvidenceLabelAccess,
} from '../services/serviceDeliverableService';
import { applyTemplateSet } from '../services/deliverableTemplateService';
import { templateActorFrom, handleTemplateError } from './deliverableTemplates';
import { uploadDocument } from '../services/orgDocumentService';
import { userRateLimit } from '../middleware/userRateLimit';
import { parseUpload } from './orgDocuments';

export const serviceDeliverableRoutes = new Hono();
serviceDeliverableRoutes.use('*', authMiddleware);

const scopes = requireScope('partner', 'system');
const readPerm = requirePermission(PERMISSIONS.CONTRACTS_READ.resource, PERMISSIONS.CONTRACTS_READ.action);
const writePerm = requirePermission(PERMISSIONS.CONTRACTS_WRITE.resource, PERMISSIONS.CONTRACTS_WRITE.action);
const agreementsReadPerm = requirePermission(PERMISSIONS.AGREEMENTS_READ.resource, PERMISSIONS.AGREEMENTS_READ.action);

/**
 * #9312: citing a signed agreement as evidence also needs `agreements:read`
 * — the same gate as listing or downloading it (routes/contracts/documents.ts).
 * Without it, `contracts:write` alone would let a caller probe signed-agreement
 * ids (404 vs 200). Runs after the JSON validator, on either body shape: a
 * single evidence ref (POST …/evidence) or `{ evidence: [...] }` (…/deliver).
 */
async function agreementsReadForSignedAgreementEvidence(c: Context, next: Next) {
  const body = (c.req as unknown as { valid: (t: 'json') => unknown }).valid('json') as
    { kind?: string; evidence?: Array<{ kind: string }> };
  const refs = Array.isArray(body.evidence) ? body.evidence : [body];
  if (refs.some((r) => r.kind === 'contract_document')) return agreementsReadPerm(c, next);
  return next();
}

const orgParam = z.object({ orgId: z.string().guid() });
const deliverableParam = orgParam.extend({ id: z.string().guid() });
const occurrenceParam = orgParam.extend({ oId: z.string().guid() });
const evidenceParam = occurrenceParam.extend({ eId: z.string().guid() });

/**
 * #9961: an evidence chip may name the record it cites only when the caller
 * could open that record on its own surface. Read from the permissions the
 * route's `requirePermission` gate already resolved onto the context; absent
 * (no gate ran) → no labels.
 */
export function evidenceLabelAccessFrom(c: { get: (k: string) => unknown }): EvidenceLabelAccess {
  const perms = c.get('permissions') as UserPermissions | undefined;
  const can = (p: { resource: string; action: string }) => !!perms && hasPermission(perms, p.resource, p.action);
  return {
    documents: can(PERMISSIONS.DOCUMENTS_READ),
    reports: can(PERMISSIONS.REPORTS_READ),
    agreements: can(PERMISSIONS.AGREEMENTS_READ),
  };
}

export function deliverableActorFrom(c: { get: (k: string) => unknown }): DeliverableActor {
  const auth = c.get('auth') as AuthContext;
  return {
    userId: auth.user?.id ?? null,
    partnerId: auth.partnerId ?? null,
    accessibleOrgIds: auth.accessibleOrgIds,
    evidenceLabelAccess: evidenceLabelAccessFrom(c),
  };
}

/**
 * Maps `DeliverableServiceError` and `InvalidTransitionError`
 * (services/serviceDeliverableState.ts, status 409) onto the
 * `{ error, code, details? }` envelope. Both carry `status` + `code`, so the
 * match is structural rather than `instanceof` — the class identity is not
 * load-bearing, and a structural match also survives module mocking. Anything
 * else is rethrown for the global error handler.
 */
export function handleDeliverableError(c: { json: (b: unknown, s: number) => Response }, err: unknown): Response {
  if (
    err && typeof err === 'object' && 'status' in err && 'code' in err
    && typeof (err as { status: unknown }).status === 'number' && typeof (err as { code: unknown }).code === 'string'
  ) {
    const e = err as { status: number; code: string; message?: string; details?: unknown };
    return c.json(
      { error: e.message ?? e.code, code: e.code, ...(e.details !== undefined ? { details: e.details } : {}) },
      e.status,
    );
  }
  throw err;
}

// ── Deliverables ────────────────────────────────────────────────────────────

serviceDeliverableRoutes.get(
  '/:orgId/deliverables',
  scopes, readPerm,
  zValidator('param', orgParam), zValidator('query', listDeliverablesQuerySchema),
  async (c) => {
    try {
      return c.json({ data: await listDeliverables(c.req.valid('param').orgId, c.req.valid('query'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.post(
  '/:orgId/deliverables',
  scopes, writePerm,
  zValidator('param', orgParam), zValidator('json', createDeliverableSchema),
  async (c) => {
    try {
      return c.json({ data: await createDeliverable(c.req.valid('param').orgId, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

// ── Occurrences (literal `occurrences` segment — MUST precede `/:id`) ──────

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/:oId/deliver',
  scopes, writePerm,
  zValidator('param', occurrenceParam), zValidator('json', deliverOccurrenceSchema),
  agreementsReadForSignedAgreementEvidence,
  async (c) => {
    const { orgId, oId } = c.req.valid('param');
    try {
      return c.json({ data: await deliverOccurrence(orgId, oId, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/:oId/waive',
  scopes, writePerm,
  zValidator('param', occurrenceParam), zValidator('json', waiveOccurrenceSchema),
  async (c) => {
    const { orgId, oId } = c.req.valid('param');
    try {
      return c.json({ data: await waiveOccurrence(orgId, oId, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/:oId/reopen',
  scopes, writePerm,
  zValidator('param', occurrenceParam),
  async (c) => {
    const { orgId, oId } = c.req.valid('param');
    try {
      return c.json({ data: await reopenOccurrence(orgId, oId, deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/:oId/reschedule',
  scopes, writePerm,
  zValidator('param', occurrenceParam), zValidator('json', rescheduleOccurrenceSchema),
  async (c) => {
    const { orgId, oId } = c.req.valid('param');
    try {
      return c.json({ data: await rescheduleOccurrence(orgId, oId, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

// #9314 — bulk reschedule. 200 with per-id results; a refused/foreign id is
// reported in its own row (404 for a foreign org's id), never a whole-request
// failure and never a cross-tenant write.
serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/reschedule',
  scopes, writePerm,
  zValidator('param', orgParam), zValidator('json', bulkRescheduleOccurrencesSchema),
  async (c) => {
    const { orgId } = c.req.valid('param');
    const { occurrenceIds, dueAt, shiftDays } = c.req.valid('json');
    try {
      const input = dueAt !== undefined ? { occurrenceIds, dueAt } : { occurrenceIds, shiftDays: shiftDays as number };
      return c.json({ data: { results: await rescheduleOccurrences(orgId, input, deliverableActorFrom(c)) } });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/:oId/evidence',
  scopes, writePerm,
  zValidator('param', occurrenceParam), zValidator('json', addEvidenceSchema),
  agreementsReadForSignedAgreementEvidence,
  async (c) => {
    const { orgId, oId } = c.req.valid('param');
    try {
      return c.json({ data: await addEvidence(orgId, oId, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

// Spec §7 upload-on-deliver (W03). Two writes, ordered: the document must
// exist before it can be evidence. If the link fails the document survives as
// an ordinary library row rather than a dangling upload — deliberately NOT
// compensated, because a technician's uploaded artifact is customer data we
// would rather keep and re-link than silently discard.
//
// Gated on documents:write AS WELL AS contracts:write: the route files an org
// document, and a contracts-only role (Partner Billing) must not gain a side
// door into the document library through it.
serviceDeliverableRoutes.post(
  '/:orgId/deliverables/occurrences/:oId/evidence/upload',
  scopes, writePerm,
  requirePermission(PERMISSIONS.DOCUMENTS_WRITE.resource, PERMISSIONS.DOCUMENTS_WRITE.action),
  zValidator('param', occurrenceParam),
  userRateLimit('deliverable-evidence-upload', 30, 60),
  async (c) => {
    const { orgId, oId } = c.req.valid('param');
    const actor = deliverableActorFrom(c);
    const parsed = await parseUpload(c);
    if ('error' in parsed) {
      return c.json({ error: 'Expected a multipart body with exactly one file part named "file"', code: 'INVALID_MULTIPART' }, 400);
    }
    const title = (parsed.fields.title ?? '').trim() || parsed.file.filename.trim() || 'Evidence';
    try {
      const occ = await getOccurrenceOr404(orgId, oId, actor);
      const deliverable = await getDeliverable(orgId, occ.deliverableId, actor);
      const doc = await uploadDocument(orgId, {
        title: title.slice(0, 200),
        description: parsed.fields.description?.trim() ? parsed.fields.description.slice(0, 4000) : null,
        category: 'evidence',
        portalVisible: deliverable.portalVisible,
        file: parsed.file,
      }, actor);
      return c.json({ data: await addEvidence(orgId, oId, { kind: 'document', documentId: doc.id }, actor) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.delete(
  '/:orgId/deliverables/occurrences/:oId/evidence/:eId',
  scopes, writePerm,
  zValidator('param', evidenceParam),
  async (c) => {
    const { orgId, oId, eId } = c.req.valid('param');
    try {
      return c.json({ data: await removeEvidence(orgId, oId, eId, deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

// ── Apply a template set (literal segment — MUST precede `/:id`) ───────────

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/apply-template',
  scopes, writePerm,
  zValidator('param', orgParam), zValidator('json', applyTemplateSetSchema),
  async (c) => {
    const { setId, contractId, effectiveFrom, ownerUserId } = c.req.valid('json');
    try {
      return c.json({
        data: await applyTemplateSet(
          c.req.valid('param').orgId, setId,
          { contractId, effectiveFrom, ownerUserId },
          templateActorFrom(c),
        ),
      });
    } catch (err) { return handleTemplateError(c, err); }
  },
);

// ── Bulk move onto another contract (#9302; literal segment — MUST precede `/:id`) ──

serviceDeliverableRoutes.post(
  '/:orgId/deliverables/move',
  scopes, writePerm,
  zValidator('param', orgParam), zValidator('json', moveDeliverablesSchema),
  async (c) => {
    try {
      return c.json({ data: await moveDeliverables(c.req.valid('param').orgId, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

// ── Single deliverable (param matchers last) ───────────────────────────────

serviceDeliverableRoutes.get(
  '/:orgId/deliverables/:id',
  scopes, readPerm,
  zValidator('param', deliverableParam),
  async (c) => {
    const { orgId, id } = c.req.valid('param');
    try {
      return c.json({ data: await getDeliverable(orgId, id, deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.patch(
  '/:orgId/deliverables/:id',
  scopes, writePerm,
  zValidator('param', deliverableParam), zValidator('json', updateDeliverableSchema),
  async (c) => {
    const { orgId, id } = c.req.valid('param');
    try {
      return c.json({ data: await updateDeliverable(orgId, id, c.req.valid('json'), deliverableActorFrom(c)) });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.delete(
  '/:orgId/deliverables/:id',
  scopes, writePerm,
  zValidator('param', deliverableParam),
  async (c) => {
    const { orgId, id } = c.req.valid('param');
    try {
      await deactivateDeliverable(orgId, id, deliverableActorFrom(c));
      return c.json({ data: { ok: true } });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);

serviceDeliverableRoutes.get(
  '/:orgId/deliverables/:id/occurrences',
  scopes, readPerm,
  zValidator('param', deliverableParam), zValidator('query', listOccurrencesQuerySchema),
  async (c) => {
    const { orgId, id } = c.req.valid('param');
    const query = c.req.valid('query');
    const { state, order } = query;
    try {
      const data = await listOccurrences(orgId, id, query, deliverableActorFrom(c));
      // A server that does not know `state` and `order` ignores them. So the
      // answer names the ones it followed, and a caller can tell the two apart.
      return c.json(state || order ? { data, applied: { state, order } } : { data });
    } catch (err) { return handleDeliverableError(c, err); }
  },
);
