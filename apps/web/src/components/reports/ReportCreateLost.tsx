import { useTranslation } from 'react-i18next';

/**
 * The request that makes a report got no answer: the report may exist or not.
 * The form cannot be sent again until the person has said that it does not.
 */
export function ReportCreateLost({ onContinue }: { onContinue: () => void }) {
  const { t } = useTranslation('reports');
  return (
    <div role="alert" data-testid="report-create-lost" className="space-y-3 rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
      <p>{t('reports.createLost.message')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <a href="/reports" target="_blank" rel="noopener noreferrer" className="font-medium underline">
          {t('reports.createLost.openList')}
        </a>
        <button
          type="button"
          data-testid="report-create-lost-continue"
          onClick={onContinue}
          className="rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
        >
          {t('reports.createLost.continue')}
        </button>
      </div>
    </div>
  );
}
