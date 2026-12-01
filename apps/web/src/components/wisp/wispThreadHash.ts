// Wisp W06 (web): the `#concern=<id>` fragment the thread page and the chat
// sidebar's concern list deep-link with (w00 "Nudges (W06)": web link
// `/ai/wisp/thread/:threadId#concern=:id`). Hash, not query: transient UI
// state per the repo's URL-state rule, and it never reaches the server (#2421).
//
// Check-in timers W05 (#10996): a fired check-in's bell link and post link are
// `/ai/wisp/thread/:threadId#checkin=:id` (services/wisp/notifyUser.ts), read
// the same way.

const CONCERN_PREFIX = '#concern=';
const CHECK_IN_PREFIX = '#checkin=';

/** `hash` starts with `prefix` → its decoded id; an empty id or malformed percent-encoding → null. */
function idFromHash(hash: string, prefix: string): string | null {
  if (!hash.startsWith(prefix)) return null;
  try {
    const id = decodeURIComponent(hash.slice(prefix.length));
    return id || null;
  } catch {
    return null; // a pasted link with broken encoding selects nothing rather than crashing the page
  }
}

/** `'#concern=abc'` → `'abc'`; any other hash, an empty id or malformed percent-encoding → null. */
export function concernIdFromHash(hash: string): string | null {
  return idFromHash(hash, CONCERN_PREFIX);
}

/** Inverse of `concernIdFromHash`; null → `''` (no fragment). */
export function hashForConcern(concernId: string | null): string {
  return concernId ? `${CONCERN_PREFIX}${encodeURIComponent(concernId)}` : '';
}

/** `'#checkin=abc'` → `'abc'`; any other hash, an empty id or malformed percent-encoding → null. */
export function checkInIdFromHash(hash: string): string | null {
  return idFromHash(hash, CHECK_IN_PREFIX);
}

/** A check-in post's link (`/ai/wisp/thread/<t>#checkin=<c>`) → `'<c>'`; no such fragment → null. */
export function checkInIdFromLink(link: string | null): string | null {
  if (!link) return null;
  const at = link.indexOf('#');
  return at === -1 ? null : checkInIdFromHash(link.slice(at));
}

// A digest's link carries the concerns it names as `#review=<id>,<id>…` (the
// API builder emits plain ids, no percent-encoding). Read strictly: no decoding.

const REVIEW_PREFIX = '#review=';
const REVIEW_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REVIEW_HASH_MAX_LENGTH = 600;

/** At most this many concern ids are read from a `#review=` hash (the API's DIGEST_REVIEW_MAX). */
export const REVIEW_MAX = 10;

/**
 * `#review=<id>,<id>…` → the concern ids, in order, repeats collapsed, at most REVIEW_MAX.
 * Strict: the hash must start with exactly `#review=`; ids are NOT percent-decoded; each
 * comma-separated segment must match ^[A-Za-z0-9_-]{1,64}$ or it is dropped; a hash longer
 * than REVIEW_HASH_MAX_LENGTH (600) is ignored entirely (null). No valid id → null.
 */
export function parseReviewHash(hash: string): string[] | null {
  if (!hash.startsWith(REVIEW_PREFIX) || hash.length > REVIEW_HASH_MAX_LENGTH) return null;
  const ids = validReviewIds(hash.slice(REVIEW_PREFIX.length).split(','));
  return ids.length > 0 ? ids : null;
}

function validReviewIds(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const id of candidates) {
    if (REVIEW_ID.test(id)) seen.add(id);
  }
  return [...seen].slice(0, REVIEW_MAX);
}

/** Inverse: ids → `#review=a,b` (only ids that pass the same id rule, deduped, capped); none → ''. */
export function hashForReview(ids: readonly string[]): string {
  const valid = validReviewIds(ids);
  return valid.length > 0 ? `${REVIEW_PREFIX}${valid.join(',')}` : '';
}

/** A post link `/ai/wisp/thread/<t>#review=…` (or any link) → parseReviewHash of its fragment; null for null/no fragment. */
export function reviewIdsFromLink(link: string | null): string[] | null {
  if (!link) return null;
  const at = link.indexOf('#');
  return at === -1 ? null : parseReviewHash(link.slice(at));
}

/** The rail's concern list (`WispNeedsYou` owns `id="needs-you"`); the narrow rail drawer opens for it. */
export const NEEDS_YOU_HASH = '#needs-you';

const THREAD_PATH = /^\/ai\/wisp\/thread\/[^/?#]+\/?#?$/;

/**
 * `/ai/wisp/thread/<t>` with no fragment: the thread itself. A post is only
 * ever shown on its own thread, so following such a link from the post reloads
 * the page the reader is already on.
 */
export function isBareThreadLink(link: string | null): boolean {
  return !!link && THREAD_PATH.test(link);
}
