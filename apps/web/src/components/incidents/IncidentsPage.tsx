import { useTranslation } from 'react-i18next';
import MaturityBadge from '../shared/MaturityBadge';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { edrProviderLabel } from '@/lib/edrProviders';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { EmptyState } from '../shared/EmptyState';
import { NoMatchState, ReadRegion } from '../shared/states';
import { readListBody, rowsIn } from '../security/readListBody';
import { useListPaging } from '../security/useListPaging';
import { useListRead } from '../security/useListRead';
import { encodeScansHash } from '../security/scansHash';
import { MissingValue } from '../shared/states/MissingValue';
import { IncidentDeviceLink } from './IncidentDeviceLink';
import { useDeviceNames } from './useDeviceNames';

type IncidentSeverity = 'p1' | 'p2' | 'p3' | 'p4';
type IncidentStatus = 'detected' | 'analyzing' | 'contained' | 'recovering' | 'closed';
type IncidentKind = 'tracked' | 'finding';
// Built-ins plus any EDR-framework provider key (e.g. 'bitdefender'). Never index
// the maps below directly: use sourceLabel()/sourceBadgeClass() so an unknown key
// cannot render blank.
type IncidentSource = 'breeze' | 'huntress' | 's1' | (string & {});
type FeedFilter = '' | IncidentKind;

interface IncidentFeedRow {
  kind: IncidentKind;
  source: IncidentSource;
  sourceId: string;
  title: string;
  severity: IncidentSeverity;
  edrStatus: string | null;
  status: string | null;
  /** The device of a finding; for a tracked incident only the first affected one. */
  deviceId: string | null;
  detectedAt: string;
  trackedIncidentId: string | null;
  linkOut: string | null;
  /** A Huntress/S1 finding synced from an integration that is now disconnected (#12726). */
  integrationDisconnected?: boolean;
}

interface Pagination {
  page: number;
  limit: number;
  total: number;
}

const severityColors: Record<IncidentSeverity, string> = {
  p1: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
  p2: 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300',
  p3: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
  p4: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
};

const sourceLabels: Record<string, string> = {
  breeze: 'Breeze',
  huntress: 'Huntress',
  s1: 'SentinelOne',
  windows_defender: 'Microsoft Defender',
};

const sourceBadge: Record<string, string> = {
  breeze: 'bg-gray-100 text-gray-800 dark:bg-gray-700/40 dark:text-gray-200',
  huntress: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
  s1: 'bg-violet-100 text-violet-800 dark:bg-violet-900/30 dark:text-violet-300',
  windows_defender: 'bg-sky-100 text-sky-800 dark:bg-sky-900/30 dark:text-sky-300',
};

const fallbackSourceBadge = 'bg-slate-100 text-slate-800 dark:bg-slate-700/40 dark:text-slate-200';

