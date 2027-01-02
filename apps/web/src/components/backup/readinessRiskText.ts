import type { TFunction } from 'i18next';
import { formatNumber } from '@/lib/i18n/format';

/** `count`, `days`, `minutes`: the number in the sentence of the server. A factor that was stored before these were sent has none. */
export type ReadinessRiskFactor = {
  code: string; severity: string; message?: string | null; count?: number | null; days?: number | null; minutes?: number | null;
};
type Numbers = { count: number; value: string };
type T = TFunction<'backup'>;

/** The risks that `readinessCalculator.ts` and `bareMetalReadinessEvidence.ts` name without a number. */
const PLAIN: ReadonlyMap<string, (t: T) => string> = new Map([
  ['no_verification_history', (t) => t('backup:backupVerificationTab.riskNoHistory')],
  ['restore_test_missing', (t) => t('backup:backupVerificationTab.riskRestoreTestMissing')],
  ['bare_metal_evidence_unavailable', (t) => t('backup:backupVerificationTab.riskBareMetalUnread')],
]);

/** Those with one, and the field that holds it. */
const NUMBERED: ReadonlyMap<string, readonly ['count' | 'days' | 'minutes', (t: T, numbers: Numbers) => string]> = new Map([
  ['recent_verification_failure', ['count', (t, n) => t('backup:backupVerificationTab.riskRecentFailure', n)]],
  ['stale_verification', ['days', (t, n) => t('backup:backupVerificationTab.riskStale', n)]],
  ['rto_above_target', ['minutes', (t, n) => t('backup:backupVerificationTab.riskRtoAboveTarget', n)]],
  ['bare_metal_recovery_failed', ['count', (t, n) => t('backup:backupVerificationTab.riskBareMetalEarlierFailed', n)]],
  ['bare_metal_rehearsal_stale', ['days', (t, n) => t('backup:backupVerificationTab.riskBareMetalStale', n)]],
  ['bare_metal_rto_above_target', ['minutes', (t, n) => t('backup:backupVerificationTab.riskBareMetalRtoAboveTarget', n)]],
]);

/**
 * A risk in the language of the person, with its number. Where the number was not sent, and for a code that
 * is not known here, everybody gets the sentence of the server: a text without the number would say less.
 */
export function readinessRiskText(factor: ReadinessRiskFactor, t: T): string {
  const { code, severity, message } = factor;
  // One code for two cases: only a failure of the latest rebuild is severe, and that one has no number.
  if (code === 'bare_metal_recovery_failed' && severity === 'high') return t('backup:backupVerificationTab.riskBareMetalLatestFailed');
  const plain = PLAIN.get(code);
  if (plain) return plain(t);
  const numbered = NUMBERED.get(code);
  const number = numbered && factor[numbered[0]];
  if (numbered && typeof number === 'number') return numbered[1](t, { count: number, value: formatNumber(number) });
  return message?.trim() || code.replace(/_/g, ' ');
}
