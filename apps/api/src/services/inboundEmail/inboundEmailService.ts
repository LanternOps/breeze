import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import {
  ticketEmailInbound,
  tickets,
  portalUsers,
  organizations,
  partnerUsers,
  partners,
  ticketMailboxConnections,
  users,
} from '../../db/schema';
import { changeTicketStatus, createTicket, type TicketActor } from '../ticketService';
import { resolvePartnerByRecipient } from './resolvePartner';
import { resolveOrgBySenderContact, resolveOrgBySenderDomain, resolveEmailRequester, loadPartnerInboundPolicy } from './resolveOrg';
import { extractForwardedSender, domainOf } from './forwardParse';
import { addressDomain } from './authenticationResults';
import { normalizeMailgunForm } from './mailgun';
import { UNASSIGNED_POOL_ORG_TYPE } from '../unassignedPool/orgType';
import { maybeSendAutoresponse } from './autoresponder';
import { applyDefaultInboundAssignee } from './defaultAssignee';
import { emailAuthorRole, insertEmailAuthoredComment } from './emailComments';
import { matchContactByEmail } from '../contacts/crud';
import { hasStoredAttachments, persistInboundAttachments, withInboundAttachmentNote } from './inboundAttachments';
import { captureException, captureMessage } from '../sentry';
import { getConfig } from '../../config/validate';
import { portalLoginEmailEquals, soleCaseInsensitiveMatch } from '../portalLoginEmail';
import type { NormalizedInboundEmail, InboundParseStatus } from './types';
import { inboundRequesterVerification, senderAuthNamesSender, type EmailTicketRequester } from './requesterVerification';
import {
  POLLED_MAILBOX_PROVIDERS,
  type MailboxGenerationContext,
  type PolledMailboxProvider,
} from '../inboundEmailQueue';

/** Type guard: is this normalized-email provider a PULLED mailbox provider
 * (so it must carry a generation and acquire the lifecycle lock)? */
function isPolledProvider(p: string): p is PolledMailboxProvider {
  return (POLLED_MAILBOX_PROVIDERS as readonly string[]).includes(p);
}
import { stripTicketTokens, findTicketInPartner, findClosedTicketInPartner, type MatchedTicket, type SenderResolver } from './threadMatcher';
import { claimMessageLink, findLinkByMessageId, normalizeMessageId } from '../ticketEmailLinks';
import { isTransientInboundFailure } from './transientFailure';
import { isSubmitterReply } from './submitterReply';
import { ownOutboundReason, ticketCreationLoopReason } from './loopPrevention';
import { loopFactsOf } from './loopFacts';
import { TicketMergedError } from '../ticketMerge/errors';

// Synthetic actor for the inbound pipeline. Its userId is only ever written to
// audit_logs.actor_id (NOT NULL, but no FK to users — same pattern as
// auditEvents.ANONYMOUS_ACTOR_ID / notificationDispatcher). createTicket does NOT write
// actor.userId to any tickets FK column. `principalKind: 'system'` makes
// changeTicketStatus write null (not this synthetic id) into the columns that ARE FK'd
// to users(id) — ticket_comments.user_id, tickets.closed_by — so the resolved-ticket
// reopen can go through the service's status-change path (#6689).
const SYSTEM_ACTOR: TicketActor = {
  kind: 'system',
  source: 'inbound_email',
  name: 'Inbound Email',
};

// Per-partner ticket display number, e.g. T-2026-0001.

async function logInbound(
  n: NormalizedInboundEmail,
  partnerId: string | null,
  parseStatus: InboundParseStatus,
  ticketId: string | null,
  error?: string
): Promise<void> {
  // partnerId is intentionally null for the `ignored` path (recipient resolves to no
  // partner). ticket_email_inbound.partner_id is nullable; under system scope a null
  // partner is write-permitted, and partner-scope reads can never see it. NO sentinel.
  await db.insert(ticketEmailInbound).values({
    partnerId,
    provider: n.provider,
    providerMessageId: n.providerMessageId,
    fromAddress: n.from,
    toAddress: n.to,
    subject: n.subject,
    messageId: n.messageId ?? null,
    inReplyTo: n.inReplyTo ?? null,
    references: n.references?.join(' ') ?? null,
    parseStatus,
    ticketId,
    error: error ?? null,
    raw: n.raw,
    loopHeaders: loopFactsOf(n),
    // Whether the sender gate's verdict NAMES the sender (`verdictNamesSender`:
    // verified AND a provenance that authenticated the From domain), recorded on
    // EVERY row (including the Message-ID fast path, which runs before the gate),
    // so a row is never mistaken for evidence of who sent it: the AI reply release
    // gate trusts the newest inbound row as the requester's only when this is true.
    senderVerified: verdictNamesSender(n)
  });
}

// Durable `failed` logging that SURVIVES a poisoned outer transaction.
//
// The worker wraps the entire `processInboundEmail` in ONE Postgres transaction
// (`withSystemDbAccessContext` -> `withDbAccessContext` -> `baseDb.transaction`,
// db/index.ts:107). When a DB write inside the try fails, that tx enters the
// aborted state (25P02) — every subsequent statement on it errors out, so a
// `logInbound('failed')` issued on the SAME tx would also throw and roll back,
// committing NO terminal row (the provider already 202'd, so the message vanishes).
//
// `runOutsideDbContext` clears the AsyncLocalStorage DB context, so the inner
// `withSystemDbAccessContext` resolves `db` back to `baseDb` (the pool) and opens
// a BRAND-NEW transaction on a FRESH pooled connection — fully independent of the
// poisoned outer tx, which is still aborted on its own connection. This insert
// therefore commits even though the outer tx will roll back its partial writes.
// Returns true when the terminal `failed` row is durably recorded (a fresh insert,
// or a 23505 meaning a concurrent retry already recorded it), false when it could
// NOT be recorded. The caller uses this to decide whether the message may be
// acknowledged (recorded) or must be retried by BullMQ (not recorded — never
// silently drop an unrecorded message).
async function logInboundFailedDurable(
  n: NormalizedInboundEmail,
  partnerId: string | null,
  error: unknown
): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db.insert(ticketEmailInbound).values({
          partnerId,
          provider: n.provider,
          providerMessageId: n.providerMessageId,
          fromAddress: n.from,
          toAddress: n.to,
          subject: n.subject,
          messageId: n.messageId ?? null,
          inReplyTo: n.inReplyTo ?? null,
          references: n.references?.join(' ') ?? null,
          parseStatus: 'failed' as InboundParseStatus,
          ticketId: null,
          error: message,
          raw: n.raw,
          loopHeaders: loopFactsOf(n),
          senderVerified: verdictNamesSender(n)
        })
      )
    );
    return true;
  } catch (logErr) {
    // A 23505 means a concurrent retry already durably logged this failed row (the
    // (partner_id, provider_message_id) unique index) — the terminal record EXISTS,
    // so it counts as recorded. Any OTHER error means we could NOT record it: report
    // that so the caller lets BullMQ retry rather than acknowledge an unrecorded loss.
    // isPgUniqueViolation walks the DrizzleQueryError `.cause` chain — the production
    // postgres-js error is WRAPPED, so its 23505 lives at `.cause.code`, not `.code`.
    if (isPgUniqueViolation(logErr)) return true;
    captureException(logErr instanceof Error ? logErr : new Error(String(logErr)));
    return false;
  }
}

async function lockActiveMailboxGeneration(
  generation: MailboxGenerationContext,
): Promise<boolean> {
  const rows = await db
    .select({ id: ticketMailboxConnections.id })
    .from(ticketMailboxConnections)
    .where(and(
      eq(ticketMailboxConnections.id, generation.connectionId),
      eq(ticketMailboxConnections.partnerId, generation.partnerId),
      // The job's provider must match the LIVE connection's provider — a job can
      // never lock against a connection of a different provider.
      eq(ticketMailboxConnections.provider, generation.provider),
      // tenant_id is Microsoft-only. IS NOT DISTINCT FROM so a Gmail generation
      // (tenantId null) matches the live null, while a Microsoft generation still
      // requires the exact tenant.
      sql`${ticketMailboxConnections.tenantId} IS NOT DISTINCT FROM ${generation.tenantId}`,
      eq(ticketMailboxConnections.consentAttemptId, generation.consentAttemptId),
      // The consentAttemptId (generation) match above is the "same live binding"
      // proof: a DISABLE rotates it, so a retired/rotated connection already fails
      // this lock. A transient poll failure (reauth_required/error) does NOT rotate
      // it — the binding is unchanged. Requiring status='connected' here would then
      // SILENTLY DROP a message that was enqueued while connected but consumed after
      // a poll failure (the consumer returns without a durable record, the poll
      // cursor has already advanced past it, and a same-account reconnect preserves
      // the cursor — so the message is never re-listed and is lost). Accept the two
      // transient statuses so already-received mail is ingested; a pending_consent
      // or disabled row is still excluded.
      inArray(ticketMailboxConnections.status, ['connected', 'reauth_required', 'error']),
    ))
    .for('update')
    .limit(1);
  return rows.length === 1;
}

