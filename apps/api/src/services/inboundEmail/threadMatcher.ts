import addressparser from 'nodemailer/lib/addressparser/index.js';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../../db';
import { ticketEmailInbound, tickets, users } from '../../db/schema';
import { findTicketIdsByMessageIds } from '../ticketEmailLinks';
import { parseMailboxes, parseSingleMailbox } from './addressParse';

// Per-partner ticket display number, e.g. T-2026-0001. Customer mail carries it
// since #12865.
export const TICKET_TOKEN_RE = /\bT-(\d{4})-(\d{4,})\b/;

// The 10-character tickets.ticket_number (nanoid(10), uppercased) that customer
// email subjects carried before #12865, e.g. [KQ04YOHZ-N]; kept so replies to
// older mail still thread. Brackets are required so a bare uppercase word in a
// subject can never select a ticket (#8965).
const CUSTOMER_TOKEN_RE = /\[([A-Z0-9_-]{10})\]/;

/** Remove staff and customer ticket tokens from a subject (used when persisting a new ticket's subject). */
export function stripTicketTokens(subject: string): string {
  return subject.replace(new RegExp(`\\[?${TICKET_TOKEN_RE.source}\\]?`), '').replace(CUSTOMER_TOKEN_RE, '').replace(/\s{2,}/g, ' ').trim();
}

/** Subject tokens that may identify a ticket: the T-number and/or the older 10-character ticket_number. */
function subjectTicketTokens(subject: string | null | undefined): string[] {
  const text = subject ?? '';
  const out: string[] = [];
  const internal = text.match(TICKET_TOKEN_RE);
  if (internal) out.push(internal[0]);
  const customer = text.match(CUSTOMER_TOKEN_RE);
  if (customer) out.push(customer[1]!);
  return out;
}

// Shared shape consumed by the live/closed thread matchers. A NormalizedInboundEmail
// structurally satisfies this (it carries these four fields plus more) — callers pass
// it through directly without adapting it.
export interface ThreadMatchInput {
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: string[] | null;
  subject?: string | null;
  from?: string | null;
}

export interface MatchedTicket {
  id: string;
  partnerId: string | null;
  orgId: string;
  status: string;
  emailThreadKey: string | null;
  internalNumber: string | null;
  submittedBy: string | null;
  requesterContactId: string | null;
  submitterEmail: string | null;
  assignedTo?: string | null;
}

const MATCH_COLS = {
  id: tickets.id,
  partnerId: tickets.partnerId,
  orgId: tickets.orgId,
  status: tickets.status,
  emailThreadKey: tickets.emailThreadKey,
  internalNumber: tickets.internalNumber,
  submittedBy: tickets.submittedBy,
  requesterContactId: tickets.requesterContactId,
  assignedTo: tickets.assignedTo,
  submitterEmail: tickets.submitterEmail
};

/**
 * #8972 (spec §3.8): the tickets a reply's signal names, each resolved through
 * `merged_into_ticket_id` (one hop; merge compresses paths). The live and
 * closed filters then apply to the RESOLVED ticket, so a reply addressed to a
 * merged source — closed, as every tombstone is — lands on its survivor rather
 * than spawning a continuation from the tombstone. `signal` is the
 * header-or-token predicate on the alias `t`; partner scoping is mandatory on
 * both sides (spec §6 layer 1).
 */
function resolvedThroughMerges(partnerId: string, signal: ReturnType<typeof sql>) {
  return sql`${tickets.id} IN (
    SELECT COALESCE(t.merged_into_ticket_id, t.id) FROM tickets t
     WHERE t.partner_id = ${partnerId}::uuid AND t.deleted_at IS NULL AND (${signal}))`;
}

const sqlList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** Tombstones merged into `ticketId` (their requesters and inbound history still count, §3.8). */
async function mergedTombstonesOf(ticketId: string): Promise<MatchedTicket[]> {
  return (await db.select(MATCH_COLS).from(tickets).where(eq(tickets.mergedIntoTicketId, ticketId))) as MatchedTicket[];
}

/** senderIsBoundToTicket for the match OR any tombstone merged into it (same org by the composite FK). */
async function senderIsBoundToTicketOrMerged(from: string, ticket: MatchedTicket, sender: SenderResolver): Promise<boolean> {
  if (await senderIsBoundToTicket(from, ticket, sender)) return true;
  for (const tomb of await mergedTombstonesOf(ticket.id)) {
    // The binding rules (incl. the current-org check) are judged against the
    // tombstone's requester, in the SURVIVOR's org.
    if (await senderIsBoundToTicket(from, { ...tomb, orgId: ticket.orgId }, sender)) return true;
  }
  return false;
}

