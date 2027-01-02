// The review list of a reviewed device group and a person's decisions about
// its members (#13824 A3b, API contract C6):
//
//  - `GET /groups/:id/admissions?state=&cursor=&limit=`: one page of devices by
//    admission state, the counts of every state, and the group revision.
//    A group that is not reviewed answers 409 GROUP_NOT_REVIEWED. A caller who
//    may not read a group's list (an organization user, for a partner-wide
//    group) is answered 403.
//  - `POST /groups/:id/admissions`: admit, dismiss, remove, undismiss or keep
//    up to 1,000 devices at the revision the person saw. Each device is
//    answered per id. A stale revision answers 409 GROUP_REVISION_CHANGED and
//    nothing is written.
//
// Decisions go through `runAction`, which toasts a failure with the server's
// coded copy (`errors:GROUP_REVISION_CHANGED`, `errors:MFA_REQUIRED`, ...) and
// rethrows it as an `ActionError` for the caller to react to.
import {
  MAX_GROUP_ADMISSION_DEVICE_IDS,
  type GroupAdmissionAction,
  type GroupAdmissionCounts,
  type GroupAdmissionDevice,
  type GroupAdmissionOrgCounts,
  type GroupAdmissionOutcome,
  type GroupAdmissionPage,
  type GroupAdmissionState,
} from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';

/** The largest page the list route serves. */
export const ADMISSION_PAGE_LIMIT = 200;
/** How many devices `fetchAllAdmissions` reads before it stops (`truncated`). */
export const DEFAULT_MAX_REVIEW_DEVICES = 10_000;

const OUTCOMES: readonly GroupAdmissionOutcome[] = ['ok', 'not_member', 'no_access', 'not_admitted', 'not_dismissed'];

export type AdmissionOutcomeCounts = Record<GroupAdmissionOutcome, number>;

export interface AdmissionPageQuery {
  state?: GroupAdmissionState;
  cursor?: string;
  limit?: number;
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

/** The Devices page normally loads only organization groups. For a group
 * selected from the wider menu or a direct link, read just that group's owner.
 * Even the redacted detail for an organization viewer carries orgId: null. */
export async function fetchReviewGroupOrgId(groupId: string): Promise<string | null> {
  const response = await fetchWithAuth(`/device-groups/${encodeURIComponent(groupId)}`);
  const body = await readJson(response);
  const group = body?.data;
  if (response.ok && group && typeof group === 'object'
    && 'id' in group && typeof group.id === 'string' && group.id.toLowerCase() === groupId.toLowerCase()
    && 'orgId' in group && (group.orgId === null || (typeof group.orgId === 'string' && group.orgId))) {
    return group.orgId;
  }
  throw new Error(typeof body?.error === 'string' ? body.error : i18n.t('devices:admissions.errors.group', { status: response.status }));
}

/** The review list answered 403: this caller may not read it. */
export class AdmissionAccessDeniedError extends Error {
  name = 'AdmissionAccessDeniedError';
}

/** One page of the review list, or null when the group has none here. Throws on any other failure. */
export async function fetchAdmissionPage(groupId: string, query: AdmissionPageQuery = {}): Promise<GroupAdmissionPage | null> {
  const params = new URLSearchParams();
  if (query.state) params.set('state', query.state);
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit) params.set('limit', String(query.limit));
  const qs = params.toString();
  const response = await fetchWithAuth(`/groups/${encodeURIComponent(groupId)}/admissions${qs ? `?${qs}` : ''}`);
  const body = await readJson(response);
  if (response.status === 409 && body?.code === 'GROUP_NOT_REVIEWED') return null;
  if (!response.ok || !body || !Array.isArray(body.data) || typeof body.groupRevision !== 'number') {
    const message = typeof body?.error === 'string' ? body.error : i18n.t('devices:admissions.errors.list', { status: response.status });
    // Only the API's own refusal; a 403 without its JSON reason is a failed load.
    if (response.status === 403 && typeof body?.error === 'string') throw new AdmissionAccessDeniedError(message);
    throw new Error(message);
  }
  return {
    data: body.data as GroupAdmissionDevice[],
    nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null,
    counts: body.counts as GroupAdmissionCounts,
    ...(Array.isArray(body.orgCounts) ? { orgCounts: body.orgCounts as GroupAdmissionOrgCounts[] } : {}),
    groupRevision: body.groupRevision,
  };
}

export interface AllAdmissions {
  devices: GroupAdmissionDevice[];
  counts: GroupAdmissionCounts;
  groupRevision: number;
  /** True when the list held more devices than `maxDevices`; `devices` is then the first `maxDevices`. */
  truncated: boolean;
  /** The server's counts per organization (a partner-wide group, {@link fetchAdmissionSummary}). */
  orgCounts?: GroupAdmissionOrgCounts[];
}

/**
 * The counts and the revision of the review list, without its devices: for a
 * list that reads each row's state with the row (`admission` projection).
 */
