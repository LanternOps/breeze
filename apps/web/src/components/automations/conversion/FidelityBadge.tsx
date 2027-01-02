import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowConversionFidelity, FlowConversionFinding } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { CHIP_TONE } from '../../shared/chipTones';

const TONE: Record<FlowConversionFidelity, string> = {
  exact: CHIP_TONE.success,
  needs_review: CHIP_TONE.warning,
  unconvertible: CHIP_TONE.danger,
};

/**
 * "Move to Flows" fidelity (#5221 W06, plan Decision 10): Exact, Needs review,
 * or Can't move yet — the last always names its first blocker in words, never
 * a code.
 */
export function FidelityBadge({
  fidelity,
  findings = [],
}: {
  fidelity: FlowConversionFidelity;
  findings?: readonly FlowConversionFinding[];
}) {
  const { t } = useTranslation('flows');
  const blocker = fidelity === 'unconvertible' ? findings.find((f) => f.severity === 'blocker') : undefined;
  return (
    <span
      data-testid="conversion-fidelity-badge"
      data-fidelity={fidelity}
      className={cn('inline-flex max-w-xs items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium', TONE[fidelity])}
    >
      {blocker ? (
        <span className="truncate" data-testid="conversion-fidelity-blocker">
          {t('conversion.fidelityBlocked', {
            blocker: t(/* i18n-dynamic */ `conversion.finding.${blocker.code}.title`),
            interpolation: { escapeValue: false },
          })}
        </span>
      ) : (
        <span className="min-w-0">{t(/* i18n-dynamic */ `conversion.fidelity.${fidelity}`)}</span>
      )}
    </span>
  );
}
