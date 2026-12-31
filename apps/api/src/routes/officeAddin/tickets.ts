import { and, eq, isNull } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { db, runOutsideDbContext } from '../../db';
import { runDetachedFromRequest } from '../../db/requestStatementBudget';
import { partners, tickets } from '../../db/schema';
import { zValidator } from '../../lib/validation';
import { officeAddinTechAuthMiddleware, requireAddinCapability } from '../../middleware/officeAddinTechAuth';
import { checkBudgetDetailed } from '../../services/aiCostTracker';
import { aiDenialBody } from '../../services/aiDenialCode';
import {
  isAiBudgetLockTimeout,
  markAiBudgetReservationIndeterminate,
  releaseUnusedAiBudgetReservation,
  reserveAiBudget,
} from '../../services/aiBudgetReservations';
import { writeAuditEvent } from '../../services/auditEvents';
import { applyDlp } from '../../services/clientAiDlp';
import { getOrgPolicy } from '../../services/clientAiPolicy';
import { captureException } from '../../services/sentry';
import { ticketThreadAnchor } from '../../services/inboundEmail/outboundThreading';
import { matchContactByEmail } from '../../services/contacts/crud';
import { emailAuthorRole, insertEmailAuthoredComment } from '../../services/inboundEmail/emailComments';
import { resolveConfirmedContact, findPortalUserByEmail } from '../../services/officeAddin/addinContacts';
import { draftTicketFromEmail, EmailDraftFailedError } from '../../services/officeAddin/aiEmailDraft';
import { LlmUnavailableError } from '../../services/llm/llmUnavailableError';
import { anthropicClientFor, type MessageAttempt } from '../../services/aiModels/connectionFactory';
import {
  FailoverExhaustedError,
  isPreOutputMessagesFailure,
  reserveFailoverHop,
  runWithFailover,
  settleZeroUsageHop,
  type FailoverHop,
} from '../../services/aiModels/failoverDispatch';
import { messagesUsage, messagesUsageAfterDispatchError } from '../../services/aiModels/invocationUsage';
import { oneShotUnavailableAnswer } from '../../services/aiModels/oneShotUnavailable';
import { resolveModel } from '../../services/aiModels/resolveModel';
import { safeErrorMessage } from '../../services/aiModels/safeDbError';
import { settleInvocation } from '../../services/aiModels/settleInvocation';
import { turnBindingFrom, type TurnBinding } from '../../services/aiModels/turnBinding';
import { claimMessageLink, findLinkByMessageId, normalizeMessageId } from '../../services/ticketEmailLinks';
import {
  addTicketComment,
  createTicket,
  getPortalUserForValidation,
  TicketServiceError,
  toAddinTicketSummary,
  type AddinTicketSummary,
  type TicketActor,
} from '../../services/ticketService';
import type { OfficeAddinTechAuth } from '../../middleware/officeAddinTechAuth';
import type { TicketType } from '@breeze/shared';
import { draftSchema, fromEmailSchema, linkEmailSchema } from './schemas';