function hasOwn(map: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function sourceBadgeClass(source: IncidentSource): string {
  return hasOwn(sourceBadge, source) ? sourceBadge[source] : fallbackSourceBadge;
}

const statusColors: Record<IncidentStatus, string> = {
  detected: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
  analyzing: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
  contained: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
  recovering: 'bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300',
  closed: 'bg-gray-100 text-gray-800 dark:bg-gray-700/30 dark:text-gray-300',
};

const fallbackStatusBadge = 'bg-gray-100 text-gray-800 dark:bg-gray-700/40 dark:text-gray-200';

const NO_ROWS: IncidentFeedRow[] = [];

interface FeedView { kind: FeedFilter; page: number }

const FIRST_VIEW: FeedView = { kind: '', page: 1 };

function parseFeedHash(hash: string): FeedView {
  const { params } = parseHashGrammar(hash, []);
  const kind = params.kind?.[0];
  const page = Number(params.page?.[0]);
  return {
    kind: kind === 'tracked' || kind === 'finding' ? kind : '',
    page: Number.isSafeInteger(page) && page > 1 ? page : 1,
  };
}

const feedHash = ({ kind, page }: FeedView): string =>
  writeHashKeys(window.location.hash, { kind: kind ? [kind] : null, page: page > 1 ? [String(page)] : null }, []);

interface IncidentsAnswer { rows: IncidentFeedRow[]; pagination: Pagination }

export default function IncidentsPage() {
  const { t } = useTranslation('common');
  // Known built-in, else the EDR framework's provider label, else a translated generic.
  const sourceLabel = (source: IncidentSource): string =>
    (hasOwn(sourceLabels, source) ? sourceLabels[source] : null) ??
    edrProviderLabel(source) ??
    t('longTail.incidents.IncidentsPage.genericEdrProvider');
  const [{ kind: kindFilter, page }, setView] = useHashState<FeedView>(FIRST_VIEW, parseFeedHash);
  const showView = (view: FeedView) => {
    window.location.hash = feedHash(view);
    setView(view);
  };
  const chooseKind = (kind: FeedFilter) => showView({ kind, page: 1 });

  const params = new URLSearchParams({ page: String(page), limit: '25' });
  if (kindFilter) params.set('kind', kindFilter);
  const answer = useListRead(`/incidents/feed?${params.toString()}`, async (url, signal) => {
    const body = await readListBody<{ data?: IncidentFeedRow[]; pagination?: Pagination }>(await fetchWithAuth(url, { signal }));
    return { rows: rowsIn(body.data), pagination: body.pagination ?? { page: 1, limit: 25, total: 0 } };
  });
  const { read, totalPages, known } = useListPaging(answer, {
    listKey: kindFilter,
    page,
    // Back must not lead to the page that does not exist.
    goToPage: (lastPage) => {
      const view = { kind: kindFilter, page: lastPage };
      replaceUrl(`${window.location.pathname}${window.location.search}${feedHash(view)}`);
      setView(view);
    },
    rowsOf: (data: IncidentsAnswer) => data.rows.length,
    pagesOf: ({ pagination }: IncidentsAnswer) => Math.ceil(pagination.total / pagination.limit),
  });
  const rows = read.data?.rows ?? NO_ROWS;

  // The feed does not say which organization a row belongs to, so the names are
  // asked for across every organization the caller can see.
  const deviceNameOf = useDeviceNames(rows.flatMap((row) => (row.deviceId ? [row.deviceId] : [])), null, rows);

  const handleRowClick = (row: IncidentFeedRow) => {
    if (row.kind === 'tracked' && row.trackedIncidentId) {
      void navigateTo(`/incidents/${row.trackedIncidentId}`);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {t('longTail.incidents.IncidentsPage.title')} <MaturityBadge feature="security_incidents" />
          </h1>
          <p className="text-muted-foreground">
            {t('longTail.incidents.IncidentsPage.description')}
          </p>
        </div>
      </div>

      {/* Filters */}
      <div className="flex gap-3">
        <label htmlFor="incidents-kind-filter" className="sr-only">
          {t('longTail.incidents.IncidentsPage.filters.kindLabel')}
        </label>
        <select
          id="incidents-kind-filter"
          value={kindFilter}
          onChange={(e) => chooseKind(e.target.value as FeedFilter)}
          className="rounded-md border bg-background px-3 py-2 text-sm text-foreground"
        >
          <option value="">{t('common:labels.all')}</option>
          <option value="tracked">{t('longTail.incidents.IncidentsPage.filters.tracked')}</option>
          <option value="finding">{t('longTail.incidents.IncidentsPage.filters.findings')}</option>
        </select>
      </div>

      <ReadRegion
        read={read}
        label={t('longTail.incidents.IncidentsPage.title')}
        errorTitle={t('longTail.incidents.IncidentsPage.errors.fetchFailed')}
        layout="rows"
        testId="incidents"
      >
        {() => {
          if (rows.length === 0) {
            return kindFilter ? (
              <NoMatchState object={t('common:stateParts.objects.incidents')} onClearFilters={() => chooseKind('')} testId="incidents-no-match" />
            ) : (
              <EmptyState
                title={t('longTail.incidents.IncidentsPage.emptyTitle')}
                description={t('longTail.incidents.IncidentsPage.emptyDescription')}
                testId="incidents-none"
              />
            );
          }
          return (
        <div className="space-y-6">
          <div className="overflow-x-auto rounded-lg border" aria-busy={read.busy || undefined}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">{t('longTail.incidents.IncidentsPage.table.title')}</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">{t('longTail.incidents.IncidentsPage.table.device')}</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">{t('longTail.incidents.IncidentsPage.table.source')}</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">{t('longTail.incidents.IncidentsPage.table.severity')}</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">{t('common:labels.status')}</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">{t('longTail.incidents.IncidentsPage.table.detected')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const isTracked = row.kind === 'tracked';
                  return (
                    <tr
                      key={`${row.source}:${row.sourceId}`}
                      onClick={() => handleRowClick(row)}
                      className={`border-b transition-colors ${
                        isTracked ? 'cursor-pointer hover:bg-muted/30' : ''
                      }`}
                    >
                      <td className="px-4 py-3 font-medium text-foreground">{row.title}</td>
                      <td className="px-4 py-3" data-testid={`incident-device-${row.sourceId}`}>
                        {row.deviceId ? (
                          <>
                            <IncidentDeviceLink deviceId={row.deviceId} name={deviceNameOf(row.deviceId)} />
                            {isTracked && (
                              <span className="block text-xs text-muted-foreground">
                                {t('longTail.incidents.IncidentsPage.anAffectedDevice')}
                              </span>
                            )}
                          </>
                        ) : (
                          <MissingValue reason="notReported" />
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${sourceBadgeClass(row.source)}`}>
                          {sourceLabel(row.source)}
                        </span>
                        {row.integrationDisconnected ? (
                          <span
                            data-testid="incident-feed-disconnected-badge"
                            title={t('longTail.incidents.IncidentsPage.disconnectedIntegrationTooltip')}
                            className="ml-2 inline-flex rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
                          >
                            {t('longTail.incidents.IncidentsPage.disconnectedIntegration')}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${severityColors[row.severity]}`}>
                          {row.severity.toUpperCase()}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        {isTracked ? (
                          row.status ? (
                            <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${statusColors[row.status as IncidentStatus] ?? fallbackStatusBadge}`}>
                              {t(/* i18n-dynamic */ `longTail.incidents.IncidentsPage.status.${row.status}`)}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )
                        ) : (
                          <div className="flex flex-col gap-0.5">
                            <span className="capitalize text-muted-foreground">{row.edrStatus ?? '-'}</span>
                            {row.linkOut ? (
                              <a
                                href={row.linkOut}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs text-primary hover:underline"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {t('longTail.incidents.IncidentsPage.viewInSource', { source: sourceLabel(row.source) })}
                              </a>
                            ) : row.source === 'windows_defender' ? (
                              <a
                                href={`/security/scans${encodeScansHash({ tab: 'threats', group: null, threat: row.sourceId })}`}
                                className="text-xs text-primary hover:underline"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {t('longTail.incidents.IncidentsPage.viewThreat')}
                              </a>
                            ) : (
                              <a
                                href="/security/edr"
                                className="text-xs text-primary hover:underline"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {t('longTail.incidents.IncidentsPage.promoteFromEdr')}
                              </a>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDateTime(row.detectedAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
          );
        }}
      </ReadRegion>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t('longTail.incidents.IncidentsPage.pagination', {
              page,
              totalPages,
              total: known?.pagination.total ?? 0,
            })}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => showView({ kind: kindFilter, page: page - 1 })}
              disabled={page <= 1}
              className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed hover:bg-muted"
            >
              {t('longTail.incidents.IncidentsPage.previous')}
            </button>
            <button
              type="button"
              onClick={() => showView({ kind: kindFilter, page: page + 1 })}
              disabled={page >= totalPages}
              className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed hover:bg-muted"
            >
              {t('common:actions.next')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
