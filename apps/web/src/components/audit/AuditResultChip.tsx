import { useTranslation } from 'react-i18next';
import { Ban, CheckCircle2, Send, XCircle, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { MissingValue } from '../shared/states/MissingValue';
import type { AuditActionResult } from './AuditLogDetail';

const RESULT_LOOK: Record<AuditActionResult, { icon: LucideIcon; className: string }> = {
  success: { icon: CheckCircle2, className: 'border-success/30 bg-success/15 text-success-ink' },
  failure: { icon: XCircle, className: 'border-destructive/30 bg-destructive/15 text-destructive-ink' },
  denied: { icon: Ban, className: 'border-warning/30 bg-warning/15 text-warning-ink' },
  dispatched: { icon: Send, className: 'border-info/30 bg-info/15 text-foreground' },
};

/** The word for each result, for the chip and for the filter. */
export function useAuditResultLabels(): Record<AuditActionResult, string> {
  const { t } = useTranslation('admin');
  return {
    success: t('audit.auditLogViewer.results.success'),
    failure: t('audit.auditLogViewer.results.failure'),
    denied: t('audit.auditLogViewer.results.denied'),
    dispatched: t('audit.auditLogViewer.results.dispatched'),
  };
}

/** Whether the recorded action succeeded, failed, was denied, or was only sent so far. */
export function AuditResultChip({ result }: { result: AuditActionResult | undefined }) {
  const labels = useAuditResultLabels();
  const look = result ? RESULT_LOOK[result] : undefined;
  if (!result) return <MissingValue reason="notReported" />;
  if (!look) return <MissingValue reason="unknown" />;
  const Icon = look.icon;
  return (
    <span
      data-testid="audit-result"
      data-result={result}
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium',
        look.className,
      )}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {labels[result]}
    </span>
  );
}
