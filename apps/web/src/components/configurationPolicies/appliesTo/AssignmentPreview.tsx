import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import type { RowPreview } from './useAssignmentPreview';

// The count under an applies-to row (#8957): how many devices the row reaches as
// the Devices list counts them, linked to that list. Never a 0 for a count that
// could not be read.

const LINK = 'font-medium text-primary-ink underline underline-offset-2';

export default function AssignmentPreview({ preview, rowKey }: { preview: RowPreview | undefined; rowKey: string }) {
  const { t } = useTranslation('policies');
  if (!preview) return null;

  if (preview.state === 'counting') {
    return (
      <div className="mt-1 text-xs text-muted-foreground">
        <span data-testid={`applies-to-row-count-${rowKey}`}>{t('configurationPolicies.appliesToPanel.counting')}</span>
      </div>
    );
  }
  if (preview.state === 'unavailable') {
    return (
      <div className="mt-1 text-xs text-muted-foreground">
        <span data-testid={`applies-to-row-count-${rowKey}`}>{t('configurationPolicies.appliesToPanel.preview.unavailable')}</span>
      </div>
    );
  }

  const { admitted } = preview;
  return (
    <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
      <p>
        <a
          href={preview.href}
          data-testid={`applies-to-row-count-${rowKey}`}
          title={t('configurationPolicies.appliesToPanel.preview.differsFromReach')}
          className={LINK}
        >
          {t('configurationPolicies.appliesToPanel.preview.devices', { count: preview.count, formatted: formatNumber(preview.count) })}
          {preview.inOrganization !== null &&
            ` ${t('configurationPolicies.appliesToPanel.preview.inOrganization', { organization: preview.inOrganization })}`}
        </a>
        {preview.evaluating && (
          <span data-testid={`applies-to-row-evaluating-${rowKey}`} className="ml-2">
            {t('configurationPolicies.appliesToPanel.preview.evaluating')}
          </span>
        )}
      </p>
      {admitted === null && (
        <p data-testid={`applies-to-row-admitted-${rowKey}`}>
          {t('configurationPolicies.appliesToPanel.preview.admittedUnknown')}
        </p>
      )}
      {admitted && (
        <>
          <p>
            <a href={admitted.admittedHref} data-testid={`applies-to-row-admitted-${rowKey}`} className={LINK}>
              {admitted.groupWide
                ? t('configurationPolicies.appliesToPanel.preview.admittedInGroup', { count: admitted.admitted })
                : t('configurationPolicies.appliesToPanel.preview.admitted', { count: admitted.admitted })}
            </a>
          </p>
          {admitted.removalProposed > 0 && (
            <p>
              <a href={admitted.removalHref} data-testid={`applies-to-row-removal-${rowKey}`} className={LINK}>
                {t('configurationPolicies.appliesToPanel.preview.removalProposed', { count: admitted.removalProposed })}
              </a>
            </p>
          )}
        </>
      )}
    </div>
  );
}
