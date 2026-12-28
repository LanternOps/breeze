import { useTranslation } from 'react-i18next';
import { TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { AuditCorrection } from './AuditLogDetail';

/** The words for an entry that a later entry corrects. They speak of the request, never of the action. */
export function useAuditCorrectionText() {
  const { t } = useTranslation('admin');
  return {
    label: (outcome: AuditCorrection['outcome']): string =>
      outcome === 'unknown' ? t('audit.correction.unknown') : t('audit.correction.notSaved'),
    sentence: ({ outcome, part }: AuditCorrection): string => {
      if (outcome === 'unknown') return t('audit.correction.unknownSentence');
      return part === 'savepoint' ? t('audit.correction.partNotSavedSentence') : t('audit.correction.notSavedSentence');
    },
  };
}

/** The short label. With a `sentence`, screen readers get the sentence in its place. */
export function AuditCorrectionMark({ outcome, sentence, className }: {
  outcome: AuditCorrection['outcome'];
  sentence?: string;
  className?: string;
}) {
  const text = useAuditCorrectionText();
  return (
    <span
      data-testid="audit-correction-mark"
      data-outcome={outcome}
      title={sentence}
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-warning/30 bg-warning/15 px-2.5 py-1 text-xs font-medium text-warning-ink',
        className,
      )}
    >
      <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />
      <span aria-hidden={sentence ? 'true' : undefined}>{text.label(outcome)}</span>
      {sentence && <span className="sr-only">{sentence}</span>}
    </span>
  );
}