/**
 * Outlook tech add-in ticket creation (spec §3.2, Task 16).
 *
 * ONE message-id, ONE ticket — across BOTH channels. The add-in and the inbound
 * poller both claim the RFC 5322 Message-ID in `ticket_email_links`, whose
 * (partner_id, message_id) unique index is the only arbiter. Everything else in
 * this file exists to make the loser of that race leave no trace.
 *
 * TRANSACTION SHAPE (the load-bearing part):
 *   The whole handler already runs inside the tech middleware's
 *   `withDbAccessContext`, i.e. ONE open transaction. `claimMessageLink` uses
 *   `onConflictDoNothing`, so losing the race raises NO database error — the
 *   transaction is perfectly healthy and a plain try/catch could not undo the
 *   ticket we just inserted.
 *
 *   So the create+stamp+claim sequence runs inside a NESTED `db.transaction(...)`.
 *   Under drizzle's postgres-js driver a nested transaction is a SAVEPOINT
 *   (PostgresJsTransaction.transaction -> session.client.savepoint), so throwing
 *   `MessageClaimRaceError` out of that callback emits ROLLBACK TO SAVEPOINT,
 *   while the enclosing request transaction stays alive and usable.
 *   The statements inside the callback are issued through the ambient `db`
 *   proxy (which resolves to the OUTER transaction) rather than the savepoint's
 *   own `tx` handle — that is deliberate and correct: a savepoint is a
 *   connection-level marker, and both objects drive the same reserved
 *   connection, so everything between SAVEPOINT and ROLLBACK TO SAVEPOINT is
 *   undone regardless of which handle issued it. Routing through the ambient
 *   proxy is also what keeps the RLS GUCs (set with SET LOCAL on the outer
 *   transaction) and every service's own `db` import working unchanged.
 *
 *   This correctness argument DEPENDS on the ambient context existing: with no
 *   outer transaction, `db.transaction(...)` opens a real top-level transaction
 *   while the callback's statements still route to the bare pool, so nothing
 *   would roll back. The route is only ever reachable through
 *   `officeAddinTechAuthMiddleware`, which always opens one.
 *
 *   After the rollback we re-read the winner's association with an ordinary
 *   scoped query — no `runOutsideDbContext` / system-context escalation is
 *   needed, because the request transaction was never aborted and the caller's
 *   partner-scope context still grants exactly the visibility we want.
 *
 *   WHAT THE SAVEPOINT DOES AND DOES NOT UNDO. It undoes exactly the writes
 *   issued on THIS connection inside the callback: the `tickets` row, its
 *   threading stamp, and the `ticket_email_links` claim attempt. It does NOT
 *   undo work that deliberately leaves this connection or this transaction:
 *     - `allocateInternalTicketNumber` runs under
 *       `runOutsideDbContext(withSystemDbAccessContext(...))`, i.e. its own
 *       short transaction on another connection. The loser therefore BURNS a
 *       per-partner counter value. That is by design (see the comment inside
 *       `allocateInternalTicketNumber` in ticketNumbers.ts —
 *       gaps in ticket numbers are acceptable, and holding the partner row lock
 *       inside the request transaction would be worse).
 *     - `emitTicketEvent` enqueues a BullMQ job for a ticket id that will not
 *       exist. Ticket-event consumers already MUST treat ticket-not-found as
 *       retryable rather than terminal (see the NOTE above `createTicket` in
 *       ticketService.ts), so the job retries and expires instead of
 *       corrupting anything.
 *     - `createAuditLogAsync` leaves an orphan `ticket.create` audit row.
 *     - `resolveConfirmedContact` (the `create_contact` requester branch) runs
 *       before the nested transaction opens, so the requester's `contacts`
 *       row survives a claim-race loser. Intentional: the technician
 *       explicitly confirmed that person, and they stay valid for the winning
 *       ticket / future ones. (#3258 — this used to be a `portal_users` row.)
 *   The first three are pre-existing consequences of the shapes those helpers
 *   chose; the route adds no new escape. The route's OWN audit event
 *   (`office_addin.ticket.created_from_email`) is written only after the nested
 *   transaction commits, so it never describes a ticket that vanished.
 *
 * Proven end-to-end against real Postgres in
 * `src/__tests__/integration/ticketEmailLinksClaim.integration.test.ts`
 * ("add-in create loses the race..."), which asserts the loser's ticket row is
 * absent afterwards.
 */
export const officeAddinTicketRoutes = new Hono();

officeAddinTicketRoutes.use('*', officeAddinTechAuthMiddleware);

/**
 * Thrown INSIDE the nested transaction to trigger the savepoint rollback.
 * `commentId` is optional because Task 16's create path never claims one
 * (`addin_create` links carry no comment); Task 17's link path always does.
 */
class MessageClaimRaceError extends Error {
  constructor(public readonly existing: { ticketId: string; orgId: string; commentId?: string | null }) {
    super('message-id claimed concurrently');
    this.name = 'MessageClaimRaceError';
  }
}

/** Comment length cap for a link-quoted email; ticket_comments.content has no DB-level limit, so
 * this mirrors fromEmailSchema's description cap (spec §3.3) rather than relying on one. */
const LINKED_COMMENT_MAX = 100_000;

function buildQuotedEmail(input: { from: { email: string; name?: string | null }; subject: string; bodyText: string }): string {
  const name = input.from.name?.trim() || input.from.email;
  const quoted = `From: ${name} <${input.from.email}>\nSubject: ${input.subject}\n\n${input.bodyText}`;
  return quoted.length > LINKED_COMMENT_MAX ? quoted.slice(0, LINKED_COMMENT_MAX) : quoted;
}

const SUMMARY_COLUMNS = {
  id: tickets.id,
  orgId: tickets.orgId,
  internalNumber: tickets.internalNumber,
  subject: tickets.subject,
  status: tickets.status,
  priority: tickets.priority,
  ticketType: tickets.ticketType,
  updatedAt: tickets.updatedAt,
  submittedBy: tickets.submittedBy,
  requesterContactId: tickets.requesterContactId,
  submitterEmail: tickets.submitterEmail,
  emailThreadKey: tickets.emailThreadKey,
};

interface TicketRowForSummary {
  id: string;
  orgId: string;
  internalNumber: string | null;
  subject: string;
  status: string;
  priority: string | null;
  ticketType?: TicketType;
  updatedAt: Date;
  submitterEmail: string | null;
  emailThreadKey?: string | null;
}

// Delegates to ticketService.toAddinTicketSummary so the add-in sees ONE
// ticket shape (the @breeze/shared wire type) across /email-context and this
// route.
function toSummary(row: NonNullable<Awaited<ReturnType<typeof loadTicket>>>, submitterEmail: string | null): AddinTicketSummary {
  // The serializer spreads the row. Keep the role lookup fields out of the response.
  const { submittedBy: _submittedBy, requesterContactId: _requesterContactId, ...summary } = row;
  return toAddinTicketSummary(summary, submitterEmail);
}

