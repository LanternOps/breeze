import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { HonoRequest } from 'hono';
import { parseMailboxes, parseSingleMailbox } from './addressParse';
import {
  dmarcAuthenticatedDomain,
  leadingAuthservId,
  parseAuthClausesOrNull,
  quotedFromDmarcClause,
  stampsUnreadableReason,
  type AuthClause,
} from './authenticationResults';
import { getConfig } from '../../config/validate';
import { BREEZE_OUTBOUND_HEADER } from '../emailDomains/outboundMarker';
import type {
  InboundEmailProvider,
  NormalizedInboundEmail,
  SenderAuth,
  SenderAuthDiagnostic,
  SenderAuthVerdict
} from './types';

export class MailgunInboundProvider implements InboundEmailProvider {
  readonly name = 'mailgun';

  async verify(req: HonoRequest): Promise<boolean> {
    const body = (await req.parseBody()) as Record<string, string>;
    const { timestamp, token, signature } = body;
    if (!timestamp || !token || !signature) return false;
    const key = getConfig().MAILGUN_INBOUND_SIGNING_KEY;
    if (!key) return false;
    const expected = createHmac('sha256', key).update(timestamp + token).digest('hex');
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(signature, 'hex');
    if (!(a.length === b.length && timingSafeEqual(a, b))) return false;

    // Replay/staleness guard: reject signatures whose timestamp is outside a
    // 15-minute tolerance (a non-numeric timestamp is treated as invalid).
    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - ts) > 900) return false;

    return true;
  }

  async parse(req: HonoRequest): Promise<NormalizedInboundEmail> {
    return normalizeMailgunForm((await req.parseBody()) as Record<string, string>);
  }
}

/**
 * Map Mailgun's parsed-message webhook form to the pipeline's message. Also used
 * to rebuild a queued job from its stored form (`raw`), which is the whole form.
 */
