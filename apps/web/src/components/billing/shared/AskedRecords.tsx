import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';

/** In the question before a bulk action: every record it is about, also those ticked on another page of the list. */
export function AskedRecords({ records, testId }: {
  records: ReadonlyArray<{ id: string; name: string; org: string; detail: ReactNode }>;
  testId: string;
}) {
  const { t } = useTranslation('billing');
  return (
    <ul
      // It scrolls, so the keyboard has to reach it.
      tabIndex={0}
      aria-label={t('billingUi.askedRecords')}
      className="max-h-48 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
      data-testid={testId}
    >
      {records.map(({ id, name, org, detail }) => (
        <li key={id} className="flex items-baseline justify-between gap-3 max-sm:flex-wrap">
          {/* Drafts have no number: the whole name of the organization tells them apart. */}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-medium">{name}</span>
            <span className="text-muted-foreground"> · {org}</span>
          </span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{detail}</span>
        </li>
      ))}
    </ul>
  );
}