/**
 * Partner-scoped ticket load. RLS narrows further; the explicit partner
 * predicate is the app-layer half of the same boundary.
 *
 * `excludeDeleted` is opt-in per call site, because the two callers want
 * opposite things from a soft-deleted ticket:
 *   - the follow-up branch MUST exclude it. Continuing a deleted closed
 *     original is precisely what threadMatcher.ts:123 refuses to do ("a deleted
 *     closed original must not spawn a continuation"), and this route would
 *     otherwise be a way around that invariant.
 *   - the link fast path MUST NOT. A `ticket_email_links` row outlives the soft
 *     delete of its ticket, so hiding it here would make the route mint a
 *     SECOND ticket for a message that is already claimed — the exact duplicate
 *     the ledger exists to prevent. Answering `alreadyExisted` with a
 *     soft-deleted ticket is the lesser evil.
 */
async function loadTicket(
  ticketId: string,
  partnerId: string,
  opts: { excludeDeleted?: boolean } = {}
) {
  const rows = await db
    .select(SUMMARY_COLUMNS)
    .from(tickets)
    .where(
      and(
        eq(tickets.id, ticketId),
        eq(tickets.partnerId, partnerId),
        ...(opts.excludeDeleted ? [isNull(tickets.deletedAt)] : [])
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Turn an existing (partner, message-id) association into this route's response.
 * Same rule for the pre-check fast path and the post-rollback race path:
 *   - the linked ticket lives in the org the technician asked for, and they can
 *     reach it -> 200 `alreadyExisted` (an idempotent replay; the pane just
 *     re-attaches to the ticket that already represents this message)
 *   - anything else (another org, or an org this technician cannot see) -> 409
 *     `message_linked_elsewhere`. The ticket is echoed when it is visible so
 *     the pane can offer "open it"; it is null when it is not, which is itself
 *     the answer ("someone else's ticket owns this message").
 */
async function respondToExistingLink(
  c: Context,
  link: { ticketId: string; orgId: string },
  auth: OfficeAddinTechAuth,
  requestedOrgId: string,
  submitterEmail: string
): Promise<Response> {
  const accessible = auth.canAccessOrg(link.orgId);
  const row = accessible ? await loadTicket(link.ticketId, auth.partnerId) : null;
  const summary = row ? toSummary(row, submitterEmail) : null;

  if (accessible && row && link.orgId === requestedOrgId) {
    return c.json({ ticket: summary, alreadyExisted: true }, 200);
  }
  return c.json({ error: 'message_linked_elsewhere', ticket: summary }, 409);
}

/**
 * Task 17's sibling of `respondToExistingLink` above, for a route that already
 * targets ONE specific ticket (the `:id` in the URL) rather than an org. The
 * match rule is therefore ticket-identity, not org-identity: a link that
 * already points at THIS ticket is a true idempotent replay (200, no second
 * comment); a link pointing anywhere else — even another ticket in the SAME
 * org — is a conflict (409), because "link this message to ticket X" cannot
 * silently resolve to ticket Y. Reuses `loadTicket`/`toSummary` for the
 * accessibility + summary shape, same as `respondToExistingLink`.
 */
async function respondToLinkConflict(
  c: Context,
  existing: { ticketId: string; orgId: string; commentId?: string | null },
  auth: OfficeAddinTechAuth,
  targetTicketId: string,
  submitterEmail: string
): Promise<Response> {
  if (existing.ticketId === targetTicketId) {
    return c.json({ linked: true, alreadyLinked: true, commentId: existing.commentId ?? null }, 200);
  }
  const accessible = auth.canAccessOrg(existing.orgId);
  const row = accessible ? await loadTicket(existing.ticketId, auth.partnerId) : null;
  const summary = row ? toSummary(row, submitterEmail) : null;
  return c.json({ error: 'message_linked_elsewhere', ticket: summary }, 409);
}

const DRAFT_TIMEOUT_MS = 20_000;

class DraftTimeoutError extends Error {
  constructor(ms: number) {
    super(`ai email draft timed out after ${ms}ms`);
    this.name = 'DraftTimeoutError';
  }
}

/** A failover hop reached after the response already timed out: never dispatched. */
class DraftAbandonedError extends Error {
  constructor() {
    super('ai email draft abandoned after the response timed out');
    this.name = 'DraftAbandonedError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DraftTimeoutError(ms)), ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * Settle one draft's spend through the single billing path: the invocation
 * ledger rows, the organization usage aggregates, the reservation close and,
 * for platform funding, the prepaid credit draw-down all happen inside
 * `settleInvocation`. Each attempt is billed under the model
 * it requested, from the rate snapshot the resolver bound before admission.
 *
 * Best effort throughout: the pane already has its draft, and a metering
 * failure must never turn a good draft into a 503. A failure here leaves a
 * known provider outcome unaccounted, so the reservation goes indeterminate
 * (keeps consuming capacity) rather than silently freeing the cap it held.
 */
async function settleDraftUsage(input: {
  binding: TurnBinding;
  orgId: string;
  userId: string | null;
  reservationId: string;
  attempts: MessageAttempt[];
  /** The draft died mid-dispatch (e.g. a refusal's fallback call threw): bill the completed attempts as an error. */
  dispatchFailed?: boolean;
}): Promise<void> {
  try {
    const { usage, outcome } = input.dispatchFailed
      ? messagesUsageAfterDispatchError(input.binding, input.attempts)
      : messagesUsage(input.binding, input.attempts);
    const settled = await settleInvocation({
      binding: input.binding,
      orgId: input.orgId,
      userId: input.userId,
      sessionId: null,
      agentRunId: null,
      sourceRef: 'office_email_draft',
      usage,
      outcome,
      reservationId: input.reservationId,
    });
    // S1: deferred but not persisted — recorded nowhere (settleInvocation
    // reported it). Keep the reservation held, never released.
    if (settled.unrecorded) await markDraftReservationIndeterminate(input.orgId, input.reservationId);
  } catch (err) {
    // Settlement errors are DB errors: scrubbed before any log or report (S3).
    const message = safeErrorMessage(err);
    console.error('[office-addin] draft usage accounting failed', { reservationId: input.reservationId, error: message });
    captureException(new Error(`office draft usage settlement failed: ${message}`), undefined, {
      org_id: input.orgId, ai_reservation_id: input.reservationId,
    });
    await markDraftReservationIndeterminate(input.orgId, input.reservationId);
  }
}

/** Never throws; a failure is reported scrubbed. */
async function markDraftReservationIndeterminate(orgId: string, reservationId: string): Promise<void> {
  await markAiBudgetReservationIndeterminate({ orgId, reservationId }).catch((markError) => {
    const message = safeErrorMessage(markError);
    console.error('[office-addin] draft reservation could not be marked indeterminate', { reservationId, error: message });
    captureException(new Error(`office draft reservation not retained as indeterminate: ${message}`), undefined, {
      org_id: orgId, ai_reservation_id: reservationId,
    });
  });
}

/**
 * Partner-level AI entitlement for the add-in's AI features (spec §6). This is
 * the SAME flag the client-AI Entra exchange gates on
 * (`services/clientAiExchange.ts`: `partners.ai_for_office_enabled`), so a
 * partner who has not bought AI for Office cannot spend model tokens through
 * the Outlook pane either. Read by partner id — the technician's binding
 * already fixes the partner, so no org join is needed.
 */
async function partnerAiEnabled(partnerId: string): Promise<boolean> {
  const rows = await db
    .select({ enabled: partners.aiForOfficeEnabled })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);
  return rows[0]?.enabled === true;
}

/**
 * AI email -> ticket draft (spec Task 19). A prefill only: subject + a plain-
 * English summary + a suggested time estimate. Never blocks ticket creation —
 * every failure answers with a non-200 (403 no entitlement, 503 no key /
 * timeout / model error, and the DLP block's 422 is one of them too), and ANY
 * non-200 makes the pane fall back to a deterministic (non-AI) prefill.
 *
 * Check order is entitlement -> LLM config -> DLP -> model: the cheapest and most
 * authoritative "you may not do this at all" answer first, so an unentitled
 * partner never reaches DLP evaluation or the model.
 */
// Registered as '/draft' — the router is mounted under '/tickets' in
// ./index.ts, so the external path stays POST /office-addin/tickets/draft
// (same for '/from-email' and '/:id/link-email' below).
officeAddinTicketRoutes.post(
  '/draft',
  requireAddinCapability('ticket-create'),
  zValidator('json', draftSchema),
  async (c) => {
    const auth = c.get('officeAddinAuth');
    const input = c.req.valid('json');

    if (!auth.canAccessOrg(input.orgId)) {
      return c.json({ error: 'not_found' }, 404);
    }

    if (!(await partnerAiEnabled(auth.partnerId))) {
      return c.json({ error: 'ai_not_enabled' }, 403);
    }

    const resolved = await resolveModel({
      partnerId: auth.partnerId, orgId: input.orgId, userId: auth.userId, surface: 'office_ticket', maxTokens: 1024,
    });
    if (!resolved.ok) {
      const answer = oneShotUnavailableAnswer(resolved);
      return c.json(answer.body, answer.status);
    }
    let client;
    try {
      client = anthropicClientFor(resolved, { surface: 'one_shot_email_draft', orgId: input.orgId });
    } catch (err) {
      if (err instanceof LlmUnavailableError) {
        return c.json({ error: 'ai_unavailable' }, 503);
      }
      throw err;
    }
    const binding = turnBindingFrom(resolved);
    // Admission first: the configured budget AND the prepaid platform
    // credit balance, answered as the established 402 before any DLP evaluation
    // or provider contact, for the funding the resolver chose. The reservation
    // below is the separate atomic organization-cap fence — this
    // check does not replace it.
    const budgetDenial = await checkBudgetDetailed(input.orgId, resolved.funding);
    if (budgetDenial) {
      return c.json(aiDenialBody(budgetDenial), 402);
    }

    const policy = await getOrgPolicy(input.orgId);
    const dlpResult = await applyDlp({ text: input.bodyText, dlpConfig: policy?.dlpConfig, orgId: input.orgId });
    if (dlpResult.action === 'block') {
      return c.json({ error: 'dlp_blocked' }, 422);
    }

    // Reserve AFTER DLP (a blocked draft then never has to hand capacity back)
    // and immediately BEFORE dispatch, so no sibling call can be admitted
    // against the same remaining cap. The provider gets a token ceiling derived
    // from what was actually reserved.
    // S8: no stable request identity reaches this surface — the client sends
    // no message/draft id — so the key is random per dispatch. The unique
    // (org_id, idempotency_key) index is therefore a structural guarantee
    // that two dispatches never share a reservation row, NOT a replay guard.
    // The one caller with a real identity uses it: `ai-agent-run:${run.id}`
    // in services/aiAgents/runLoop.ts. Give this one a stable key only when
    // the request schema starts carrying a client-generated id.
    // Hop 0's key; a failover hop n reserves `<key>:hop:<n>` (W09).
    const reservationKey = `office-email-draft:${crypto.randomUUID()}`;
    let reservation;
    try {
      reservation = await reserveAiBudget({
        orgId: input.orgId,
        idempotencyKey: reservationKey,
        billingSource: resolved.funding,
        binding,
      });
    } catch (err) {
      if (isAiBudgetLockTimeout(err)) return c.json({ error: 'AI_BUDGET_LOCK_TIMEOUT' }, 503);
      throw err;
    }
    if (reservation.kind === 'denied') {
      return c.json({ error: 'ai_budget_exceeded' }, 429);
    }

    // W09 (#7607): a pre-output provider failure fails over along the
    // office_ticket assignment's fallback list; each hop is admitted, reserved
    // and settled on its own (failoverDispatch.ts). With no list the original
    // error comes straight back and the W03 handling below is unchanged.
    // `current` is the hop in flight: failure handling settles THAT hop.
    let current: FailoverHop = {
      index: 0, resolved, binding, reservationId: reservation.reservationId, idempotencyKey: reservationKey,
      reservedCostCents: reservation.kind === 'reserved' ? reservation.reservedCostCents : null,
    };
    // Once the pane has had its 503 nobody is waiting for a draft: a hop that
    // fails after that never buys a further one.
    let abandoned = false;
    const settleOn = (hop: FailoverHop, attempts: MessageAttempt[], dispatchFailed = false) => settleDraftUsage({
      binding: hop.binding, orgId: input.orgId, userId: auth.userId, reservationId: hop.reservationId, attempts, dispatchFailed,
    });
    const draftPromise = runWithFailover({
      first: current,
      reResolve: async ({ excludeOfferingIds, cause, origin }) => abandoned
        ? { ok: false, reason: 'model_unavailable', recoverable: true, offeringId: null, message: 'The draft request was abandoned.' }
        : resolveModel({
          partnerId: auth.partnerId, orgId: input.orgId, userId: auth.userId, surface: 'office_ticket', maxTokens: 1024,
          excludeOfferingIds, failoverCause: cause, failoverOrigin: origin,
        }),
      reserveHop: reserveFailoverHop({ orgId: input.orgId }),
      attempt: (hop) => {
        current = hop;
        if (abandoned) return Promise.reject(new DraftAbandonedError());
        let hopClient = client;
        if (hop.index > 0) {
          try {
            hopClient = anthropicClientFor(hop.resolved, { surface: 'one_shot_email_draft', orgId: input.orgId });
          } catch (clientError) {
            // Nothing was sent on this hop: its reservation is handed back below.
            return Promise.reject(new EmailDraftFailedError('Backup model client unavailable', [], false, { cause: clientError }));
          }
        }
        return draftTicketFromEmail({
          subject: input.subject,
          bodyText: dlpResult.text ?? input.bodyText,
          resolved: hop.resolved,
          client: hopClient,
          // This hop's OWN allowance (Codex review 6), never hop 0's.
          ...(hop.reservedCostCents !== null ? { budgetCents: hop.reservedCostCents } : {}),
        });
      },
      settleFailedHop: settleZeroUsageHop({
        orgId: input.orgId, userId: auth.userId, sessionId: null, agentRunId: null, sourceRef: 'office_email_draft',
      }),
      // A draft error carrying a completed attempt (attempt 1 answered, attempt 2
      // failed) never fails over: those tokens bill on this hop.
      isPreOutput: isPreOutputMessagesFailure,
    });
    try {
      const { value: draft, hop: served } = await withTimeout(draftPromise, DRAFT_TIMEOUT_MS);
      // Usage accounting (spec §6). This one-shot draft has no `ai_sessions`
      // row; every attempt (a failed-then-recovered attempt 1 included) is
      // billed in the one settlement, on the hop that served it.
      await settleOn(served, draft.attempts);
      const { attempts: _attempts, ...prefill } = draft;
      return c.json({ draft: prefill }, 200);
    } catch (err) {
      // Blanket 503 for the pane's deterministic fallback, but never silent —
      // a model/timeout/parse failure here is otherwise invisible in prod.
      console.error('[office-addin] draft failed', safeErrorMessage(err));
      const reservationId = current.reservationId;
      const settle = (attempts: MessageAttempt[], dispatchFailed = false) => settleOn(current, attempts, dispatchFailed);
      if (err instanceof FailoverExhaustedError) {
        // Every hop runWithFailover tried is already settled on its own reservation.
      } else if (err instanceof DraftTimeoutError) {
        abandoned = true;
        // Outcome unknown NOW, so the reservation goes indeterminate and keeps
        // consuming capacity — it is never released on a timeout. The provider
        // promise can still outlive the response timeout, so observe it and
        // settle the eventual usage without delaying the deterministic
        // fallback (settlement accepts an indeterminate reservation). The
        // callback must not inherit the request's transaction: it runs after
        // that transaction has closed, so accounting opens a fresh context.
        // W09: the reservation held is the hop IN FLIGHT; the late result
        // settles on the hop that actually served (or failed) it. Nor does it
        // carry the request's statement budget: it settles after the response
        // (requestStatementBudget.ts).
        await markDraftReservationIndeterminate(input.orgId, reservationId);
        void runDetachedFromRequest(() => runOutsideDbContext(() => draftPromise.then(
          ({ value: lateDraft, hop: lateServed }) => settleOn(lateServed, lateDraft.attempts),
          (lateErr) => {
            if (lateErr instanceof EmailDraftFailedError && lateErr.attempts.length > 0) {
              return settle(lateErr.attempts, lateErr.providerOutcomeUnknown);
            }
            if (lateErr instanceof DraftAbandonedError) {
              // Reserved for a backup the abandoned request never dispatched.
              return releaseUnusedAiBudgetReservation({ orgId: input.orgId, reservationId: current.reservationId }).then(() => undefined);
            }
            return undefined;
          },
        ))).catch((meterErr) => {
          const message = safeErrorMessage(meterErr);
          console.error('[office-addin] late draft usage accounting failed', { reservationId, error: message });
          captureException(new Error(`office draft late usage settlement failed: ${message}`), undefined, {
            org_id: input.orgId, ai_reservation_id: reservationId,
          });
        });
      } else if (err instanceof EmailDraftFailedError && err.attempts.length > 0) {
        // Failed attempts still burned tokens — bill them (same best-effort
        // posture as the success path), which also settles the reservation —
        // including a refused attempt whose fallback call then threw.
        await settle(err.attempts, err.providerOutcomeUnknown);
      } else if (err instanceof EmailDraftFailedError && !err.providerOutcomeUnknown) {
        // The provider was never reached with billable work (nothing sent, or
        // the prompt exceeded the reserved budget): the ONLY case where
        // reserved capacity may be handed back.
        await releaseUnusedAiBudgetReservation({ orgId: input.orgId, reservationId })
          .catch((releaseError) => captureException(new Error(`office draft reservation release failed: ${safeErrorMessage(releaseError)}`)));
      } else {
        // Provider transport ambiguity — treat as possibly-spent.
        await markDraftReservationIndeterminate(input.orgId, reservationId);
      }
      return c.json({ error: 'ai_unavailable' }, 503);
    }
  }
);

officeAddinTicketRoutes.post(
  '/from-email',
  requireAddinCapability('ticket-create'),
  zValidator('json', fromEmailSchema),
  async (c) => {
    const auth = c.get('officeAddinAuth');
    const input = c.req.valid('json');

    // 1. Org reachability. A 404 (not 403) so an add-in can never probe which
    //    org ids exist outside the technician's grant.
    if (!auth.canAccessOrg(input.orgId)) {
      return c.json({ error: 'not_found' }, 404);
    }

    // 2. Message id + idempotency fast path. Mailbox hosts below requirement set
    //    1.8 hand us no internetMessageId; those tickets simply get no ledger row.
    const rawMessageId = input.internetMessageId?.trim() || null;
    const messageId = rawMessageId ? normalizeMessageId(rawMessageId) : null;
    if (messageId) {
      const existing = await findLinkByMessageId(auth.partnerId, messageId);
      if (existing) {
        return respondToExistingLink(c, existing, auth, input.orgId, input.from.email);
      }
    }

    // 3. Requester. `create_contact` is a technician-confirmed action, never an
    //    inferred one — the pane only sends it after an explicit choice.
    //
    //    The two branches produce DIFFERENT columns, and deliberately so
    //    (#3258): naming an existing LOGIN sets `submitted_by` (from which
    //    `createTicket` derives that login's own contact), while confirming a
    //    sender resolves the PERSON and sets `requester_contact_id`. The add-in
    //    grants nobody portal access, so it mints no login — see
    //    `services/officeAddin/addinContacts.ts` for what that used to cost.
    let submittedBy: string | undefined;
    let requesterContactId: string | undefined;
    // Recorded in the audit event: without it the log says only which KIND of
    // requester was sent, so "did this ticket get a person, and if not why"
    // cannot be answered afterwards.
    let contactLink: string | null = null;
    if (input.requester.kind === 'portal_user') {
      const portalUser = await getPortalUserForValidation(input.requester.id);
      if (!portalUser || portalUser.orgId !== input.orgId) {
        return c.json({ error: 'not_found' }, 404);
      }
      submittedBy = portalUser.id;
    } else if (input.requester.kind === 'create_contact') {
      try {
        const contact = await resolveConfirmedContact(
          input.orgId,
          { email: input.requester.email, name: input.requester.name ?? null },
          { userId: auth.userId }
        );
        // A shared mailbox resolves to no single person. The ticket still gets
        // made — it keeps the submitter name/email snapshot below — it is simply
        // not attributed to a contact, which is the same refusal inbound email
        // makes rather than guessing whose history to hand over.
        requesterContactId = contact.contactId ?? undefined;
        contactLink = contact.outcome;
      } catch (err) {
        // A contacts failure is OURS, not the technician's. Dropping the email
        // they are filing would be a far worse outcome than an unattributed
        // ticket, and the submitter snapshot below still records who it came
        // from — so the ticket proceeds and the failure is reported.
        console.error('[office-addin] confirmed-contact resolution failed:', {
          orgId: input.orgId,
          error: err instanceof Error ? err.message : String(err),
        });
        captureException(err, { eventCode: 'office_addin_contact_link_failed' } as never);
        contactLink = 'link-failed';
      }
    }

    // 4. Closed-ticket continuation: carry the original thread key so replies to
    //    the OLD thread still resolve, and label the new ticket with the prior
    //    number (same wording as inboundEmailService.createFromEmail).
    let carryThreadKey: string | null = null;
    let description = input.description;
    if (input.followUpOf) {
      const prior = await loadTicket(input.followUpOf.ticketId, auth.partnerId, { excludeDeleted: true });
      // SAME-ORG, not merely reachable. A technician with two orgs in their
      // grant passes canAccessOrg for both, so an org check alone would let
      // org B's new ticket inherit org A's email_thread_key — and
      // findTicketInPartner matches thread keys PARTNER-wide with limit(1), so
      // the customer's next reply on org A's thread would deterministically
      // land on org B's ticket. The inbound path has no such hole: its
      // `createFromEmail` continuation always stays in the closed original's
      // own org (inboundEmailService.ts).
      if (!prior || prior.orgId !== input.orgId) {
        return c.json({ error: 'not_found' }, 404);
      }
      if (prior.status !== 'closed') {
        return c.json({ error: 'follow_up_target_not_closed' }, 400);
      }
      carryThreadKey = prior.emailThreadKey ?? null;
      description = `Re: ${prior.internalNumber} (continued)\n\n${input.description}`;
    }

    const actor: TicketActor = {
      kind: 'user',
      userId: auth.userId,
      name: auth.user.name ?? undefined,
      email: auth.user.email,
    };

    let created: TicketRowForSummary;
    try {
      // 5-7. Create + stamp + claim, atomically discardable. See the file header.
      created = await db.transaction(async () => {
        const ticket = await createTicket(
          {
            source: 'email',
            orgId: input.orgId,
            subject: input.subject,
            description,
            submitterEmail: input.from.email,
            submitterName: input.from.name ?? undefined,
            submittedBy,
            requesterContactId,
            // #7900: omitted -> the service default (incident), unstamped.
            ...(input.ticketType !== undefined ? { ticketType: input.ticketType } : {}),
            // #8883 W5 (Gate B14): a follow-up continues a closed ticket, so
            // routing is skipped (explicit provenance, never inferred).
            ...(input.followUpOf ? { continuationOfTicketId: input.followUpOf.ticketId } : {}),
          },
          actor
        );

        // Threading precedence matches inboundEmailService.createFromEmail:
        // carried key -> generated anchor (when a platform inbound domain is
        // configured) -> the customer's own Message-ID -> null.
        const anchor = ticketThreadAnchor(ticket.id);
        const emailThreadKey = carryThreadKey ?? anchor ?? messageId;
        await db
          .update(tickets)
          .set({ emailMessageId: messageId, emailThreadKey })
          .where(eq(tickets.id, ticket.id));

        if (messageId) {
          const claim = await claimMessageLink({
            ticketId: ticket.id,
            orgId: input.orgId,
            partnerId: auth.partnerId,
            messageId,
            origin: 'addin_create',
            visibility: 'public',
            linkedBy: auth.userId,
          });
          if (!claim.created) {
            // The poller (or another pane) committed first. Unwind to the
            // savepoint so this duplicate ticket never existed.
            throw new MessageClaimRaceError(claim.existing);
          }
        }

        return { ...(ticket as unknown as TicketRowForSummary), emailThreadKey };
      });
    } catch (err) {
      if (err instanceof MessageClaimRaceError) {
        // The losing ticket is gone; hand back the winner's association.
        return respondToExistingLink(c, err.existing, auth, input.orgId, input.from.email);
      }
      if (err instanceof TicketServiceError) {
        return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as 400);
      }
      throw err;
    }

    writeAuditEvent(c, {
      orgId: input.orgId,
      action: 'office_addin.ticket.created_from_email',
      resourceType: 'ticket',
      resourceId: created.id,
      resourceName: created.internalNumber,
      actorType: 'user',
      actorId: auth.userId,
      actorEmail: auth.user.email,
      result: 'success',
      details: {
        principalType: 'user',
        bindingId: auth.bindingId,
        hasMessageId: Boolean(messageId),
        requesterKind: input.requester.kind,
        contactLink,
        requesterContactId: requesterContactId ?? null,
        followUpOf: input.followUpOf?.ticketId ?? null,
      },
    });

    return c.json({ ticket: toAddinTicketSummary(created, input.from.email), alreadyExisted: false }, 201);
  }
);

/**
 * Attach an email (as a comment) to an EXISTING ticket (spec §3.3, Task 16
 * covers the create case; this is the "add to this ticket instead" branch of
 * the pane). Same ledger, same idempotency contract, same nested-transaction
 * savepoint pattern as `/tickets/from-email` — see the file header for the
 * full mechanism. The only new axis is `visibility`:
 *   - 'public' goes through `insertEmailAuthoredComment` (email-authored,
 *     portal-user-attributed when the sender resolves, no firstResponseAt
 *     stamp — spec §4: email can never be the technician's first response).
 *   - 'internal' goes through `addTicketComment` as a technician-authored
 *     internal note (WILL stamp firstResponseAt on an unanswered ticket, same
 *     as any other technician-written public/internal comment would).
 */
officeAddinTicketRoutes.post(
  '/:id/link-email',
  requireAddinCapability('ticket-link'),
  zValidator('json', linkEmailSchema),
  async (c) => {
    const auth = c.get('officeAddinAuth');
    const ticketId = c.req.param('id');
    const input = c.req.valid('json');

    // 1. Ticket must exist, not be soft-deleted (unlike the from-email fast
    //    path, linking must never touch a deleted ticket), and live in an org
    //    this technician can reach. 404 either way — never 403 — so the pane
    //    can't probe ticket ids outside the grant.
    const ticket = await loadTicket(ticketId, auth.partnerId, { excludeDeleted: true });
    if (!ticket) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!auth.canAccessOrg(ticket.orgId)) {
      return c.json({ error: 'not_found' }, 404);
    }

    // 2. Idempotency pre-check. Mailbox hosts below requirement set 1.8 send no
    //    internetMessageId; those links simply get no ledger row (spec §3.3).
    const rawMessageId = input.internetMessageId?.trim() || null;
    const messageId = rawMessageId ? normalizeMessageId(rawMessageId) : null;
    if (messageId) {
      const existing = await findLinkByMessageId(auth.partnerId, messageId);
      if (existing) {
        return respondToLinkConflict(c, existing, auth, ticket.id, input.from.email);
      }
    }

    // 3. Ticket-state rule, checked BEFORE any comment is inserted — and only
    //    reached once we know this message isn't already linked (a replay of
    //    an existing link must stay a 200, even on a since-closed ticket). The
    //    pane offers "create a linked follow-up" via Task 16's `followUpOf`.
    if (ticket.status === 'closed') {
      return c.json(
        {
          error: 'ticket_closed',
          ticket: { id: ticket.id, internalNumber: ticket.internalNumber, emailThreadKey: ticket.emailThreadKey },
        },
        409
      );
    }

    const content = buildQuotedEmail(input);
    const actor: TicketActor = {
      kind: 'user',
      userId: auth.userId,
      name: auth.user.name ?? undefined,
      email: auth.user.email,
    };

    let commentId: string;
    try {
      // 4-5. Comment + claim, atomically discardable — same savepoint shape as
      //      the create route. See the file header for the full mechanism.
      commentId = await db.transaction(async () => {
        let newCommentId: string;
        if (input.visibility === 'public') {
          const sender = await findPortalUserByEmail(ticket.orgId, input.from.email);
          const senderPortalUserId = sender?.id ?? null;
          // Only verified inbound mail stamps the contact on the comment.
          const match = await matchContactByEmail(db, ticket.orgId, input.from.email);
          const authorName = sender?.name ?? input.from.name?.trim() ?? input.from.email;
          const inserted = await insertEmailAuthoredComment({
            ticketId: ticket.id,
            authorRole: emailAuthorRole({
              ticket,
              senderPortalUserId,
              senderContactId: match.kind === 'contact' ? match.contactId : null,
              fromEmail: input.from.email,
              technicianEmail: auth.user.email,
            }),
            senderPortalUserId,
            authorName,
            content,
          });
          newCommentId = inserted.commentId;
        } else {
          const { comment } = await addTicketComment(ticket.id, { content, isPublic: false }, actor);
          newCommentId = comment.id;
        }

        if (messageId) {
          const claim = await claimMessageLink({
            ticketId: ticket.id,
            orgId: ticket.orgId,
            partnerId: auth.partnerId,
            messageId,
            origin: 'addin_link',
            visibility: input.visibility,
            linkedBy: auth.userId,
            commentId: newCommentId,
          });
          if (!claim.created) {
            // Another pane (or the poller) claimed this message first. Unwind
            // to the savepoint so this duplicate comment never existed.
            throw new MessageClaimRaceError(claim.existing);
          }
        }

        return newCommentId;
      });
    } catch (err) {
      if (err instanceof MessageClaimRaceError) {
        return respondToLinkConflict(c, err.existing, auth, ticket.id, input.from.email);
      }
      if (err instanceof TicketServiceError) {
        return c.json({ error: err.message }, err.status as 400);
      }
      throw err;
    }

    writeAuditEvent(c, {
      orgId: ticket.orgId,
      action: 'office_addin.ticket.email_linked',
      resourceType: 'ticket',
      resourceId: ticket.id,
      resourceName: ticket.internalNumber,
      actorType: 'user',
      actorId: auth.userId,
      actorEmail: auth.user.email,
      result: 'success',
      details: {
        principalType: 'user',
        bindingId: auth.bindingId,
        visibility: input.visibility,
        hasMessageId: Boolean(messageId),
      },
    });

    return c.json({ linked: true, commentId }, 201);
  }
);