export interface ProcessInboundEmailDependencies {
  /**
   * Transaction-local observation point used by the real-Postgres concurrency
   * regression. Production callers omit it. Keeping the hook on the invocation
   * (rather than in mutable module state) makes concurrent workers independent.
   */
  afterMailboxGenerationLock?: () => Promise<void>;
  /** Test-only observation point after a subject-token matcher pins the ticket. */
  afterTicketMatchLock?: (ticketId: string) => Promise<void>;
  /**
   * Set by the intake pass for mail that waited too long (./intakeRun.ts). Every
   * check and all routing run as usual, so the message is dropped or quarantined
   * exactly as it would have been. Where a ticket or a comment would be written, it
   * is recorded as `failed` with this reason instead.
   */
  tooLateReason?: string;
  /**
   * The partner a stored message was accepted for (ticket_email_intake.partner_id),
   * set for every message that comes from there. When the message's mailbox connection
   * was switched off or replaced in the meantime, the message goes to this partner's
   * review queue the same way. A job of an earlier release has no such row and is
   * dropped in that case, as it always was.
   */
  storedForPartnerId?: string | null;
}

/** Shown to staff in the review queue. */
const MAILBOX_CHANGED = 'Its mailbox was disconnected or connected again before this email was processed. Convert it to a ticket or dismiss it.';

/** Files are not fetched for mail that is left to staff, so say where they are. The
 *  ticket address keeps no copy, so only mail read from a mailbox gets the sentence. */
function withFilesNote(reason: string, n: NormalizedInboundEmail): string {
  const hasFiles = isPolledProvider(n.provider) && (n.hasAttachments === true || n.attachments.length > 0);
  return hasFiles ? `${reason} Its attachments are still in the mailbox.` : reason;
}

/**
 * Whether mail of a mailbox connection that is no longer live may still be shown to
 * the partner it was stored for. The connection row must exist and be that partner's:
 * its partner never changes, and a missing row means the mailbox was erased with its
 * organization. Another partner that connects the same address has another row.
 */
async function mailboxIsOf(partnerId: string | null | undefined, generation: MailboxGenerationContext): Promise<boolean> {
  if (!partnerId) return false;
  const [connection] = await db.select({ id: ticketMailboxConnections.id }).from(ticketMailboxConnections)
    .where(and(eq(ticketMailboxConnections.id, generation.connectionId), eq(ticketMailboxConnections.partnerId, partnerId)))
    .limit(1);
  return connection !== undefined;
}

function logMailboxMailDropped(n: NormalizedInboundEmail, generation: MailboxGenerationContext): void {
  console.info('[InboundEmail] message dropped: its mailbox connection is gone', {
    connectionId: generation.connectionId, providerMessageId: n.providerMessageId,
  });
}

/**
 * The last way out for a stored message (./intakeRun.ts): one `failed` row for the
 * partner it was stored for, with no check and no matching. Resolves true when the
 * message is dealt with, false when it could not be written.
 */
export async function recordStoredEmailForStaff(
  n: NormalizedInboundEmail,
  generation: MailboxGenerationContext | undefined,
  storedForPartnerId: string | null,
  reason: string,
): Promise<boolean> {
  if (generation && !await runOutsideDbContext(() => withSystemDbAccessContext(() => mailboxIsOf(storedForPartnerId, generation)))) {
    logMailboxMailDropped(n, generation);
    return true;
  }
  return logInboundFailedDurable(n, storedForPartnerId, new Error(withFilesNote(reason, n)));
}

