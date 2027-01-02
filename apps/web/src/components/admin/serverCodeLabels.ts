import type { TFunction } from 'i18next';

type T = TFunction<'admin'>;

/** The codes that the pages of platform administration know, and where their words stand. */
const WORDS = {
  trustState: 'trustQueue.trustStates',
  trustReason: 'trustQueue.autoReasons',
  adminReason: 'trustQueue.adminReasons',
  accountState: 'trustQueue.accountStates',
  ipClass: 'trustQueue.ipClasses',
  blocker: 'trustQueue.blockers',
  matchedAxis: 'trustQueue.evidence.axes',
  classifierOrigin: 'trustQueue.classifier.origins',
  domainStatus: 'sendingDomainsAdmin.statuses',
  domainStatusReason: 'sendingDomainsAdmin.statusReasons',
} as const;

/** A code of the server in the language of the person. One that is not known is shown as the server sent it. */
export const codeLabel = (t: T, kind: keyof typeof WORDS, code: string): string =>
  t(/* i18n-dynamic */ `admin:admin.${WORDS[kind]}.${code}`, { defaultValue: code });

/** The state of a sending domain, with its reason when there is one. */
export const domainStateLabel = (t: T, status: string, reason?: string | null): string =>
  codeLabel(t, 'domainStatus', status) + (reason ? ` (${codeLabel(t, 'domainStatusReason', reason)})` : '');

/** What the server keeps as the reason after a platform administrator's own action. What they typed is not in its answer. */
export const ADMIN_REASON = { restrict: 'admin:restrict', restore: 'admin:fraud_flag_restore' } as const;

/** Who decided, by the first part of a reason's code. */
const DECIDED_BY = [['auto:', 'trustReason'], ['admin:', 'adminReason']] as const;
/** Why a partner has its trust state. A code that is not known, and words without one, stay as they are. */
export function trustReasonText(t: T, reason: string): string {
  const by = DECIDED_BY.find(([prefix]) => reason.startsWith(prefix));
  if (!by) return reason;
  const code = reason.slice(by[0].length);
  const words = codeLabel(t, by[1], code);
  return words === code ? reason : words;
}

/** How the class of a sign-up's address was found. */
export function ipSourceLabel(t: T, ipClass: string, source: string | null | undefined): string {
  if (!source) return t('admin:admin.trustQueue.ipSources.notRecorded');
  if (source === 'offline') return ipClass === 'unknown' ? t('admin:admin.trustQueue.ipSources.nothingFound') : t('admin:admin.trustQueue.ipSources.baseline');
  if (source === 'offline-partial') return t('admin:admin.trustQueue.ipSources.torOnly');
  if (source === 'none') return t('admin:admin.trustQueue.ipSources.privateAddress');
  return source;
}

/** What a suspension could not end. The server says it beside its yes; beside `partial_suspend` it leaves out the remote sessions. */
export type SuspendLeftovers = { billingCancelFailed?: boolean; billingCheckoutsCloseFailed?: boolean; remoteSessionTeardownFailures?: number };

/** What is left to do after a suspension, in one message. Null when nothing is. */
export function suspendLeftoversText(t: T, name: string, left: SuspendLeftovers | null | undefined): string | null {
  const sessions = left?.remoteSessionTeardownFailures ?? 0;
  const parts = [
    left?.billingCancelFailed && t('admin:admin.trustQueue.leftovers.subscription'),
    left?.billingCheckoutsCloseFailed && t('admin:admin.trustQueue.leftovers.checkouts'),
    sessions > 0 && t('admin:admin.trustQueue.leftovers.sessions', { count: sessions }),
  ].filter(Boolean);
  return parts.length > 0 ? t('admin:admin.trustQueue.leftovers.message', { name, rest: parts.join(' ') }) : null;
}
