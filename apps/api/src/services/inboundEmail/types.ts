import type { HonoRequest } from 'hono';

// Terminal audit status written to ticket_email_inbound.parse_status. There is NO
// DB CHECK behind this column, so this union is the only thing guarding the field
// (same idiom as the TicketStatus/TicketSource derived unions). `skipped` is a
// terminal status for inbound from a non-active partner (logged, never actioned).
export type InboundParseStatus = 'matched' | 'created' | 'quarantined' | 'failed' | 'ignored' | 'skipped';

// Inbound provider identity. The mailgun impl reports 'mailgun'; 'resend' is
// reserved for the planned second provider. 'imap' is the operator's own
// self-hosted mailbox, polled by the ticket-mailbox poll worker (#10952).
export type InboundProviderName = 'mailgun' | 'resend' | 'm365' | 'gmail' | 'imap';

// A single sender-authentication verdict, normalized to lowercase. 'pass'/'fail'
// are the meaningful states; 'none'/'neutral'/'unknown' are all treated as NOT a
// pass. The provider reports these from SPF / DKIM / DMARC evaluation it already
// performed at the MX boundary — the API never re-runs DNS auth.
export type SenderAuthVerdict = 'pass' | 'fail' | 'neutral' | 'none' | 'unknown';

// Sender-authentication summary for the From domain (R4). The From header is
// spoofable, so identity/state actions (treating a sender as a known portal user,
// or threading a reply by ticket token) must gate on `verified`. `verified` is the
// derived trust decision: a trusted DMARC pass, or (Microsoft 365 mailbox only)
// Exchange's intra-tenant stamp, Exchange's own stamp on external mail, or a trusted
// ARC sealer's verdict — see `source`. When the provider omits all
// verdicts, `verified` is false (fail closed) — mail is quarantined for human
// review, never auto-trusted and never hard-dropped.
export interface SenderAuth {
  spf: SenderAuthVerdict;
  dkim: SenderAuthVerdict;
  dmarc: SenderAuthVerdict;
  verified: boolean;
  /**
   * Where the verdict behind `verified` came from. Every normalizer sets it
   * whenever `verified` is true; a verified verdict without it (a job queued by
   * an earlier release, or a normalizer that forgot) has unknown provenance and
   * never identifies the sender (`senderAuthNamesSender`, #12388).
   * 'provider-stamp': the receiving provider's own Authentication-Results
   * stamp, picked by an authserv-id only that provider writes (Mailgun's MX,
   * Google's `mx.google.com`), and its DMARC pass is for the From domain.
   * 'mailbox-domain-stamp': on a Microsoft 365 mailbox, an Authentication-Results
   * line whose authserv-id is the mailbox's own domain, read on mail Exchange
   * did not mark external (normalizeGraphMessage `trustedAuthResults`).
   * Exchange does not write that form, so the line may be one the sender put
   * in their own message: it passes the R4 gate as before but names no sender.
   * 'exchange-internal': a Microsoft 365 mailbox
   * received mail that the tenant's own Exchange stamped as sent from inside the
   * tenant (normalizeGraphMessage, #8299). That proves the message originated
   * inside the tenant, not that the From address is the real sender: a tenant user
   * or connector allowed to send as another address passes too.
   * 'exchange-online': the DMARC verdict came from Exchange Online's own stamp on
   * external mail, for the message's From domain (#10862).
   * 'trusted-arc-sealer': the sender-auth verdict (a DMARC pass, or an aligned DKIM or
   * SPF pass) came from a gateway the connection lists as a trusted ARC sealer, whose
   * seal verified and whose verdict is for the From domain (#10862).
   * 'operator-mta-stamp': on a self-hosted IMAP mailbox, the operator's own MTA stamped
   * Authentication-Results at receipt and the topmost line's authserv-id is one the
   * operator configured in TICKET_MAILBOX_IMAP_AUTHSERV_IDS, with no other line carrying
   * a configured id (normalizeImapMessage, #10952); its DMARC pass is for the From domain.
   * Absent: not verified, or (verified) unknown provenance.
   */
  source?: 'provider-stamp' | 'mailbox-domain-stamp' | 'exchange-internal' | 'exchange-online' | 'trusted-arc-sealer' | 'operator-mta-stamp';
  /**
   * The RFC 5322 From domain (lower-case) that the verdict behind `verified` is
   * for, set by the normalizer that read the verdict. The pipeline accepts
   * `verified` only when this equals the domain of `from`, so a verdict about one
   * domain can never vouch for an address on another. Every normalizer sets it
   * whenever `verified` is true: null when the verdict names no single From
   * domain (a different `header.from`, several From addresses, no usable From
   * address), and the sender is then treated as unverified. A verified verdict
   * with no such key was queued by an earlier release (see processInboundEmail).
   */
  authenticatedDomain?: string | null;
}

// Why a message ended up WITHOUT a usable provider sender-auth verdict, as opposed to a
// genuine DMARC fail. These are the SILENT mass-quarantine failure modes (a provider MX/host
// or payload-format change makes every inbound look unauthenticated). Set only when no real
// verdict could be read; absent on a normal pass/fail. Used by the dispatcher to enrich the
// quarantine audit reason and raise a Sentry warning, so the next recurrence of the apex-host
// bug is observable on day one instead of after users report missing tickets.
//   - 'headers-unparseable'  : a message-headers payload was present but not valid JSON array
//   - 'no-mailgun-authserv'  : no Mailgun-authoritative Authentication-Results header at all
export type SenderAuthDiagnostic = 'headers-unparseable' | 'no-mailgun-authserv';

