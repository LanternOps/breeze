import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { FilterSelect } from '../shared/FilterSelect';
import CisComplianceRow from './CisComplianceRow';
import { CisListSearch, CisListView } from './CisListView';
import type { Baseline, ComplianceEntry } from './types';
import { CIS_FILTERS, OS_TYPES, SCORE_BAND_NAMES, useCisBaselines, useCisList } from './useCisList';

interface CisComplianceTabProps {
  refreshKey: number;
}

export default function CisComplianceTab({ refreshKey }: CisComplianceTabProps) {
  const { t } = useTranslation('security');
  const list = useCisList<ComplianceEntry, typeof CIS_FILTERS.compliance>({
    path: '/cis/compliance',
    filters: CIS_FILTERS.compliance,
    // The lowest score first, over all rows.
    sort: 'score',
    refreshKey,
  });

  const baselines = useCisBaselines(refreshKey);
  const { baselineId } = list.view.filters;
  // A link can name a baseline that is not in the list, or not yet.
  const unlisted = baselineId !== undefined && !baselines.data?.some((baseline) => baseline.id === baselineId);

  // Baselines of two organizations can have the same name.
  const { scope } = useOrgScope();
  const organizations = useOrgStore((s) => s.organizations);
  const optionName = ({ name, orgId }: Baseline) => {
    if (scope !== 'all') return name;
    const owner = orgId === null ? t('cisHardeningCisBaselinesTab.badges.allOrgs') : organizations.find((org) => org.id === orgId)?.name;
    return owner ? `${name} (${owner})` : name;
  };

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="cis-compliance-tab">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
        <CisListSearch list={list} scope={t('cisHardeningCisComplianceTab.searchPlaceholder')} testId="cis-compliance" />
        <FilterSelect
          label={t('cisHardeningCisComplianceTab.osFilterLabel')}
          value={list.view.filters.osType ?? 'all'}
          onChange={(e) => list.view.setFilter('osType', OS_TYPES.find((os) => os === e.target.value))}
          className="h-10"
        >
          <option value="all">{t('cisHardeningCisComplianceTab.os.all')}</option>
          <option value="windows">{t('cisHardeningCisComplianceTab.os.windows')}</option>
          <option value="macos">{t('cisHardeningCisComplianceTab.os.macos')}</option>
          <option value="linux">{t('cisHardeningCisComplianceTab.os.linux')}</option>
        </FilterSelect>
        <FilterSelect
          label={t('cisHardeningCisComplianceTab.table.baseline')}
          value={baselineId ?? 'all'}
          onChange={(e) => list.view.setFilter('baselineId', e.target.value === 'all' ? undefined : e.target.value)}
          className="h-10 sm:max-w-64"
          data-testid="cis-compliance-filter-baseline"
        >
          <option value="all">{t('cisHardeningCisComplianceTab.baselineFilter.all')}</option>
          {unlisted && (
            <option value={baselineId}>
              {baselines.loading ? t('cisHardeningCisBaselinesTab.loading') : t('cisHardeningCisComplianceTab.baselineFilter.unlisted')}
            </option>
          )}
          {baselines.data?.map((baseline) => <option key={baseline.id} value={baseline.id}>{optionName(baseline)}</option>)}
          {baselines.error && <option value="failed" disabled>{t('cisHardeningCisComplianceTab.baselineFilter.failed')}</option>}
        </FilterSelect>
        <FilterSelect
          label={t('cisHardeningCisComplianceTab.table.score')}
          value={list.view.filters.score ?? 'all'}
          onChange={(e) => list.view.setFilter('score', SCORE_BAND_NAMES.find((band) => band === e.target.value))}
          className="h-10"
          data-testid="cis-compliance-filter-score"
        >
          <option value="all">{t('cisHardeningCisComplianceTab.scoreFilter.all')}</option>
          <option value="low">{t('cisHardeningCisComplianceTab.scoreFilter.low')}</option>
          <option value="medium">{t('cisHardeningCisComplianceTab.scoreFilter.medium')}</option>
          <option value="high">{t('cisHardeningCisComplianceTab.scoreFilter.high')}</option>
        </FilterSelect>
      </div>

      <CisListView
        list={list}
        object={t('common:stateParts.objects.devices')}
        label={t('cisHardeningCisHardeningPage.tabs.compliance')}
        loadingLabel={t('cisHardeningCisComplianceTab.loading')}
        emptyText={t('cisHardeningCisComplianceTab.empty')}
        columnCount={7}
        testId="cis-compliance"
        head={
          <>
            <th className="w-8 px-4 py-3" />
            <th className="px-4 py-3">{t('cisHardeningCisComplianceTab.table.device')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisComplianceTab.table.baseline')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisComplianceTab.table.os')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisComplianceTab.table.score')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisComplianceTab.table.failedChecks')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisComplianceTab.table.lastScanned')}</th>
          </>
        }
      >
        {(entry) => <CisComplianceRow key={entry.result.id} entry={entry} />}
      </CisListView>
    </div>
  );
}
