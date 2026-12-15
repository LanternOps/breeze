/**
 * AI-run helpdesk loop W07 (#4176, W00 C9/C10): the ordered gate every AI
 * reply passes before a comment row exists.
 *
 * Every hold is decided BEFORE the insert: once the row exists it is public
 * and frozen (W06 trigger). A hold leaves the draft active, so "Send as me"
 * still works.
 *
 * Order (first failure wins). Cheap, permanent refusals come first and the
 * counted limits last, so a full cap never masks a refusal:
 *   1. reply_intent_invalid      — wrong draft/intent/ticket/org/digest, a
 *                                  non-human decider, or an approver who no
 *                                  longer holds tickets:write on the ticket
 *   2. reply_mode_inactive       — the org's effective mode is not review, or
 *                                  its helpdesk agent is not the run's agent
 *   3..9 the content checks shared with the offer (evaluateAiReplyContentChecks)
 *  10. reply_consecutive_limit
 *  11. reply_daily_cap (org, then requester)
 *
 * `reply_claim_unsupported` is not checked in review: a person reads the free
 * text (spec §4.4). W08 enforces it for assembled text.
 *
 * Every read takes the caller's transaction and pins the org or ticket
 * explicitly: this runs in system scope. Detail strings never carry customer
 * text; they are written to intents and audit rows.
 */
import {
  TICKET_REPLY_HUMAN_DECIDED_VIA,
  TICKET_REPLY_INTENT_ACTION,
  UNATTENDED_ELIGIBLE_REPLY_CLASSES,
  type TicketReplyClass,
  type TicketReplyHoldCode,
  type TicketReplyIntentArguments,
} from '@breeze/shared';
import { getConfig } from '../../config/validate';
import type { db } from '../../db';
import type { ActionIntent } from '../../db/schema/actionIntents';
import { deviceInSiteScope } from '../../routes/tickets/siteScope';
import { buildFlowToolApproverAuthContext } from '../actionIntents/actorContext';
import { resolveTicketReplyMode } from '../aiAgents/ticketReplyMode';
import { checkToolPermission } from '../aiGuardrails';
import { aiReplyLoopReason, loadLatestCustomerMessage } from '../inboundEmail/loopFacts';
import { portalBase } from '../portalUrl';
import { aiReplyChannelHold, customerReplyRecipient } from '../ticketMailbox/customerReplyRecipient';
import { computeReplyContentDigest } from './replyContent';
import {
  AI_REPLIES_PER_ORG_PER_DAY,
  AI_REPLIES_PER_REQUESTER_PER_DAY,
  countConsecutiveAiReplies,
  countDailyAiReplies,
  loadReplyMergeSet,
  MAX_CONSECUTIVE_AI_REPLIES,
} from './replyLimits';
import { screenReplyAlwaysHuman } from './sensitiveTopicScreen';

type Tx = Pick<typeof db, 'select' | 'execute'>;

export type ReleaseGateResult =
  | { ok: true; recipient: string }
  | { ok: false; hold: TicketReplyHoldCode; detail: string };

/** The ticket columns the gate reads, loaded by the caller after it locks the row. */
export interface GateTicket {
  id: string;
  orgId: string;
  partnerId: string | null;
  subject: string;
  description: string | null;
  submitterEmail: string | null;
  requesterVerification: string | null;
  deviceId: string | null;
  deletedAt: Date | null;
  mergedIntoTicketId: string | null;
}

export interface GateDraft {
  id: string;
  state: string;
  intentId: string | null;
  replyClass: TicketReplyClass | null;
}

const hold = (code: TicketReplyHoldCode, detail: string): ReleaseGateResult => ({ ok: false, hold: code, detail });

/**
 * Every span a mail client could turn into a link, matched without a leading
 * word boundary (`_https://…` is still a link) and failing closed:
 *   - any `scheme://…`;
 *   - the colon schemes clients act on without `//` (mailto, javascript,
 *     data, vbscript, file, tel, sms);
 *   - `www.…`;
 *   - a bare host on a common TLD, or any bare host followed by a path.
 * A false positive only holds the reply for a technician to send.
 */
