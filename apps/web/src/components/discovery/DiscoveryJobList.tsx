import '@/lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowRight, CalendarClock, CheckCircle, CircleSlash, Clock, PlayCircle } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { useLive } from '@/hooks/useLive';
import { asList } from '@/lib/asList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '@/lib/permissions';
import { handleActionError, runAction } from '@/lib/runAction';
import { widthPercentClass } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { valueOfField } from '../patches/oneValueFilter';
import AccessDenied from '../shared/AccessDenied';
import { CHIP_TONE } from '../shared/chipTones';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { FilterBar, type QuickFilter } from '../shared/filter';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import HashLink from '../shared/HashLink';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { RowActions } from '../shared/list/RowActions';
import { EmptyState, MissingValue } from '../shared/states';
import { formatDiscoveryHash } from './discoveryHash';
import { anyOne, flatFilterSupports, oldKeyOf, oneOf, withHeldValue } from './discoveryListFilter';
import { missingProfileName, type ProfileNamesState } from './profileNames';

/** The Assets tab on what one profile found, as a filter of its list. */
const assetsOfProfileHash = (profileId: string): string =>
  formatDiscoveryHash({
    tab: 'assets',
    filters: { filters: encodeListFilter({ operator: 'AND', conditions: [{ field: 'profile', operator: 'equals', value: profileId }] }) },
  });

export type DiscoveryJobStatus = 'scheduled' | 'running' | 'completed' | 'failed' | 'cancelled' | 'pending';

type ApiDiscoveryJob = {
  id: string;
  profileId?: string;
  profileName?: string;
  status: DiscoveryJobStatus;
  createdAt?: string;
  scheduledAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  results?: Array<{ assetId: string; status: string; assetType: string }>;
  progress?: number;
  hostsDiscovered?: number | null;
  hostsScanned?: number | null;
  hostsTargeted?: number | null;
  newAssets?: number | null;
  errors?: { message?: string; error?: string } | string | null;
};

export type DiscoveryJob = {
  id: string;
  profileId: string | null;
  profileName: string;
  status: DiscoveryJobStatus;
  /** null: the scan ended without finishing, and the server does not say how far it came. */
  progress: number | null;
  isIndeterminate: boolean;
  /** Null while the server has not counted: never shown as 0. */
  hostsDiscovered: number | null;
  hostsTargeted: number | null;
  newAssets: number | null;
  errors: string | null;
  /** Milliseconds from start to end; null while one of them is missing. */
  durationMs: number | null;
  scheduledAt: string;
  startedAt?: string;
  finishedAt?: string;
};

const STATUS_TONE: Record<DiscoveryJobStatus, string> = {
  pending: CHIP_TONE.neutral,
  scheduled: CHIP_TONE.info,
  running: CHIP_TONE.warning,
  completed: CHIP_TONE.success,
  failed: CHIP_TONE.danger,
  cancelled: CHIP_TONE.neutral,
};
const STATUS_ICON: Record<DiscoveryJobStatus, typeof Clock> = {
  pending: CalendarClock, scheduled: Clock, running: PlayCircle, completed: CheckCircle, failed: AlertTriangle, cancelled: CircleSlash,
};
const BAR_TONE: Record<DiscoveryJobStatus, string> = {
  pending: 'bg-muted-foreground',
  scheduled: 'bg-warning',
  running: 'bg-warning',
  completed: 'bg-success',
  failed: 'bg-destructive',
  cancelled: 'bg-muted-foreground',
};
const statusLabels = (t: TFunction): Record<DiscoveryJobStatus, string> => ({
  pending: t('discovery:discoveryJobList.status.pending'),
  scheduled: t('discovery:discoveryJobList.status.scheduled'),
  running: t('discovery:discoveryJobList.status.running'),
  completed: t('discovery:discoveryJobList.status.completed'),
  failed: t('discovery:discoveryJobList.status.failed'),
  cancelled: t('discovery:discoveryJobList.status.cancelled'),
});

