import type { TFunction } from 'i18next';
import { i18n } from '@/lib/i18n';

type RiskFactor = { code: string; severity: string; message?: string | null };

/** The risks that `readinessCalculator.ts` and `bareMetalReadinessEvidence.ts` name. */
const TEXT: ReadonlyMap<string, (t: TFunction<'backup'>, severity: string) => string> = new Map([
  ['no_verification_history', (t) => t('backup:backupVerificationTab.riskNoHistory')],
  ['recent_verification_failure', (t) => t('backup:backupVerificationTab.riskRecentFailure')],
  ['stale_verification', (t) => t('backup:backupVerificationTab.riskStale')],
  ['rto_above_target', (t) => t('backup:backupVerificationTab.riskRtoAboveTarget')],
  ['restore_test_missing', (t) => t('backup:backupVerificationTab.riskRestoreTestMissing')],
  ['bare_metal_evidence_unavailable', (t) => t('backup:backupVerificationTab.riskBareMetalUnread')],
  // One code for two cases: only a failure of the latest rebuild is severe.
  ['bare_metal_recovery_failed', (t, severity) => (severity === 'high'
    ? t('backup:backupVerificationTab.riskBareMetalLatestFailed')
    : t('backup:backupVerificationTab.riskBareMetalEarlierFailed'))],
  ['bare_metal_rehearsal_stale', (t) => t('backup:backupVerificationTab.riskBareMetalStale')],
  ['bare_metal_rto_above_target', (t) => t('backup:backupVerificationTab.riskBareMetalRtoAboveTarget')],
]);

/**
 * A risk in the language of the person. The sentence of the server is English and holds a number
 * that stands nowhere else: a person who reads English gets it, and everybody does for a code that is not known here.
 */
export function readinessRiskText({ code, severity, message }: RiskFactor, t: TFunction<'backup'>): string {
  const sentence = message?.trim();
  if (sentence && i18n.language.startsWith('en')) return sentence;
  return TEXT.get(code)?.(t, severity) ?? (sentence || code.replace(/_/g, ' '));
}
