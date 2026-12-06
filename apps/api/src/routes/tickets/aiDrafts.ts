import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { requireScope, requirePermission, requireInteractiveSession } from '../../middleware/auth';
import { and, eq } from 'drizzle-orm';
import { assertionProofSchema, mobileHwKeyProofSchema } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { ticketDrafts } from '../../db/schema/ticketDrafts';
// W07: the send-as-AI services load on first use. They pull in the approvals
// decide core, which suites that partially mock the schema barrel for the
// sibling ticket routes cannot satisfy at import time.
const sendAsAiModule = () => import('../../services/ticketReply/sendAsAi');
const cancelOfferedReplyIntent = async (intentId: string) =>
  (await import('../../services/ticketReply/cancelOfferedReply')).cancelOfferedReplyIntent(intentId);
import { PERMISSIONS } from '../../services/permissions';
import { listActiveTicketDrafts, sendTicketDraft, discardTicketDraft, postProposalNote } from '../../services/ticketService';
import { getLatestTicketProposal } from '../../services/aiTicketProposal';
import { getScopedTicketOr404, actorFrom, handleServiceError } from './tickets';
import { ERROR_CODES } from '@breeze/shared';

// P2-4 (#4191), Task A10 — human draft routes: list a ticket's active AI
// drafts, "send as me" a reply draft, or discard one (either kind — discard
// has no kind restriction). A `resolution_note` draft is NEVER SENDABLE
// here (sendTicketDraft 409s on kind !== 'reply') — it is consumed only via
// the resolve flow (`POST /:id/status` with `aiDraftId`, tickets.ts). Same
// RBAC/org-scoping idiom as the sibling `/:id/triage-suggestion` routes in
// ./tickets.ts: tickets:read for the list, tickets:write for the mutations,
// `getScopedTicketOr404` for tenant + site-axis scoping.
export const ticketAiDraftsRoutes = new Hono();

const idParam = z.object({ id: z.string().guid() });
const draftParam = z.object({ id: z.string().guid(), draftId: z.string().guid() });
const sendDraftSchema = z.object({
  // Optional edited body — the technician may tweak the draft before sending.
  // Absent/blank falls back to the draft's own stored content.
  content: z.string().trim().min(1).max(50_000).optional()
});

ticketAiDraftsRoutes.get(
  '/:id/ai-drafts',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    const drafts = await listActiveTicketDrafts(id);
    // W07 (#4176): each reply draft carries its "Send as AI assistant" state.
    const replyDraftIds = drafts.filter((d) => d.kind === 'reply').map((d) => d.id);
    const states = replyDraftIds.length === 0
      ? {}
      : await runOutsideDbContext(async () => (await sendAsAiModule()).loadTicketReplyStates(auth, { id, orgId: found.orgId }, replyDraftIds));
    return c.json({ data: drafts.map((d) => (d.kind === 'reply' && states[d.id] ? { ...d, replyState: states[d.id] } : d)) });
  }
);

ticketAiDraftsRoutes.post(
  '/:id/ai-drafts/:draftId/send',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', draftParam),
  zValidator('json', sendDraftSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id, draftId } = c.req.valid('param');
    const body = c.req.valid('json');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    try {
      const offeredIntentId = await offeredIntentOf(found.orgId, draftId);
      const result = await sendTicketDraft(id, draftId, body.content, actorFrom(c));
      // W07: a technician sent it as themselves, so the AI card is withdrawn.
      if (offeredIntentId) await cancelOfferedReplyIntent(offeredIntentId);
      return c.json({ data: result.comment });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

ticketAiDraftsRoutes.post(
  '/:id/ai-drafts/:draftId/discard',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', draftParam),
  async (c) => {
    const auth = c.get('auth');
    const { id, draftId } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    try {
      const offeredIntentId = await offeredIntentOf(found.orgId, draftId);
      const result = await discardTicketDraft(id, draftId, actorFrom(c));
      if (offeredIntentId) await cancelOfferedReplyIntent(offeredIntentId);
      return c.json({ data: result });
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);

// W07 (#4176): the draft's offered AI reply card, read before a send or
// discard consumes the draft, so the card can be withdrawn after it.
async function offeredIntentOf(orgId: string, draftId: string): Promise<string | null> {
  const [row] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ intentId: ticketDrafts.intentId })
    .from(ticketDrafts)
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.orgId, orgId)))
    .limit(1)));
  return row?.intentId ?? null;
}

// W07 (#4176, W00 C8): "Send as AI assistant". Same gates as "Send as me",
// plus an interactive human session. `body` is the text the card displayed
// and is required: only an intent pinning exactly that text is decided, so a
// click never publishes text its request did not carry. `proof` and
// `stepUpGrantId` are parsed as POST /approvals/:id/approve parses them; a
// malformed value is 400.
const sendAsAiSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  proof: z.union([mobileHwKeyProofSchema, assertionProofSchema]).optional(),
  stepUpGrantId: z.string().uuid().optional(),
}).strict();

ticketAiDraftsRoutes.post(
  '/:id/ai-drafts/:draftId/send-as-ai',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  requireInteractiveSession(),
  zValidator('param', draftParam),
  zValidator('json', sendAsAiSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id, draftId } = c.req.valid('param');
    const body = c.req.valid('json');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);

    const { SendAsAiError, sendDraftAsAi } = await sendAsAiModule();
    try {
      // Outside the request transaction: minting fans out approval rows owned
      // by other users (42501 inside an org-scoped request context).
      const result = await runOutsideDbContext(() => sendDraftAsAi(
        auth,
        { id, orgId: found.orgId },
        draftId,
        body.body,
        {
          ...(body.proof !== undefined ? { proof: body.proof } : {}),
          ...(body.stepUpGrantId !== undefined ? { stepUpGrantId: body.stepUpGrantId } : {}),
        },
      ));
      if ('stepUpRequired' in result) {
        return c.json({ error: 'step_up_required', requiredLevel: result.requiredLevel, approvalRequestId: result.approvalRequestId }, 403);
      }
      return c.json({ data: result });
    } catch (err) {
      if (err instanceof SendAsAiError) return c.json(err.body, err.status as 400);
      return handleServiceError(c, err);
    }
  }
);

// #4211 (W01) — the ticket-detail view of the agent's triage proposal, and the
// one-click "post it as me". Same RBAC/scoping idiom as the ai-drafts routes
// above: tickets:read for the read, tickets:write for the post.
const postNoteSchema = z.object({
  runId: z.string().guid(),
  // The technician may edit the summary before posting. Bounded by the
  // proposal's own summary cap (TicketTriageProposal.summary: 1..2000).
  content: z.string().trim().min(1).max(2000)
}).strict();   // .strict() is load-bearing: it rejects an `isPublic` field
               // outright rather than silently ignoring it. This endpoint has
               // no public variant, by design.

ticketAiDraftsRoutes.get(
  '/:id/ai-proposal',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    return c.json({ data: await getLatestTicketProposal(id) });
  }
);

ticketAiDraftsRoutes.post(
  '/:id/ai-proposal/post-note',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', postNoteSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { runId, content } = c.req.valid('json');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const found = await getScopedTicketOr404(auth, id);
    if (!found) return c.json({ error: 'Ticket not found', code: ERROR_CODES.NOT_FOUND }, 404);
    try {
      const { comment } = await postProposalNote(id, runId, content, actorFrom(c));
      return c.json({ data: { commentId: comment.id } }, 201);
    } catch (err) {
      return handleServiceError(c, err);
    }
  }
);
