import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { FilterSelect } from '../shared/FilterSelect';
import CisComplianceRow from './CisComplianceRow';
import { CisListSearch, CisListView } from './CisListView';
import type { ComplianceEntry } from './types';
import { CIS_FILTERS, OS_TYPES, useCisList } from './useCisList';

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

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="cis-compliance-tab">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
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
