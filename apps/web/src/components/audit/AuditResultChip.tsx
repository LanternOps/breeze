import { useTranslation } from 'react-i18next';
import { Ban, CheckCircle2, XCircle, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { MissingValue } from '../shared/states/MissingValue';
import type { AuditActionResult } from './AuditLogDetail';

const RESULT_LOOK: Record<AuditActionResult, { icon: LucideIcon; className: string }> = {
  success: { icon: CheckCircle2, className: 'border-success/30 bg-success/15 text-success-ink' },
  failure: { icon: XCircle, className: 'border-destructive/30 bg-destructive/15 text-destructive-ink' },
  denied: { icon: Ban, className: 'border-warning/30 bg-warning/15 text-warning-ink' },
};

/** Whether the recorded action succeeded, failed or was denied. */
export function AuditResultChip({ result }: { result: AuditActionResult | undefined }) {
  const { t } = useTranslation('admin');
  const look = result ? RESULT_LOOK[result] : undefined;
  if (!result) return <MissingValue reason="notReported" />;
  if (!look) return <MissingValue reason="unknown" />;
  const labels: Record<AuditActionResult, string> = {
    success: t('audit.auditLogViewer.results.success'),
    failure: t('audit.auditLogViewer.results.failure'),
    denied: t('audit.auditLogViewer.results.denied'),
  };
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
