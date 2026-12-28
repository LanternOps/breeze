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
  friendly: (code) => (code === 'MONITOR_NOT_ATTACHABLE' ? i18n.t('monitoring:deploy.errors.notAttachableShort') : undefined),
  onUnauthorized: () => void navigateTo('/login', { replace: true }),
  // One toast for all of them follows.
  suppressErrorToast: () => true,
});

/**
 * Says in one toast what was attached, and what was not with the server's
 * reason. Throws when nothing was attached, for the dialog that is still open
 * to say why: the policy could not be created, or takes none of them.
 */
export async function attachMonitors(monitors: readonly MonitorToAttach[], to: AttachTo): Promise<void> {
  const results: Array<{ id: string; outcome: 'succeeded' | 'unchanged' | 'skipped' | 'failed'; code?: string }> = [];
  let target = to;
  let refused: unknown;
  for (const monitor of monitors) {
    try {
      const answer = await attachOne(monitor, target);
      if ('createPolicyFor' in target) {
        const created = answer?.data?.configPolicyId;
        if (!created) throw new Error(i18n.t('monitoring:deploy.errors.attach'));
        target = { configPolicyId: created };
      }
      results.push({ id: monitor.id, outcome: 'succeeded' });
    } catch (err) {
      const status = err instanceof ActionError ? err.status : 0;
      if ('createPolicyFor' in target || status === 401) throw err;
      refused ??= err;
      // 409: it was on the policy already, which is what was asked for.
      if (status === 409) results.push({ id: monitor.id, outcome: 'unchanged' });
      else if (status >= 400 && status < 500) results.push({ id: monitor.id, outcome: 'skipped', code: (err as ActionError).message });
      else results.push({ id: monitor.id, outcome: 'failed' });
      // The person may not change this policy: the next one would be refused for the same reason.
      if (status === 403) break;
    }
  }
  // Those that were not sent any more.
  for (const { id } of monitors.slice(results.length)) results.push({ id, outcome: 'failed' });

  const count = (outcome: string) => results.filter((result) => result.outcome === outcome).length;
  const succeeded = count('succeeded');
  const unchanged = count('unchanged');
  if (succeeded + unchanged === 0) throw refused;
  if (succeeded === monitors.length) {
    showToast({ type: 'success', message: i18n.t('monitoring:deploy.attachedCount', { count: succeeded, formatted: formatNumber(succeeded) }) });
    return;
  }
  const skippedReasons: Record<string, number> = {};
  for (const { code } of results) if (code) skippedReasons[code] = (skippedReasons[code] ?? 0) + 1;
  showBulkResult<string>(
    { total: results.length, succeeded, unchanged, skipped: count('skipped'), failed: count('failed'), skippedReasons, results },
    // The server's own sentence is the reason, and its key.
    Object.fromEntries(Object.keys(skippedReasons).map((reason) => [reason, reason])),
    { nameOf: (id) => monitors.find((monitor) => monitor.id === id)?.name },
  );
}
