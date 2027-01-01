/**
 * Whether `approved` and `denied` of a software policy may be filled (#15443).
 *
 * A server of a version before `software_list_answers` drops the two arrays when
 * it saves a policy, and does not read `denied`. So nothing is added to them
 * while one of those still runs (serverFeatures.ts). Taking an entry out, and
 * a write that leaves the arrays alone, need no check. "Keep removing" on a title
 * that `denied` holds already does (softwareKeepRemoving.ts): that server would
 * enforce the list without reading the denial.
 *
 * Each writer asks twice: before it takes a lock, and again inside its
 * transaction before the first write, because a server of the older version can
 * start in between. The second answer has a limit of its own: a Redis that does
 * not answer must not hold the row locks for as long as a check may take.
 */
import { serverFeatureReady } from './serverFeatures';
import { addsListEntries, givesListEntries, type StoredRules } from './softwarePolicyRuleLists';

/** Stable error code. Not in the shared table: the message says everything there is to say. */
export const SOFTWARE_LIST_ANSWERS_NOT_READY = 'SOFTWARE_LIST_ANSWERS_NOT_READY';
/** Names no server and no reason: the reason is in the log of serverFeatures.ts. */
export const SOFTWARE_LIST_ANSWERS_NOT_READY_MESSAGE = 'Some servers are still being updated. Try again in a few minutes.';
/** How long a writer that holds locks waits for the answer. */
export const LOCKED_CHECK_LIMIT_MS = 1_000;

export type ListAnswersNotReady = {
  status: 409;
  body: { error: string; code: typeof SOFTWARE_LIST_ANSWERS_NOT_READY };
};

const refusal = (): ListAnswersNotReady => ({
  status: 409, body: { error: SOFTWARE_LIST_ANSWERS_NOT_READY_MESSAGE, code: SOFTWARE_LIST_ANSWERS_NOT_READY },
});

/** Null = go on. Call it before the first lock. */
export async function listAnswersNotReady(): Promise<ListAnswersNotReady | null> {
  return (await serverFeatureReady('software_list_answers')).ok ? null : refusal();
}

/** Null = go on. The check inside the transaction, before the first write: no answer within a second is "not ready". */
export async function listAnswersNotReadyUnderLock(): Promise<ListAnswersNotReady | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<ListAnswersNotReady>((resolve) => {
    timer = setTimeout(() => resolve(refusal()), LOCKED_CHECK_LIMIT_MS);
  });
  try {
    return await Promise.race([listAnswersNotReady(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The first check of a policy save, before it locks the policy: asked only when the request brings entries for the two lists. */
export async function saveListAnswersNotReady(requested: unknown): Promise<ListAnswersNotReady | null> {
  return givesListEntries(requested) ? listAnswersNotReady() : null;
}

/** The second check of a policy save, right before it writes `next` over `stored` (null for a new policy). */
export async function saveListAnswersNotReadyUnderLock(stored: unknown, next: unknown): Promise<ListAnswersNotReady | null> {
  return addsListEntries(stored, next as StoredRules) ? listAnswersNotReadyUnderLock() : null;
}