// Lazy, memoized sender-identity lookups, provided by the caller. Only the
// UNAUTHENTICATED inbound-email path supplies one (see senderIsBoundToTicket);
// authenticated callers (Office add-in: a partner-scoped tech) omit it and get
// pure partner-scoped matching.
export interface SenderResolver {
  // `contactId` (#3258 W03) is the person behind the LOGIN. Carried here rather
  // than re-read at the create path so the one portal_users lookup this
  // resolver memoises answers both "who is the sender" and "can the ticket be
  // attributed to a person".
  portalUser(): Promise<{ id: string; orgId: string; name: string | null; contactId: string | null } | null>;
  domainOrg(): Promise<{ orgId: string; autoCreateContact: boolean } | null>;
}

/**
 * Bind enumerable subject-token matches to the current requester. Header matches
 * additionally admit existing thread participants (see senderIsThreadParticipant).
 * Partner/org scoping and possession of a thread identifier are insufficient:
 * portal ticket reads are requester-scoped, so another sender in the same
 * organization must not append a public comment or reopen the requester's ticket.
 * Authenticated technician callers omit the resolver and retain partner matching.
 */
export async function senderIsBoundToTicket(
  from: string,
  ticket: MatchedTicket,
  sender: SenderResolver
): Promise<boolean> {
  const normalizedFrom = from.trim().toLowerCase();
  const matchesSnapshot = !!ticket.submitterEmail
    && ticket.submitterEmail.trim().toLowerCase() === normalizedFrom;
  const pu = await sender.portalUser();
  if (pu?.orgId === ticket.orgId) {
    // The immutable email snapshot is authority only while the same address is
    // still an identity in the ticket's CURRENT organization. This matters
    // after a privileged cross-org move: submittedBy/submitterEmail preserve
    // historical attribution, but must not preserve mutation authority.
    if (matchesSnapshot) return true;

    // A login identifies the requester only when it is the exact submitting
    // login or it is linked to the exact contact named on the ticket. Mere
    // membership in the same customer organization is not authority: ticket
    // numbers are sequential, and portal reads are requester/contact scoped.
    return pu.id === ticket.submittedBy
      || (pu.contactId !== null && pu.contactId === ticket.requesterContactId);
  }

  // Email-only tickets have no portal login. Their snapshot remains usable
  // only while the sender's currently active domain association still names
  // this organization. A legacy contact-only row with neither a matching
  // login nor an exact email snapshot therefore fails closed.
  if (!matchesSnapshot) return false;
  const domain = await sender.domainOrg();
  return domain?.orgId === ticket.orgId;
}

// Header identifiers also reach CC'd colleagues, forwarded participants, and
// technicians using mail clients. Only previously accepted mail on THIS ticket
// establishes participation; quarantined/failed mail cannot authorize its sender.
//
// A Mailgun row written before inbound mail was attributed to the From address
// recorded the SMTP envelope sender as fromAddress. Such a row is recognisable:
// its stored form (raw.from) is the From header, and its first mailbox differs
// from fromAddress (rows written since record that mailbox). Neither its From
// header nor its Cc list was the authenticated identity, so a sender named only
// there must also be on a domain mapped to the ticket's organization.
async function senderIsThreadParticipant(from: string, ticket: MatchedTicket, sender: SenderResolver): Promise<boolean> {
  const normalizedFrom = from.trim().toLowerCase();
  if (!normalizedFrom || !ticket.partnerId) return false;
  // #8972: the retained inbound history of tombstones merged into this ticket
  // counts too (it stays on the tombstone, spec §3.3).
  const threadTicketIds = [ticket.id, ...(await mergedTombstonesOf(ticket.id)).map((t) => t.id)];
  const priorMessages = await db.select({
    fromAddress: ticketEmailInbound.fromAddress,
    raw: ticketEmailInbound.raw
  }).from(ticketEmailInbound).where(and(
    threadTicketIds.length === 1 ? eq(ticketEmailInbound.ticketId, ticket.id) : inArray(ticketEmailInbound.ticketId, threadTicketIds),
    eq(ticketEmailInbound.partnerId, ticket.partnerId),
    inArray(ticketEmailInbound.parseStatus, ['matched', 'created'])
  ));
  const senderInTicketOrg = async () => (await sender.domainOrg())?.orgId === ticket.orgId;
  for (const message of priorMessages) {
    const recorded = message.fromAddress?.trim().toLowerCase();
    if (recorded === normalizedFrom) return true;
    const raw = message.raw as Record<string, unknown> | null;
    const headerFrom = typeof raw?.from === 'string' ? raw.from : null;
    const envelopeAttributed = headerFrom !== null && parseMailboxes(headerFrom)[0]?.address !== recorded;
    const namedByFromHeader = envelopeAttributed && parseSingleMailbox(headerFrom)?.address === normalizedFrom;
    // Mailgun retains the original form fields; Graph retains structured CCs.
    const namedByCc = [raw?.Cc, raw?.cc].some((cc) => typeof cc === 'string' && addressparser(cc, { flatten: true })
      .some(({ address }) => address?.trim().toLowerCase() === normalizedFrom))
      || (Array.isArray(raw?.ccRecipients) && raw.ccRecipients.some((recipient: unknown) => {
        const address = (recipient as { emailAddress?: { address?: unknown } } | null)?.emailAddress?.address;
        return typeof address === 'string' && address.trim().toLowerCase() === normalizedFrom;
      }));
    if (!envelopeAttributed && namedByCc) return true;
    if (envelopeAttributed && (namedByFromHeader || namedByCc) && await senderInTicketOrg()) return true;
  }
  if (!ticket.assignedTo) return false;
  const [tech] = await db.select({ id: users.id }).from(users).where(and(
    eq(users.id, ticket.assignedTo),
    sql`lower(trim(${users.email})) = ${normalizedFrom}`
  )).limit(1);
  return !!tech;
}

