/**
 * AI-run helpdesk loop W07 (#4176, W00 C8, decided by Todd 2026-11-24):
 * "Send as AI assistant" on the ticket.
 *
 * The technician decides THEIR OWN fan-out approval row for the draft's
 * offered `ticket_ai_reply` intent, through the standard decide core. Every
 * authorisation gate of that core still runs (human session, the row is the
 * caller's and pending, the linked intent, `isAgentIntentDecideAuthorized` at
 * `tickets:write`, the approval CAS). Only the CEREMONY differs:
 *
 *   - Not enforcing (no partner in the approval policy set has made an
 *     explicit choice that enforces this tier), and no proof or grant
 *     presented: one click. The decide core gets `preverifiedAssurance` = the
 *     session tap (L1, `session_tap`), with the floor it was taken under and
 *     `graceDowngrade` recorded, the batch-decide precedent. A partner on the
 *     platform default keeps one click.
 *   - Enforcing, or a proof/grant presented: exactly the inbox approve's input
 *     (`proof`, `stepUpGrantId`, no `preverifiedAssurance`). Without a proof
 *     the core answers 403 `step_up_required`; this returns that with the row
 *     to sign, and nothing is decided or sent.
 *
 * `preverifiedAssurance` is passed ONLY for a `ticket_ai_reply` row, only on
 * the not-enforcing branch (pinned by preverifiedAssurance.contract.test.ts).
 *
 * The request always carries the text the card displayed, and only an intent
 * pinning that text is decided. Text that differs from the standing offer is
 * saved on the draft (`edited_body`), the old offer is withdrawn BEFORE the
 * new one is minted, and the new intent is decided. A late
 * approval of the old intent publishes nothing (its draft no longer names
 * it). Nothing waits for the release: the route returns once the decision is
 * recorded and the worker publishes.
 *
 * DB context: called OUTSIDE the request context (`runOutsideDbContext`):
 * minting fans out approval rows owned by other users, which the requester's
 * org-scoped request transaction may not insert (42501). Each step opens its
 * own context; the decide runs under the caller's own access context, as
 * routes/approvals.ts calls it.
 */
import {
  requiredAssurance,
  TICKET_REPLY_HOLD_CODES,
  TICKET_REPLY_INTENT_ACTION,
  type ApprovalProof,
  type RiskTier,
  type TicketReplyHoldCode,
} from '@breeze/shared';
import { and, desc, eq } from 'drizzle-orm';
import { approverAssuranceDefaultEnforceFrom } from '../../config/env';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import { auditLogs } from '../../db/schema/audit';
import { tickets } from '../../db/schema/portal';
import { ticketDrafts } from '../../db/schema/ticketDrafts';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { resolveTicketReplyMode } from '../aiAgents/ticketReplyMode';
import { approvalPolicyFloorOverrides, loadApprovalPolicySet, type ApprovalPolicySet } from '../approvalAssurancePolicy';
import { decideApprovalRequest } from '../approvals/decideApprovalRequest';
import { createAuditLog } from '../auditService';
import { resolveApprovalAssurance, type AssuranceDecision } from '../authenticatorAssurance';
import { isEnforcing, resolveEffectivePolicy } from '../authenticatorPolicy';
import { isMergedTombstone } from '../ticketMerge/errors';
import { lockTicketForWrite } from '../ticketRowLock';
import { pendingReplyIntentPinsBody } from './approvalDetail';
import { cancelOfferedReplyIntent } from './cancelOfferedReply';
import { loadAiReplyDisclosure } from './disclosure';
import { offerReviewReply } from './offerReviewReply';

export type SendAsAiResult =
  | { sent: false; pending: true; intentId: string }
  | { sent: false; hold: TicketReplyHoldCode }
  | { sent: false; stepUpRequired: true; requiredLevel: number; approvalRequestId: string };

/** A refusal the route re-emits as `c.json(body, status)`. */
export class SendAsAiError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(String(body.error ?? 'send_as_ai_failed'));
    this.name = 'SendAsAiError';
  }
}

export interface SendAsAiCeremony {
  proof?: ApprovalProof;
  stepUpGrantId?: string;
}

const system = <T>(fn: () => Promise<T>, label: string): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

/** The canonical comparison W06 applies before hashing (CRLF, NFC, trim). */
function sameText(a: string, b: string): boolean {
  const canon = (s: string) => s.replace(/\r\n/g, '\n').replace(/\r/g, '\n').normalize('NFC').trim();
  return canon(a) === canon(b);
}

/**
 * True only when a partner in the approval policy set has made an EXPLICIT
 * choice that enforces `riskTier` now. The platform default never counts:
 * counting it would put a step-up on every partner's button (W00 C8 (d)).
 */
