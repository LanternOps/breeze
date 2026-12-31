import { useCallback, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgScope } from '../../hooks/useOrgScope';
import { ENTITY_LINK_CLASS, EntityLink, entityHref } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import HashLink from '../shared/HashLink';
import { DeviceCell, ObjectList, type ListColumn, type ListQueryState, type ObjectListProps, type Page } from '../shared/list';
import { MissingValue, readBody } from '../shared/states';
import { JOB_RESULTS_HASH_PREFIX, encodePatchListHash } from './patchesHash';
import {
  RESULT_STATES, RESULT_STATE_CHIP, holdOncePerDevice, matchesResult, pagedFilterSupports, pagedQuickFilters, pagedResult, patchJobResultFilterFields,
  resultCountsOf, resultFilterSupports, resultQuickFilters, resultStateText, statesAsked, type PatchJobResult, type ResultCounts,
} from './patchJobResults';
import { patchFailureText, patchSkipReasonText } from './patchSkipReasons';
import '../../lib/i18n';

type T = TFunction<'patches'>;

const KNOWN_HOLDS: ReadonlySet<string> = new Set(['bitlocker_agent_too_old', 'bitlocker_suspend_failed', 'install_recorded_late']);

function holdText(t: T, reason: string): string {
  return KNOWN_HOLDS.has(reason) ? t(/* i18n-dynamic */ `patchJobDetail.restartHold.${reason}`) : t('patchJobDetail.restartHold.unknown');
}

function patchName(t: T, row: PatchJobResult): string {
  return row.patchTitle ?? (row.patchId === null ? t('patchJobDetail.noSinglePatch') : t('patchInstallHistory.unknownPatch'));
}

function DeviceOfResult({ row, orgId }: { row: PatchJobResult; orgId: string | null }) {
  const { t } = useTranslation('patches');
  const scope = useOrgScope();
  const orgName = useOrgStore((state) => state.organizations.find((org) => org.id === orgId)?.name);
  // A link can open a job of another organization than the selected one: then it is named as well.
  const showOrg = scope.scope === 'all' || (orgId !== null && orgId !== scope.orgId);
  return (
    <div className="min-w-0 space-y-0.5">
      <DeviceCell
        device={{ id: row.deviceId, name: row.deviceName, hostname: row.deviceHostname, status: row.deviceStatus, orgId, orgName }}
        showOrg={showOrg}
      />
      <div className="flex min-w-0 flex-wrap gap-x-3 text-xs">
        {row.siteId !== null && row.siteName !== null && <EntityLink kind="site" id={row.siteId} name={row.siteName} tone="muted" />}
        <a
          href={entityHref('device', row.deviceId, 'patches')}
          onClick={(event) => claimSamePageHashClick(event)}
          aria-label={t('patchJobDetail.patchesOf', { device: row.deviceName })}
          className={cn(ENTITY_LINK_CLASS, 'text-muted-foreground')}
        >
          {t('patchJobDetail.devicePatches')}
        </a>
      </div>
      {row.hold !== null && (
        <p data-testid={`patch-job-result-restart-hold-${row.deviceId}`} className="break-words text-xs text-warning-ink">{holdText(t, row.hold)}</p>
      )}
    </div>
  );
}

function StateOfResult({ row }: { row: PatchJobResult }) {
  const { t } = useTranslation('patches');
  return (
    <div className="min-w-0 space-y-1">
      <span data-testid={`patch-job-result-state-${row.id}`} className={cn('inline-block rounded-full border px-2 py-0.5 text-xs font-medium', RESULT_STATE_CHIP[row.state])}>
        {resultStateText(t, row)}
      </span>
      {row.status === 'completed' && (row.rebootRequired || row.restartHoldReason !== null) && row.restartedAt && (
        <p data-testid={`patch-job-result-restarted-${row.id}`} className="text-xs text-muted-foreground">
          {t('patchJobDetail.restartedOn', { time: formatDateTime(row.restartedAt) })}
        </p>
      )}
      {row.state === 'failed' && row.errorMessage !== null && (
        <p data-testid={`patch-job-result-error-${row.id}`} className="break-words text-xs text-destructive-ink">{patchFailureText(t, row.errorMessage)}</p>
      )}
      {row.state === 'skipped' && (
        <p data-testid={`patch-job-result-skip-reason-${row.id}`} className="break-words text-xs text-muted-foreground">{patchSkipReasonText(t, row.errorMessage)}</p>
      )}
    </div>
  );
}