// Candidate threading keys: In-Reply-To + every References entry (a reply's parent
// can be anywhere in the References chain), deduped.
export function candidateThreadKeys(input: ThreadMatchInput): string[] {
  return Array.from(new Set([input.inReplyTo, ...(input.references ?? [])].filter(Boolean) as string[]));
}

// (3) Thread-match within the resolved partner. BOTH queries carry an explicit
// partner_id predicate (spec §6 layer 1) — ticket numbers are per-partner sequences, so an
// unscoped token match would hit the wrong tenant.
//
// CLOSED tickets are EXCLUDED (`ne(status,'closed')`): a closed→new-linked continuation
// is stamped with the SAME email_thread_key as its closed original (no unique constraint
// on that column), so an unordered LIMIT 1 could otherwise re-return the closed original
// and fork the thread into N tickets. Excluding closed here makes a reply to a closed
// ticket fall through to the dedicated closed lookup (-> ONE new linked ticket), while
// subsequent replies match the LIVE continuation. Resolved tickets still match (reopen).
export async function findTicketInPartner(
  input: ThreadMatchInput,
  partnerId: string,
  sender?: SenderResolver
): Promise<MatchedTicket | null> {
  // 1) thread headers -> email_thread_key OR email_message_id (scoped to partner,
  // live tickets only). Candidate keys (In-Reply-To ∪ References) are matched
  // against EITHER column: email_thread_key carries the generated anchor (so a
  // reply to the autoresponse / outbound reply threads), and email_message_id
  // carries the customer's OWN original Message-Id (so an autoresponder-OFF
  // partner's customer replying to their own original — In-Reply-To = their
  // original Message-Id, NOT the anchor — still threads instead of forking a
  // duplicate). The partner predicate stays mandatory (spec §6 layer 1).
  const candidateKeys = candidateThreadKeys(input);
  if (candidateKeys.length > 0) {
    // Link-table widening (Task 4): a claimed ticket_email_links row for one of the
    // candidate keys is an EXTRA OR arm on top of the existing header match — never a
    // replacement for the status/deleted_at guards below, so a link row can never
    // re-enable appending to a closed or soft-deleted ticket.
    const linkTicketIds = await findTicketIdsByMessageIds(partnerId, candidateKeys);
    const query = db
      .select(MATCH_COLS)
      .from(tickets)
      .where(and(
        eq(tickets.partnerId, partnerId),
        ne(tickets.status, 'closed'),
        isNull(tickets.deletedAt), // never thread a reply onto a soft-deleted ticket
        // #8972: the matched row resolved through merged_into_ticket_id first.
        resolvedThroughMerges(partnerId, sql`t.email_thread_key IN (${sqlList(candidateKeys)})
          OR t.email_message_id IN (${sqlList(candidateKeys)})
          ${linkTicketIds.length > 0 ? sql`OR t.id IN (${sqlList(linkTicketIds)})` : sql``}`)
      ));
    // Hold the same requester-reassignment lock as the subject-token path.
    const rows = sender
      ? await query.for('update').limit(1)
      : await query.limit(1);
    const row = rows[0] as MatchedTicket | undefined;
    if (row) {
      if (sender && !(await senderIsBoundToTicketOrMerged(input.from ?? '', row, sender))
        && !(await senderIsThreadParticipant(input.from ?? '', row, sender))) return null;
      return row;
    }
  }

  // 2) subject token [T-YYYY-NNNN] or the older [ticket_number] (scoped to partner, live tickets only)
  const tokens = subjectTicketTokens(input.subject);
  if (tokens.length > 0) {
    const query = db
      .select(MATCH_COLS)
      .from(tickets)
      .where(and(
        eq(tickets.partnerId, partnerId),
        ne(tickets.status, 'closed'),
        isNull(tickets.deletedAt),
        // #8972: a merged source's token resolves to its survivor first.
        resolvedThroughMerges(partnerId, sql`t.internal_number IN (${sqlList(tokens)}) OR t.ticket_number IN (${sqlList(tokens)})`)
      ));
    // Inbound sender authorization and the eventual append/reopen must
    // linearize with requester reassignment. The worker holds this transaction
    // through those writes. Authenticated technician callers omit `sender` and
    // retain the historical read-only query behavior.
    const rows = sender
      ? await query.for('update').limit(1)
      : await query.limit(1);
    const row = rows[0] as MatchedTicket | undefined;
    if (row) {
      // The token is enumerable, so when the caller is unauthenticated (a sender
      // resolver is supplied) require proof that this sender belongs to the ticket
      // (or to a ticket merged into it, whose token this may be).
      if (sender && !(await senderIsBoundToTicketOrMerged(input.from ?? '', row, sender))) return null;
      return row;
    }
  }

  return null;
}

