import { useCallback, useLayoutEffect, useMemo, useReducer, useState, type MouseEvent } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { asList, hasList } from '@/lib/asList';
import { URL_CHANGE_EVENT, replaceUrl } from '@/lib/replaceUrl';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgScope } from '../../hooks/useOrgScope';
import '../../lib/i18n';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import type { QuickFilter } from '../shared/filter/types';
import HashLink from '../shared/HashLink';
import { ObjectList, type ListColumn, type ListLoadError, type ListQueryState, type Page } from '../shared/list';
import { EmptyState, MissingValue, readBody } from '../shared/states';
import { JOBS_LIST_HASH_PREFIX, jobsListHasNoSize, withJobsPageSize, withOpenJob } from './patchesHash';
import { patchJobName } from './patchJobName';
import { PATCH_CHIP } from './patchChips';
import { oneValuePerField, valueOfField } from './oneValueFilter';

const PATCH_JOB_STATUSES = ['scheduled', 'running', 'completed', 'failed', 'cancelled'] as const;
export type PatchJobStatus = (typeof PATCH_JOB_STATUSES)[number];

export type PatchJobRow = {
  id: string;
  orgId: string | null;
  name: string;
  status: PatchJobStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  devicesTotal: number;
  devicesCompleted: number;
  devicesFailed: number;
  createdByName: string | null;
  createdAt: string | null;
};

type T = TFunction<'patches'>;

const STATUS_STYLES: Record<PatchJobStatus, string> = {
  scheduled: PATCH_CHIP.info,
  running: PATCH_CHIP.warn,
  completed: PATCH_CHIP.good,
  failed: PATCH_CHIP.bad,
  cancelled: PATCH_CHIP.neutral,
};

function normalizeJob(row: Record<string, unknown>): PatchJobRow {
  return {
    id: String(row.id ?? ''),
    orgId: typeof row.orgId === 'string' ? row.orgId : null,
    name: typeof row.name === 'string' ? row.name : '',
    status: (typeof row.status === 'string' ? row.status : 'scheduled') as PatchJobStatus,
    scheduledAt: typeof row.scheduledAt === 'string' ? row.scheduledAt : null,
    startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
    completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
    devicesTotal: Number(row.devicesTotal ?? 0),
    devicesCompleted: Number(row.devicesCompleted ?? 0),
    devicesFailed: Number(row.devicesFailed ?? 0),
    createdByName: typeof row.createdByName === 'string' ? row.createdByName : null,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
  };
}

async function readJobs(query: URLSearchParams, signal: AbortSignal): Promise<{ rows: PatchJobRow[]; total: number }> {
  const body = await readBody<{ pagination?: { total?: unknown }; applied?: unknown } | null>(await fetchWithAuth(`/patches/jobs?${query.toString()}`, { signal }));
  if (!hasList(body, 'jobs', 'items')) throw new Error('patch jobs: the answer has no list');
  // An older server ignores the order and the search. Its rows are not what was asked for.
  if (!body?.applied && query.has('sort')) throw { kind: 'invalid', message: '', refused: 'sort' } satisfies ListLoadError;
  if (!body?.applied && query.has('search')) throw new Error('patch jobs: the server did not search');
  const rows = asList<Record<string, unknown>>(body, 'jobs', 'items').map(normalizeJob);
  return { rows, total: Number(body?.pagination?.total) || rows.length };
}

/** One page of jobs. The list became shorter than the page asked for: then its last page, which the pager moves to. */
async function loadJobs(queryText: string, signal: AbortSignal): Promise<Page<PatchJobRow>> {
  const query = new URLSearchParams(queryText);
  const answer = await readJobs(query, signal);
  if (answer.rows.length > 0 || answer.total === 0) return answer;
  query.set('page', String(Math.ceil(answer.total / Number(query.get('limit')))));
  return readJobs(query, signal);
}

function toServerQuery({ page, pageSize, filter, search, sort }: ListQueryState): string {
  const query = new URLSearchParams({ page: String(page), limit: String(pageSize) });
  const status = valueOfField(filter, 'status');
  if (status !== null) query.set('status', status);
  if (search.trim() !== '') query.set('search', search.trim());
  if (sort) {
    query.set('sort', sort.key);
    query.set('order', sort.dir);
  }
  return query.toString();
}