export async function processInboundEmail(
  queued: NormalizedInboundEmail,
  mailboxGeneration?: MailboxGenerationContext,
  dependencies: ProcessInboundEmailDependencies = {},
): Promise<void> {
  // Rebuilt below, once the partner is known, so a failed rebuild is recorded
  // under that partner like any other processing failure.
  let n = queued;
  // partnerId is tracked outside the try so the durable-failed log records whatever
  // tenant was resolved before the failure (may be null if resolution itself failed).
  let partnerId: string | null = null;
  // Set when the message may no longer become a ticket or a comment: what staff read.
  let leftToStaff = dependencies.tooLateReason ? withFilesNote(dependencies.tooLateReason, queued) : null;
  // Backward-compat: a mailbox generation enqueued BEFORE the `provider` field
  // existed is definitionally m365 (Gmail post-dates that field). Default it so a
  // legacy in-flight BullMQ job is not silently dropped at the provider-equality
  // gate during a rolling upgrade (its Graph delta cursor may already have
  // advanced, so the message would be lost, not redelivered).
  const generation: MailboxGenerationContext | undefined = mailboxGeneration
    ? { ...mailboxGeneration, provider: ((mailboxGeneration as { provider?: PolledMailboxProvider }).provider ?? 'm365') as PolledMailboxProvider }
    : undefined;
  try {
    // A legacy raw BullMQ job cannot prove which mailbox lifecycle generation
    // produced it. Keep webhook providers backward-compatible, but fail closed
    // for any PULLED-mailbox provider (m365, gmail) rather than letting a
    // pre-deploy job bypass the connection lock.
    if (isPolledProvider(n.provider) && !generation) return;

    // (1) Tenant identity is established ONLY from the recipient. Sender data is untrusted.
    // Resolution runs INSIDE the try so a failure here still routes to the durable
    // failed-log instead of escaping (and being silently retried / lost).
    if (generation) {
      // The queue payload's resolvedPartnerId is not authority. Lock and compare
      // every server-issued mailbox-generation field against the live row in the
      // same transaction that performs ticket/comment writes. A disable that won
      // first rotates the generation; a lock acquired here first makes disable wait.
      // Exact provider equality: the message's provider must be a polled provider
      // AND match the generation's provider (the lock then verifies that against
      // the live connection). This stops a job of one provider being validated
      // against another provider's connection.
      const sameProvider = isPolledProvider(n.provider) && n.provider === generation.provider;
      if (!sameProvider || !await lockActiveMailboxGeneration(generation)) {
        // Never a ticket or a comment from here on. A stored message was accepted
        // while the connection was live, so its partner's staff still get it.
        if (!sameProvider || !await mailboxIsOf(dependencies.storedForPartnerId, generation)) {
          logMailboxMailDropped(n, generation);
          return;
        }
        leftToStaff = withFilesNote(MAILBOX_CHANGED, n);
      }
      await dependencies.afterMailboxGenerationLock?.();
      partnerId = generation.partnerId;
    } else {
      partnerId = n.resolvedPartnerId ?? await resolvePartnerByRecipient(n.to);
    }
    if (!partnerId) {
      // Distinguish a malformed/empty recipient (no `@`, can never resolve) from a
      // well-formed address for a domain we simply don't host. Both log `ignored`,
      // but the malformed case carries an explanatory note so the audit row is
      // self-describing (FIX 4).
      const malformed = !n.to || !n.to.includes('@');
      await logInbound(n, null, 'ignored', null, malformed ? 'malformed/empty recipient' : undefined);
      return;
    }

    // A job queued by an earlier release is rebuilt before any check reads it.
    n = withCurrentSenderBinding(queued);

    // (1a.5) Idempotency — provider retries / at-least-once delivery, scoped to the
    // partner. Runs BEFORE the suppression/audit checks below (partner-status,
    // self-loop, own-outbound, loop/bounce) so a REDELIVERY of an already-logged
    // message returns here instead of re-running one of those checks and issuing a
    // SECOND logInbound insert — which would collide with the
    // `(partner_id, provider_message_id)` unique index (23505) and fail the job into
    // a retry storm. This SELECT alone is NOT the exactly-once guarantee: under
    // CONCURRENT delivery two workers can both miss here and race to insert;
    // exactly-once is enforced by that same unique index inside the surrounding
    // `withSystemDbAccessContext` transaction — the losing insert hits 23505, its
    // transaction rolls back, BullMQ retries, and the retry's dedup SELECT then finds
    // the committed row. This SELECT is the fast path; the index is the lock.
    const dup = await db
      .select({ id: ticketEmailInbound.id })
      .from(ticketEmailInbound)
      .where(and(
        eq(ticketEmailInbound.partnerId, partnerId),
        eq(ticketEmailInbound.providerMessageId, n.providerMessageId)
      ))
      .limit(1);
    if (dup[0]) return;

    // (1b) Gate ingestion on partner status = active. A suspended/pending/churned
    // partner must not generate or mutate tickets, but we STILL log the inbound row
    // (parse_status: 'skipped') to preserve the audit trail.
    const partnerRow = await db
      .select({ status: partners.status })
      .from(partners)
      .where(eq(partners.id, partnerId))
      .limit(1);
    const status = partnerRow[0]?.status;
    if (status !== 'active') {
      await logInbound(n, partnerId, 'skipped', null, `partner ${partnerId} status=${status ?? 'unknown'}`);
      return;
    }

    // (1c) Self-loop DROP (spec §5). If the SENDER is on our own inbound domain
    // (`tickets.<domain>`), this is almost certainly our own outbound mail — a reply
    // we sent, or an autoresponse that bounced — looping back in. Ingesting it would
    // spawn a bogus ticket (or autoresponse) and potentially feed a mail loop. Drop
    // it EARLY, before any match/create/quarantine decision, logging `ignored` with a
    // self-loop note for the audit trail. (The autoresponse-time `self-domain` rule in
    // loopPrevention.ts is the separate, defense-in-depth backstop.) When no platform
    // domain is configured (self-hosted without TICKETS_INBOUND_DOMAIN) the helper
    // returns null and this guard is skipped — nothing to compare against.
    // The envelope sender is checked too: our own outbound carries an envelope on
    // the inbound domain even when its From is the partner's.
    const inboundDomain = inboundDomainOrNull();
    if (inboundDomain && [n.from, n.envelopeFrom].some((a) => !!a && senderDomain(a) === inboundDomain.toLowerCase())) {
      await logInbound(n, partnerId, 'ignored', null, `self-loop: sender is inbound domain ${inboundDomain}`);
      return;
    }

    // (1d) OUR OWN OUTBOUND, LOOPING BACK (spec §8.5). The self-loop rule above
    // keys on the SENDER being on TICKETS_INBOUND_DOMAIN, which a partner-lane
    // message is not: its From is the partner's own domain. So a notification
    // that comes back — a contact address forwarding to the partner's support
    // mailbox, which forwards into Breeze — would sail past it and open a
    // ticket from our own mail.
    //
    // Two message-level signals instead of a sender guess: the X-Breeze-Outbound
    // header every partner-lane message carries, and a Message-ID that
    // outboundThreading.ts minted. Both are about the MESSAGE, so a technician
    // writing in from the partner's support address is unaffected — which is
    // the case suppressing by sending domain would have broken.
    const ownOutbound = ownOutboundReason(n, inboundDomain);
    if (ownOutbound) {
      await logInbound(n, partnerId, 'ignored', null, `own outbound mail: ${ownOutbound}`);
      return;
    }

    // (1e) MAIL LOOP / BOUNCE. Suppress ticket creation for the two unambiguous
    // loop/bounce signals — Auto-Submitted: auto-replied and a null Return-Path
    // (`<>`) — so an auto-responder war or a bounce storm cannot manufacture
    // tickets. Deliberately NARROW: a device notification (`Auto-Submitted:
    // auto-generated`, no-reply@ copier/monitoring) is NOT suppressed here — those
    // are legitimate tickets. X-Loop is NOT a creation-suppression signal (we never
    // set X-Loop outbound, so it does not evidence a Breeze loop) — it, together with
    // Precedence/system-sender, suppresses only the auto-REPLY
    // (autoresponseSuppressionReason), not the ticket. X-Auto-Response-Suppress and
    // List-Id are not parsed or acted on at all (types.ts): they mark "do not
    // auto-reply"/list mail that legitimate device and distribution-list senders set,
    // so keying anything off them would drop real support mail. Logged 'ignored' with
    // the reason for the audit trail.
    const loopReason = ticketCreationLoopReason(n);
    if (loopReason) {
      await logInbound(n, partnerId, 'ignored', null, `loop/bounce suppressed: ${loopReason}`);
      return;
    }

    // (2) Master switch (#3597). `settings.ticketing.inbound.enabled` used to be
    // display-only: the card persisted and re-rendered it while nothing in this
    // pipeline read it, so a partner who turned the feature OFF kept getting tickets
    // (and autoresponses) with no in-product way to stop it. Gate here — after the
    // partner is known (the flag is per-partner) and after the dedup SELECT, so a
    // provider retry short-circuits on the existing row instead of racing the
    // (partner_id, provider_message_id) unique index and landing a spurious `failed`.
    //
    // Terminate as `ignored`, not an error: the webhook already 202'd and a 4xx/5xx
    // would make the provider retry mail we intend to discard. `ignored` also keeps
    // the row out of the review queue (REVIEW_STATUSES = quarantined|failed), which
    // is the point — a disabled partner should see nothing, not a growing queue.
    // No separate autoresponder gate is needed: autoresponses only fire from
    // createFromEmail, which is downstream of this return.
    //
    // The M365 poll path lands here too (mailboxGeneration carries the partnerId), so
    // it is covered — but note the semantic: the poller still fetches, marks read, and
    // advances its delta cursor, so mail that arrives while the switch is OFF is
    // CONSUMED (with an audit row), not queued for replay when it's switched back on.
    // 'Off' means discard-with-audit, not pause. Pause-and-replay would need a
    // cursor-level design in ticketMailboxPollWorker, not a gate here.
    //
    // Scope: this governs NEW ingestion only. Rows already in the review queue stay
    // manually convertible after the switch goes off — the switch is not a retroactive
    // queue purge.
    //
    // The policy is loaded ONCE here and threaded to the unknown-sender decision at
    // the bottom, replacing what used to be two independent reads of the same row.
    const policy = await loadPartnerInboundPolicy(partnerId);
    if (!policy.enabled) {
      await logInbound(n, partnerId, 'ignored', null, 'inbound disabled for partner');
      return;
    }

    // (2b) CROSS-CHANNEL idempotency — the `ticket_email_links` ledger (spec §4:
    // ONE message-id, ONE canonical association, across BOTH channels).
    //
    // Why this must exist here and not only at the claim sites: a technician who
    // links or creates from the Outlook add-in at t=0 claims the Message-ID, but
    // the 90s mailbox poller then ingests that SAME message. For a FRESH email
    // there is no thread header and no ticket token to match on, so without this
    // consult the pipeline falls through to `createFromEmail` and mints a SECOND
    // ticket, whose `claimMessageLink` then no-ops (onConflictDoNothing) and used
    // to be swallowed — a duplicate ticket with no ledger row. The add-in route
    // has the same consult (routes/officeAddin/tickets.ts, "idempotency fast
    // path"); this is its inbound-side twin.
    //
    // PLACEMENT (deliberate, w.r.t. the R4 sender-auth gate below): this runs
    // BEFORE the gate. That is safe because the short-circuit CREATES NOTHING —
    // no ticket, no comment, no reopen, no autoresponse; it only writes the audit
    // row. The gate exists to stop a spoofed From: from driving those writes, and
    // there are none to drive: an existing claim means an AUTHENTICATED technician
    // already decided what this message is. Quarantining it instead would just put
    // an already-handled message in front of a human. Everything that must keep
    // precedence still runs first — mailbox-generation locking, partner
    // resolution, the partner-status gate, self-loop drop, and provider dedup —
    // so no unclaimed message's path changes by so much as a query.
    // `normalizeMessageId` throws on an empty id, so require a non-blank one —
    // the same shape the add-in route's fast path uses (`?.trim() || null`).
    if (n.messageId?.trim()) {
      const claimed = await findLinkByMessageId(partnerId, normalizeMessageId(n.messageId));
      if (claimed) {
        // 'matched' is the honest terminal status: this message IS associated with
        // that ticket, we simply didn't have to do the associating.
        await logInbound(n, partnerId, 'matched', claimed.ticketId, `already claimed by ${claimed.origin}`);
        return;
      }
    }

    // (R4) Sender authentication gate. The From header is spoofable and the per-partner
    // ticket token (T-YYYY-NNNN) is enumerable, so a token/thread match or a
    // known-portal-user match must NOT be trusted to append a PUBLIC comment, reopen a
    // ticket, or create a ticket as a trusted sender unless the sender's domain is
    // authenticated. We rely on the verdicts the provider already computed at its MX
    // boundary (aligned SPF+DKIM, or DMARC pass). On a Microsoft 365 mailbox four more
    // sources count (senderAuth.source, normalizeGraphMessage): a mailbox-domain
    // stamp ('mailbox-domain-stamp'), Exchange's intra-tenant stamp
    // ('exchange-internal', #8299), Exchange's own DMARC stamp on external mail
    // ('exchange-online') and a trusted ARC sealer's verdict ('trusted-arc-sealer',
    // #10862). Passing this gate is not proof of WHO sent it: only the sources in
    // `senderAuthNamesSender` may identify a contact or requester. When NOT verified, route the
    // message to the EXISTING quarantine/review path instead of auto-acting — mail is
    // never dropped.
    //
    // A verdict authorizes only the From address whose domain it is for
    // (SenderAuth.authenticatedDomain, set by the normalizer from the verdict).
    // Everything below — token/thread binding, portal-login attribution, staff
    // lookup, domain routing, requester resolution, the autoresponse — reads
    // n.from, so this one check is what makes n.from an authenticated identity.
    const senderVerdict = senderVerdictFor(n);
    if (senderVerdict !== 'verified') {
      // A `senderAuthDiagnostic` means we're acting NOT because of a genuine DMARC fail but
      // because no usable provider verdict could be read — the silent mass-quarantine (or, when
      // the partner opts to drop, mass-DROP) failure mode from a provider MX/host or
      // payload-format change. Surface it: enrich the audit reason AND raise a Sentry warning,
      // since the inbound webhook was already signature-verified, so a missing verdict is
      // anomalous rather than ordinary spam rejection. Raise it regardless of the drop policy —
      // a systemic verdict-reading gap matters even more when unverified mail is being dropped.
      const gap = n.senderAuthDiagnostic;
      if (gap && senderVerdict === 'unverified') {
        captureMessage(
          'Inbound email quarantined: no usable provider sender-auth verdict on a signature-verified webhook',
          {
            eventCode: 'inbound_email_sender_auth_unverified',
          }
        );
      }
      const reasonDetail = senderVerdict === 'other-domain'
        ? 'verdict is not for the From domain'
        : senderVerdict === 'queued-before-binding'
          ? 'queued before the From-domain check'
          : gap ?? n.senderAuthConsulted;
      const reason = reasonDetail
        ? `unverified sender (SPF/DKIM/DMARC): ${reasonDetail}`
        : 'unverified sender (SPF/DKIM/DMARC)';
      // Default: route to the review queue. If the partner opted into dropping
      // unverified mail, silently ignore it instead (audit row only, no review
      // queue, no autoresponse). This gate runs before any sender matching, so
      // the drop applies to ALL unverified senders — known or not (see
      // PartnerInboundPolicy.dropUnverifiedSenders).
      // A job queued before the From-domain check may be genuine mail, so it is
      // always held for review, never dropped.
      if (policy.dropUnverifiedSenders && senderVerdict !== 'queued-before-binding') {
        await logInbound(n, partnerId, 'ignored', null, `drop: ${reason}`);
      } else {
        await logInbound(n, partnerId, 'quarantined', null, reason);
      }
      return;
    }

    // Everything below that writes a ticket or a comment goes through these two.
    const stopIfLeftToStaff = () => {
      if (leftToStaff) throw new InboundEmailLeftToStaffError(leftToStaff);
    };
    const createTicketFromEmail = async (...args: Parameters<typeof createFromEmail>) => {
      stopIfLeftToStaff();
      return createFromEmail(...args);
    };

    // Resolve sender identity lazily so token binding and unmatched fallthrough
    // reuse the same partner-scoped lookups.
    const senderResolver = createSenderResolver(n.from, partnerId);
    const matched = await findTicketInPartner(n, partnerId, senderResolver);
    if (matched) {
      await dependencies.afterTicketMatchLock?.(matched.id);
      // GUARD (spec §6 layer 2): never act across partners. A partner-scoped match query
      // should already make this impossible, but re-assert before ANY write and throw
      // (-> failed) rather than risk a silent cross-tenant append. `findTicketInPartner`
      // only returns LIVE (non-closed) tickets, so this never sees a closed original.
      if (matched.partnerId !== partnerId) {
        throw new Error(`cross-partner match: ticket ${matched.id} (partner ${matched.partnerId}) for resolved partner ${partnerId}`);
      }

      stopIfLeftToStaff();
      // Append a public inbound comment, then reopen if resolved.
      const commentId = await appendInboundComment(matched, n, partnerId, senderResolver);
      await persistInboundAttachments(n, { ticketId: matched.id, orgId: matched.orgId, commentId });
      if (matched.status === 'resolved') {
        await reopenResolvedTicket(matched.id, partnerId);
      }
      // Record the reply's OWN Message-ID as a claimed link row (Task 4). This
      // preserves the next hop when a client strips older References entries —
      // the NEXT reply's In-Reply-To will point at THIS message, and the link
      // table (consulted by findTicketInPartner) still resolves it to this
      // ticket even though no header column carries it. Runs inside the same
      // outer transaction as the comment insert (NOT the durable outside-context
      // pattern) — a rollback must discard this together with the comment.
      let lostClaimTo: string | null = null;
      if (n.messageId) {
        const claim = await claimMessageLink({
          ticketId: matched.id,
          orgId: matched.orgId,
          partnerId,
          messageId: n.messageId,
          origin: 'inbound',
          visibility: 'public',
          commentId
        });
        lostClaimTo = claimRaceLoserTicketId(claim, matched.id);
        if (lostClaimTo) warnLostClaim(n, partnerId, matched.id, lostClaimTo, 'matched-reply');
      }
      await logInbound(
        n,
        partnerId,
        'matched',
        matched.id,
        lostClaimTo ? `lost message-id claim to ticket ${lostClaimTo}` : undefined
      );
      return;
    }

    // No LIVE thread match. A reply to a CLOSED ticket is immutable -> create a NEW
    // linked ticket carrying the original thread key. This lookup is intentionally
    // SEPARATE from findTicketInPartner (which excludes closed) so the live-continuation
    // it spawns is what future replies match — the closed original is never re-matched,
    // which is what prevents a thread from forking into N tickets (FIX 2).
    const closedOriginal = await findClosedTicketInPartner(n, partnerId, senderResolver);
    if (closedOriginal) {
      await dependencies.afterTicketMatchLock?.(closedOriginal.id);
      // No requester and NO acknowledgement: a reply to a closed ticket spawns a
      // linked ticket, it is not a fresh submission (spec §5).
      const t = await createTicketFromEmail(n, partnerId, closedOriginal.orgId, closedOriginal.emailThreadKey, closedOriginal.internalNumber, null, false, policy.defaultAssigneeUserId, closedOriginal.id);
      await logCreated(n, partnerId, t);
      return;
    }

    // (4.5) STAFF-FORWARD INTAKE (before the portal-user step, so a staff member
    // who also has a portal login still routes by the original sender). When one
    // of the partner's own staff forwards a client's email into the support
    // mailbox, route by the ORIGINAL sender's domain (the client the mail is
    // really about), not the forwarder's (a staff address would otherwise file
    // under the MSP's own org).
    //
    // Gates, all required:
    //  - the partner turned it on (settings.ticketing.inbound.staffForwardRouting,
    //    default off);
    //  - the message came from a connected Gmail mailbox (provider 'gmail'). The
    //    native Mailgun address and Microsoft 365 mailboxes never route this way:
    //    neither gives a body known to be the sender's own text/plain part;
    //  - the outer message already passed the sender-auth gate above, so an
    //    external sender cannot reach this branch with a forged forwarded block;
    //  - the outer sender is partner-level staff of THIS partner (see
    //    loadPartnerStaffAccess) who could open the org the ticket would be filed
    //    under (staffCanReachOrg). A customer-org user, staff limited to other
    //    orgs, or a suspended or deleted target org routes normally.
    // The extracted address is used for its DOMAIN ONLY, to pick an org bucket,
    // never for authentication, and the client is never emailed (no
    // autoresponse, no contact onboarded). Falls through to ordinary routing when
    // there is no forward block, the original domain is unmapped, or it is the
    // forwarder's own domain (then the message is handled exactly as it would be
    // with this setting off). Only a provider-supplied, unstripped text/plain
    // body is scanned (forwardScanText): mail without one routes normally.
    const forwardedFrom = policy.staffForwardRouting && n.provider === 'gmail'
      ? extractForwardedSender(n.forwardScanText)
      : null;
    const fwdDomain = domainOf(forwardedFrom);
    if (forwardedFrom && fwdDomain && fwdDomain !== senderDomain(n.from)) {
      const staffAccess = await loadPartnerStaffAccess(n.from, partnerId);
      if (staffAccess) {
        const fwdOrg = await resolveOrgBySenderDomain(forwardedFrom, partnerId);
        if (fwdOrg && await staffCanReachOrg(staffAccess, fwdOrg.orgId, partnerId)) {
          const t = await createTicketFromEmail(n, partnerId, fwdOrg.orgId, null, null, null, false, policy.defaultAssigneeUserId);
          await logCreated(n, partnerId, t, `staff-forward: filed by original sender domain ${fwdDomain}`);
          return;
        }
      }
    }

    // (5) Known portal-user sender -> their home org. Most specific; wins over
    // domain rules (a user who belongs to a sub-org isn't overridden by a
    // broader domain mapping).
    const sender = await senderResolver.portalUser();
    if (sender) {
      // A portal LOGIN. createTicket derives the person from its contact_id —
      // the inbound path must not resolve a second candidate by address.
      const t = await createTicketFromEmail(n, partnerId, sender.orgId, null, null, { kind: 'portal', portalUserId: sender.id, hasContact: Boolean(sender.contactId) }, true, policy.defaultAssigneeUserId);
      // A login with no contact_id yields a ticket attributed to nobody. Not an
      // error (the ticket is right, the login's data is incomplete) — a note,
      // so the gap is visible instead of only showing up as a customer who
      // cannot see their own ticket in the portal.
      await logCreated(
        n,
        partnerId,
        t,
        sender.contactId ? undefined : `requester not linked: portal login ${n.from} has no contact`
      );
      return;
    }

    // (6) Sender domain mapped to a customer org (Phase 5) -> ALWAYS create the
    // ticket; optionally onboard a password-less contact so future replies
    // thread + attribute. This sits behind the senderAuth.verified gate above, so a
    // forged From: @customer.com from outside can't file into the customer's org.
    // The one exception is mail verified as intra-tenant on a Microsoft 365 mailbox
    // (source 'exchange-internal', #8299): that proves the mail came from inside the
    // mailbox's own tenant, not that the From domain is genuine.
    const domainMatch = await senderResolver.domainOrg();
    if (domainMatch) {
      // `autoCreateContact` is the partner's "onboard people from this domain"
      // switch. When it is on the sender is an ACCEPTED known sender — which is
      // what the acknowledgement is gated on — even when the address resolves to
      // several contacts (a shared mailbox) and no single person can be named.
      let requester: EmailTicketRequester = null;
      let requesterNote: string | undefined;
      const autoresponse = domainMatch.autoCreateContact;
      if (domainMatch.autoCreateContact) {
        const resolved = await resolveEmailRequester(domainMatch.orgId, n.from, n.fromName ?? null);
        if (resolved.kind === 'contact') {
          requester = { kind: 'contact', contactId: resolved.contactId, created: resolved.created, trustedOrigin: resolved.trustedOrigin };
        } else {
          requesterNote = unlinkedRequesterNote(resolved.reason, n.from);
        }
      }
      const t = await createTicketFromEmail(n, partnerId, domainMatch.orgId, null, null, requester, autoresponse, policy.defaultAssigneeUserId);
      await logCreated(n, partnerId, t, requesterNote);
      return;
    }

    // (6.5) The address belongs to a contact of exactly one org (#15065). After the
    // domain rules, so it only decides mail that no rule covers. Only a verdict that
    // NAMES the sender counts: the address is the whole evidence, and
    // 'exchange-internal' mail passes the gate above without proving its From.
    const contactOrgId = verdictNamesSender(n) ? await resolveOrgBySenderContact(n.from, partnerId) : null;
    if (contactOrgId) {
      const resolved = await resolveEmailRequester(contactOrgId, n.from, n.fromName ?? null);
      const requester: EmailTicketRequester = resolved.kind === 'contact'
        ? { kind: 'contact', contactId: resolved.contactId, created: resolved.created, trustedOrigin: resolved.trustedOrigin }
        : null;
      const t = await createTicketFromEmail(n, partnerId, contactOrgId, null, null, requester, true, policy.defaultAssigneeUserId);
      await logCreated(n, partnerId, t, resolved.kind === 'contact' ? undefined : unlinkedRequesterNote(resolved.reason, n.from));
      return;
    }

    // (7) Unknown sender (no thread, no portal user, no mapped domain, no known contact). The
    // partner's policy (settings.ticketing.inbound) decides the fate. No contact
    // is onboarded — the customer is unknown. Default-off: absent settings keep
    // the Phase 4 quarantine behavior. (`policy` was loaded at the master-switch
    // gate above.)

    // 'drop' — silently ignore: no ticket, no review-queue row, no autoresponse.
    // Distinct from quarantine so unmapped spam doesn't fill the review queue.
    if (policy.unknownSenderMode === 'drop') {
      await logInbound(n, partnerId, 'ignored', null, 'drop: unknown sender');
      return;
    }

    // 'triage' — auto-create in the partner's default triage org (only when one
    // is configured; otherwise fall through to quarantine).
    if (policy.unknownSenderMode === 'triage' && policy.defaultTriageOrgId) {
      // Unknown sender: no requester and no acknowledgement (we would be
      // replying to an address the partner never vetted).
      const t = await createTicketFromEmail(n, partnerId, policy.defaultTriageOrgId, null, null, null, false, policy.defaultAssigneeUserId);
      await logCreated(n, partnerId, t);
      return;
    }

    // (8) 'quarantine' (default) -> review queue for manual handling.
    await logInbound(n, partnerId, 'quarantined', null);
  } catch (err) {
    // #8972: the matched ticket was merged between the (unlocked) match and the
    // comment's ticket lock. Not a failure of this message: rethrow so the outer
    // transaction rolls back and BullMQ retries — the re-run matches through
    // merged_into_ticket_id and lands the reply on the survivor.
    if (err instanceof TicketMergedError) throw err;
    // The database was away or busy: that says nothing about this message, and a
    // `failed` row is final. Roll back and let the message be tried again.
    if (isTransientInboundFailure(err)) throw err;
    // (9) Any guard/error after partner resolution -> failed, logged under the
    // RESOLVED partner. Never a cross-tenant write.
    //
    // The outer work transaction is now poisoned (25P02): we CANNOT log on it. Record
    // the terminal `failed` row in a FRESH transaction (logInboundFailedDurable) so it
    // survives the rollback. Then RETURN (swallow) so the outer tx rolls back its partial
    // writes and BullMQ does NOT retry — the durable `failed` row is the terminal record
    // surfaced by the review queue.
    if (!(err instanceof InboundEmailLeftToStaffError)) captureException(err instanceof Error ? err : new Error(String(err)));
    // A failure BEFORE the partner was resolved (e.g. a transient error inside
    // recipient resolution) has no review queue to land in: every queue is
    // partner-scoped, so a partner_id NULL `failed` row is invisible to operators.
    // Acknowledging it would lose the message, so rethrow and let BullMQ retry; an
    // exhausted job stays visible in the queue's failed set.
    if (partnerId === null) throw err;
    const recorded = await logInboundFailedDurable(n, partnerId, err);
    // Force the outer work transaction to ROLL BACK its partial writes. Returning
    // normally here only rolls back when the caught error was a DATABASE error
    // (which poisons the tx with 25P02); an ordinary application/JS exception thrown
    // AFTER a ticket/comment/link was already written does NOT poison the tx, so a
    // plain return would COMMIT that half-done work beside the separate `failed` row.
    // Throwing guarantees rollback regardless of the error kind.
    if (!recorded) {
      // The terminal `failed` row could NOT be recorded (e.g. the database is down).
      // Rethrow the ORIGINAL error, not the swallow-me sentinel, so the worker lets
      // BullMQ RETRY the whole message — acknowledging it now would drop it with no
      // record anywhere.
      throw err;
    }
    // Recorded durably (or a concurrent retry already did): the `failed` row is the
    // terminal record surfaced in the review queue, so the worker swallows this
    // sentinel and BullMQ does NOT retry.
    throw new InboundEmailProcessingRecorded(err);
  }
}