export async function fetchAdmissionSummary(groupId: string): Promise<AllAdmissions | null> {
  const page = await fetchAdmissionPage(groupId, { limit: 1 });
  return page && { devices: [], counts: page.counts, orgCounts: page.orgCounts ?? [], groupRevision: page.groupRevision, truncated: false };
}

/**
 * Every device of the review list (optionally one state), page by page. When
 * the group's revision changes while paging, the pages no longer describe one
 * rule, so it starts over once at the new revision.
 */
export async function fetchAllAdmissions(
  groupId: string,
  opts: { state?: GroupAdmissionState; maxDevices?: number } = {},
): Promise<AllAdmissions | null> {
  const maxDevices = opts.maxDevices ?? DEFAULT_MAX_REVIEW_DEVICES;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const devices: GroupAdmissionDevice[] = [];
    let cursor: string | undefined;
    let first: GroupAdmissionPage | null = null;
    let restarted = false;
    for (;;) {
      const page = await fetchAdmissionPage(groupId, { state: opts.state, cursor, limit: ADMISSION_PAGE_LIMIT });
      if (!page) return null;
      if (!first) first = page;
      else if (page.groupRevision !== first.groupRevision) { restarted = true; break; }
      devices.push(...page.data);
      if (devices.length >= maxDevices) {
        return { devices: devices.slice(0, maxDevices), counts: page.counts, groupRevision: first.groupRevision, truncated: devices.length > maxDevices || page.nextCursor !== null };
      }
      if (!page.nextCursor) return { devices, counts: page.counts, groupRevision: first.groupRevision, truncated: false };
      cursor = page.nextCursor;
    }
    if (!restarted) break;
  }
  throw new Error(i18n.t('devices:admissions.errors.changed'));
}

export function summarizeOutcomes(results: ReadonlyArray<{ deviceId: string; outcome: GroupAdmissionOutcome }>): AdmissionOutcomeCounts {
  const out = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as AdmissionOutcomeCounts;
  for (const { outcome } of results) if (outcome in out) out[outcome] += 1;
  return out;
}

export interface AdmissionDecision {
  action: GroupAdmissionAction;
  deviceIds: readonly string[];
  groupRevision: number;
}

export interface AdmissionDecisionResult {
  results: Array<{ deviceId: string; outcome: GroupAdmissionOutcome }>;
  outcomes: AdmissionOutcomeCounts;
  groupRevision: number;
}

interface DecisionResponse {
  results: Array<{ deviceId: string; outcome: GroupAdmissionOutcome }>;
  groupRevision: number;
}

/** Throws on an answer without per-device results: runAction then reports the decision as failed,
 * in its own translated words, so the text of this error is never shown. */
function parseDecision(data: unknown): DecisionResponse {
  const body = (data ?? {}) as Partial<DecisionResponse>;
  if (!Array.isArray(body.results)) throw new Error('The answer has no per-device results');
  return {
    results: body.results,
    groupRevision: typeof body.groupRevision === 'number' ? body.groupRevision : 0,
  };
}

/**
 * A later batch of a decision failed after earlier batches were saved. It is
 * the failed batch's `ActionError` (already toasted), carrying what the saved
 * batches decided.
 */
export class PartialAdmissionDecisionError extends ActionError {
  committed: AdmissionDecisionResult;
  constructor(cause: ActionError, committed: AdmissionDecisionResult) {
    super(cause.message, cause.status, cause.code, cause.body);
    this.name = 'PartialAdmissionDecisionError';
    this.committed = committed;
  }
}

/**
 * Sends a decision in batches of 1,000 ids (the route's cap). Each batch is
 * saved on its own. A failed first batch throws its `ActionError` (already
 * toasted); a failed later batch throws `PartialAdmissionDecisionError` with
 * the outcomes of the batches saved before it.
 */
export async function decideAdmissions(
  groupId: string,
  decision: AdmissionDecision,
  opts: { errorFallback: string },
): Promise<AdmissionDecisionResult> {
  const results: DecisionResponse['results'] = [];
  let groupRevision = decision.groupRevision;
  for (let i = 0; i < decision.deviceIds.length; i += MAX_GROUP_ADMISSION_DEVICE_IDS) {
    const deviceIds = decision.deviceIds.slice(i, i + MAX_GROUP_ADMISSION_DEVICE_IDS);
    let answer: DecisionResponse;
    try {
      answer = await runAction<DecisionResponse>({
        request: () => fetchWithAuth(`/groups/${encodeURIComponent(groupId)}/admissions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: decision.action, deviceIds, groupRevision }),
        }),
        errorFallback: opts.errorFallback,
        parseSuccess: parseDecision,
      });
    } catch (err) {
      if (results.length > 0 && err instanceof ActionError) {
        throw new PartialAdmissionDecisionError(err, { results, outcomes: summarizeOutcomes(results), groupRevision });
      }
      throw err;
    }
    results.push(...answer.results);
    if (answer.groupRevision > 0) groupRevision = answer.groupRevision;
  }
  return { results, outcomes: summarizeOutcomes(results), groupRevision };
}