const statusLabels = (t: T): Record<PatchJobStatus, string> => ({
  scheduled: t('patchJobsList.status.scheduled'),
  running: t('patchJobsList.status.running'),
  completed: t('patchJobsList.status.completed'),
  failed: t('patchJobsList.status.failed'),
  cancelled: t('patchJobsList.status.cancelled'),
});

const ENDED: readonly PatchJobStatus[] = ['completed', 'failed', 'cancelled'];
/** A time of the job. `due`: there should be one by now. */
export const jobTime = (value: string | null, due: boolean) => (value ? formatDateTime(value) : <MissingValue reason={due ? 'notReported' : 'notApplicable'} />);
export const jobEnded = ({ status }: { status: PatchJobStatus }) => ENDED.includes(status);
const isPlainClick = (event: MouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

function OrgOfJob({ orgId }: { orgId: string | null }) {
  const { t } = useTranslation('patches');
  const organizations = useOrgStore((state) => state.organizations);
  const organizationsLoaded = useOrgStore((state) => state.organizationsLoaded);
  const org = organizations.find((o) => o.id === orgId);
  if (org) return <EntityLink kind="org" id={org.id} name={org.name} tone="muted" />;
  return organizationsLoaded ? <>{t('patchJobsList.unknownOrganization')}</> : <MissingValue reason="notReported" />;
}

function columnsOf(t: T, showOrg: boolean, onSelectJob: (jobId: string) => void): ListColumn<PatchJobRow>[] {
  const labels = statusLabels(t);
  // The sort keys are the server's.
  return [
    {
      id: 'name', sortKey: 'name', label: t('patchJobsList.columns.name'), locked: true, card: 'title',
      cell: (job) => (
        // The link's own address is for a new tab. A click opens the job over the list as it stands.
        <HashLink
          hash={withOpenJob('#jobs', job.id)}
          onClick={(event) => {
            if (!isPlainClick(event)) return;
            event.preventDefault();
            onSelectJob(job.id);
          }}
          className={cn(ENTITY_LINK_CLASS, 'break-words font-medium')}
        >
          {patchJobName(job.name)}
        </HashLink>
      ),
    },
    {
      id: 'organization', label: t('patchJobsList.columns.organization'), available: () => showOrg,
      cell: (job) => <span className="text-muted-foreground"><OrgOfJob orgId={job.orgId} /></span>,
    },
    {
      id: 'status', sortKey: 'status', label: t('patchJobsList.columns.status'),
      cell: (job) => (
        <span className={cn('inline-flex w-fit items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', STATUS_STYLES[job.status])}>
          {labels[job.status] ?? job.status}
        </span>
      ),
    },
    {
      id: 'devices', label: t('patchJobsList.columns.devices'),
      cell: (job) => {
        const counts = { completed: job.devicesCompleted, total: job.devicesTotal, failed: job.devicesFailed };
        return job.devicesFailed > 0 ? t('patchJobsList.devicesSummaryWithFailed', counts) : t('patchJobsList.devicesSummary', counts);
      },
    },
    { id: 'createdBy', label: t('patchJobsList.columns.createdBy'), cell: (job) => job.createdByName ?? t('patchJobsList.createdBySystem') },
    { id: 'created', sortKey: 'createdAt', label: t('patchJobsList.columns.created'), cell: (job) => jobTime(job.createdAt, true) },
    { id: 'scheduled', sortKey: 'scheduledAt', label: t('patchJobsList.columns.scheduled'), cell: (job) => jobTime(job.scheduledAt, false) },
    { id: 'started', label: t('patchJobsList.columns.started'), cell: (job) => jobTime(job.startedAt, job.status === 'running') },
    { id: 'completed', sortKey: 'completedAt', label: t('patchJobsList.columns.completed'), cell: (job) => jobTime(job.completedAt, jobEnded(job)) },
  ];
}

export function patchJobFilterFields(t: T): FilterFieldDefinition[] {
  return [{
    key: 'status', label: t('patchJobsList.columns.status'), category: 'patchJob', categoryLabel: t('patchJobsList.object'),
    type: 'enum', operators: ['equals'], enumValues: [...PATCH_JOB_STATUSES], enumLabels: statusLabels(t),
  }];
}

const DEFAULT_COLUMNS = ['name', 'organization', 'status', 'devices', 'createdBy', 'scheduled', 'started', 'completed'];
const SORT_KEYS: readonly string[] = ['name', 'status', 'createdAt', 'scheduledAt', 'completedAt'];
const isSortKey = (key: string) => SORT_KEYS.includes(key);
const STATUS_VALUES = { status: PATCH_JOB_STATUSES };
const getRowId = (job: PatchJobRow) => job.id;

type PatchJobsListProps = {
  onSelectJob: (jobId: string) => void;
};

export default function PatchJobsList({ onSelectJob }: PatchJobsListProps) {
  const { t } = useTranslation('patches');
  const scope = useOrgScope();
  const scopeOrgId = scope.scope === 'org' ? scope.orgId : null;
  // The list can hold jobs of other organizations than the selected one: then each is named.
  const [foreignIn, setForeignIn] = useState<string | null>(null);
  const showOrg = scope.scope === 'all' || (scopeOrgId !== null && foreignIn === scopeOrgId);

  // The address of the list always names its page size: a page of the list means other rows with another size.
  const [reading, readAddress] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    const nameSize = () => {
      const hash = withJobsPageSize(window.location.hash);
      if (hash !== window.location.hash) replaceUrl(`${window.location.pathname}${window.location.search}${hash}`);
    };
    // A link from before the list wrote its size counts its pages by 25. Written before the list reads the address.
    nameSize();
    readAddress();
    const path = window.location.pathname;
    // The page or a link wrote an address without the list's keys (`#jobs`): the list starts again from it, and names its size.
    const startAgain = () => {
      if (window.location.pathname === path && jobsListHasNoSize(window.location.hash)) readAddress();
    };
    // `capture`, so that it comes before the list reads the address.
    const onHashChange = () => { nameSize(); startAgain(); };
    window.addEventListener('hashchange', onHashChange, true);
    window.addEventListener(URL_CHANGE_EVENT, startAgain);
    return () => {
      window.removeEventListener('hashchange', onHashChange, true);
      window.removeEventListener(URL_CHANGE_EVENT, startAgain);
    };
  }, []);

  const load = useCallback(async (query: string, signal: AbortSignal) => {
    const answer = await loadJobs(query, signal);
    if (!signal.aborted) setForeignIn(answer.rows.some((job) => job.orgId !== null && job.orgId !== scopeOrgId) ? scopeOrgId : null);
    return answer;
  }, [scopeOrgId]);

  const columns = useMemo(() => columnsOf(t, showOrg, onSelectJob), [t, showOrg, onSelectJob]);
  const supports = useMemo(() => oneValuePerField(STATUS_VALUES, t('patchJobsList.filterNotHere')), [t]);
  const fields = useMemo(() => patchJobFilterFields(t), [t]);
  const quickFilters = useMemo<QuickFilter[]>(() => (['running', 'failed', 'scheduled'] as const).map((value) => ({
    id: value, label: statusLabels(t)[value], condition: { field: 'status', operator: 'equals', value },
  })), [t]);

  if (reading === 0) return null;
  return (
    <ObjectList<PatchJobRow, string>
      key={reading}
      listId="patch-jobs"
      hashPrefix={JOBS_LIST_HASH_PREFIX}
      label={t('patchesPage.tabs.jobs')}
      object={t('patchJobsList.object')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      sortAllowed={isSortKey}
      source={{ kind: 'server', toServerQuery, load, supports }}
      getRowId={getRowId}
      getRowLabel={(job) => patchJobName(job.name)}
      rowSelection={false}
      states={{ empty: <EmptyState title={t('patchJobsList.empty')} testId="patch-jobs-empty" /> }}
      toolbar={(api) => (
        <FilterBar
          state={api}
          fields={fields}
          quickFilters={quickFilters}
          supports={supports}
          search={{ scope: t('patchJobsList.searchScope'), wait: false, maxLength: 200 }}
          advanced={false}
          testId="patch-jobs-filter"
        />
      )}
      testId="patch-jobs"
    />
  );
}
