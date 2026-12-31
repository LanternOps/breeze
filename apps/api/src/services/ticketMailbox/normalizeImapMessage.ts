import { simpleParser, type HeaderLines, type HeaderValue, type ParsedMail } from 'mailparser';
import type { NormalizedInboundEmail } from '../inboundEmail/types';
import { htmlToText } from '../inboundEmail/htmlToText';
import { buildSenderAuth, stampsUnreadableReason, withVerdictSource } from '../inboundEmail/authenticationResults';
import { BREEZE_OUTBOUND_HEADER } from '../emailDomains/outboundMarker';
import { isAddressedToMailbox } from './normalizeGmailMessage';
import { IMAP_AUTH_PARSE_OPTIONS, operatorStamp, operatorStampConsulted } from './imapStamp';
import type { ImapPolledMessage } from './imapPollClient';

// A polled IMAP message is one RFC 822 source the poll worker already
// downloaded; simpleParser buffers the whole thing (every attachment part
// included) in memory, so the sweep refuses an over-cap source BEFORE
// parsing. 25 MiB of MIME is far beyond any real ticket body. Exported for
// the sweep.
export const MAX_IMAP_MESSAGE_BYTES = 25 * 1024 * 1024;

/**
 * The raw value of a header line: the part after the `Name:` colon,
 * RFC 5322-unfolded (a CRLF followed by folding whitespace is removed, the
 * whitespace included — an address never carries meaningful internal
 * whitespace, and keeping it would leave `support@exa mple.org` unmatched),
 * trimmed. `headerLines` keep the folding, and the raw form is what the
 * return-path and addressed-to rules read: the decoded Map values
 * address-parse from/to/delivered-to/return-path, which would lose the empty
 * `<>` return path and turn Delivered-To into an AddressObject.
 */
function rawHeaderValue(line: string): string {
  const colon = line.indexOf(':');
  return (colon < 0 ? line : line.slice(colon + 1)).replace(/\r\n[ \t]/g, '').trim();
}

function headerValues(headers: Map<string, HeaderValue>, name: string): string[] {
  const value = headers.get(name);
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((v): v is string => typeof v === 'string');
}

function stringHeader(headers: Map<string, HeaderValue>, name: string): string | undefined {
  const value = headers.get(name);
  return typeof value === 'string' ? value : undefined;
}

// DKIM-Signature parses to a StructuredHeader whose `value` keeps only the
// text before the first `;` (mailparser leaves the remaining tags in
// `params`), so the DKIM identity guard in stampsUnreadableReason would never
// see the `i=` tag and a signer-chosen identity could re-split the trusted
// operator stamp. Read the unfolded raw header lines instead — the way the
// Gmail, Graph and Mailgun paths pass them.
function dkimSignatureStrings(headerLines: HeaderLines): string[] {
  return headerLines.filter((h) => h.key === 'dkim-signature').map((h) => rawHeaderValue(h.line));
}

// A BOM before the first header hides all headers (same guard as the
// ee/workspace extractor).
function stripBom(source: Buffer): Buffer {
  return source.length >= 3 && source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf
    ? source.subarray(3)
    : source;
}

// Attachment bytes are metadata-only across the queue, so skip the md5 of
// every part; keep `cid:` links in the raw html instead of inlining
// data: URLs (v1 never renders it and the review queue stores it); and
// skip the reverse text->html conversion we never read.
const IMAP_PARSER_OPTIONS = {
  checksumAlgo: false,
  keepCidLinks: true,
  skipTextToHtml: true,
} as const;

/** Parse one polled IMAP message source. The sweep parses once for the
 * addressed-to check and the normalizer parses again to map fields; sharing
 * one options object keeps the two reads identical. Exported for the sweep. */
export async function parseImapMessageSource(source: Buffer): Promise<ParsedMail> {
  return simpleParser(stripBom(source), IMAP_PARSER_OPTIONS);
}

/**
 * Whether a polled message is addressed to the connected mailbox. The mailbox
 * is a dedicated support folder, so a message with NO Delivered-To is accepted
 * — a self-hosted Postfix/Dovecot delivery may not stamp one, and failing
 * closed there would quarantine every ticket. When it IS present, only its
 * first occurrence is trusted and the match delegates to the Gmail rule (base
 * address, alias delivered to the mailbox included).
 */
export function isAddressedToImapMailbox(headerLines: HeaderLines, mailboxAddress: string): boolean {
  const deliveredTo = headerLines
    .filter((h) => h.key === 'delivered-to')
    .map((h) => rawHeaderValue(h.line));
  if (deliveredTo.length === 0) return true;
  return isAddressedToMailbox(
    deliveredTo.map((value) => ({ name: 'Delivered-To', value })),
    mailboxAddress,
  );
}

