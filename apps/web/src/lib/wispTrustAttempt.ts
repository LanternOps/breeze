// #12956 W03b: an attempt Wisp could not confirm can be acknowledged from its
// concern card as well as from the trust section's list. The acknowledge
// request must echo the kind and `adverseAt` the server sent, byte for byte,
// so the card reads the attempt off the same suspension list (never builds it).
import { fetchWithAuth } from '../stores/auth';
import { parseWispSuspensionPage, type ParsedWispAttempt } from './wispTrustReport';

/** Pages read before giving up; the server's page is large, so this is well past any real list. */
const MAX_PAGES = 20;

export type FindAttemptResult =
  | { status: 'found'; attempt: ParsedWispAttempt }
  | { status: 'not_found' }
  | { status: 'withheld' };

/** Reads the org's suspension list for one intent; a failed or unreadable page throws. */
export async function findSuspendedAttempt(orgId: string, intentId: string): Promise<FindAttemptResult> {
  let cursor: { adverseAt: string; intentId: string } | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const base = `/ai/agents/wisp-trust/suspensions?orgId=${encodeURIComponent(orgId)}`;
    const url: string = cursor ? `${base}&cursor=${encodeURIComponent(`${cursor.adverseAt}|${cursor.intentId}`)}` : base;
    const response = await fetchWithAuth(url);
    if (!response.ok) throw new Error(`wisp_trust_attempt_load_failed_${response.status}`);
    const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
    const parsed = body && typeof body === 'object' ? parseWispSuspensionPage(body.data) : null;
    if (!parsed) throw new Error('wisp_trust_attempt_load_malformed');
    if ('withheld' in parsed) return { status: 'withheld' };
    const hit = parsed.items.find((item) => item.intentId === intentId);
    if (hit) return { status: 'found', attempt: hit };
    if (!parsed.next) return { status: 'not_found' };
    cursor = parsed.next;
  }
  return { status: 'not_found' };
}
