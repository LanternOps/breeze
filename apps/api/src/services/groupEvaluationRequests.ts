/**
 * One entry point for callers that hold a group of either owner kind (#13184
 * contract C3): a partner-owned group goes to the per-organization partner
 * queue, an org-owned group to the org-group evaluation queue. Both enqueue
 * before returning and reject when nothing was queued, so the caller can
 * answer for it (Refresh writes nothing, so there is no commit to wait for).
 */
import type Redis from 'ioredis';
import { schedulePartnerGroupEvaluation } from '../jobs/partnerGroupEvaluationJobs';
import { requestOrgGroupEvaluation, type OrgGroupEvaluationReason } from '../jobs/orgGroupEvaluationJobs';

export async function requestGroupEvaluation(
  group: { id: string; orgId: string | null },
  reason: OrgGroupEvaluationReason,
): Promise<void> {
  if (group.orgId === null) {
    await schedulePartnerGroupEvaluation(group.id, reason);
    return;
  }
  await requestOrgGroupEvaluation(group.id, reason);
}

/** One Refresh per group per window (#13184 contract C4). */
export const GROUP_REFRESH_WINDOW_SECONDS = 60;

/**
 * The longest Refresh waits for its enqueue. The queue connection retries a
 * lost Redis without limit, and the request holds its transaction meanwhile.
 * An enqueue abandoned here may still land later; it coalesces with the next.
 */
export const GROUP_REFRESH_ENQUEUE_TIMEOUT_MS = 5000;

export function groupRefreshKey(groupId: string): string {
  return `group-refresh:${groupId}`;
}

export type GroupRefreshOutcome =
  | { kind: 'queued' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'unavailable' };

export interface GroupRefreshDeps {
  redis: Pick<Redis, 'set' | 'ttl' | 'del'> | null;
  enqueue?: (group: { id: string; orgId: string | null }, reason: OrgGroupEvaluationReason) => Promise<void>;
}

/**
 * Claims the group's Refresh window and queues its evaluation. `unavailable`
 * when the window cannot be enforced (no Redis) or nothing was queued; the
 * window is released then, so the caller can try again.
 */
export async function queueGroupRefresh(
  group: { id: string; orgId: string | null },
  deps: GroupRefreshDeps,
): Promise<GroupRefreshOutcome> {
  const { redis } = deps;
  const enqueue = deps.enqueue ?? requestGroupEvaluation;
  if (!redis) return { kind: 'unavailable' };
  const key = groupRefreshKey(group.id);
  let claimed: string | null;
  try {
    claimed = await redis.set(key, '1', 'EX', GROUP_REFRESH_WINDOW_SECONDS, 'NX');
  } catch (error) {
    // The window cannot be enforced: fail closed, as with no Redis.
    console.error('[groups] refresh could not claim the refresh window', { groupId: group.id, error });
    return { kind: 'unavailable' };
  }
  if (claimed !== 'OK') {
    const ttl = await redis.ttl(key).catch(() => -1);
    return { kind: 'rate_limited', retryAfterSeconds: ttl > 0 ? ttl : GROUP_REFRESH_WINDOW_SECONDS };
  }
  try {
    await withEnqueueBound(enqueue(group, 'refresh'));
  } catch (error) {
    // Nothing was queued: release the window so the caller can try again.
    console.error('[groups] refresh could not queue the evaluation', { groupId: group.id, error });
    await redis.del(key).catch((releaseError: unknown) => {
      console.error('[groups] refresh could not release the refresh window', { groupId: group.id, error: releaseError });
    });
    return { kind: 'unavailable' };
  }
  return { kind: 'queued' };
}

async function withEnqueueBound(enqueued: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  enqueued.catch(() => undefined); // a late rejection after the bound has already been answered
  try {
    await Promise.race([
      enqueued,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`refresh enqueue timed out after ${GROUP_REFRESH_ENQUEUE_TIMEOUT_MS}ms`)),
          GROUP_REFRESH_ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