/** The message may not become a ticket or a comment any more. Its text is what the review queue shows. */
class InboundEmailLeftToStaffError extends Error {}

/**
 * Thrown by processInboundEmail AFTER a terminal `failed` row has been durably
 * recorded (on its own connection). It exists solely to roll back the outer work
 * transaction's partial writes. handleInboundEmail swallows it — the durable
 * `failed` row is the terminal record, so BullMQ must NOT retry the job.
 */
export class InboundEmailProcessingRecorded extends Error {
  constructor(public readonly reason: unknown) {
    super('inbound email processing failed and was recorded as a durable failed row');
    this.name = 'InboundEmailProcessingRecorded';
  }
}

// Lazy, memoized sender-identity lookups. Threaded through the matchers (token
// binding, #3643) and the unmatched fallthrough so both reuse the same
// partner-scoped queries instead of issuing duplicates.
function createSenderResolver(from: string, partnerId: string): SenderResolver {
  let portalUserPromise: Promise<{ id: string; orgId: string; name: string | null; contactId: string | null } | null> | undefined;
  let domainOrgPromise: Promise<{ orgId: string; autoCreateContact: boolean } | null> | undefined;

  return {
    portalUser() {
      portalUserPromise ??= findPortalUserInPartner(from, partnerId);
      return portalUserPromise;
    },
    domainOrg() {
      domainOrgPromise ??= resolveOrgBySenderDomain(from, partnerId);
      return domainOrgPromise;
    }
  };
}