export function explicitPolicyEnforces(set: ApprovalPolicySet, now: Date, riskTier: RiskTier): boolean {
  const defaultEnforceFrom = approverAssuranceDefaultEnforceFrom();
  return set.some((policy) => policy !== null
    && resolveEffectivePolicy(policy, defaultEnforceFrom).source === 'explicit'
    && isEnforcing(policy, now, riskTier, defaultEnforceFrom));
}

/** The one-click decision: a session tap, recorded with the floor it was taken under. */
export function oneClickAssurance(riskTier: RiskTier, set: ApprovalPolicySet): AssuranceDecision {
  const assurance = resolveApprovalAssurance(riskTier);
  assurance.requiredLevel = requiredAssurance(riskTier, approvalPolicyFloorOverrides(set));
  if (assurance.decidedAssuranceLevel < assurance.requiredLevel) assurance.graceDowngrade = true;
  return assurance;
}

function asHold(reason: string): TicketReplyHoldCode | null {
  if (reason === 'mode_draft') return 'reply_mode_inactive';
  return (TICKET_REPLY_HOLD_CODES as readonly string[]).includes(reason) ? (reason as TicketReplyHoldCode) : null;
}

async function loadDraft(orgId: string, ticketId: string, draftId: string) {
  return system(async () => {
    const [draft] = await db
      .select({ id: ticketDrafts.id, kind: ticketDrafts.kind, state: ticketDrafts.state, intentId: ticketDrafts.intentId, content: ticketDrafts.content, editedBody: ticketDrafts.editedBody })
      .from(ticketDrafts)
      .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.ticketId, ticketId), eq(ticketDrafts.orgId, orgId)))
      .limit(1);
    if (!draft) return null;
    let intentStatus: string | null = null;
    if (draft.intentId) {
      const [intent] = await db
        .select({ status: actionIntents.status })
        .from(actionIntents)
        .where(and(eq(actionIntents.id, draft.intentId), eq(actionIntents.orgId, orgId)))
        .limit(1);
      intentStatus = intent?.status ?? null;
    }
    return { ...draft, intentStatus };
  }, 'ticketReply.sendAsAi.load');
}

/** Saves the edit and unlinks the old offer, in one transaction: draft, then ticket. */
async function saveEdit(orgId: string, draftId: string, editedBody: string): Promise<{ previousIntentId: string | null }> {
  return system(async () => {
    const [draft] = await db
      .select({ id: ticketDrafts.id, state: ticketDrafts.state, intentId: ticketDrafts.intentId, ticketId: ticketDrafts.ticketId })
      .from(ticketDrafts)
      .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.orgId, orgId)))
      .limit(1)
      .for('update');
    if (!draft || draft.state !== 'active') throw new SendAsAiError(409, { error: 'Draft is no longer active' });
    const locked = await lockTicketForWrite(db, draft.ticketId);
    if (!locked || isMergedTombstone(locked)) throw new SendAsAiError(409, { error: 'Ticket is no longer writable' });
    await db
      .update(ticketDrafts)
      .set({ editedBody, intentId: null })
      .where(and(eq(ticketDrafts.id, draft.id), eq(ticketDrafts.state, 'active')));
    return { previousIntentId: draft.intentId ?? null };
  }, 'ticketReply.sendAsAi.edit');
}

/**
 * `body` is the text the approver's card displayed, and is required: the text
 * published under this click is the text this request carried. A standing
 * offer is decided only when its pinned digest is `body`'s; otherwise `body`
 * is saved and re-offered, and the new offer must pin it too, or nothing is
 * decided (409 `reply_text_changed`, the draft changed meanwhile).
 */