export function normalizeMailgunForm(b: Record<string, string>): NormalizedInboundEmail {
  // The sender identity is the RFC 5322 From mailbox: DMARC, the only verdict
  // that sets `verified`, is evaluated over the From header's domain. Mailgun's
  // `sender` field is the SMTP envelope (MAIL FROM), which DMARC does not bind;
  // it differs from From for list, forwarded and bulk-mail-provider traffic, so
  // it is kept separately (envelopeFrom) and used only for loop handling.
  const fromMailbox = parseMailboxes(b.from)[0];
  const from = fromMailbox?.address ?? (b.from ?? '').trim().toLowerCase();
  const envelopeFrom = parseMailboxes(b.sender)[0]?.address;
  // Display name of the visible From's RFC 5322 mailbox (see addressParse.ts).
  const fromName = fromMailbox?.name ?? '';
  const refs = (b['References'] || '').trim();
  // When no Message-Id is present, fall back to a content hash that is STABLE
  // across provider retries — the signing `timestamp` differs each retry, so
  // hashing it (the old fallback) defeated dedup. Hash the immutable envelope.
  // Keyed on the envelope sender first, as it always has been, so the key of a
  // message already in flight does not change.
  const messageId = b['Message-Id'] || b['message-id'];
  const fallbackId = `sha256:${createHash('sha256')
    .update(`${extractEmail(b.sender || b.from || '')}\n${b.subject ?? ''}\n${b['stripped-text'] ?? b['body-plain'] ?? ''}`)
    .digest('hex')}`;
  // Return-Path for ingest-level bounce/loop suppression. Mailgun records the
  // envelope MAIL FROM twice: as the `Return-Path` MIME header the receiving MTA
  // stamps, and as the top-level `sender` form field (per Mailgun's routes docs,
  // `sender` is MAIL FROM, distinct from the `from` header). A bounce/NDR — and an
  // RFC 3834 auto-reply — uses a null envelope, surfaced as an empty `sender` or
  // `<>`. Trust the header first; fall back to the envelope ONLY when it is
  // unambiguously the null form, so (a) an ordinary address is never read as a
  // bounce, and (b) a missing Return-Path header no longer hides a real bounce.
  const returnPathHeader = parseHeader(b['message-headers'], 'Return-Path');
  // Mailgun always sends `sender` (the envelope; '' or `<>` for a bounce), so a
  // missing one is unreadable, as is a DKIM identity that changes how a stamp reads.
  const unreadable = stampsUnreadableReason({
    envelope: b.sender,
    envelopeRequired: true,
    dkimSignatures: parseHeaderAll(b['message-headers'], 'DKIM-Signature'),
  });
  const stamp = providerStamp(b['message-headers']);
  const consulted = unreadable ?? (stamp.kind === 'unreadable' ? PROVIDER_STAMP_UNREADABLE : null);
  const envelopeNull = b.sender !== undefined && ['', '<>'].includes(b.sender.trim());
  const returnPath = returnPathHeader ?? (envelopeNull ? '<>' : undefined);
  return {
    provider: 'mailgun',
    providerMessageId: messageId || fallbackId,
    to: extractEmail(b.recipient || ''),
    from,
    ...(envelopeFrom ? { envelopeFrom } : {}),
    fromName: fromName || undefined,
    subject: b.subject || '',
    text: b['stripped-text'] || b['body-plain'] || '',
    // No forwardScanText: staff-forward routing runs only for connected Gmail
    // mailboxes. Mailgun's body-plain may be Mailgun's own text rendering of
    // an HTML-only message, and its fields do not say which.
    html: b['body-html'] || undefined,
    messageId: b['Message-Id'] || undefined,
    inReplyTo: b['In-Reply-To'] || undefined,
    references: refs ? refs.split(/\s+/) : undefined,
    autoSubmitted: parseHeader(b['message-headers'], 'Auto-Submitted'),
    precedence: parseHeader(b['message-headers'], 'Precedence'),
    outboundMarker: parseHeader(b['message-headers'], BREEZE_OUTBOUND_HEADER),
    // Loop/bounce signals (ingest-level loop suppression). returnPath computed
    // above: Return-Path header, else a null envelope (`sender` empty/`<>`).
    returnPath,
    xLoop: parseHeader(b['message-headers'], 'X-Loop'),
    // The verdict's domain is checked against the From header itself (the form
    // field and any From in message-headers), not against `from` above, so it
    // refuses a header that could name a mailbox on another domain.
    senderAuth: unreadable === null
      ? extractSenderAuth(b, stamp)
      : { spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', verified: false },
    ...(consulted === null ? {} : { senderAuthConsulted: consulted }),
    senderAuthDiagnostic: senderAuthGap(b['message-headers'], stamp),
    attachments: filesLeftOut(b),
    raw: b
  };
}

/**
 * The files of the message, which are not imported from Mailgun yet: the ticket
 * names them instead of losing them silently. A picture inside the text (Mailgun
 * lists those in content-id-map, most often a signature's logo) is not named.
 * Empty for a stored form, where a file is no longer one.
 */
function filesLeftOut(b: Record<string, unknown>): NormalizedInboundEmail['attachments'] {
  let inText: unknown[] = [];
  try {
    inText = Object.values(JSON.parse(String(b['content-id-map'] ?? '{}')) as Record<string, unknown>);
  } catch { /* unreadable: name every file */ }
  return Object.entries(b).flatMap(([field, value]) =>
    value instanceof File && !inText.includes(field)
      ? [{ filename: value.name || '(unnamed)', contentType: value.type, size: value.size, skipReason: 'provider_unsupported' as const }]
      : []);
}

// Mailgun stamps its receiving MX host as the authserv-id (the leading token before the
// first ';') of the Authentication-Results header it adds. Those hosts are `mxa.mailgun.org`
// / `mxb.mailgun.org` (US) and `mxa.eu.mailgun.org` / `mxb.eu.mailgun.org` (EU) — NOT the
// bare apex `mx.mailgun.org` (the earlier hardcoded value, which matched no real inbound
// host and quarantined every DMARC-pass message). An external sender can put an
// `Authentication-Results: anything; dmarc=pass` header into their OWN message, so we only
// trust a header whose authserv-id host is `mailgun.org` or a subdomain of it. The match is
// on a LABEL boundary (apex, or `.mailgun.org` suffix) so lookalikes like `evilmailgun.org`
// or `mailgun.org.attacker.com` are rejected.
//
// Which line is Mailgun's: a receiving server adds its headers above the ones the message
// arrived with, and message-headers lists them top to bottom, so the line Mailgun wrote is
// the topmost Authentication-Results. Every line below it came with the message, whatever
// authserv-id it names. One line is read, the provider's: see providerStamp.
const MAILGUN_AUTHSERV_DOMAIN = 'mailgun.org';

/** Why no stamp was read when a Mailgun-family line is present but the provider's line cannot be told apart or read. */
export const PROVIDER_STAMP_UNREADABLE = 'provider stamp cannot be read unambiguously';

function isMailgunAuthservId(authservId: string): boolean {
  const host = authservId.toLowerCase();
  return host === MAILGUN_AUTHSERV_DOMAIN || host.endsWith(`.${MAILGUN_AUTHSERV_DOMAIN}`);
}

// Read Mailgun's already-computed sender-authentication verdicts (R4). Mailgun
// evaluates SPF/DKIM/DMARC at its MX boundary and surfaces them via:
//   - X-Mailgun-Spf               top-level form field ('Pass'/'Neutral'/'Fail'/...)
//   - X-Mailgun-Dkim-Check-Result top-level form field (Mailgun's own DKIM verdict)
//   - Authentication-Results      header carrying dkim= / dmarc=, read ONLY from the line
//                                 Mailgun wrote (providerStamp)
// We do NOT re-run DNS auth here; we only normalize what the provider authoritatively
// reported. Prefer Mailgun's own namespaced fields over the generic header. DMARC is the
// only true From-domain alignment signal we have, and it has no Mailgun-namespaced field,
// so we read it solely from a Mailgun-authoritative Authentication-Results header; a
// foreign/absent authserv-id yields no DMARC pass. `verified` requires that authserv-id-
// asserted DMARC pass — we do NOT trust a bare SPF+DKIM pass, because neither verdict on
// its own proves alignment to the (spoofable) From domain. Any absent/foreign verdict is
// NOT a pass (fail closed). `authenticatedDomain` names the From domain that pass is
// for: the single From mailbox's domain, unless a trusted DMARC clause names another
// `header.from` (see dmarcAuthenticatedDomain).
function extractSenderAuth(b: Record<string, string>, stamp: ProviderStamp): SenderAuth {
  if (stamp.kind !== 'stamp') {
    return { spf: normalizeVerdict(b['X-Mailgun-Spf']), dkim: normalizeVerdict(b['X-Mailgun-Dkim-Check-Result']), dmarc: 'unknown', verified: false };
  }
  // Mailgun's own namespaced fields are authoritative and take precedence; fall back to the
  // provider's line only when the field is absent (`?? undefined` preserves the prior
  // "present-but-empty stays as-is" semantics).
  const spf = normalizeVerdict(b['X-Mailgun-Spf'] ?? stampResult(stamp.clauses, 'spf'));
  const dkim = normalizeVerdict(b['X-Mailgun-Dkim-Check-Result'] ?? stampResult(stamp.clauses, 'dkim'));
  const dmarc = normalizeVerdict(stampResult(stamp.clauses, 'dmarc'));
  // DMARC pass (asserted via Mailgun's authserv-id) is the only From-domain-aligned
  // trust signal; a standalone SPF+DKIM pass is NOT treated as verified.
  const verified = dmarc === 'pass';
  if (!verified) return { spf, dkim, dmarc, verified };
  // `from` is Mailgun's copy of the From header; message-headers may carry the
  // header too. More than one From there names no single sender.
  const headerFroms = parseHeaderAll(b['message-headers'], 'From');
  const fromAddress = headerFroms.length <= 1 ? parseSingleMailbox(b.from)?.address ?? null : null;
  return {
    spf, dkim, dmarc, verified, source: 'provider-stamp',
    authenticatedDomain: dmarcAuthenticatedDomain([stamp.value], fromAddress, [b.from, ...headerFroms]),
  };
}

type ProviderStamp =
  /** No Authentication-Results line carries a Mailgun-family authserv-id. */
  | { kind: 'absent' }
  /** One does, but the provider's line cannot be told apart from the others, or cannot be read. */
  | { kind: 'unreadable' }
  | { kind: 'stamp'; value: string; clauses: AuthClause[] };

/**
 * The Authentication-Results line Mailgun wrote, read only when it can be told apart:
 *  - every line is text and splits (a line that does not could be a stamp we cannot read);
 *  - the topmost line carries a Mailgun-family authserv-id, and no other line does;
 *  - it parses with the shared quote- and comment-aware parser;
 *  - from its DMARC clause to its end there is no quoted-string: Mailgun writes the DMARC
 *    clause and what follows it as plain tokens, and its quoted values (smtp.mailfrom,
 *    smtp.helo) before it.
 * A line that passes and has no DMARC clause is a stamp with no DMARC verdict: not verified.
 * authserv-id comparison is case-insensitive and allows a trailing version ("mxa.mailgun.org 1").
 */
function providerStamp(headersJson: string | undefined): ProviderStamp {
  const lines: readonly unknown[] = parseHeaderAll(headersJson, 'Authentication-Results');
  let mailgunLines = 0;
  let unreadable = false;
  for (const raw of lines) {
    const authservId = typeof raw === 'string' ? leadingAuthservId(raw) : null;
    if (authservId === null) unreadable = true;
    else if (isMailgunAuthservId(authservId)) mailgunLines++;
  }
  if (mailgunLines === 0) return unreadable ? { kind: 'unreadable' } : { kind: 'absent' };
  const top = lines[0];
  if (unreadable || mailgunLines > 1 || typeof top !== 'string' || !isMailgunAuthservId(leadingAuthservId(top) ?? '')) {
    return { kind: 'unreadable' };
  }
  const clauses = parseAuthClausesOrNull(top);
  if (clauses === null || quotedFromDmarcClause(top)) return { kind: 'unreadable' };
  return { kind: 'stamp', value: top, clauses };
}

// Diagnose WHY no usable Mailgun verdict could be read, for observability (see
// SenderAuthDiagnostic). Returns undefined when a Mailgun-family A-R line is present — a
// verdict (pass OR fail) or a stamp that could not be read (PROVIDER_STAMP_UNREADABLE), not a
// missing one. A present-but-non-JSON-array payload is flagged distinctly from an
// outright-missing Mailgun header so a payload-format regression is greppable apart from a
// host-format one.
function senderAuthGap(headersJson: string | undefined, stamp: ProviderStamp): SenderAuthDiagnostic | undefined {
  if (headersJson) {
    try {
      if (!Array.isArray(JSON.parse(headersJson))) return 'headers-unparseable';
    } catch {
      return 'headers-unparseable';
    }
  }
  return stamp.kind === 'absent' ? 'no-mailgun-authserv' : undefined;
}

// A mechanism's result on the provider's line, as a raw token: 'pass' when it passed, 'fail'
// for any other result, undefined when the line has no clause for it. SPF is the MAIL FROM
// check: a clause for the HELO identity alone (smtp.helo, no smtp.mailfrom) is not read as it.
// The parser allows one DMARC clause per line, so the first clause is the only one.
function stampResult(clauses: readonly AuthClause[], mechanism: string): string | undefined {
  const clause = clauses.find((c) => c.method === mechanism
    && !(mechanism === 'spf' && c.props.has('smtp.helo') && !c.props.has('smtp.mailfrom')));
  if (clause === undefined) return undefined;
  return clause.result.toLowerCase() === 'pass' ? 'pass' : 'fail';
}

// Normalize a raw verdict token to the SenderAuthVerdict union. Anything we don't
// recognize (or undefined) collapses to 'unknown', which is never a pass.
function normalizeVerdict(raw: string | undefined): SenderAuthVerdict {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'pass': return 'pass';
    case 'fail':
    case 'softfail':
    case 'permerror':
    case 'temperror':
      return 'fail';
    case 'neutral': return 'neutral';
    case 'none': return 'none';
    default: return 'unknown';
  }
}

// `Jane Doe <jane@x.com>` → `jane@x.com`; bare address passes through. The first
// RFC 5322 mailbox; an unparseable value falls back to itself, lower-cased.
function extractEmail(s: string): string {
  return parseMailboxes(s)[0]?.address ?? s.trim().toLowerCase();
}

function parseHeader(headersJson: string | undefined, name: string): string | undefined {
  if (!headersJson) return undefined;
  try {
    const arr = JSON.parse(headersJson) as [string, string][];
    const hit = arr.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return hit?.[1];
  } catch { return undefined; }
}

// Like parseHeader but returns EVERY value for a header name (in array order). Needed for
// Authentication-Results, which legitimately appears multiple times on a relayed message.
function parseHeaderAll(headersJson: string | undefined, name: string): string[] {
  if (!headersJson) return [];
  try {
    const arr = JSON.parse(headersJson) as [string, string][];
    return arr.filter(([k]) => k.toLowerCase() === name.toLowerCase()).map(([, v]) => v);
  } catch { return []; }
}