// Terminal audit row for a create-path result. `lostClaimTo` is normally null;
// when set, the row names the ticket that already owned this message-id so the
// duplicate is reconcilable without reading Sentry (see `warnLostClaim`).
//
// `note` (#3258 W03) is the second kind of thing this column carries: an
// operator-facing observation about a ticket that was nonetheless created
// correctly — today, why its requester could not be resolved to a person.
// `ticket_email_inbound.error` is the only durable place that answer can live,
// and both notes are joined rather than one shadowing the other.
async function logCreated(
  n: NormalizedInboundEmail,
  partnerId: string,
  result: { id: string; lostClaimTo: string | null; assigneeNote?: string | null },
  note?: string
): Promise<void> {
  const notes = [
    result.lostClaimTo ? `lost message-id claim to ticket ${result.lostClaimTo}` : null,
    note ?? null,
    result.assigneeNote ?? null,
  ].filter((v): v is string => v !== null);
  await logInbound(n, partnerId, 'created', result.id, notes.length ? notes.join('; ') : undefined);
}

/**
 * Operator-facing note for a ticket whose requester could not be pinned to a
 * person (#3258 W03). Named reasons, not a generic "unresolved": each one has a
 * different remedy (de-duplicate the shared address; fix the malformed sender;
 * link the login to a contact), and the audit row is the only place an operator
 * can read it back.
 */
