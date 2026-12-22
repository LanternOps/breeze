/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — the exact bytes of a
 * customer-visible AI reply.
 *
 * A `ticket_ai_reply` intent pins `contentDigest`, and the database guard
 * `ticket_comments_ai_reply_guard` recomputes it over the inserted comment as
 * `encode(sha256(convert_to(content, 'UTF8')), 'hex')`. The database does no
 * normalisation, so every canonicalisation happens here, once, before hashing
 * and before inserting: the caller composes `content`, mints the intent with
 * its digest, and later inserts exactly that string.
 *
 * Canonical form, applied to both the body and the disclosure line:
 *   1. refuse a lone surrogate (it would reach Postgres as U+FFFD, so the bytes
 *      would differ) and U+0000 (Postgres text cannot store it);
 *   2. CRLF, then any remaining CR, become LF;
 *   3. NFC;
 *   4. trim both ends; the disclosure line must be one line;
 *   5. refuse an empty part or one over its cap, counted in code points;
 *   6. content = `${body}\n\n${disclosureLine}`.
 * The disclosure line is part of the hashed text (spec §4.4).
 */
import { createHash } from 'node:crypto';

/** Body cap, in code points, after canonicalising. */
export const AI_REPLY_BODY_MAX_CHARS = 4000;
/** Disclosure-line cap, in code points, after canonicalising. */
export const AI_REPLY_DISCLOSURE_MAX_CHARS = 300;

export class AiReplyContentError extends Error {
  readonly code = 'reply_intent_invalid' as const;
  constructor(message: string) {
    super(message);
    this.name = 'AiReplyContentError';
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SEPARATOR = '\n\n';

function canonicalPart(text: string, label: string): string {
  if (LONE_SURROGATE.test(text)) throw new AiReplyContentError(`AI reply ${label} contains a lone surrogate`);
  if (text.includes('\u0000')) throw new AiReplyContentError(`AI reply ${label} contains NUL`);
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').normalize('NFC').trim();
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

/** The exact string that is hashed and inserted as ticket_comments.content. */
export function composeAiReplyContent(body: string, disclosureLine: string): string {
  const b = canonicalPart(body, 'body');
  const d = canonicalPart(disclosureLine, 'disclosure line');
  if (b.length === 0) throw new AiReplyContentError('AI reply body is empty');
  if (d.length === 0) throw new AiReplyContentError('AI reply disclosure line is empty');
  if (d.includes('\n')) throw new AiReplyContentError('AI reply disclosure line must be a single line');
  if (codePoints(b) > AI_REPLY_BODY_MAX_CHARS) {
    throw new AiReplyContentError(`AI reply body exceeds ${AI_REPLY_BODY_MAX_CHARS} characters`);
  }
  if (codePoints(d) > AI_REPLY_DISCLOSURE_MAX_CHARS) {
    throw new AiReplyContentError(`AI reply disclosure line exceeds ${AI_REPLY_DISCLOSURE_MAX_CHARS} characters`);
  }
  return `${b}${SEPARATOR}${d}`;
}

/**
 * Throws AiReplyContentError unless `content` is already canonical: a fixed
 * point of composeAiReplyContent, split at its last blank line (the
 * disclosure line holds no newline, so that split is the only candidate).
 */
export function assertCanonicalAiReplyContent(content: string): void {
  const at = content.lastIndexOf(SEPARATOR);
  if (at < 0) throw new AiReplyContentError('AI reply content has no disclosure paragraph');
  const recomposed = composeAiReplyContent(content.slice(0, at), content.slice(at + SEPARATOR.length));
  if (recomposed !== content) throw new AiReplyContentError('AI reply content is not in canonical form');
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of the exact string. Never normalises. */
export function computeReplyContentDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Frozen vectors (computed with Node's createHash while writing the W06 plan).
 * The integration suite replays them through Postgres, so the app digest and
 * the SQL digest are pinned to the same bytes.
 */
export const AI_REPLY_DIGEST_VECTORS: ReadonlyArray<{
  readonly body: string;
  readonly disclosureLine: string;
  readonly content: string;
  readonly digest: string;
}> = [
  {
    body: 'We restarted the print spooler on PRN-01. Is it printing now?',
    disclosureLine: "This reply was written by Acme IT's AI assistant. Reply to reach our team.",
    content: "We restarted the print spooler on PRN-01. Is it printing now?\n\nThis reply was written by Acme IT's AI assistant. Reply to reach our team.",
    digest: 'a3943dab6b1f391c4399f871de13f8e151926bb1c8e85e0c58fc80420bb3142c',
  },
  {
    // NFD é, CRLF and padding in the body; the content holds NFC é.
    body: '  Cafe\u0301 ✓ — straße 東京\r\n',
    disclosureLine: 'AI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.',
    content: 'Café ✓ — straße 東京\n\nAI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.',
    digest: '622e1e450fba1d38b0df083c29bd69f55b3ce210249a7d625836dfcdbe597dd3',
  },
];