/**
 * Normalize one polled IMAP message (#10952 phase 2) into the shape the
 * inbound queue/intake/dispatcher already consume, mirroring the Gmail
 * normalizer's field mapping.
 *
 * Provider identity: mailparser's decoded header Map is the read surface;
 * `Authentication-Results` is trusted through imapStamp's operator-MTA rules
 * (the configured authserv-id replaces Mailgun's mailgun.org / Google's
 * mx.google.com). `senderAuthConsulted` is set for every non-stamp outcome,
 * not only the unreadable one — operator trust is configuration-driven, so
 * WHY a stamp did not fire is the operator's debugging window.
 *
 * providerMessageId is namespaced by the CONNECTION id, not just
 * `${uidValidity}:${uid}`: two mailboxes of one partner can share a
 * UIDVALIDITY value (e.g. both servers report '1'), and the (partner,
 * providerMessageId) dedupe index would silently drop the second message.
 * The connection id is stable across reconnects, like Gmail's account sub.
 */
export async function normalizeImapMessage(
  msg: ImapPolledMessage,
  partnerId: string,
  mailboxAddress: string,
  connectionId: string,
  uidValidity: string,
): Promise<NormalizedInboundEmail> {
  const parsed = await parseImapMessageSource(msg.source);
  const headers = parsed.headers;
  const fromValues = parsed.headerLines.filter((h) => h.key === 'from').map((h) => rawHeaderValue(h.line));
  const box = parsed.from?.value[0];
  const fromAddress = (box?.address ?? '').trim().toLowerCase();
  const fromName = box?.name?.trim() || undefined;
  // Staff-forward detection and the single-From gate need a single,
  // unambiguous From mailbox: one raw header, one decoded address, no group.
  const singleFrom =
    fromValues.length === 1 &&
    parsed.from?.value.length === 1 &&
    box !== undefined &&
    !box.group &&
    fromAddress !== '';
  // The operator MTA adds Return-Path on delivery like Gmail does, so a
  // missing one is unreadable.
  const returnPathLine = parsed.headerLines.find((h) => h.key === 'return-path');
  const returnPath = returnPathLine ? rawHeaderValue(returnPathLine.line) : undefined;
  const unreadable = stampsUnreadableReason({
    envelope: returnPath,
    envelopeRequired: true,
    dkimSignatures: dkimSignatureStrings(parsed.headerLines),
  });

  const stamp = operatorStamp(headerValues(headers, 'authentication-results'));
  const senderAuth =
    unreadable === null
      ? withVerdictSource(
        buildSenderAuth(stamp.kind === 'stamp' ? stamp.value : '', singleFrom ? fromAddress : null, fromValues, IMAP_AUTH_PARSE_OPTIONS),
        'operator-mta-stamp',
      )
      : buildSenderAuth(undefined);
  const consulted = unreadable ?? operatorStampConsulted(stamp);

  const references = headers.has('references')
    ? headerValues(headers, 'references').join(' ').trim().split(/\s+/).filter(Boolean)
    : undefined;
  // mailparser converts an HTML-only message's html to text itself; the
  // htmlToText fallback covers a conversion error or an empty text part.
  const text = parsed.text || (typeof parsed.html === 'string' ? htmlToText(parsed.html) : '') || '';

  return {
    provider: 'imap',
    providerMessageId: `imap:${connectionId}:${uidValidity}:${msg.uid}`,
    resolvedPartnerId: partnerId,
    to: mailboxAddress.trim().toLowerCase(),
    from: fromAddress,
    fromName,
    subject: stringHeader(headers, 'subject') ?? '',
    text,
    html: typeof parsed.html === 'string' ? parsed.html : undefined,
    messageId: stringHeader(headers, 'message-id'),
    inReplyTo: stringHeader(headers, 'in-reply-to'),
    references,
    autoSubmitted: stringHeader(headers, 'auto-submitted'),
    precedence: stringHeader(headers, 'precedence'),
    // Return-Path (envelope, `<>` = bounce) and X-Loop feed loopPrevention's
    // bounce and auto-response suppression — the Graph and Gmail paths map
    // both, so the IMAP path must too or those guards silently never fire.
    returnPath,
    xLoop: stringHeader(headers, 'x-loop'),
    outboundMarker: stringHeader(headers, BREEZE_OUTBOUND_HEADER.toLowerCase()),
    // Bound to the single From mailbox of a single From header. No stamp is
    // read when the Return-Path holds characters that change how an echo of
    // it reads. A pass is the operator MTA's own receipt stamp.
    senderAuth,
    ...(consulted === undefined ? {} : { senderAuthConsulted: consulted }),
    attachments: parsed.attachments.map((a) => ({
      filename: a.filename || '(unnamed)',
      contentType: a.contentType || 'application/octet-stream',
      size: a.size,
      // IMAP attachment import is not implemented yet (metadata only, same as
      // the Gmail path); the bytes are in the message source, not fetched.
      skipReason: 'provider_unsupported' as const,
    })),
    raw: {
      imapUid: msg.uid,
      imapUidValidity: uidValidity,
      // mailboxTime() reads this as epoch millis (Number(...)); null when the
      // server reported no INTERNALDATE, and mailboxTime falls back to the
      // accept time.
      internalDate: msg.internalDate ? msg.internalDate.getTime() : null,
      // Persist the normalized body + sender name so a quarantined/failed row
      // is readable in the review queue (same contract as the Gmail path).
      bodyText: text,
      fromName: fromName ?? null,
    },
  };
}