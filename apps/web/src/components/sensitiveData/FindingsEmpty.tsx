import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { rowsIn } from '../security/readListBody';
import HashLink from '../shared/HashLink';
import { EmptyState, NoMatchState, ReadRegion, readBody, useRead } from '../shared/states';

/** The newest scans the endpoint gives in one answer. */
const SCANS_URL = '/sensitive-data/scans?limit=200';

/**
 * Why there are no findings: a filter excludes them, nothing was scanned, no
 * scan has finished, or the finished scans found nothing. Only the last is good news.
 */
export default function FindingsEmpty({ filtered, onClearFilters }: { filtered: boolean; onClearFilters: () => void }) {
  const { t } = useTranslation('security');
  const scans = useRead(filtered ? null : SCANS_URL, async (url, signal) =>
    rowsIn((await readBody<{ data?: Array<{ status: string }> }>(await fetchWithAuth(url, { signal }))).data));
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
        if (rows.length === 0) {
          return (
            <EmptyState
              title={t('sensitiveDataFindingsTab.empty.neverScannedTitle')}
              description={t('sensitiveDataFindingsTab.empty.neverScannedDescription')}
              testId="sensitive-findings-never-scanned"
              action={
                <HashLink
                  hash="scans"
                  data-testid="sensitive-findings-go-to-scans"
                  className="inline-flex items-center rounded-md border px-3 text-sm font-medium hover:bg-muted"
                >
                  {t('sensitiveDataFindingsTab.empty.goToScans')}
                </HashLink>
              }
            />
          );
        }
        if (!rows.some((scan) => scan.status === 'completed')) {
          return (
            <EmptyState
              title={t('sensitiveDataFindingsTab.empty.unfinishedTitle')}
              description={t('sensitiveDataFindingsTab.empty.unfinishedDescription')}
              testId="sensitive-findings-unfinished"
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