function unlinkedRequesterNote(
  reason: 'unusable-address' | 'shared-mailbox' | 'vanished',
  address: string
): string {
  switch (reason) {
    case 'shared-mailbox':
      // Deliberately not a count: the probe uses limit(2) precisely because
      // "one or more than one" is the whole decision, and a second COUNT query
      // on a cold path would buy an exact number nothing acts on.
      return `requester not linked: several contacts share ${address}`;
    case 'vanished':
      return `requester not linked: the contact for ${address} was deleted mid-resolve`;
    case 'unusable-address':
      return 'requester not linked: the From address is empty';
  }
}

// (4) Sender -> portal user, scoped to the resolved partner via the org->partner join.
// portal_users has no partner_id; a same-email user under a DIFFERENT partner must not match.
// The address matches case-insensitively (#11541). The match decides which org a
// ticket is filed in, so an address that names more than one login (case
// variants, or one address in several of this partner's orgs) is ambiguous and
// resolves to no portal user: the message falls through to domain routing,
// exactly as an unknown sender would, instead of filing into an arbitrary org.
async function findPortalUserInPartner(email: string, partnerId: string): Promise<{ id: string; orgId: string; name: string | null; contactId: string | null } | null> {
  const rows = await db
    .select({ id: portalUsers.id, orgId: portalUsers.orgId, name: portalUsers.name, contactId: portalUsers.contactId })
    .from(portalUsers)
    .innerJoin(organizations, eq(portalUsers.orgId, organizations.id))
    .where(and(portalLoginEmailEquals(email), eq(organizations.partnerId, partnerId)))
    .limit(2);
  return soleCaseInsensitiveMatch(rows, 'inbound email sender lookup', { partnerId });
}

// Resolve TICKETS_INBOUND_DOMAIN defensively. The inbound worker runs `getConfig()`
// against a validated config at runtime, but some execution contexts (e.g. the
// integration harness, which seeds partner_inbound_domains and never calls
// validateConfig()) reach the create path without an initialized config. A config
// read must NEVER poison ingestion — degrade to null (threading off) instead of
// throwing, mirroring `resolvePartner`'s slug-address branch being unreachable
// there. Returns null when the domain is unset OR config isn't initialized.
function inboundDomainOrNull(): string | null {
  try {
    return getConfig().TICKETS_INBOUND_DOMAIN ?? null;
  } catch {
    return null;
  }
}

interface PartnerStaffAccess {
  orgAccess: 'all' | 'selected' | 'none';
  orgIds: string[] | null;
}

// The outer sender as partner-level staff of `partnerId`, or null. Staff means an
// ACTIVE user of this partner with no home org (users.org_id IS NULL: partner
// staff, not a customer-org user and not the MSP's own internal-org staff) and a
// partner_users membership in this partner. The membership's org access is
// returned so the caller can require it to cover the target org.
async function loadPartnerStaffAccess(address: string, partnerId: string): Promise<PartnerStaffAccess | null> {
  const rows = await db.select({ orgAccess: partnerUsers.orgAccess, orgIds: partnerUsers.orgIds })
    .from(users)
    .innerJoin(partnerUsers, and(eq(partnerUsers.userId, users.id), eq(partnerUsers.partnerId, partnerId)))
    .where(and(
      eq(sql`lower(${users.email})`, address.trim().toLowerCase()),
      eq(users.partnerId, partnerId),
      isNull(users.orgId),
      eq(users.status, 'active'),
    ))
    .limit(1);
  return rows[0] ?? null;
}

