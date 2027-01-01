// Attaching several monitors to one configuration policy. The route takes one
// monitor and rewrites the policy's list with it, so they go one after the other.
import { i18n } from '@/lib/i18n';
import { formatNumber } from '../../lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';

/** Each is a request of its own, and the person waits for the last. */
export const MONITOR_ATTACH_MAX = 50;

export interface MonitorToAttach { id: string; name: string; orgId: string | null }
export type AttachTo =
  | { configPolicyId: string }
  | { createPolicyFor: { level: 'partner'; name?: string } | { level: string; targetId: string; name?: string } };

export interface AttachResult {
  attached: MonitorToAttach[];
  /** On the policy already, which is what was asked for. */
  unchanged: MonitorToAttach[];
  /** `gone`: the monitor was deleted, so asking again cannot help. */
  refused: Array<{ monitor: MonitorToAttach; reason: string; gone: boolean }>;
  /** Left when the run stopped. */
  notSent: MonitorToAttach[];
  /** Owned by whom the monitor that created it belongs to. */
  created?: { id: string; orgId: string | null };
  policyGone: boolean;
  /** Something may have changed that the page does not show yet. */
  readAgain: boolean;
}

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
  // The dialog says it for all of them together.
  suppressErrorToast: () => true,
});

/** 404 answers for the monitor and for the policy, and only the text tells them apart. */
const MONITOR_GONE = 'Monitor not found';
/** No answer of Breeze itself: the request may have been carried out all the same. */
const NO_ANSWER = [0, 502, 503, 504];
/** No permission, no policy, too many requests, no answer: the next one would fail the same way. */
const STOPS = [...NO_ANSWER, 403, 404, 429];

/**
 * Attaches them in turn and says what became of each. Throws only when the
 * session ended. `stopped` is asked before each request.
 */
export async function attachMonitors(
  monitors: readonly MonitorToAttach[],
  to: AttachTo,
  { onProgress, stopped }: { onProgress?(done: number): void; stopped?(): boolean } = {},
): Promise<AttachResult> {
  const result: AttachResult = { attached: [], unchanged: [], refused: [], notSent: [], policyGone: false, readAgain: false };
  let target = to;
  let halted = false;
  let done = 0;
  for (const monitor of monitors) {
    if (halted || stopped?.()) {
      result.notSent.push(monitor);
      continue;
    }
    const creating = 'createPolicyFor' in target;
    const created = (id: unknown): boolean => {
      if (!creating || typeof id !== 'string') return false;
      result.created = { id, orgId: monitor.orgId };
      target = { configPolicyId: id };
      return true;
    };
    try {
      const answer = await attachOne(monitor, target);
      result.attached.push(monitor);
      result.readAgain = true;
      // Without its id the rest would each create a policy of their own.
      if (creating && !created(answer?.data?.configPolicyId)) halted = true;
    } catch (err) {
      const status = err instanceof ActionError ? err.status : 0;
      if (status === 401) throw err;
      if (status === 409) {
        result.unchanged.push(monitor);
      } else {
        const body = (err instanceof ActionError ? err.body : null) as { error?: unknown; configPolicyId?: unknown } | null;
        const gone = status === 404 && body?.error === MONITOR_GONE;
        // The policy can be there although it did not take the monitor it was created for.
        const policyMade = created(body?.configPolicyId);
        if (status === 404 && !gone) result.policyGone = true;
        if (gone || policyMade || status === 0 || status >= 500) result.readAgain = true;
        halted = !gone && (STOPS.includes(status) || (creating && !policyMade));
        result.refused.push({ monitor, gone, reason: reasonOf(err, status, gone, creating) });
      }
    }
    onProgress?.(++done);
  }
  return result;
}

function reasonOf(err: unknown, status: number, gone: boolean, creating: boolean): string {
  if (gone) return i18n.t('monitoring:deploy.report.monitorGone');
  if (status === 404) return i18n.t('monitoring:deploy.report.policyGone');
  if (creating && (status === 0 || status >= 500)) return i18n.t('monitoring:deploy.report.noAnswerNew');
  if (NO_ANSWER.includes(status)) return i18n.t('monitoring:deploy.report.noAnswer');
  return (err as ActionError).message;
}

const namesOf = (monitors: readonly MonitorToAttach[]) => monitors.map(({ name }) => name).join(', ');

/** The result in words: how many were attached and to what, then who was left out and why. */
export function attachReport(result: AttachResult, policy: string): { headline: string; lines: string[] } {
  const { attached, unchanged, refused, notSent } = result;
  const total = attached.length + unchanged.length + refused.length + notSent.length;
  const headline = attached.length === 0
    ? i18n.t('monitoring:deploy.report.none')
    : attached.length === total
      ? i18n.t('monitoring:deploy.attachedCount', { count: total, formatted: formatNumber(total), policy })
      : i18n.t('monitoring:deploy.report.some', { attached: formatNumber(attached.length), total: formatNumber(total), policy });
  const byReason = new Map<string, MonitorToAttach[]>();
  for (const { monitor, reason } of refused) byReason.set(reason, [...(byReason.get(reason) ?? []), monitor]);
  return {
    headline,
    lines: [
      ...(attached.length === 0 && result.created ? [i18n.t('monitoring:deploy.report.created', { policy })] : []),
      ...[...byReason].map(([reason, monitors]) => `${namesOf(monitors)}: ${reason}`),
      ...(notSent.length > 0 ? [i18n.t('monitoring:deploy.report.notSent', { names: namesOf(notSent) })] : []),
      ...(unchanged.length > 0 ? [i18n.t('monitoring:deploy.report.before', { names: namesOf(unchanged) })] : []),
    ],
  };
}
