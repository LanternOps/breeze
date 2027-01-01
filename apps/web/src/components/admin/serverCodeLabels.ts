import type { TFunction } from 'i18next';

type T = TFunction<'admin'>;

/** The codes that the pages of platform administration know, and where their words stand. */
const WORDS = {
  trustState: 'trustQueue.trustStates',
  trustReason: 'trustQueue.autoReasons',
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

const AUTOMATIC = 'auto:';
/** Why a partner has its trust state: a code when the server decided, else the words that a person typed. */
export function trustReasonText(t: T, reason: string): string {
  if (!reason.startsWith(AUTOMATIC)) return reason;
  const code = reason.slice(AUTOMATIC.length);
  const words = codeLabel(t, 'trustReason', code);
  return words === code ? reason : words;
}
