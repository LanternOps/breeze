import { useTranslation } from 'react-i18next';
import { TriangleAlert } from 'lucide-react';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import { cn } from '@/lib/utils';
import type { AuditCorrection } from './AuditLogDetail';

/** On a correcting entry: the entry it corrects, and how that entry's request ended. */
export type AuditCorrects = { id: string; action: string; outcome: AuditCorrection['outcome'] };

/** Both directions, as the API sends them on an audit entry. An older server sends neither. */
export type AuditCorrectionFields = {
  correction?: AuditCorrection | null;
  corrects?: AuditCorrects | null;
};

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
      <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span aria-hidden={sentence ? 'true' : undefined}>{text.label(outcome)}</span>
      {sentence && <span className="sr-only">{sentence}</span>}
    </span>
  );
}

/** On a correcting entry: which entry it corrects. Stands where another row would say how it ended. */
export function AuditCorrectsNote({ corrects, className }: { corrects: AuditCorrects; className?: string }) {
  const { t } = useTranslation('admin');
  const formatAuditAction = useAuditActionFormatter();
  return (
    <p data-testid="audit-corrects-note" className={cn('wrap-break-word text-xs font-medium text-warning-ink', className)}>
      {t('audit.correction.correctsAction', { action: formatAuditAction(corrects.action) })}
    </p>
  );
}
