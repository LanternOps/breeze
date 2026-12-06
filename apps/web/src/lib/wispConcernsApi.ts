// Wisp W05a (web): triage-engine concerns for the caller's grant. Server
// contract: apps/api routes under /api/v1/wisp/concerns (fetchWithAuth adds
// the /api/v1 prefix). Types come from @breeze/shared — never re-typed here.
import { CONCERN_SEVERITIES, type Concern, type ConcernRecipientState, type ConcernStatus, type WispNeedsYouCount } from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';
import { runAction } from './runAction';
import { i18n } from './i18n';
import { parseConcernProposal } from './wispConcernProposal';

/**
 * `crossOrg`: list the whole grant. Without it the org switcher's ambient
 * `?orgId=` narrows the list (the chat sidebar's behaviour); the thread page
 * passes it because its subject is the grant, and a nudge's concern may sit in
 * an org other than the one the switcher shows.
 */
export async function listWispConcerns(
  grantId: string,
  status?: ConcernStatus[],
  opts?: { crossOrg?: boolean },
): Promise<Concern[]> {
  return (await loadWispConcerns(grantId, status, opts)).concerns;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/**
 * #12946: the server's needs-you count, read field by field (unknown fields
 * dropped). null for anything else, a breakdown that does not add up to the
 * total included: the rail would rather show no number than a wrong one.
 */
export function parseNeedsYouCount(raw: unknown): WispNeedsYouCount | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { total, bySeverity } = raw as { total?: unknown; bySeverity?: unknown };
  if (!isCount(total) || typeof bySeverity !== 'object' || bySeverity === null) return null;
  const out = {} as WispNeedsYouCount['bySeverity'];
  let sum = 0;
  for (const severity of CONCERN_SEVERITIES) {
    const n = (bySeverity as Record<string, unknown>)[severity];
    if (!isCount(n)) return null;
    out[severity] = n;
    sum += n;
  }
  return sum === total ? { total, bySeverity: out } : null;
}

/**
 * `parseNeedsYouCount` for a response body's field: an absent count (an older
 * API) is null quietly; an unreadable one is null and said in the console, so
 * a web/API version skew is visible rather than silent.
 */
export function readNeedsYouCount(raw: unknown): WispNeedsYouCount | null {
  const count = parseNeedsYouCount(raw);
  if (count === null && raw != null) console.warn('[wispConcernsApi] unreadable needs-you count; showing none', raw);
  return count;
}

/**
 * `GET /wisp/concerns`: the concerns (capped by the server) and how many need
 * the reader (`needsYouCount`, #12946: counted by the server over every
 * concern, so it can exceed the list). The count is null when the body has
 * none (an older API) or an unreadable one.
 */
export async function loadWispConcerns(
  grantId: string,
  status?: ConcernStatus[],
  opts?: { crossOrg?: boolean },
): Promise<{ concerns: Concern[]; needsYouCount: WispNeedsYouCount | null }> {
  const query = `grantId=${encodeURIComponent(grantId)}${status && status.length ? `&status=${status.join(',')}` : ''}`;
  const url = `/wisp/concerns?${query}`;
  const res = opts?.crossOrg ? await fetchWithAuth(url, { skipOrgIdInjection: true }) : await fetchWithAuth(url);
  if (!res.ok) throw new Error(`wisp concerns list failed: ${res.status}`);
  const body = (await res.json()) as { concerns?: unknown; needsYouCount?: unknown } | null;
  // A malformed body is a contract break, not "no concerns": surface it.
  if (!Array.isArray(body?.concerns)) throw new Error('wisp concerns list: response has no concerns array');
  return { concerns: readConcerns(body.concerns), needsYouCount: readNeedsYouCount(body.needsYouCount) };
}

function readConcerns(concerns: unknown[]): Concern[] {
  // #12956: the proposal decides what a card offers, so it is read, not cast.
  // An unreadable one shows as none (no state, no approval link); say so in
  // the console, so a web/API version skew is visible rather than silent.
  return concerns.map((c) => {
    if (typeof c !== 'object' || c === null) return c;
    const raw = (c as { proposal?: unknown }).proposal;
    const proposal = parseConcernProposal(raw);
    if (proposal === null && raw != null) {
      console.warn('[wispConcernsApi] unreadable concern proposal; showing none', { concernId: (c as { id?: unknown }).id });
    }
    return { ...(c as Concern), proposal };
  }) as Concern[];
}

async function postConcernAction(
  id: string,
  verb: 'snooze' | 'dismiss' | 'resolve',
  payload: Record<string, unknown>,
  successMessage: string,
): Promise<void> {
  await runAction({
    request: () => fetchWithAuth(`/wisp/concerns/${encodeURIComponent(id)}/${verb}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    errorFallback: i18n.t('ai:wispConcerns.actionFailed'),
    successMessage,
  });
}

export function snoozeWispConcern(id: string, grantId: string, until: Date): Promise<void> {
  return postConcernAction(id, 'snooze', { grantId, until: until.toISOString() }, i18n.t('ai:wispConcerns.snoozed'));
}

export function dismissWispConcern(id: string, grantId: string): Promise<void> {
  return postConcernAction(id, 'dismiss', { grantId }, i18n.t('ai:wispConcerns.dismissed'));
}

/**
 * W06 Task 16 (w00 A34): `POST /wisp/concerns/:id/feedback { grantId, useful, note? }`
 * → `{ data: { recipient } }`. Returns the server's recipient state (null for
 * a body without it). The server answers 409 for a different second answer.
 */
export async function feedbackWispConcern(
  id: string,
  grantId: string,
  useful: boolean,
  note?: string,
): Promise<ConcernRecipientState | null> {
  const trimmed = note?.trim();
  const body = await runAction<{ data?: { recipient?: ConcernRecipientState } } | null>({
    request: () => fetchWithAuth(`/wisp/concerns/${encodeURIComponent(id)}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grantId, useful, ...(trimmed ? { note: trimmed } : {}) }),
    }),
    errorFallback: i18n.t('ai:wispConcerns.actionFailed'),
    successMessage: i18n.t('ai:wispConcerns.feedbackSaved'),
  });
  return body?.data?.recipient ?? null;
}

export function resolveWispConcern(id: string, grantId: string, outcome: string): Promise<void> {
  return postConcernAction(id, 'resolve', { grantId, outcome }, i18n.t('ai:wispConcerns.resolved'));
}
