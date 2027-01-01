import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';

/** One row of `GET /cis/remediations`. */
export type Remediation = {
  id: string;
  orgId: string;
  checkId: string;
  deviceId: string;
  baselineId: string | null;
  action: string;
  status: string;
  approvalStatus: string;
  requestedBy: string | null;
  createdAt: string;
  executedAt: string | null;
  deviceHostname: string;
  deviceDisplayName?: string | null;
  baselineName: string | null;
  // Audit evidence the API already stores (#9606).
  approvedBy?: string | null;
  approverName?: string | null;
  approvedAt?: string | null;
  approvalNote?: string | null;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  rollbackHint?: string | null;
  details?: Record<string, unknown> | null;
};

export const deviceLabel = (rem: Remediation) => rem.deviceDisplayName || rem.deviceHostname;

/** What the person who asked for the change wrote. */
export const requestReason = (rem: Remediation | undefined) => {
  const reason = rem?.details?.reason;
  return typeof reason === 'string' && reason.trim() ? reason : null;
};

export const isDecidable = (rem: Remediation) =>
  rem.status === 'pending_approval' && rem.approvalStatus === 'pending';

/** The server refuses to approve a rollback, and with it every other request of the same list. */
export const isApprovable = (rem: Remediation) => isDecidable(rem) && rem.action !== 'rollback';

/** The most requests that `POST /cis/remediate/approve` takes at once. */
export const DECISIONS_MAX = 500;

/** Why a request was not decided as asked: a key under `cisHardeningCisRemediationsTab.bulk`. */
export type RefusalReason = 'refused.notQueued' | 'refused.decided' | 'refused.missing' | 'refused.denied' | 'refused.unknown' | 'rollback';

/** `POST /cis/remediate/approve` success bodies (approve and reject branches). */
type DecisionResult = {
  approved: boolean;
  actionIds?: string[];
  skippedIds?: string[];
  failedActionIds?: string[];
};

/** The lists in which a refusal of the whole request names the rows it is about. */
const NAMED_IN = [
  ['missingIds', 'refused.missing'],
  ['deniedActionIds', 'refused.denied'],
  ['rollbackActionIds', 'rollback'],
  ['skippedIds', 'refused.decided'],
] as const satisfies ReadonlyArray<readonly [string, RefusalReason]>;

/** Those of `ids` that a refusal names, with why. */
function namedIn(body: unknown, ids: readonly string[]): Map<string, RefusalReason> {
  const named = new Map<string, RefusalReason>();
  if (typeof body !== 'object' || body === null) return named;
  for (const [key, reason] of NAMED_IN) {
    const list = (body as Record<string, unknown>)[key];
    if (!Array.isArray(list)) continue;
    for (const id of ids) if (list.includes(id) && !named.has(id)) named.set(id, reason);
  }
  return named;
}

export interface DecisionOutcome {
  done: string[];
  refused: Map<string, RefusalReason>;
}

/**
 * Approves or rejects requests. The server refuses a whole list when one row in it cannot be decided, and
 * names that row: the others are then sent without it, so that each keeps its own result. Throws, after
 * the message, when a request failed for another reason; for a single one always, as it is refused.
 */
export async function decideRemediations(ids: readonly string[], approved: boolean, note: string, texts: {
  errorFallback: string;
  friendly: (code: string) => string | undefined;
}): Promise<DecisionOutcome> {
  const refused = new Map<string, RefusalReason>();
  const several = ids.length > 1;
  let rest = [...ids];
  while (rest.length > 0) {
    let result: DecisionResult;
    try {
      result = await runAction<DecisionResult>({
        request: () => fetchWithAuth('/cis/remediate/approve', {
          method: 'POST',
          body: JSON.stringify({ actionIds: rest, approved, ...(note ? { note } : {}) }),
        }),
        ...texts,
        suppressErrorToast: (_status, _code, body) => several && namedIn(body, rest).size > 0,
      });
    } catch (err) {
      const named = several && err instanceof ActionError ? namedIn(err.body, rest) : new Map<string, RefusalReason>();
      if (named.size === 0) throw err;
      for (const [id, reason] of named) refused.set(id, reason);
      rest = rest.filter((id) => !named.has(id));
      continue;
    }
    const done = rest.filter((id) => result.actionIds?.includes(id));
    for (const id of rest) {
      if (done.includes(id)) continue;
      if (result.failedActionIds?.includes(id)) refused.set(id, 'refused.notQueued');
      else refused.set(id, result.skippedIds?.includes(id) ? 'refused.decided' : 'refused.unknown');
    }
    return { done, refused };
  }
  return { done: [], refused };
}
