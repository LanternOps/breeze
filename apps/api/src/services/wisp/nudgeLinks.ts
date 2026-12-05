/**
 * Wisp W06 — the two nudge deep-link formats (w00 "Nudges (W06)"):
 *   mobile  breeze://wisp/thread/:threadId[?concern=:concernId]
 *   web     /ai/wisp/thread/:threadId[#concern=:concernId | #checkin=:checkInId | #review=:id,:id…]
 * A digest's web link names the concerns behind it (`#review=`, #12956 W01).
 * A check-in (#10991) links to its own post on the thread (web only; its
 * mobile link is the bare thread).
 * The web form is what `user_notifications.link` stores (a relative path —
 * the table's CHECK refuses anything else); the mobile form travels in the
 * push `data.deepLink` and the in-app row's `metadata.deepLink`.
 */

const MOBILE_PREFIX = 'breeze://wisp/thread/';
const WEB_PREFIX = '/ai/wisp/thread/';
/** An id segment: uuid-ish, no separators, no percent-escapes, no dots. */
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function mobileDeepLink(threadId: string, concernId: string | null): string {
  return `${MOBILE_PREFIX}${threadId}${concernId ? `?concern=${concernId}` : ''}`;
}

export function webDeepLink(threadId: string, concernId: string | null): string {
  return `${WEB_PREFIX}${threadId}${concernId ? `#concern=${concernId}` : ''}`;
}

/** The web link of a fired check-in: the thread, scrolled to the check-in's post. */
export function webCheckInLink(threadId: string, checkInId: string): string {
  return `${WEB_PREFIX}${threadId}#checkin=${checkInId}`;
}

/** At most this many concern ids ride a digest's review link (#12956 W01). */
export const DIGEST_REVIEW_MAX = 10;
/** `wisp_thread_posts.link` and `user_notifications.link` are varchar(500). */
const LINK_MAX = 500;

/**
 * The web link of a digest (#12956 W01): the thread, with the concerns behind
 * the digest in the hash — `/ai/wisp/thread/:threadId#review=:id1,:id2,…`
 * (a contract with the web's review-hash parser (#12974,
 * apps/web/src/components/wisp/wispThreadHash.ts)). The ids keep the order given
 * (the digest's severity order); malformed ids are dropped and repeats
 * collapsed BEFORE the `DIGEST_REVIEW_MAX` cut, and ids stop being added once
 * the next would push the link past 500 characters. No valid id left → the
 * bare thread link (what a digest linked to before). The ids only filter
 * what the server already shows the grant; they grant nothing.
 * A malformed thread id throws: it would put a path into a stored link.
 */
export function webReviewLink(threadId: string, concernIds: readonly string[]): string {
  if (!ID_RE.test(threadId)) throw new Error('webReviewLink: malformed thread id');
  const base = `${WEB_PREFIX}${threadId}#review=`;
  const ids: string[] = [];
  let length = base.length;
  for (const id of concernIds) {
    if (ids.length >= DIGEST_REVIEW_MAX) break;
    if (!ID_RE.test(id) || ids.includes(id)) continue;
    const next = length + (ids.length > 0 ? 1 : 0) + id.length;
    if (next > LINK_MAX) break;
    ids.push(id);
    length = next;
  }
  return ids.length > 0 ? `${base}${ids.join(',')}` : webDeepLink(threadId, null);
}

/** Accepts both forms; null for anything else (foreign scheme/host, extra segments, malformed ids). */
export function parseWispDeepLink(url: string): { threadId: string; concernId: string | null } | null {
  let rest: string;
  let sep: '?' | '#';
  if (url.startsWith(MOBILE_PREFIX)) {
    rest = url.slice(MOBILE_PREFIX.length);
    sep = '?';
  } else if (url.startsWith(WEB_PREFIX)) {
    rest = url.slice(WEB_PREFIX.length);
    sep = '#';
  } else {
    return null;
  }
  const at = rest.indexOf(sep);
  const threadId = at === -1 ? rest : rest.slice(0, at);
  if (!ID_RE.test(threadId)) return null;
  if (at === -1) return { threadId, concernId: null };
  const tail = rest.slice(at + 1);
  if (!tail.startsWith('concern=')) return null;
  const concernId = tail.slice('concern='.length);
  return ID_RE.test(concernId) ? { threadId, concernId } : null;
}
