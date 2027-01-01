import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useHashParam } from '@/lib/useHashParam';
import { fetchWithAuth } from '../../stores/auth';
import { rowsIn } from '../security/readListBody';
import HashLink from '../shared/HashLink';
import type { Scan } from './ScanDrawer';
import { outcomeOf } from './sensitiveDataView';
import { EmptyState, NoMatchState, ReadRegion, readBody, useRead } from '../shared/states';

/** The newest scans the endpoint gives in one answer. */
const SCANS_URL = '/sensitive-data/scans?limit=200';

/** The search found nothing: what was searched for and where, and one way out of the search and the filters. */
export function FindingsNoMatch({ onClearFilters }: { onClearFilters: () => void }) {
  const { t } = useTranslation('security');
  const search = useHashParam('q')[0].trim();
  if (!search) return <FindingsEmpty filtered onClearFilters={onClearFilters} />;
  return (
    <EmptyState
      title={t('common:stateParts.noMatch.titleFor', { object: t('common:stateParts.objects.findings') })}
      description={t('sensitiveDataFindingsTab.empty.searched', { search })}
      testId="sensitive-findings-no-search-match"
      action={(
        <button type="button" onClick={onClearFilters} className="inline-flex h-9 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted" data-testid="sensitive-findings-no-search-match-clear">
          {t('sensitiveDataFindingsTab.empty.clearSearch')}
        </button>
      )}
    />
  );
}

/**
 * Why there are no findings: a filter excludes them, nothing was scanned, no
 * scan has finished, the finished scans did not read everything, or they found nothing.
 * Only the last is good news.
 */
export default function FindingsEmpty({ filtered, onClearFilters }: { filtered: boolean; onClearFilters: () => void }) {
  const { t } = useTranslation('security');
  const scans = useRead(filtered ? null : SCANS_URL, async (url, signal) =>
    rowsIn((await readBody<{ data?: Array<Pick<Scan, 'status' | 'summary'>> }>(await fetchWithAuth(url, { signal }))).data));
  if (filtered) return <NoMatchState object={t('common:stateParts.objects.findings')} onClearFilters={onClearFilters} testId="sensitive-findings-no-match" />;
  return (
    <ReadRegion
      read={scans}
      label={t('sensitiveDataSensitiveDataPage.tabs.findings')}
      errorTitle={t('sensitiveDataFindingsTab.empty.scansUnknown')}
      layout="block"
      size="sm"
      testId="sensitive-findings-scans"
    >
      {(rows) => {
        const goToScans = (
          <HashLink
            hash="scans"
            data-testid="sensitive-findings-go-to-scans"
            className="inline-flex items-center rounded-md border px-3 text-sm font-medium hover:bg-muted"
          >
            {t('sensitiveDataFindingsTab.empty.goToScans')}
          </HashLink>
        );
        if (rows.length === 0) {
          return (
            <EmptyState
              title={t('sensitiveDataFindingsTab.empty.neverScannedTitle')}
              description={t('sensitiveDataFindingsTab.empty.neverScannedDescription')}
              testId="sensitive-findings-never-scanned"
              action={goToScans}
            />
          );
        }
        const finished = rows.filter((scan) => scan.status === 'completed');
        if (finished.length === 0) {
          return (
            <EmptyState
              title={t('sensitiveDataFindingsTab.empty.unfinishedTitle')}
              description={t('sensitiveDataFindingsTab.empty.unfinishedDescription')}
              testId="sensitive-findings-unfinished"
            />
          );
        }
        if (finished.some((scan) => outcomeOf(scan) !== 'nothing')) {
          return (
            <EmptyState
              title={t('sensitiveDataFindingsTab.empty.partlyTitle')}
              description={t('sensitiveDataFindingsTab.empty.partlyDescription')}
              testId="sensitive-findings-partly"
              action={goToScans}
            />
          );
        }
        return (
          <EmptyState
            title={t('sensitiveDataFindingsTab.empty.cleanTitle')}
            description={t('sensitiveDataFindingsTab.empty.cleanDescription')}
            testId="sensitive-findings-clean"
          />
        );
      }}
    </ReadRegion>
  );
}