function durationOf(startedAt?: string | null, completedAt?: string | null): number | null {
  if (!startedAt || !completedAt) return null;
  const ms = new Date(completedAt).getTime() - new Date(startedAt).getTime();
  return Number.isNaN(ms) || ms < 0 ? null : ms;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function mapJob(job: ApiDiscoveryJob, t: TFunction): DiscoveryJob {
  const status = job.status ?? 'scheduled';
  const discovered = job.hostsDiscovered ?? job.results?.length ?? null;
  const targeted = job.hostsTargeted ?? job.hostsScanned ?? null;

  let progress: number | null;
  let isIndeterminate = false;

  if (status === 'completed') {
    progress = 100;
  } else if (status === 'failed' || status === 'cancelled') {
    progress = typeof job.progress === 'number' ? job.progress : null;
  } else if (status === 'running') {
    if (typeof job.progress === 'number') {
      progress = Math.min(95, job.progress);
    } else if (targeted && discovered !== null) {
      progress = Math.min(95, Math.round((discovered / targeted) * 100));
    } else {
      progress = 0;
      isIndeterminate = true;
    }
  } else {
    // scheduled
    progress = 0;
  }

  return {
    id: job.id,
    profileId: job.profileId ?? null,
    profileName: job.profileName ?? job.profileId ?? t('discovery:discoveryJobList.unknownProfile'),
    status,
    progress,
    isIndeterminate,
    hostsDiscovered: discovered,
    hostsTargeted: targeted,
    newAssets: job.newAssets ?? null,
    errors: typeof job.errors === 'string'
      ? job.errors
      : job.errors?.message ?? job.errors?.error ?? null,
    durationMs: durationOf(job.startedAt, job.completedAt),
    scheduledAt: job.scheduledAt ?? job.createdAt ?? '',
    startedAt: job.startedAt ?? undefined,
    finishedAt: job.completedAt ?? undefined
  };
}

type ProfileSubnetMap = Record<string, string[]>;

interface DiscoveryJobListProps {
  timezone?: string;
  /** Undefined while the profiles are not known: which jobs a subnet has cannot be said then. */
  profileSubnets?: ProfileSubnetMap;
  profilesLoading?: boolean;
  /** Names of the organization's profiles, for a filter on a profile without a job. */
  profileNames?: Record<string, string>;
  profileNamesState?: ProfileNamesState;
}

const STATUS_FILTERS: DiscoveryJobStatus[] = ['running', 'scheduled', 'completed', 'failed', 'cancelled', 'pending'];

const HASH_PREFIX = 'jobs';
const RULES = { profile: anyOne, status: oneOf(STATUS_FILTERS), subnet: anyOne };
/** A profile opens this list on its own jobs (`#jobs&jobs.profile=<id>`), and older addresses hold the other two. */
const LEGACY_KEYS = {
  'jobs.profile': oldKeyOf('profile', RULES.profile),
  'jobs.status': oldKeyOf('status', RULES.status),
  'jobs.subnet': oldKeyOf('subnet', RULES.subnet),
};
const DEFAULT_COLUMNS = ['profile', 'status', 'progress', 'hostsDiscovered', 'newAssets', 'duration', 'scheduled', 'started', 'finished'];

/** Whether the job is one of those asked for. `but` leaves the status out, for the count of each status. */
function matchesJob(job: DiscoveryJob, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>, profileSubnets: ProfileSubnetMap | undefined, but?: 'status'): boolean {
  const profile = valueOfField(filter, 'profile');
  const status = but === 'status' ? null : valueOfField(filter, 'status');
  const subnet = valueOfField(filter, 'subnet');
  const needle = search.trim().toLowerCase();
  return (profile === null || job.profileId === profile)
    && (status === null || job.status === status)
    && (subnet === null || (job.profileId !== null && (profileSubnets?.[job.profileId] ?? []).includes(subnet)))
    && (needle === '' || job.profileName.toLowerCase().includes(needle));
}

/** A column of a job that did run: one that still waits for its agent has nothing to say there. */
const ofARun = (cell: (job: DiscoveryJob) => ReactNode) => (job: DiscoveryJob) =>
  job.status === 'pending' ? <MissingValue reason="notApplicable" /> : cell(job);

function columnsOf(t: TFunction, timezone: string | undefined): ListColumn<DiscoveryJob>[] {
  const labels = statusLabels(t);
  const time = (value: string | undefined) => {
    if (!value) return <MissingValue reason="notApplicable" />;
    const readable = !Number.isNaN(new Date(value).getTime());
    return <span className="text-xs text-muted-foreground">{readable ? formatDateTime(value, { timeZone: timezone }) : value}</span>;
  };
  const count = (value: number | null) => value ?? <MissingValue reason="notReported" />;
  return [
    {
      id: 'profile', sortKey: 'profile', label: t('discovery:discoveryJobList.columns.profile'), locked: true, card: 'title',
      exportValue: (job) => job.profileName,
      cell: (job) => (job.profileId ? (
        <HashLink
          hash={formatDiscoveryHash({ tab: 'profiles', filters: { profile: job.profileId } })}
          className="break-words font-medium text-primary-ink underline-offset-2 hover:underline"
        >
          {job.profileName}
        </HashLink>
      ) : <span className="font-medium">{job.profileName}</span>),
    },
    {
      id: 'status', sortKey: 'status', label: t('common:labels.status'),
      exportValue: (job) => labels[job.status],
      cell: (job) => {
        const Icon = STATUS_ICON[job.status];
        return (
          <>
            <span className={`inline-flex items-center gap-2 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${STATUS_TONE[job.status]}`}>
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {labels[job.status]}
            </span>
            {job.errors && <span className="mt-1 block max-w-xs break-words text-xs text-destructive-ink">{job.errors}</span>}
          </>
        );
      },
    },
    {
      id: 'progress', sortKey: 'progress', label: t('discovery:discoveryJobList.columns.progress'),
      exportValue: (job) => (job.status === 'pending' || job.isIndeterminate ? null : job.progress),
      cell: ofARun((job) => (job.progress === null ? <MissingValue reason="notReported" /> : (
        <div className="flex items-center gap-3">
          <div className="h-2 w-16 overflow-hidden rounded-full bg-muted">
            <div className={`h-full rounded-full ${BAR_TONE[job.status]} ${job.isIndeterminate ? 'w-full animate-pulse' : widthPercentClass(job.progress)}`} />
          </div>
          <span className="w-10 text-right text-xs">{job.isIndeterminate ? '...' : `${job.progress}%`}</span>
        </div>
      ))),
    },
    {
      id: 'hostsDiscovered', sortKey: 'hostsDiscovered', label: t('discovery:discoveryJobList.columns.hostsDiscovered'),
      exportValue: (job) => job.hostsDiscovered,
      cell: ofARun((job) => (job.hostsDiscovered === null && job.hostsTargeted === null
        ? count(null)
        : <>{count(job.hostsDiscovered)} / {count(job.hostsTargeted)}</>)),
    },
    {
      id: 'newAssets', sortKey: 'newAssets', label: t('discovery:discoveryJobList.columns.newAssets'),
      exportValue: (job) => job.newAssets,
      cell: ofARun((job) => count(job.newAssets)),
    },
    {
      id: 'duration', sortKey: 'duration', label: t('discovery:discoveryJobList.columns.duration'),
      exportValue: (job) => job.durationMs,
      cell: ofARun((job) => (job.durationMs === null
        ? <MissingValue reason="notApplicable" />
        : <span className="whitespace-nowrap text-muted-foreground">{formatDuration(job.durationMs)}</span>)),
    },
    {
      id: 'scheduled', sortKey: 'scheduled', label: t('discovery:discoveryJobList.columns.scheduled'),
      exportValue: (job) => job.scheduledAt || null, cell: (job) => time(job.scheduledAt),
    },
    {
      id: 'started', sortKey: 'started', label: t('discovery:discoveryJobList.columns.started'),
      exportValue: (job) => job.startedAt ?? null, cell: ofARun((job) => time(job.startedAt)),
    },
    {
      id: 'finished', sortKey: 'finished', label: t('discovery:discoveryJobList.columns.finished'),
      exportValue: (job) => job.finishedAt ?? null, cell: ofARun((job) => time(job.finishedAt)),
    },
  ];
}

export default function DiscoveryJobList({ timezone, profileSubnets, profilesLoading, profileNames, profileNamesState = 'known' }: DiscoveryJobListProps) {
  const { t } = useTranslation(['discovery', 'common']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [jobs, setJobs] = useState<DiscoveryJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [pendingCancel, setPendingCancel] = useState<DiscoveryJob | null>(null);
  const { can } = usePermissions();
  const canCancel = can('devices', 'execute');
  const [cancelling, setCancelling] = useState(false);
  const supports = useMemo(() => flatFilterSupports(RULES, t('discovery:discoveryJobList.filterNotHere')), [t]);
  const filterState = useListFilterHash({ hashPrefix: HASH_PREFIX, legacyKeys: LEGACY_KEYS, supports });
  const { filter, search, held } = filterState;

  // A poll can answer after the read that a cancel started: an older answer never replaces a newer one.
  const started = useRef(0);
  const answered = useRef(0);
  const live = useLive();
  const fetchJobs = useCallback(async (showLoading = true) => {
    if (!live.current) return;
    const seq = ++started.current;
    const isOld = () => seq < answered.current;
    try {
      if (showLoading) {
        setLoading(true);
      }
      const response = await fetchWithAuth('/discovery/jobs');
      if (isOld()) return;
      setDenied(response.status === 403);
      if (response.status === 403) {
        answered.current = seq;
        return;
      }
      if (!response.ok) {
        throw new Error(stableT('discovery:discoveryJobList.errors.fetch'));
      }
      const data = await response.json();
      if (isOld()) return;
      answered.current = seq;
      setError(undefined);
      const items = asList(data, 'jobs');
      setJobs(items.map((job: ApiDiscoveryJob) => mapJob(job, stableT)));
    } catch (err) {
      if (isOld()) return;
      answered.current = seq;
      setError(err instanceof Error ? err.message : stableT('discovery:discoveryJobList.errors.generic'));
    } finally {
      if (showLoading) {
        setLoading(false);
      }
    }
  }, [stableT, live]);

  const cancelJob = async (job: DiscoveryJob) => {
    const errorFallback = t('discovery:discoveryJobList.errors.cancelNamed', { name: job.profileName });
    setCancelling(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/discovery/jobs/${job.id}/cancel`, { method: 'POST' }),
        errorFallback,
        successMessage: t('discovery:discoveryJobList.toasts.cancelled', { name: job.profileName })
      });
    } catch (err) {
      handleActionError(err, errorFallback);
    } finally {
      setCancelling(false);
      setPendingCancel(null);
    }
    // Also after a refusal: the scan can have ended while the question was open.
    await fetchJobs(false);
  };

  useEffect(() => {
    fetchJobs();
  }, [fetchJobs]);

  useEffect(() => {
    const hasRunning = jobs.some(job => job.status === 'running' || job.status === 'scheduled');
    if (!hasRunning) return;

    const interval = setInterval(() => {
      fetchJobs(false);
    }, 10000);

    return () => clearInterval(interval);
  }, [fetchJobs, jobs]);

  const columns = useMemo(() => columnsOf(t, timezone), [t, timezone]);
  const askedProfile = held ? null : valueOfField(filter, 'profile');
  const askedStatus = held ? null : valueOfField(filter, 'status');
  const askedSubnet = held ? null : valueOfField(filter, 'subnet');

  const fields = useMemo<FilterFieldDefinition[]>(() => {
    const own = { category: 'discoveryJob', categoryLabel: t('discovery:discoveryJobList.title'), type: 'enum', operators: ['equals'] } satisfies Partial<FilterFieldDefinition>;
    const names: Record<string, string> = {
      ...(askedProfile === null ? {} : { [askedProfile]: missingProfileName(profileNamesState, t) }),
      ...Object.fromEntries(jobs.flatMap(({ profileId, profileName }) => (profileId ? [[profileId, profileName]] : []))),
      ...profileNames,
    };
    // Only the subnets of profiles that have jobs: any other one finds nothing.
    const subnets = new Set(jobs.flatMap(({ profileId }) => (profileId && profileSubnets?.[profileId]) || []));
    return [
      { ...own, key: 'status', label: t('common:labels.status'), enumValues: STATUS_FILTERS, enumLabels: statusLabels(t) },
      { ...own, key: 'subnet', label: t('discovery:discoveryJobList.filters.subnet'), enumValues: withHeldValue([...subnets].sort(), askedSubnet) },
      { ...own, key: 'profile', label: t('discovery:discoveryJobList.columns.profile'), enumValues: Object.keys(names), enumLabels: names },
    ];
  }, [t, jobs, profileNames, profileNamesState, profileSubnets, askedProfile, askedSubnet]);

  const quickFilters = useMemo<QuickFilter[]>(() => {
    const labels = statusLabels(t);
    const others = held ? [] : jobs.filter((job) => matchesJob(job, { filter, search }, profileSubnets, 'status'));
    return STATUS_FILTERS.flatMap((status) => {
      const count = others.filter((job) => job.status === status).length;
      return count === 0 && askedStatus !== status ? [] : [{ id: status, label: labels[status], count, condition: { field: 'status', operator: 'equals', value: status } }];
    });
  }, [t, jobs, filter, search, held, profileSubnets, askedStatus]);

  const cancelAction: ObjectAction<DiscoveryJob, never> = {
    id: 'cancel',
    label: t('discovery:discoveryJobList.actions.cancelJob'),
    accessibleName: (job) => t('discovery:discoveryJobList.actions.cancelScanOf', { name: job.profileName }),
    // The server stops only a scan that waits for its turn or runs.
    visibleFor: (job) => job.status === 'scheduled' || job.status === 'running',
    appliesTo: () => true,
    primary: true,
    surfaces: ['row'],
    run: async (targets) => { if (targets.mode === 'ids') setPendingCancel(jobs.find(({ id }) => id === targets.ids[0]) ?? null); },
  };
  // A job offers one thing at most: to stop it, or to see what it found.
  const renderRowActions = (job: DiscoveryJob) => {
    if (job.status === 'completed' && (job.hostsDiscovered ?? 0) > 0 && job.profileId) {
      return (
        <HashLink
          hash={assetsOfProfileHash(job.profileId)}
          title={t('discovery:discoveryJobList.actions.viewDiscoveredAssets')}
          className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted"
        >
          {t('discovery:discoveryJobList.actions.assets')}
          <ArrowRight className="h-3 w-3" aria-hidden="true" />
        </HashLink>
      );
    }
    if (!canCancel || !cancelAction.visibleFor?.(job)) return null;
    return <RowActions row={job} rowId={job.id} rowLabel={job.profileName} actions={[cancelAction]} permits={() => true} testId="discovery-jobs" />;
  };

  if (denied) return <AccessDenied testId="discovery-jobs-denied" />;

  const nothingRead = Boolean(error) && jobs.length === 0;
  const onlyProfileAsked = askedProfile !== null && askedStatus === null && askedSubnet === null && search.trim() === '';
  const noMatchTitle = askedSubnet !== null && !profileSubnets
    ? profilesLoading ? t('common:states.loading') : t('discovery:discoveryJobList.subnetUnknown')
    : onlyProfileAsked ? t('discovery:discoveryJobList.emptyForProfile') : null;

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <h2 className="text-lg font-semibold">{t('discovery:discoveryJobList.title')}</h2>
      <p className="text-sm text-muted-foreground">{t('discovery:discoveryJobList.description')}</p>

      {error && !nothingRead && (
        <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      <div className="mt-4">
        <ObjectList<DiscoveryJob, never>
          listId="discovery-jobs"
          hashPrefix={HASH_PREFIX}
          label={t('discovery:discoveryJobList.title')}
          object={t('discovery:discoveryJobList.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={{
            kind: 'static', rows: jobs, whole: true, supports, loading,
            matches: (job, state) => matchesJob(job, state, profileSubnets),
            error: nothingRead && !loading ? { kind: 'network', message: error ?? '' } : null,
            onRetry: () => void fetchJobs(),
          }}
          filterState={filterState}
          getRowId={(job) => job.id}
          getRowLabel={(job) => job.profileName}
          rowSelection={false}
          renderRowActions={renderRowActions}
          toolbar={(api) => (
            <FilterBar
              state={api}
              fields={fields}
              quickFilters={quickFilters}
              supports={supports}
              advanced={false}
              search={{ scope: t('discovery:discoveryJobList.search'), wait: false }}
              testId="discovery-jobs-filter"
            />
          )}
          states={{
            empty: (
              <EmptyState
                title={onlyProfileAsked ? t('discovery:discoveryJobList.emptyForProfile') : t('discovery:discoveryJobList.empty')}
                testId="discovery-jobs-empty"
              />
            ),
            noMatch: noMatchTitle === null ? undefined : <EmptyState title={noMatchTitle} testId="discovery-jobs-no-jobs" />,
          }}
          testId="discovery-jobs"
        />
      </div>

      <ConfirmDialog
        open={pendingCancel !== null}
        onClose={() => { if (!cancelling) setPendingCancel(null); }}
        onConfirm={() => { if (pendingCancel) void cancelJob(pendingCancel); }}
        title={t('discovery:discoveryJobList.confirmCancel.title')}
        message={pendingCancel ? t('discovery:discoveryJobList.confirmCancel.message', { name: pendingCancel.profileName }) : ''}
        confirmLabel={t('discovery:discoveryJobList.confirmCancel.confirm')}
        cancelLabel={t('discovery:discoveryJobList.confirmCancel.keep')}
        isLoading={cancelling}
        confirmTestId="discovery-job-cancel-confirm"
      />
    </div>
  );
}