const timeOf = (value: string | null) => (value === null ? null : Date.parse(value) || null);
const timeCell = (value: string | null) => (value === null ? <MissingValue reason="notReported" /> : formatDateTime(value));

function columnsOf(t: T, jobId: string, orgId: string | null): ListColumn<PatchJobResult>[] {
  return [
    {
      id: 'device', sortKey: 'device', label: t('patchJobDetail.columns.device'), locked: true, card: 'title',
      exportValue: (row) => row.deviceName,
      cell: (row) => <DeviceOfResult row={row} orgId={orgId} />,
    },
    {
      id: 'patch', sortKey: 'patch', label: t('patchJobDetail.columns.patch'),
      exportValue: (row) => row.patchTitle,
      // A patch whose title did not come has no catalog entry to open.
      cell: (row) => (row.patchId !== null && row.patchTitle !== null
        ? <HashLink hash={encodePatchListHash({ patchId: row.patchId, fromJobId: jobId })} className={cn(ENTITY_LINK_CLASS, 'break-words')}>{row.patchTitle}</HashLink>
        : <span className="text-muted-foreground">{patchName(t, row)}</span>),
    },
    {
      id: 'status', sortKey: 'status', label: t('patchJobDetail.columns.status'),
      exportValue: (row) => RESULT_STATES.indexOf(row.state),
      cell: (row) => <StateOfResult row={row} />,
    },
    {
      id: 'started', sortKey: 'started', label: t('patchJobDetail.columns.started'),
      exportValue: (row) => timeOf(row.startedAt),
      cell: (row) => timeCell(row.startedAt),
    },
    {
      id: 'completed', sortKey: 'completed', label: t('patchJobDetail.columns.completed'),
      exportValue: (row) => timeOf(row.completedAt),
      cell: (row) => timeCell(row.completedAt),
    },
  ];
}

const DEFAULT_COLUMNS = ['device', 'patch', 'status', 'completed'];
const FAILED_FIRST = { key: 'status', dir: 'asc' } as const;
const SORT_KEYS: readonly string[] = ['device', 'patch', 'status', 'started', 'completed'];
const isSortKey = (key: string) => SORT_KEYS.includes(key);
const getRowId = (row: PatchJobResult) => row.id;

type ListOfResults = ObjectListProps<PatchJobResult, string>;

