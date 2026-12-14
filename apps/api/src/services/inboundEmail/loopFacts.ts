/**
 * AI-run helpdesk loop W07 (#4176): the loop signals of an inbound message,
 * kept at intake so a later AI reply can be refused for automatic mail.
 *
 * `ticket_email_inbound.raw` is provider-shaped (Mailgun stores the form body,
 * Graph two ids), so the loop rules cannot be re-run from it. Intake therefore
 * stores the NORMALIZED signals as one versioned jsonb (`loop_headers`). A row
 * ingested before this wave has NULL there, and NULL is a loop reason
 * (`facts_missing`): an unknown is never a pass.
 *
 * The rules are the autoresponder's own (`loopPrevention.ts`), reused
 * unchanged: an AI reply is an automatic reply, so it must never go where the
 * autoresponder would not.
 */
import { and, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import type { db } from '../../db';
import { ticketComments, ticketEmailInbound } from '../../db/schema';
import { autoresponseSuppressionReason, ownOutboundReason, ticketCreationLoopReason } from './loopPrevention';
import type { NormalizedInboundEmail } from './types';

export const INBOUND_LOOP_FACT_MAX_CHARS = 256;

export interface InboundLoopFacts {
  v: 1;
  autoSubmitted: string | null;
  precedence: string | null;
  xLoop: string | null;
  /** The envelope Return-Path as received; `<>` is a bounce. Null = absent. */
  returnPath: string | null;
  outboundMarker: string | null;
  messageId: string | null;
  from: string;
  /** True when any value was longer than the cap and was cut. A cut header may
   *  have lost the keyword a rule matches (`(long comment) auto-replied`), so
   *  aiReplyLoopReason treats it as a loop reason: fail closed. */
  truncated: boolean;
}

export function loopFactsOf(n: NormalizedInboundEmail): InboundLoopFacts {
  let truncated = false;
  const cap = (value: string | null | undefined): string | null => {
    if (value === undefined || value === null) return null;
    const chars = Array.from(value);
    if (chars.length <= INBOUND_LOOP_FACT_MAX_CHARS) return value;
    truncated = true;
    return chars.slice(0, INBOUND_LOOP_FACT_MAX_CHARS).join('');
  };
  const facts = {
    v: 1 as const,
    autoSubmitted: cap(n.autoSubmitted),
    precedence: cap(n.precedence),
    xLoop: cap(n.xLoop),
    returnPath: cap(n.returnPath),
    outboundMarker: cap(n.outboundMarker),
    messageId: cap(n.messageId),
    from: cap(n.from) ?? '',
  };
  return { ...facts, truncated };
}

/**
 * Why an AI reply to this message must not go out, or null. Missing (or
 * unknown-version) facts are `facts_missing`, and cut facts are
 * `facts_truncated` (a rule could have missed the keyword). Otherwise the first rule that
 * fires: a ticket-creation loop (auto-replied, null return path), our own
 * outbound looping back, then every autoresponse suppression (any
 * Auto-Submitted other than `no`, bulk precedence, a system sender, our own
 * inbound domain, X-Loop).
 */
export function aiReplyLoopReason(facts: InboundLoopFacts | null, inboundDomain: string | undefined): string | null {
  if (!facts || facts.v !== 1) return 'facts_missing';
  if (facts.truncated !== false) return 'facts_truncated';
  const n: NormalizedInboundEmail = {
    provider: 'mailgun',
    providerMessageId: '',
    to: '',
    from: facts.from,
    subject: '',
    text: '',
    attachments: [],
    raw: {},
    ...(facts.autoSubmitted !== null ? { autoSubmitted: facts.autoSubmitted } : {}),
    ...(facts.precedence !== null ? { precedence: facts.precedence } : {}),
    ...(facts.xLoop !== null ? { xLoop: facts.xLoop } : {}),
    ...(facts.returnPath !== null ? { returnPath: facts.returnPath } : {}),
    ...(facts.outboundMarker !== null ? { outboundMarker: facts.outboundMarker } : {}),
    ...(facts.messageId !== null ? { messageId: facts.messageId } : {}),
  };
  return ticketCreationLoopReason(n) ?? ownOutboundReason(n, inboundDomain) ?? autoresponseSuppressionReason(n, inboundDomain);
}

/**
 * The ticket's inbound mail that reached it: created or matched (not
 * quarantined/ignored/failed). Deliberately NOT filtered on sender_verified:
 * the newest such row is the evidence, and an unauthenticated newest row must
 * hold the reply (releaseGate check 5), not be skipped in favour of an older one.
 */
export function latestCustomerInboundWhere(ticketId: string): SQL {
  return and(eq(ticketEmailInbound.ticketId, ticketId), inArray(ticketEmailInbound.parseStatus, ['created', 'matched']))!;
}

/** The ticket's live public customer comments (email or portal). */
export function latestCustomerCommentWhere(ticketId: string): SQL {
  return and(
    eq(ticketComments.ticketId, ticketId),
    isNull(ticketComments.deletedAt),
    eq(ticketComments.isPublic, true),
    inArray(ticketComments.authorType, ['email', 'portal']),
  )!;
}

export interface LatestCustomerMessage {
  /** The newest created/matched inbound mail on the ticket; null for a ticket with none (portal or technician). */
  inbound: {
    /** Lower-cased From address. */
    fromAddress: string | null;
    /** Whether the sender authenticated for its From domain at intake. False or
     *  null (not recorded) means fromAddress and facts are unauthenticated
     *  claims, and an AI reply holds. */
    senderVerified: boolean | null;
    /** Its stored loop facts; null for a row ingested before W07. */
    facts: InboundLoopFacts | null;
  } | null;
  /** The newest live public customer comment's text (email or portal), for the W06 screen. */
  text: string | null;
}

/**
 * The newest inbound mail on the ticket and the newest customer message text.
 * Runs on the caller's transaction; the caller pins the org (the ticket id is
 * an org-checked, locked row).
 */
export async function loadLatestCustomerMessage(
  tx: Pick<typeof db, 'select'>,
  ticketId: string,
): Promise<LatestCustomerMessage> {
  const [inbound] = await tx
    .select({
      fromAddress: ticketEmailInbound.fromAddress,
      senderVerified: ticketEmailInbound.senderVerified,
      loopHeaders: ticketEmailInbound.loopHeaders,
    })
    .from(ticketEmailInbound)
    .where(latestCustomerInboundWhere(ticketId))
    .orderBy(desc(ticketEmailInbound.createdAt), desc(ticketEmailInbound.id))
    .limit(1);
  const [comment] = await tx
    .select({ content: ticketComments.content })
    .from(ticketComments)
    .where(latestCustomerCommentWhere(ticketId))
    .orderBy(desc(ticketComments.createdAt), desc(ticketComments.id))
    .limit(1);
  return {
    inbound: inbound
      ? {
          fromAddress: inbound.fromAddress?.trim().toLowerCase() ?? null,
          senderVerified: inbound.senderVerified ?? null,
          facts: (inbound.loopHeaders as InboundLoopFacts | null) ?? null,
        }
      : null,
    text: comment?.content ?? null,
  };
}