// Whether the staff member could open `orgId`, by the rules the auth middleware
// uses to build a partner member's accessible orgs (middleware/auth.ts): the
// membership covers it ('all', or 'selected' listing it) AND the org belongs to
// this partner, is active or trial, is not deleted, and is not the
// unassigned-device holding org.
async function staffCanReachOrg(access: PartnerStaffAccess, orgId: string, partnerId: string): Promise<boolean> {
  const covered = access.orgAccess === 'all'
    || (access.orgAccess === 'selected' && (access.orgIds?.includes(orgId) ?? false));
  if (!covered) return false;
  const rows = await db.select({ id: organizations.id }).from(organizations)
    .where(and(
      eq(organizations.id, orgId),
      eq(organizations.partnerId, partnerId),
      inArray(organizations.status, ['active', 'trial']),
      ne(organizations.type, UNASSIGNED_POOL_ORG_TYPE),
      isNull(organizations.deletedAt),
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * Whether the message's sender-auth verdict authorizes its From address:
 * 'verified' only when the verdict is verified AND is for the domain of `n.from`.
 * 'other-domain' is a verified verdict that names a different domain or none.
 * 'queued-before-binding' is a verified verdict with no authenticatedDomain key:
 * a job an earlier release queued, which cannot be rebuilt (see below).
 */
function senderVerdictFor(n: NormalizedInboundEmail): 'verified' | 'unverified' | 'other-domain' | 'queued-before-binding' {
  if (!n.senderAuth?.verified) return 'unverified';
  if (!('authenticatedDomain' in n.senderAuth)) return 'queued-before-binding';
  const fromDomain = addressDomain(n.from);
  const authDomain = n.senderAuth.authenticatedDomain?.trim().toLowerCase();
  return fromDomain !== null && authDomain === fromDomain ? 'verified' : 'other-domain';
}

/**
 * A Mailgun job queued by an earlier release recorded the SMTP envelope sender as
 * `from` and no authenticated domain. Its `raw` is the whole webhook form, so
 * rebuild it with the current normalizer (same dedup key, same verdicts) instead
 * of trusting the stored identity. Polled-mailbox jobs keep no headers to rebuild
 * from and are held for review by the sender gate.
 */
function withCurrentSenderBinding(n: NormalizedInboundEmail): NormalizedInboundEmail {
  if (n.provider !== 'mailgun' || !n.senderAuth?.verified || 'authenticatedDomain' in n.senderAuth) return n;
  const form = n.raw as Record<string, unknown> | null;
  if (!form || typeof form !== 'object' || typeof form.from !== 'string') return n;
  return { ...normalizeMailgunForm(form as Record<string, string>), attachments: n.attachments };
}

// Lower-cased domain part of an email address (everything after the last '@'),
// or '' when the address is malformed. Used by the ingest-time self-loop drop.
function senderDomain(addr: string): string {
  const a = (addr || '').trim().toLowerCase();
  const at = a.lastIndexOf('@');
  return at >= 0 ? a.slice(at + 1) : '';
}

/**
 * Who filed an inbound-email ticket (#3258 W03). Two genuinely different
 * things, so a discriminated union rather than one nullable id:
 *  - 'portal'  — a known portal LOGIN; createTicket derives the person from
 *                that login's contact_id.
 *  - 'contact' — a person with no login, which is the ordinary email case.
 * `null` means nobody could be named: an unknown sender routed to triage, a
 * closed-continuation, or a shared mailbox that matched several contacts. The
 * ticket still carries the submitter name/email snapshot from the message.
 */
export type { EmailTicketRequester };

async function createFromEmail(
  n: NormalizedInboundEmail,
  partnerId: string,
  orgId: string,
  carryThreadKey: string | null,
  priorNumber: string | null,
  requester: EmailTicketRequester,
  autoresponse: boolean,
  defaultAssigneeUserId: string | null,
  // #8883 W5 (Gate B14): the closed ticket this one continues; passed only on
  // the closed-continuation path, so createTicket skips routing for it.
  continuationOfTicketId: string | null = null
) {
  // GUARD (spec §6 layer 2): the resolved org MUST belong to the resolved partner before create.
  const orgOk = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, orgId), eq(organizations.partnerId, partnerId)))
    .limit(1);
  if (!orgOk[0]) throw new Error(`org ${orgId} not in partner ${partnerId}`);

  const body = withInboundAttachmentNote(n.text, n);
  const description = priorNumber ? `Re: ${priorNumber} (continued)\n\n${body}` : body;
  const ticket = await createTicket(
    {
      orgId,
      subject: stripTicketTokens(n.subject) || '(no subject)',
      description,
      source: 'email',
      submitterEmail: n.from,
      submitterName: n.fromName,
      submittedBy: requester?.kind === 'portal' ? requester.portalUserId : undefined,
      requesterContactId: requester?.kind === 'contact' ? requester.contactId : undefined,
      ...(continuationOfTicketId ? { continuationOfTicketId } : {}),
      // W03 (W00 C5): stamped once, at insert.
      requesterVerification: inboundRequesterVerification({
        requester,
        senderVerified: senderVerdictFor(n) === 'verified',
        senderAuthSource: n.senderAuth?.source,
      }),
    },
    SYSTEM_ACTOR
  );

  // Record the originating Message-ID as a claimed link row (Task 4) — same
  // idempotent claim as the matched-reply path, covering the create path (fresh
  // ticket + closed-continuation). Runs inside the pipeline's outer transaction
  // — a rollback discards it with the ticket.
  //
  // A created:false whose winner is a DIFFERENT ticket means we just minted a
  // duplicate: someone (the add-in, or a concurrent worker) claimed this
  // message between the (2b) ledger consult and here. It is reported, never
  // swallowed — see `warnLostClaim`.
  let lostClaimTo: string | null = null;
  if (n.messageId) {
    const claim = await claimMessageLink({
      ticketId: ticket.id,
      orgId,
      partnerId,
      messageId: n.messageId,
      origin: 'inbound',
      visibility: 'public'
    });
    lostClaimTo = claimRaceLoserTicketId(claim, ticket.id);
    if (lostClaimTo) warnLostClaim(n, partnerId, ticket.id, lostClaimTo, 'create');
  }

  // Stamp the threading key so future replies match. Precedence:
  //   1) carryThreadKey — preserves a closed-continuation's original thread, so a
  //      reply to the linked ticket still resolves to the original thread key.
  //   2) the deterministic generated anchor — <ticket-${id}@TICKETS_INBOUND_DOMAIN>
  //      — WHEN a platform domain is configured. This is the SAME value PR3's
  //      OUTBOUND mail stamps as Message-ID/In-Reply-To/References (the one-time
  //      autoresponse's Message-ID and every comment reply's In-Reply-To), so the
  //      autoresponse, the outbound reply headers, and the inbound matcher all
  //      round-trip to ONE key. It MUST take precedence over the customer's own
  //      Message-Id: otherwise a reply to the autoresponse (In-Reply-To = anchor)
  //      would not match email_thread_key and would only thread via the weaker
  //      [T-...] subject token (review finding — header threading must work).
  //   3) n.messageId — the customer's own Message-Id, used ONLY when no platform
  //      domain is configured (self-hosted without TICKETS_INBOUND_DOMAIN). Keeps
  //      the no-domain integration env unchanged (still anchors on the inbound id).
  //   4) null — no domain AND no Message-Id (threading off for this ticket).
  // ALSO stamp the customer's OWN Message-Id (email_message_id, Phase 1 column).
  // When a platform domain is configured, email_thread_key is the generated
  // anchor — so an autoresponder-OFF partner's customer who replies to their OWN
  // original (In-Reply-To = their original Message-Id, NOT the anchor) would not
  // header-match email_thread_key and would fork a duplicate ticket. Persisting
  // the customer's Message-Id here lets findTicketInPartner match the reply
  // against EITHER key (review fix). Harmless when it duplicates email_thread_key
  // (no-domain path) — both columns just carry the same value.
  const domain = inboundDomainOrNull();
  const generatedAnchor = domain ? `<ticket-${ticket.id}@${domain}>` : null;
  await db.update(tickets)
    .set({
      emailThreadKey: carryThreadKey ?? (domain ? generatedAnchor : (n.messageId ?? null)),
      emailMessageId: n.messageId ?? null,
    })
    .where(eq(tickets.id, ticket.id));

  // Email attachments (#6688). ticket_attachments rows hang off a COMMENT — a
  // comment-less row is a pending upload (reaped at 24h, readable only by its
  // uploader) — so a new ticket's files ride on one public email-authored
  // comment. No ticket.commented event: ticket.created already announced it.
  if (hasStoredAttachments(n)) {
    const { commentId } = await insertEmailAuthoredComment({
      ticketId: ticket.id,
      authorRole: 'requester',
      senderPortalUserId: requester?.kind === 'portal' ? requester.portalUserId : null,
      authorName: n.fromName ?? n.from,
      content: 'Attachments from the original email.',
      emitEvent: false,
    });
    await persistInboundAttachments(n, { ticketId: ticket.id, orgId, commentId });
  }

  // Partner default assignee (settings.ticketing.inbound.defaultAssigneeUserId).
  // Applies to every ticket this pipeline creates, and only when nothing else
  // assigned it. Same transaction as the ticket: the assignment and its
  // `ticket.assigned` outbox row commit or roll back with it, and the
  // notification job is queued only from the committed row (#8040). A user who
  // cannot own this ticket (disabled, removed, no access to this org) leaves it
  // unassigned and is named in the inbound log; it never fails the message.
  const defaultAssignee = await applyDefaultInboundAssignee(ticket, defaultAssigneeUserId, SYSTEM_ACTOR);
  const assigneeNote = defaultAssignee.kind === 'skipped'
    ? `default assignee not applied (${defaultAssignee.code}); ticket left unassigned`
    : null;

  // One-time autoresponse — ONLY for an accepted known sender on a FRESH ticket.
  //
  // This used to be gated on `submittedBy && !priorNumber`, reading the presence
  // of a requester as a PROXY for "we accepted a known sender". #3258 W03 broke
  // that proxy: a shared mailbox is an accepted known sender that resolves to no
  // single person, and would have silently stopped being acknowledged. The
  // decision is therefore computed at each call site and passed in. The table it
  // must reproduce, unchanged:
  //
  //   known portal-user sender, fresh          -> true
  //   mapped domain, autoCreateContact true    -> true  (INCLUDING ambiguous)
  //   mapped domain, autoCreateContact false   -> false
  //   contact of exactly one org               -> true  (INCLUDING ambiguous)
  //   closed-continuation (carries priorNumber)-> false
  //   triage org (unknown sender)              -> false
  //   quarantine / drop                        -> never reaches createFromEmail
  //
  // `!priorNumber` is kept as well: it is the structural half of the gate (a
  // continuation is never a fresh submission) and belongs to this function, not
  // to the caller's accept decision.
  if (autoresponse && !priorNumber) {
    // Read the PERSISTED subject (token-stripped by createTicket) + internalNumber.
    // Never use raw n.subject — it may still carry the [T-...] token.
    const persisted = await db
      .select({ internalNumber: tickets.internalNumber, subject: tickets.subject })
      .from(tickets)
      .where(eq(tickets.id, ticket.id))
      .limit(1);
    await maybeSendAutoresponse(n, partnerId, {
      id: ticket.id,
      orgId,
      partnerId,
      internalNumber: persisted[0]?.internalNumber ?? null,
      subject: persisted[0]?.subject ?? '',
    });
  }
  return { id: ticket.id, lostClaimTo, assigneeNote };
}

