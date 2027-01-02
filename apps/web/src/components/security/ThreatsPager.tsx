import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

interface ThreatsPagerProps {
  page: number;
  totalPages: number;
  /** What the server counted for the filters. */
  total: number;
  onPageChange(page: number): void;
  testId: string;
}

/** The pager of the two threat lists; nothing while there is one page. */
export default function ThreatsPager({ page, totalPages, total, onPageChange, testId }: ThreatsPagerProps): JSX.Element | null {
  const { t } = useTranslation('security');
  if (totalPages <= 1) return null;
  return (
    <div className="flex items-center justify-between" data-testid={testId}>
      <p className="text-sm text-muted-foreground">
        {t('securityVulnerabilitiesPage.pageOfTotal', { page, totalPages, total })}
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          data-testid={`${testId}-previous`}
          className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
        >
          {t('securityVulnerabilitiesPage.previous')}
        </button>
        <button
          type="button"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
          data-testid={`${testId}-next`}
          className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
        >
          {t('securityVulnerabilitiesPage.next')}
        </button>
      </div>
    </div>
  );
}