export async function sendDraftAsAi(
  auth: AuthContext,
  ticket: { id: string; orgId: string },
  draftId: string,
  body: string,
  ceremony: SendAsAiCeremony = {},
): Promise<SendAsAiResult> {
  const draft = await loadDraft(ticket.orgId, ticket.id, draftId);
  if (!draft || draft.kind !== 'reply') throw new SendAsAiError(404, { error: 'Draft not found' });
  if (draft.state !== 'active') throw new SendAsAiError(409, { error: 'Draft is no longer active' });

  // A standing offer is reused only when it pins exactly `body` (so a step-up
  // retry after an edit decides the new intent instead of minting again). An
  // offer pinning any other text, such as an edit saved by someone whose send
  // never completed, is withdrawn: `body` is saved and offered in its place.
  const offeredText = draft.editedBody ?? draft.content;
  const standing = draft.intentStatus === 'pending_approval' ? draft.intentId : null;
  let intentId = standing && await pendingReplyIntentPinsBody(standing, ticket.orgId, body) ? standing : null;
  if (!intentId && (standing || !sameText(body, offeredText))) {
    const { previousIntentId } = await saveEdit(ticket.orgId, draftId, body);
    if (previousIntentId) await cancelOfferedReplyIntent(previousIntentId);
  }

  // Offer (or re-offer) when no pending intent stands for `body`.
  if (!intentId) {
    const offer = await offerReviewReply({ draftId });
    if (!offer.offered) {
      const hold = asHold(offer.reason);
      if (hold) return { sent: false, hold };
      throw new SendAsAiError(409, { error: 'This reply can no longer be sent as the AI assistant', reason: offer.reason });
    }
    // The offer mints from the draft as it is NOW; a concurrent edit may have
    // replaced `body` since it was saved. Decide only an intent that pins it.
    if (!(await pendingReplyIntentPinsBody(offer.intentId, ticket.orgId, body))) {
      throw new SendAsAiError(409, { error: 'reply_text_changed' });
    }
    intentId = offer.intentId;
  }

  // The viewer's own pending fan-out row for that intent.
  const row = await system(async () => {
    const [found] = await db
      .select({ id: approvalRequests.id, riskTier: approvalRequests.riskTier, toolName: actionIntents.actionName, approvalScope: actionIntents.approvalScope })
      .from(approvalRequests)
      .innerJoin(actionIntents, eq(actionIntents.id, approvalRequests.intentId))
      .where(and(
        eq(approvalRequests.intentId, intentId!),
        eq(approvalRequests.userId, auth.user.id),
        eq(approvalRequests.status, 'pending'),
        eq(actionIntents.orgId, ticket.orgId),
      ))
      .limit(1);
    return found ?? null;
  }, 'ticketReply.sendAsAi.row');
  if (!row) throw new SendAsAiError(403, { error: 'not_an_approver' });
  if (row.toolName !== TICKET_REPLY_INTENT_ACTION) throw new SendAsAiError(409, { error: 'not_a_reply_card' });
  const riskTier = row.riskTier as RiskTier;

  // Floor first: the session partner's policy and the ticket org owner's.
  const policySet = await loadApprovalPolicySet({ sessionPartnerId: auth.partnerId ?? null, rowOrgIds: [ticket.orgId] });
  const enforcing = explicitPolicyEnforces(policySet, new Date(), riskTier);
  // One click only for a supervised (single-decider) row: a four_eyes row
  // always takes the core's own ladder, so its sole-operator check runs.
  const oneClick = !enforcing && ceremony.proof === undefined && ceremony.stepUpGrantId === undefined
    && row.approvalScope === 'supervised';

  const decided = await withDbAccessContext(dbAccessContextFromAuth(auth), () => decideApprovalRequest(oneClick
    ? { auth, id: row.id, status: 'approved', preverifiedAssurance: oneClickAssurance(riskTier, policySet) }
    : {
      auth,
      id: row.id,
      status: 'approved',
      ...(ceremony.proof !== undefined ? { proof: ceremony.proof } : {}),
      ...(ceremony.stepUpGrantId !== undefined ? { stepUpGrantId: ceremony.stepUpGrantId } : {}),
    }));

  if (decided.httpStatus === 403 && decided.body.error === 'step_up_required') {
    return {
      sent: false,
      stepUpRequired: true,
      requiredLevel: Number(decided.body.requiredLevel ?? 3),
      approvalRequestId: row.id,
    };
  }
  if (decided.httpStatus < 200 || decided.httpStatus >= 300) throw new SendAsAiError(decided.httpStatus, decided.body);

  await system(() => createAuditLog({
    orgId: ticket.orgId,
    actorId: auth.user.id,
    actorEmail: auth.user.email,
    action: 'ticket.ai_reply.send_as_ai',
    resourceType: 'ticket',
    resourceId: ticket.id,
    details: { intentId, approvalRequestId: row.id, ceremony: oneClick ? 'one_click' : 'step_up' },
    result: 'success',
  }), 'ticketReply.sendAsAi.audit');

  return { sent: false, pending: true, intentId: intentId! };
}

// ---------------------------------------------------------------------------
// The card's state, for the drafts list.
// ---------------------------------------------------------------------------

export interface TicketReplyState {
  mode: 'draft' | 'review';
  offeredIntentId: string | null;
  viewerApprovalRequestId: string | null;
  /** True when the viewer can press "Send as AI assistant" now. */
  canSendAsAi: boolean;
  /**
   * Where the draft's AI reply offer stands, independent of the viewer (#13580):
   * `awaiting_decision` (offered, nobody has decided), `approved_pending_send`
   * (approved, the release worker has not published it yet), `sent`
   * (published; defensive, since the release consumes the draft in the same
   * transaction, so a sent draft normally leaves the active list), or null
   * (never offered, or held/expired/cancelled/rejected).
   * `canSendAsAi` is false both after an approval and for a viewer who may not
   * approve; this tells the two apart.
   */
  approvalStatus: TicketReplyApprovalStatus | null;
  recipient: string | null;
  disclosureLine: string | null;
  lastHold: TicketReplyHoldCode | null;
}