/** What a patch job did: one row for each device and patch, the failed ones first. Not a list of devices. */
function ResultsList({ jobId, orgId, ...rest }: { jobId: string; orgId: string | null } & Pick<ListOfResults, 'source' | 'toolbar' | 'refreshToken'>) {
  const { t } = useTranslation('patches');
  const columns = useMemo(() => columnsOf(t, jobId, orgId), [t, jobId, orgId]);
  return (
    <ObjectList<PatchJobResult, string>
      listId="patch-job-results"
      hashPrefix={JOB_RESULTS_HASH_PREFIX}
      label={t('patchJobDetail.resultsLabel')}
      object={t('patchJobDetail.resultsObject')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      defaultSort={FAILED_FIRST}
      sortAllowed={isSortKey}
      getRowId={getRowId}
      getRowLabel={(row) => `${row.deviceName}, ${patchName(t, row)}`}
      rowSelection={false}
      arrangeRows={holdOncePerDevice}
      testId="patch-job-detail-results"
      {...rest}
    />
  );
}

/** Every result of the job at once, from a server that sends no pages. */
export function PatchJobResultsList({ jobId, orgId, rows }: { jobId: string; orgId: string | null; rows: PatchJobResult[] }) {
  const { t } = useTranslation('patches');
  const fields = useMemo(() => patchJobResultFilterFields(t), [t]);
  const supports = useMemo(() => resultFilterSupports(t('patchJobDetail.filterNotHere')), [t]);
  return (
    <ResultsList
      jobId={jobId}
      orgId={orgId}
      source={{ kind: 'static', rows, matches: matchesResult, supports }}
      toolbar={(api) => (
        <FilterBar
          state={api}
          fields={fields}
          quickFilters={resultQuickFilters(t, rows, api)}
          supports={supports}
          search={{ scope: t('patchJobDetail.searchScope'), wait: false }}
          testId="patch-job-detail-results-filter"
        />
      )}
    />
  );
}

function toServerQuery({ page, pageSize, filter, search, sort }: ListQueryState): string {
  const query = new URLSearchParams({ page: String(page), limit: String(pageSize) });
  const states = filter && statesAsked(filter);
  if (states && states.length > 0) query.set('status', states.join(','));
  if (search.trim() !== '') query.set('search', search.trim());
  if (sort) {
    query.set('sort', sort.key);
    query.set('order', sort.dir);
  }
  return query.toString();
}

type ResultsPage = Page<PatchJobResult> & { total: number; counts: ResultCounts };

async function readPage(jobId: string, query: URLSearchParams, signal: AbortSignal): Promise<ResultsPage> {
  const body = await readBody<{ data?: { results?: unknown; resultsPagination?: { total?: unknown }; resultCounts?: unknown } } | null>(
    await fetchWithAuth(`/patches/jobs/${jobId}?${query.toString()}`, { signal }),
  );
  const { results, resultsPagination, resultCounts } = body?.data ?? {};
  const counts = resultCountsOf(resultCounts);
  if (!Array.isArray(results) || typeof resultsPagination?.total !== 'number' || counts === null) throw new Error('patch job: the answer has no page of results');
  return { rows: (results as Record<string, unknown>[]).map(pagedResult), total: resultsPagination.total, counts };
}

/** One page of results. Fewer results than the page asked for: then the last page, which the pager moves to. */
async function loadPage(jobId: string, queryText: string, signal: AbortSignal): Promise<ResultsPage> {
  const query = new URLSearchParams(queryText);
  const answer = await readPage(jobId, query, signal);
  if (answer.rows.length > 0 || answer.total === 0) return answer;
  query.set('page', String(Math.ceil(answer.total / Number(query.get('limit')))));
  return readPage(jobId, query, signal);
}

export interface PatchJobResultPagesProps {
  jobId: string;
  orgId: string | null;
  counts: ResultCounts;
  /** A change reads the page on screen again, in place. */
  refreshToken: number;
  onCounts(counts: ResultCounts): void;
  /** Reading the page on screen again failed (its rows stay), or a later read went well. */
  onStale(stale: boolean): void;
}

/** The results page by page: the server searches, filters, sorts and counts them. */
export function PatchJobResultPages({ jobId, orgId, counts, refreshToken, onCounts, onStale }: PatchJobResultPagesProps) {
  const { t } = useTranslation('patches');
  const fields = useMemo(() => patchJobResultFilterFields(t, true), [t]);
  const supports = useMemo(() => pagedFilterSupports(t('patchJobDetail.filterNotHere')), [t]);
  // The query of the rows on screen: only a second read of that one leaves them there when it fails.
  const shown = useRef<string | null>(null);
  // The list passes over a `refreshToken` that changes while it loads a page, so the load looks after it.
  const asked = useRef(refreshToken);
  asked.current = refreshToken;
  const load = useCallback(async (query: string, signal: AbortSignal) => {
    let askedFor = asked.current;
    try {
      let page = await loadPage(jobId, query, signal);
      // Asked for before the job was read again: once more for each such read, and the older counts are not told.
      while (!signal.aborted && asked.current !== askedFor) {
        askedFor = asked.current;
        try {
          page = await loadPage(jobId, query, signal);
        } catch (err) {
          if (signal.aborted) throw err;
          console.warn('[patch job] reading a late page again failed; its first rows stay', err);
          shown.current = query;
          onStale(true);
          return page;
        }
      }
      if (!signal.aborted) {
        shown.current = query;
        onCounts(page.counts);
        onStale(false);
      }
      return page;
    } catch (err) {
      if (!signal.aborted) {
        const rowsStay = shown.current === query;
        if (!rowsStay) shown.current = null;
        onStale(rowsStay);
      }
      throw err;
    }
  }, [jobId, onCounts, onStale]);
  return (
    <ResultsList
      jobId={jobId}
      orgId={orgId}
      source={{ kind: 'server', toServerQuery, load, supports }}
      refreshToken={refreshToken}
      toolbar={(api) => (
        <FilterBar
          state={api}
          fields={fields}
          quickFilters={pagedQuickFilters(t, counts, api.search)}
          supports={supports}
          search={{ scope: t('patchJobDetail.searchScope'), wait: false, maxLength: 200 }}
          testId="patch-job-detail-results-filter"
        />
      )}
    />
  );
}
