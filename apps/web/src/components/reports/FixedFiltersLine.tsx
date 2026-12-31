import { useTranslation } from 'react-i18next';
import { fixedFiltersOf, type BuilderReportType, type FixedFilter } from './builderReportConfig';

const OS_NAMES: Record<string, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'info']);

/** The filters set by a template or a script that limit this report, as one
 *  line. A stored filter that the report type never reads is not shown. */
export function FixedFiltersLine({ type, filters }: { type: BuilderReportType; filters: unknown }) {
  const { t } = useTranslation('reports');
  const describe = (filter: FixedFilter): string => {
    if (filter.key === 'includeManualAssets') return t('reports.reportBuilder.fixedFilters.noManualAssets');
    const values = filter.value;
    switch (filter.key) {
      case 'severity':
        return t('reports.reportBuilder.fixedFilters.severity', {
          values: values
            .map((value) => (SEVERITIES.has(value) ? t(/* i18n-dynamic */ `reports.reportBuilder.severityValues.${value}`) : value))
            .join(', '),
        });
      case 'osTypes':
        return t('reports.reportBuilder.fixedFilters.system', { values: values.map((value) => OS_NAMES[value] ?? value).join(', ') });
      case 'siteIds':
        return t('reports.reportBuilder.fixedFilters.sites', { count: values.length });
      case 'deviceIds':
        return t('reports.reportBuilder.fixedFilters.devices', { count: values.length });
    }
  };
  const limits = fixedFiltersOf(type, filters);
  if (limits.length === 0) return null;
  return (
    <p data-testid="report-fixed-filters" className="rounded-md border bg-muted/30 px-4 py-3 text-sm">
      {t('reports.reportBuilder.fixedFilters.line', { filters: limits.map(describe).join('; ') })}
    </p>
  );
}
