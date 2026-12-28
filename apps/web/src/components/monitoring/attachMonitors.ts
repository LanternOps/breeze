// Attaching several monitors to one configuration policy. The route takes one
// monitor and rewrites the policy's list with it, so they go one after the other.
import { i18n } from '@/lib/i18n';
import { formatNumber } from '../../lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { showBulkResult } from '../shared/list/bulkResultToast';
import { showToast } from '../shared/Toast';

/** Each is a request of its own, and the person waits for the last. */
export const MONITOR_ATTACH_MAX = 50;

export interface MonitorToAttach { id: string; name: string; orgId: string | null }
export type AttachTo =
  | { configPolicyId: string }
  | { createPolicyFor: { level: string; targetId: string; name?: string } };

type Refusal = 'MONITOR_NOT_ATTACHABLE';

/** The policy's monitors come from a shared feature policy, so attaching here would write beside it. Unknown is no: the server decides. */
export async function isLinkedToFeaturePolicy(configPolicyId: string): Promise<boolean> {
  try {
    const response = await fetchWithAuth(`/configuration-policies/${configPolicyId}/features`);
    if (!response.ok) return false;
    const links = ((await response.json())?.data ?? []) as Array<{ featureType: string; featurePolicyId?: string | null }>;
    return Array.isArray(links) && links.some((link) => link.featureType === 'monitors' && Boolean(link.featurePolicyId));
  } catch {
    return false;
  }
}

const attachOne = (monitor: MonitorToAttach, to: AttachTo) => runAction<{ data?: { configPolicyId?: string } }>({
  request: () => fetchWithAuth(`/monitor-definitions/${monitor.id}/attachments`, { method: 'POST', body: JSON.stringify(to) }),
  errorFallback: i18n.t('monitoring:deploy.errors.attach'),
  onUnauthorized: () => void navigateTo('/login', { replace: true }),
  // One toast for all of them follows.
  suppressErrorToast: () => true,
});

/**
 * Says in one toast what was attached and what was not. Answers how many are
 * now on the policy. A policy that has to be created first and cannot be
 * throws: there is nothing to attach the others to.
 */
export async function attachMonitors(monitors: readonly MonitorToAttach[], to: AttachTo): Promise<number> {
  const results: Array<{ id: string; outcome: 'succeeded' | 'unchanged' | 'skipped' | 'failed'; code?: Refusal }> = [];
  let target = to;
  for (const { id, ...rest } of monitors) {
    try {
      const answer = await attachOne({ id, ...rest }, target);
      if ('createPolicyFor' in target) {
        const created = answer?.data?.configPolicyId;
        if (!created) throw new Error(i18n.t('monitoring:deploy.errors.attach'));
        target = { configPolicyId: created };
      }
      results.push({ id, outcome: 'succeeded' });
    } catch (err) {
      if ('createPolicyFor' in target || !(err instanceof ActionError) || err.status === 401) throw err;
      const refused = err.code === 'MONITOR_NOT_ATTACHABLE' || err.message === 'MONITOR_NOT_ATTACHABLE'
        || (err.body as { error?: unknown } | undefined)?.error === 'MONITOR_NOT_ATTACHABLE';
      // 409: it was on the policy already, which is what was asked for.
      if (err.status === 409) results.push({ id, outcome: 'unchanged' });
      else results.push(refused ? { id, outcome: 'skipped', code: 'MONITOR_NOT_ATTACHABLE' } : { id, outcome: 'failed' });
    }
  }
  const count = (outcome: string) => results.filter((result) => result.outcome === outcome).length;
  const succeeded = count('succeeded');
  if (succeeded === monitors.length) {
    showToast({ type: 'success', message: i18n.t('monitoring:deploy.attachedCount', { count: succeeded, formatted: formatNumber(succeeded) }) });
    return succeeded;
  }
  showBulkResult<Refusal>({
    total: results.length, succeeded, unchanged: count('unchanged'), skipped: count('skipped'), failed: count('failed'),
    skippedReasons: { MONITOR_NOT_ATTACHABLE: count('skipped') }, results,
  }, { MONITOR_NOT_ATTACHABLE: i18n.t('monitoring:deploy.errors.notAttachableShort') }, { nameOf: (id) => monitors.find((monitor) => monitor.id === id)?.name });
  return succeeded + count('unchanged');
}
