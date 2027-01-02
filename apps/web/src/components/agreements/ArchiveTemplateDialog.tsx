import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { getTemplateUsage, type TemplateUsage } from '../../lib/api/contractTemplates';

interface Props {
  /** The template that the question names; null keeps it closed. */
  template: { id: string; name: string } | null;
  onClose: () => void;
  onConfirm: (templateId: string) => void;
  children?: ReactNode;
}

type Usage = TemplateUsage | 'reading' | 'unknown';

/** Asks before an agreement template is archived, with what uses it. The API does
 *  not refuse a template that is in use, so this is the only place that says so:
 *  a use that could not be read is said to be unknown, never "0". */
export default function ArchiveTemplateDialog({ template, onClose, onConfirm, children }: Props) {
  const { t } = useTranslation('billing');
  const [usage, setUsage] = useState<Usage>('reading');
  const id = template?.id;

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setUsage('reading');
    void (async () => {
      let read: Usage = 'unknown';
      try {
        const res = await getTemplateUsage(id);
        const body = res.ok ? ((await res.json().catch(() => null)) as { data?: TemplateUsage } | null) : null;
        if (body?.data) read = body.data;
      } catch {
        // stays unknown, and the question says so
      }
      if (!cancelled) setUsage(read);
    })();
    return () => { cancelled = true; };
  }, [id]);

  const usedBy = usage === 'reading'
    ? t('agreements.templateEditor.archiveConfirm.usageReading')
    : usage === 'unknown'
      ? t('agreements.templateEditor.archiveConfirm.usageUnknown')
      : t('agreements.templateEditor.usage', { quotes: usage.quoteCount, signed: usage.signedCount });

  return (
    <ConfirmDialog
      open={template !== null}
      onClose={onClose}
      onConfirm={() => { if (template) onConfirm(template.id); }}
      title={t('agreements.templateEditor.archiveConfirm.title')}
      message={t('agreements.templateEditor.archiveConfirm.message', { name: template?.name ?? '' })}
      confirmLabel={t('agreements.templateEditor.archiveConfirm.confirm')}
      confirmDisabled={usage === 'reading'}
      confirmTestId="agreement-template-archive-confirm"
      dialogTestId="agreement-template-archive-confirm-dialog"
    >
      <p className="text-sm font-medium" aria-live="polite" data-testid="agreement-template-archive-usage">{usedBy}</p>
      {typeof usage === 'object' && (
        <p className="text-sm text-muted-foreground">{t('agreements.templateEditor.archiveConfirm.usageNotCounted')}</p>
      )}
      {children}
    </ConfirmDialog>
  );
}