export type TicketReplyApprovalStatus = 'awaiting_decision' | 'approved_pending_send' | 'sent';

function approvalStatusOf(intentStatus: string | undefined): TicketReplyApprovalStatus | null {
  if (intentStatus === 'pending_approval') return 'awaiting_decision';
  if (intentStatus === 'approved' || intentStatus === 'executing') return 'approved_pending_send';
  if (intentStatus === 'completed') return 'sent';
  return null;
}

function holdCodeOf(value: unknown): TicketReplyHoldCode | null {
  return typeof value === 'string' && (TICKET_REPLY_HOLD_CODES as readonly string[]).includes(value) ? (value as TicketReplyHoldCode) : null;
}

/** The reply state of each active reply draft, keyed by draft id. Reads only; never throws for a draft. */
export async function loadTicketReplyStates(
  auth: AuthContext,
  ticket: { id: string; orgId: string },
  draftIds: string[],
): Promise<Record<string, TicketReplyState>> {
  if (draftIds.length === 0) return {};
  const mode = await resolveTicketReplyMode(ticket.orgId);
  return system(async () => {
    const disclosure = mode.mode === 'review' ? await loadAiReplyDisclosure(ticket.orgId) : null;
    const [ticketRow] = await db
      .select({ submitterEmail: tickets.submitterEmail })
      .from(tickets)
      .where(and(eq(tickets.id, ticket.id), eq(tickets.orgId, ticket.orgId)))
      .limit(1);
    const out: Record<string, TicketReplyState> = {};
    for (const draftId of draftIds) {
      const [draft] = await db
        .select({ intentId: ticketDrafts.intentId })
        .from(ticketDrafts)
        .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.orgId, ticket.orgId)))
        .limit(1);
      let offeredIntentId: string | null = null;
      let viewerApprovalRequestId: string | null = null;
      let lastHold: TicketReplyHoldCode | null = null;
      let approvalStatus: TicketReplyApprovalStatus | null = null;
      // A draft still linked to an intent that is no longer pending (held at
      // release, expired, cancelled) cannot be re-offered as-is: the same text
      // mints the same intent (idempotency key). Only an edit re-offers it.
      let linkedToSpentIntent = false;
      if (draft?.intentId) {
        const [intent] = await db
          .select({ status: actionIntents.status, errorCode: actionIntents.errorCode })
          .from(actionIntents)
          .where(and(eq(actionIntents.id, draft.intentId), eq(actionIntents.orgId, ticket.orgId)))
          .limit(1);
        approvalStatus = approvalStatusOf(intent?.status);
        if (intent?.status === 'pending_approval') {
          offeredIntentId = draft.intentId;
          const [row] = await db
            .select({ id: approvalRequests.id })
            .from(approvalRequests)
            .where(and(eq(approvalRequests.intentId, draft.intentId), eq(approvalRequests.userId, auth.user.id), eq(approvalRequests.status, 'pending')))
            .limit(1);
          viewerApprovalRequestId = row?.id ?? null;
        } else {
          linkedToSpentIntent = true;
          if (intent?.status === 'failed') lastHold = holdCodeOf(intent.errorCode);
        }
      }
      // An approved or sent offer has no hold to show; an older not-offered
      // audit row for this draft would be stale beside it.
      if (!lastHold && approvalStatus === null) {
        const recent = await db
          .select({ details: auditLogs.details })
          .from(auditLogs)
          .where(and(
            eq(auditLogs.orgId, ticket.orgId),
            eq(auditLogs.resourceType, 'ticket'),
            eq(auditLogs.resourceId, ticket.id),
            eq(auditLogs.action, 'ticket.ai_reply.not_offered'),
          ))
          .orderBy(desc(auditLogs.timestamp))
          .limit(5);
        const match = recent.find((r) => (r.details as { draftId?: unknown } | null)?.draftId === draftId);
        lastHold = holdCodeOf((match?.details as { hold?: unknown } | null)?.hold);
      }
      out[draftId] = {
        mode: mode.mode,
        offeredIntentId,
        viewerApprovalRequestId,
        // With no standing offer the button offers on click; with one, only
        // its own approvers can decide it ("Send as me" stays for everyone).
        // After a hold, editing the text re-offers it.
        canSendAsAi: mode.mode === 'review' && !linkedToSpentIntent
          && (offeredIntentId === null || viewerApprovalRequestId !== null),
        recipient: mode.mode === 'review' ? ticketRow?.submitterEmail?.trim().toLowerCase() ?? null : null,
        disclosureLine: disclosure?.disclosureLine ?? null,
        lastHold,
        approvalStatus,
      };
    }
    return out;
  }, 'ticketReply.replyState');
}