const LINK_PATTERN = new RegExp(
  [
    String.raw`[a-z][a-z0-9+.\-]*:\/\/[^\s<>"'\`]*`,
    String.raw`(?:mailto|javascript|data|vbscript|file|tel|sms):[^\s<>"'\`]*`,
    String.raw`www\.[^\s<>"'\`]+`,
    String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|info|biz|us|uk|ca|au|de|fr|it|es|nl|br|tr|eu|me|ly|gl|app|dev|ai|xyz|cloud|online|site|link|click|top|ru|cn)(?![a-z0-9-])(?:[/:?#][^\s<>"'\`]*)?`,
    String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\/[^\s<>"'\`]*`,
  ].join('|'),
  'gi',
);
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

function inboundDomainOrUndefined(): string | undefined {
  try {
    return getConfig().TICKETS_INBOUND_DOMAIN || undefined;
  } catch {
    return undefined;
  }
}

/**
 * `reply_content_disallowed` when the content carries any link other than
 * this ticket's portal link, or a data: URI. Pure; exported for tests.
 */
export function disallowedReplyLink(content: string, ticketPortalHref: string): string | null {
  for (const match of content.matchAll(LINK_PATTERN)) {
    const link = match[0].replace(TRAILING_PUNCTUATION, '');
    if (/^data:/i.test(link)) return 'data_uri';
    if (link !== ticketPortalHref) return 'foreign_link';
  }
  return null;
}

export interface ContentCheckInput {
  ticket: GateTicket;
  replyClass: TicketReplyClass | null;
  /** The reply body (the draft text, or the technician's edit). */
  body: string;
  /** composeAiReplyContent(body, disclosureLine): exactly what would be inserted. */
  content: string;
  /** The recipient pinned on the intent; absent at offer time (the offer pins it). */
  pinnedRecipient?: string;
}

/**
 * Checks 3..9: everything about the reply itself, run both when the card is
 * offered (no intent yet) and again at release.
 */
export async function evaluateAiReplyContentChecks(tx: Tx, input: ContentCheckInput): Promise<ReleaseGateResult> {
  const { ticket, replyClass, body } = input;

  // 3. Review cards exist only for the unattended-eligible classes; `other`
  // stays a technician draft (spec table).
  if (replyClass === null || !(UNATTENDED_ELIGIBLE_REPLY_CLASSES as readonly string[]).includes(replyClass)) {
    return hold('reply_class_not_allowed', `class ${replyClass ?? 'none'}`);
  }

  // 4. The W06 "always a human" screen, with the merge set W07 computes.
  const latest = await loadLatestCustomerMessage(tx, ticket.id);
  const mergeSet = await loadReplyMergeSet(tx, ticket.id, ticket.orgId);
  const screened = screenReplyAlwaysHuman({
    subject: ticket.subject,
    body: ticket.description ?? '',
    latestCustomerMessage: latest.text,
    draft: body,
    requesterVerification: ticket.requesterVerification,
    requesterPartyCount: mergeSet.requesterPartyCount,
    deviceNames: mergeSet.deviceNames,
  });
  if (screened) return hold(screened, 'always-a-human screen');

  // 5. The newest inbound mail must come from the requester: a Cc'd
  // participant's message may have triggered the run. Its From address (and
  // the loop facts check 9 reads) are evidence only when intake's verdict
  // named its sender (`sender_verified`: verified AND a provenance that
  // authenticated the From domain); a row with no verdict, or a false one, holds
  // (fail closed: never skipped in favour of an older row).
  const requester = ticket.submitterEmail?.trim().toLowerCase() ?? '';
  if (latest.inbound && latest.inbound.senderVerified !== true) {
    return hold('reply_requester_unverified', 'newest inbound sender was not authenticated');
  }
  if (latest.inbound && latest.inbound.fromAddress !== requester) {
    return hold('reply_requester_unverified', 'newest inbound sender is not the requester');
  }

  // 6. The recipient is the verified requester's address, and it is the
  // address the outbound lane would actually use.
  const laneRecipient = await customerReplyRecipient(ticket);
  if (!requester || laneRecipient !== requester) {
    return hold('reply_recipient_mismatch', 'lane recipient differs from the requester');
  }
  if (input.pinnedRecipient !== undefined && input.pinnedRecipient !== requester) {
    return hold('reply_recipient_mismatch', 'pinned recipient differs from the requester');
  }

  // 7. A connected M365 mailbox whose recipients are not pinned.
  const channel = await aiReplyChannelHold(ticket);
  if (channel) return hold(channel, 'connected mailbox recipients are not pinned');

  // 8. No link except the ticket's own portal link, no data: URI. The body
  // only: the disclosure line is the partner's own configured wording (a
  // partner named "Acme.io" must not hold every reply), validated on save.
  const link = disallowedReplyLink(body, `${portalBase()}/tickets/${ticket.id}`);
  if (link) return hold('reply_content_disallowed', link);

  // 9. Never answer automatic mail. A ticket with inbound mail must have
  // clean, known loop facts on its newest message.
  if (latest.inbound) {
    const loop = aiReplyLoopReason(latest.inbound.facts, inboundDomainOrUndefined());
    if (loop) return hold('reply_loop_suspected', loop);
  }

  return { ok: true, recipient: requester };
}

export interface ReleaseGateInput {
  intent: ActionIntent;
  ticket: GateTicket;
  draft: GateDraft;
  /** The agent of the run that drafted the reply. */
  runAgentId: string;
  body: string;
  content: string;
}

async function approverHoldsTicketWrite(intent: ActionIntent, ticket: GateTicket, args: TicketReplyIntentArguments): Promise<boolean> {
  if (!intent.decidedByUserId) return false;
  // Either axis: an org-scope technician may approve, as "Send as me" allows.
  const approver = await buildFlowToolApproverAuthContext(intent, intent.decidedByUserId);
  if (!approver || !approver.canAccessOrg(ticket.orgId)) return false;
  if (await checkToolPermission(TICKET_REPLY_INTENT_ACTION, args as unknown as Record<string, unknown>, approver)) return false;
  if (ticket.deviceId && !(await deviceInSiteScope(approver, ticket.deviceId))) return false;
  return true;
}

export async function evaluateAiReplyRelease(tx: Tx, input: ReleaseGateInput): Promise<ReleaseGateResult> {
  const { intent, ticket, draft, content } = input;
  const args = intent.arguments as unknown as TicketReplyIntentArguments;

  // 1. The intent is this draft's, for this ticket and org, with these bytes,
  // decided by a person who still may write this ticket. The W06 trigger
  // re-checks the database side on insert; this copy makes the outcome a
  // clean hold instead of a 23514.
  if (intent.actionName !== TICKET_REPLY_INTENT_ACTION) return hold('reply_intent_invalid', 'not a reply intent');
  if (intent.status !== 'approved' && intent.status !== 'executing') return hold('reply_intent_invalid', `intent ${intent.status}`);
  if (draft.intentId !== intent.id || draft.state !== 'active') return hold('reply_intent_invalid', 'draft is not active for this intent');
  if (!args || typeof args !== 'object' || computeReplyContentDigest(content) !== args.contentDigest) {
    return hold('reply_intent_invalid', 'content digest mismatch');
  }
  if (String(args.ticketId).toLowerCase() !== ticket.id.toLowerCase() || intent.orgId !== ticket.orgId) {
    return hold('reply_intent_invalid', 'intent is for another ticket or org');
  }
  if (ticket.deletedAt || ticket.mergedIntoTicketId) return hold('reply_intent_invalid', 'ticket is deleted or merged');
  if (!intent.decidedByUserId || !(TICKET_REPLY_HUMAN_DECIDED_VIA as readonly string[]).includes(intent.decidedVia ?? '')) {
    return hold('reply_intent_invalid', 'not decided by a person');
  }
  if (!(await approverHoldsTicketWrite(intent, ticket, args))) {
    return hold('reply_intent_invalid', 'approver no longer holds tickets:write on this ticket');
  }

  // 2. The org's EFFECTIVE mode: a tripped circuit, the kill switch, an agent
  // set to off or a mode switched back all mean a technician sends it.
  const mode = await resolveTicketReplyMode(ticket.orgId);
  if (mode.mode !== 'review') return hold('reply_mode_inactive', mode.reason);
  if (mode.agentId !== input.runAgentId) return hold('reply_mode_inactive', 'helpdesk agent changed');

  // 3..9.
  const checks = await evaluateAiReplyContentChecks(tx, {
    ticket,
    replyClass: draft.replyClass,
    body: input.body,
    content,
    pinnedRecipient: args.recipientEmail,
  });
  if (!checks.ok) return checks;

  // 10. Consecutive replies. The caller's ticket row lock serialises this.
  if ((await countConsecutiveAiReplies(tx, ticket.id)) >= MAX_CONSECUTIVE_AI_REPLIES) {
    return hold('reply_consecutive_limit', `${MAX_CONSECUTIVE_AI_REPLIES} AI replies since the last human message`);
  }

  // 11. Daily caps. The caller holds the org cap advisory lock.
  const daily = await countDailyAiReplies(tx, ticket.orgId, checks.recipient);
  if (daily.org >= AI_REPLIES_PER_ORG_PER_DAY) return hold('reply_daily_cap', `org cap ${AI_REPLIES_PER_ORG_PER_DAY}`);
  if (daily.requester >= AI_REPLIES_PER_REQUESTER_PER_DAY) {
    return hold('reply_daily_cap', `requester cap ${AI_REPLIES_PER_REQUESTER_PER_DAY}`);
  }

  return checks;
}