// Looks up the CLOSED original for a reply, by the same thread-key / subject-token
// signals findTicketInPartner uses — but matching ONLY closed tickets. Used to spawn a
// single new linked ticket when a customer replies to a closed thread. Kept separate from
// findTicketInPartner (which returns live tickets only) so the closed original is never
// re-matched for an append. Still partner-scoped (spec §6 layer 1).
export async function findClosedTicketInPartner(
  input: ThreadMatchInput,
  partnerId: string,
  sender?: SenderResolver
): Promise<MatchedTicket | null> {
  const candidateKeys = candidateThreadKeys(input);
  if (candidateKeys.length > 0) {
    // Link-table widening (Task 4): same additive OR arm as the live matcher, but
    // gated on status = 'closed' here — a link row only ever surfaces a ticket
    // that is ALREADY closed via this path, never re-opens/re-matches a live one.
    const linkTicketIds = await findTicketIdsByMessageIds(partnerId, candidateKeys);
    const query = db
      .select(MATCH_COLS)
      .from(tickets)
      .where(and(
        eq(tickets.partnerId, partnerId),
        eq(tickets.status, 'closed'),
        isNull(tickets.deletedAt), // a deleted closed original must not spawn a continuation
        // Header match here is INTENTIONALLY email_thread_key ONLY (not OR'd with
        // email_message_id like the live matcher). email_message_id carries the
        // customer's own original Message-Id, which a live continuation ticket does
        // NOT carry — only the closed original does. Matching it here would let a
        // reply that has already matched (and appended to) a live continuation ALSO
        // re-match the closed original on every subsequent reply, which is exactly
        // the fork this function exists to prevent.
        // #8972: resolved through merged_into_ticket_id first, and never a
        // tombstone itself — a reply to a merged source continues from its
        // (closed) survivor, or not at all when the survivor is live.
        isNull(tickets.mergedIntoTicketId),
        resolvedThroughMerges(partnerId, sql`t.email_thread_key IN (${sqlList(candidateKeys)})
          ${linkTicketIds.length > 0 ? sql`OR t.id IN (${sqlList(linkTicketIds)})` : sql``}`)
      ));
    // Hold the same requester-reassignment lock as the subject-token path.
    const rows = sender
      ? await query.for('update').limit(1)
      : await query.limit(1);
    const row = rows[0] as MatchedTicket | undefined;
    if (row) {
      if (sender && !(await senderIsBoundToTicketOrMerged(input.from ?? '', row, sender))
        && !(await senderIsThreadParticipant(input.from ?? '', row, sender))) return null;
      return row;
    }
  }

  const tokens = subjectTicketTokens(input.subject);
  if (tokens.length > 0) {
    const query = db
      .select(MATCH_COLS)
      .from(tickets)
      .where(and(
        eq(tickets.partnerId, partnerId),
        eq(tickets.status, 'closed'),
        isNull(tickets.deletedAt),
        isNull(tickets.mergedIntoTicketId),
        resolvedThroughMerges(partnerId, sql`t.internal_number IN (${sqlList(tokens)}) OR t.ticket_number IN (${sqlList(tokens)})`)
      ));
    const rows = sender
      ? await query.for('update').limit(1)
      : await query.limit(1);
    const row = rows[0] as MatchedTicket | undefined;
    if (row) {
      // The token is enumerable, so when the caller is unauthenticated (a sender
      // resolver is supplied) require proof that this sender belongs to the ticket.
      if (sender && !(await senderIsBoundToTicketOrMerged(input.from ?? '', row, sender))) return null;
      return row;
    }
  }

  return null;
}