export interface NormalizedInboundEmail {
  provider: InboundProviderName;
  providerMessageId: string;
  to: string;            // recipient → partner resolution
  /** When the feeder already knows the partner (e.g. it polled THAT partner's
   *  mailbox), skip recipient-based resolution. This is feeder-trusted, not
   *  derived from untrusted message content. */
  resolvedPartnerId?: string;
  /** The RFC 5322 From mailbox address: the sender identity. Untrusted unless
   *  `senderAuth` is verified for its domain (see SenderAuth.authenticatedDomain). */
  from: string;
  /** The SMTP envelope sender (MAIL FROM), when the provider reports it. Used only
   *  for loop handling; never an identity. */
  envelopeFrom?: string;
  fromName?: string;
  subject: string;
  text: string;          // plain body
  /** The message's provider-supplied text/plain body, unstripped, for staff-forward
   *  detection only. Set only by the Gmail normalizer, and only when the message
   *  has a real text/plain part and a single From mailbox. Absent otherwise, or
   *  when the producer predates this field; detection then does not run (fail
   *  closed). Staff-forward routing also requires provider 'gmail'. */
  forwardScanText?: string;
  html?: string;         // retained raw, not rendered in v1
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  autoSubmitted?: string; // for loop-prevention (used in PR3)
  precedence?: string;
  /**
   * Loop/bounce signal headers (ingest-level loop suppression). Every provider
   * that participates maps these explicitly, same as autoSubmitted/precedence.
   *   - returnPath: the envelope Return-Path. An empty path — the literal `<>` —
   *     marks a bounce / non-delivery notification, which must never become a
   *     ticket or be replied to. Absent (undefined) is NOT a null return path.
   *   - xLoop: RFC-informal X-Loop; presence indicates the sender is guarding
   *     against a mail loop.
   * NOTE: `Auto-Submitted: auto-generated` (a device/copier notification) is
   * deliberately NOT a ticket-suppression signal — those are legitimate tickets.
   * Only `auto-replied` is treated as a loop (see loopPrevention.ts). Likewise
   * X-Auto-Response-Suppress and List-Id are NOT parsed here: they mark "do not
   * auto-reply" / list mail, which legitimate device and distribution-list
   * senders set, so suppressing tickets on them would drop real support mail.
   */
  returnPath?: string | null;
  xLoop?: string;
  /**
   * The value of X-Breeze-Outbound, when the message carries it — i.e. this is
   * our OWN partner-lane mail coming back (spec §8.5).
   *
   * A named field, not a generic header bag, for the same reason autoSubmitted
   * and precedence are: the two providers surface headers differently (Mailgun
   * ships a JSON `message-headers` form field, Graph ships
   * internetMessageHeaders) and `raw` is provider-shaped — Mailgun's is the
   * whole form body, Graph's is two ids. Every provider that wants to
   * participate in loop prevention must map this explicitly.
   */
  outboundMarker?: string;
  // Sender-authentication verdicts for the From domain (R4). Absent => caller must
  // treat the sender as NOT verified (fail closed).
  senderAuth?: SenderAuth;
  // Set ONLY when the sender could not be authenticated because no usable verdict was
  // obtained (vs a genuine DMARC fail) — observability for the silent-quarantine failure
  // modes. Absent on a normal pass/fail. See SenderAuthDiagnostic.
  senderAuthDiagnostic?: SenderAuthDiagnostic;
  // Which sender-auth source was read and what it said, for the quarantine reason on
  // a Microsoft 365 mailbox (#10862). Ordinary unverified mail, so unlike the
  // diagnostic above it raises no alert. Fixed text plus a sealer from the
  // connection's own list: never a value taken from the message.
  senderAuthConsulted?: string;
  /**
   * Provider-reported attachments. Across the queue this is METADATA ONLY
   * (Mailgun and Gmail emit the files that are left out, with a `skipReason`;
   * M365 emits [] and sets `hasAttachments`). The
   * `stored` / `skipReason` / `persisted` fields are set IN-PROCESS by the
   * inbound worker's pre-transaction attachment step (#6688) and never cross
   * the BullMQ boundary — attachment bytes do not belong in Redis.
   */
  attachments: InboundEmailAttachment[];
  /**
   * M365 only: Graph's `hasAttachments`. True means the inbound worker fetches
   * the message's file attachments before processing it (#6688).
   */
  hasAttachments?: boolean;
  raw: Record<string, unknown>;
}

/** Why an inbound attachment was not imported (recorded as a one-line note on the ticket). */
export type InboundAttachmentSkipReason =
  | 'too_large'
  | 'unsupported_type'
  | 'too_many'
  | 'fetch_failed'
  | 'storage_failed'
  // The provider's attachment import is not implemented yet (Gmail, Mailgun).
  | 'provider_unsupported';

/** Bytes already written to attachment storage, awaiting their `ticket_attachments` row. */
export interface StoredInboundAttachment {
  attachmentId: string;
  /** Sniffed from the bytes (spec D4) — never the sender's declared type. */
  contentType: string;
  byteSize: number;
  sha256: string;
  storageBackend: 's3' | 'db';
  storageKey: string | null;
  data: Buffer | null;
}

export interface InboundEmailAttachment {
  filename: string;
  contentType: string;
  size: number;
  stored?: StoredInboundAttachment;
  skipReason?: InboundAttachmentSkipReason;
  /** Set once the `ticket_attachments` row is inserted; a stored-but-unpersisted blob is an orphan to discard. */
  persisted?: boolean;
}

export interface InboundEmailProvider {
  readonly name: InboundProviderName;
  verify(req: HonoRequest): Promise<boolean>;
  parse(req: HonoRequest): Promise<NormalizedInboundEmail>;
}
