import { useTranslation } from 'react-i18next';
import { CHIP_TONE, SEVERITY_CHIP } from '../shared/chipTones';
import '@/lib/i18n';

const SEVERITY_BADGES: Record<string, { label: string; className: string }> = {
  critical: { label: 'critical', className: SEVERITY_CHIP.critical },
  high: { label: 'high', className: SEVERITY_CHIP.high },
  medium: { label: 'medium', className: SEVERITY_CHIP.medium },
  // Informational blue, not green: on a vulnerability page green reads
  // "resolved/good", and a Low CVE is still an open finding. Keeps the ramp
  // monotonic red → orange → yellow → sky.
  low: { label: 'low', className: SEVERITY_CHIP.low },
};

const NEUTRAL = CHIP_TONE.neutral;

export function SeverityBadge({ severity }: { severity: string | null }) {
  const { t } = useTranslation('vulnerabilities');
  const key = severity?.toLowerCase() ?? '';
  const badge = SEVERITY_BADGES[key];
  if (badge) {
    return (
      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${badge.className}`}>
        {t(/* i18n-dynamic */ `severityBadge.${badge.label}`)}{/* i18n-dynamic */}
      </span>
    );
  }
  if (severity) {
    // A vendor severity outside the ranked four (e.g. MSRC "Important"): show it as-is.
    return (
      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${NEUTRAL}`}>
        {severity}
      </span>
    );
  }
  // #9533: no NVD score published yet. "Unknown" read as Breeze not knowing —
  // and sat oddly next to a red KEV badge. Risk ordering already floors KEV
  // CVEs at 85 (vulnerabilityRiskScore.ts), so they still sort with High.
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${NEUTRAL}`}
      title={t('severityBadge.unscoredTitle')}
    >
      {t('severityBadge.unscored')}
    </span>
  );
}

export default SeverityBadge;