/**
 * A `claimMessageLink` result that lost the (partner_id, message_id) race to a
 * DIFFERENT ticket. `created:false` pointing at the ticket we just wrote to is
 * an ordinary idempotent replay (a retry re-observing its own prior claim) and
 * returns null; anything else is the lost race.
 */
function claimRaceLoserTicketId(
  claim: Awaited<ReturnType<typeof claimMessageLink>>,
  ourTicketId: string
): string | null {
  if (claim.created) return null;
  return claim.existing.ticketId === ourTicketId ? null : claim.existing.ticketId;
}

/**
 * Report a lost message-id claim. With the (2b) ledger consult in place this is
 * near-unreachable (it needs a claim committed in the window between that SELECT
 * and this INSERT), which is exactly why it must be loud rather than deleted:
 * it is the invariant alarm for "one message-id, one canonical association".
 *
 * We report rather than throw deliberately. `processInboundEmail`'s catch
 * SWALLOWS and returns, so the worker's transaction would COMMIT anyway — a
 * throw would buy no rollback here, only a `failed` audit row that hides which
 * two tickets are involved. The comment/ticket we already wrote therefore
 * stands, and the audit row plus this Sentry warning name both sides so the
 * duplicate is reconcilable by a human.
 */
function warnLostClaim(
  n: NormalizedInboundEmail,
  partnerId: string,
  ourTicketId: string,
  winnerTicketId: string,
  path: 'matched-reply' | 'create'
): void {
  captureMessage(
    'Inbound email lost the message-id claim race: duplicate ticket/comment written',
    {
      eventCode: 'inbound_email_claim_race_lost',
    }
  );
}

/**
 * #4176 W05 (#12388): does this message's verdict NAME its sender, so the From
 * address may be attributed to a person? The one predicate every reply
 * attribution rests on (the contact stamp, the portal-login attribution and the
 * submitter-address match), so they cannot drift. Needs a `verified` verdict
 * (the caller is already past the R4 gate; this re-checks it so attribution
 * never rides on an unauthenticated From; intake also records it as
 * `sender_verified` on every row, the AI reply release gate's requester
 * evidence) whose provenance shows the receiving system authenticated the From domain (`senderAuthNamesSender`, the same rule the
 * ticket's requester verification applies). An `exchange-internal` or
 * `mailbox-domain-stamp` verdict passes the R4 gate (it proves where the mail
 * came from, not who sent it) but names nobody; unknown provenance fails closed.
 */
function verdictNamesSender(n: NormalizedInboundEmail): boolean {
  return senderVerdictFor(n) === 'verified' && senderAuthNamesSender(n.senderAuth?.source);
}

/**
 * #4176 W05 (W00 C5): the contact the reply's authenticated sender is, in the
 * matched ticket's org, or null. Read-only: a reply never creates a contact
 * (so never `resolveEmailRequester`). Null unless `verdictNamesSender`. One
 * exact contact only: a shared mailbox, no match or an unusable address stamps
 * null.
 */
async function senderContactIdFor(n: NormalizedInboundEmail, ticketOrgId: string): Promise<string | null> {
  if (!verdictNamesSender(n)) return null;
  const match = await matchContactByEmail(db, ticketOrgId, n.from);
  return match.kind === 'contact' ? match.contactId : null;
}

async function appendInboundComment(
  ticket: MatchedTicket,
  n: NormalizedInboundEmail,
  partnerId: string,
  senderResolver: SenderResolver
): Promise<string> {
  // The reply is attributed to the From address's portal login (its id and its
  // STORED name, preferred over the spoofable From display name) only when the
  // verdict names the sender: the same predicate as the contact stamp below.
  // Otherwise the comment carries the header's display name, like any sender
  // who is not a known portal user.
  const sender = verdictNamesSender(n) ? await senderResolver.portalUser() : null;
  const authorName = sender?.name ?? n.fromName ?? n.from;
  const ticketId = ticket.id;
  const senderContactId = await senderContactIdFor(n, ticket.orgId);
  const senderPortalUserId = sender?.id ?? null;
  const staff = await loadPartnerStaffAccess(n.from, partnerId);
  let role = emailAuthorRole({
    ticket, senderPortalUserId, senderContactId,
    ...(staff ? { fromEmail: n.from, technicianEmail: n.from } : {}),
  });
  // #14084: the ticket may name nobody and still record who asked. After the
  // staff check, because a staff-forwarded ticket records the staff address.
  if (role === 'participant' && verdictNamesSender(n)
    && await isSubmitterReply(n.from, ticket, partnerId)) role = 'requester';
  const { commentId } = await insertEmailAuthoredComment({
    ticketId,
    authorRole: role,
    announceRequesterReply: role !== 'technician',
    senderPortalUserId,
    senderContactId,
    authorName,
    content: withInboundAttachmentNote(n.text, n)
  });
  // This stamp is also the optimistic move fence. The subject-token matcher
  // holds the ticket row lock through this write; a concurrent cross-org move
  // that observed the pre-comment ticket must fail its exact row-version CAS
  // instead of carrying a newly authorized source-org reply into the target.
  await db.update(tickets)
    .set({ updatedAt: new Date() })
    .where(and(eq(tickets.id, ticketId), eq(tickets.partnerId, partnerId)));
  return commentId;
}

// Reopen a resolved ticket through the ticket service's status-change path (#6689), so the
// `ticket.status_changed` outbox row, the SLA pause ledger, the status-change feed entry,
// statusId re-pointing and the audit row all run exactly as for a technician reopen.
//
// The partner-scoped, row-locked re-read is the defense-in-depth re-assertion that used
// to live in the raw UPDATE's WHERE: even though the matched ticket was already
// partner-checked, the reopen only proceeds for a ticket of the resolved partner that is
// STILL resolved. Runs in the ingest transaction (changeTicketStatus uses the ambient
// `db`), so a rollback discards the status change with the comment.
async function reopenResolvedTicket(ticketId: string, partnerId: string): Promise<void> {
  const [current] = await db
    .select({ status: tickets.status })
    .from(tickets)
    .where(and(eq(tickets.id, ticketId), eq(tickets.partnerId, partnerId)))
    .for('update')
    .limit(1);
  if (current?.status !== 'resolved') return;
  await changeTicketStatus(ticketId, { status: 'open' }, {}, SYSTEM_ACTOR);
}
