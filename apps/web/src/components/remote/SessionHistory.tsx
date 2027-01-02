import { useState, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import {
  Search,
  Eye,
  Terminal,
  Monitor,
  FolderSync,
  Clock,
  Download
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { SortableTh } from '../shared/SortableTh';
import { DeviceCell, ListPager } from '../shared/list';
import { RowActions } from '../shared/list/RowActions';
import {
  ErrorState,
  LoadingState,
  MissingValue,
  NoMatchState,
  StateRegion,
  loadErrorFromStatus,
  loadErrorFromThrown,
  type LoadError,
} from '../shared/states';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useJwtClaims } from '@/lib/authScope';
import type { ListPageSize } from '@breeze/shared';
import { formatDateTime as formatUserDateTime, formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { parseListHash, writeListHash } from '../shared/list/useListHashState';
import { hasPermission, usePermissions } from '@/lib/permissions';
import { navigateTo } from '@/lib/navigation';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { ConnectAgainDialog, connectAgainPermission } from './ConnectAgainDialog';
import { endReasonLabelKey } from './sessionEndReason';
import { UserLink } from './UserLink';
import '@/lib/i18n';

export type SessionType = 'terminal' | 'desktop' | 'file_transfer';
export type SessionStatus = 'pending' | 'connecting' | 'active' | 'disconnected' | 'failed';

/**
 * Teardown phase. 'pending' = the server ended the session but the
 * device has not yet acknowledged the stop; 'confirmed' = the device has.
 * Absent/'none' on live rows and on rows written before the fence shipped.
 */
export type SessionTerminationPhase = 'none' | 'pending' | 'confirmed';

export type RemoteSession = {
  id: string;
  deviceId: string;
  deviceHostname: string;
  /** The device's display name; null when it has none (the cell then shows the hostname). */
  deviceDisplayName: string | null;
  deviceOsType: string;
  /** The device's organization. */
  orgId?: string | null;
  orgName?: string | null;
  userId: string;
  userName: string;
  userEmail: string;
  /** The session's user did not come with it; the name and the address then hold only a mark. */
  userMissing?: boolean;
  type: SessionType;
  status: SessionStatus;
  terminationPhase?: SessionTerminationPhase;
  startedAt?: string;
  endedAt?: string;
  durationSeconds?: number;
  /** Seconds of the duration on VNC (#15024); null when the viewer never switched or the end is not known. */
  vncSeconds?: number | null;
  bytesTransferred?: number;
  recordingUrl?: string;
  /**
   * Why it ended (#11839): a RemoteSessionEndReason from @breeze/shared. Typed
   * as string on purpose: an API newer than this bundle may send a reason it
   * has no label for, and `endReasonLabelKey` drops it.
   */
  endReason?: string | null;
  /** The recorded failure detail, when there is one (agent error, timeout text). */
  errorMessage?: string | null;
  createdAt: string;
};

export type RemoteSessionApi = Omit<
  RemoteSession,
  'deviceHostname' | 'deviceDisplayName' | 'deviceOsType' | 'userName' | 'userEmail' | 'bytesTransferred'
> & {
  deviceHostname?: string;
  deviceDisplayName?: string | null;
  deviceOsType?: string;
  userName?: string;
  userEmail?: string;
  bytesTransferred?: number | null;
  terminationPhase?: SessionTerminationPhase | null;
  device?: { hostname?: string; displayName?: string | null; osType?: string; orgId?: string | null; orgName?: string | null };
  user?: { name?: string; email?: string };
};

export type SessionHistoryProps = {
  onViewDetails?: (session: RemoteSession) => void;
  /** Called with the filters on screen, as the server takes them. */
  onExport?: (query: URLSearchParams) => void;
  /** An export is running: the button takes no second press. */
  exporting?: boolean;
  className?: string;
};

export const sessionTypeConfig: Record<SessionType, { labelKey: string; icon: typeof Terminal; color: string }> = {
  terminal: { labelKey: 'sessionHistory.types.terminal', icon: Terminal, color: 'text-green-600 bg-green-500/10' },
  desktop: { labelKey: 'sessionHistory.types.desktop', icon: Monitor, color: 'text-blue-600 bg-blue-500/10' },
  file_transfer: { labelKey: 'sessionHistory.types.fileTransfer', icon: FolderSync, color: 'text-purple-600 bg-purple-500/10' }
};

export const sessionStatusConfig: Record<SessionStatus, { labelKey: string; color: string }> = {
  pending: { labelKey: 'sessionHistory.status.pending', color: 'bg-muted text-muted-foreground border-border' },
  connecting: { labelKey: 'sessionHistory.status.connecting', color: 'bg-warning/15 text-warning border-warning/30' },
  active: { labelKey: 'sessionHistory.status.active', color: 'bg-success/15 text-success border-success/30' },
  disconnected: { labelKey: 'sessionHistory.status.disconnected', color: 'bg-muted text-muted-foreground border-border' },
  failed: { labelKey: 'sessionHistory.status.failed', color: 'bg-destructive/15 text-destructive border-destructive/30' }
};

// A terminal row the device has not yet acknowledged is labelled
// distinctly from a confirmed end — the stream may still be tearing down.
const teardownPendingStatusConfig = {
  labelKey: 'sessionHistory.status.teardownPending',
  color: 'bg-warning/15 text-warning border-warning/30'
} as const;

export function sessionStatusBadge(session: Pick<RemoteSession, 'status' | 'terminationPhase'>): { labelKey: string; color: string } {
  if (session.terminationPhase === 'pending') return teardownPendingStatusConfig;
  return sessionStatusConfig[session.status];
}

// Format duration
function formatDuration(seconds: number | null | undefined): ReactNode {
  if (seconds === undefined || seconds === null) return <MissingValue reason="notReported" />;
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}

// Format bytes
function formatBytes(bytes: number | null | undefined): ReactNode {
  if (bytes === undefined || bytes === null) return <MissingValue reason="notReported" />;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
  return `${formatNumber(bytes / (1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
}

// Format date/time
function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Midnight of the viewer's own day, `daysAgo` days back. */
function localMidnight(daysAgo = 0): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - daysAgo);
  return date;
}

function formatDateTime(dateString: string, translate: (key: string, options?: Record<string, unknown>) => string): ReactNode {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return <MissingValue reason="unknown" />;

  const time = formatUserTime(date, { hour: '2-digit', minute: '2-digit' });
  if (isSameLocalDay(date, new Date())) return translate('sessionHistory.todayAt', { time });
  if (isSameLocalDay(date, localMidnight(1))) return translate('sessionHistory.yesterdayAt', { time });

  return formatUserDateTime(date, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
    hour: '2-digit',
    minute: '2-digit',
  });
}

type SessionStats = {
  totalSessions: number;
  totalDurationSeconds: number;
  avgDurationSeconds: number;
  /** Null when no session reported its bytes. */
  totalBytesTransferred?: number | null;
};

type SessionFilters = { type: string; status: string; userId: string; date: string; search: string };
type SessionSort = { key: 'started' | 'duration' | 'device'; dir: 'asc' | 'desc' };

/** The longest search the route takes. */
const SEARCH_MAX = 200;
const NO_FILTERS: SessionFilters = { type: 'all', status: 'all', userId: 'all', date: 'all', search: '' };
const SEARCH_DELAY_MS = 300;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type HistoryView = { filters: SessionFilters; sort: SessionSort | null; page: number; pageSize: ListPageSize };
const DEFAULT_VIEW: HistoryView = { filters: NO_FILTERS, sort: null, page: 1, pageSize: 25 };
const SORT_KEYS: readonly string[] = ['started', 'duration', 'device'] satisfies SessionSort['key'][];
/** The statuses an ended session can have. */
const ENDED_STATUSES = ['disconnected', 'failed'];
const DATE_RANGES = ['today', 'yesterday', 'week', 'month'];
const USER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `#q=…&sort=…&page=…&type=…&status=…&user=…&date=…`; what no filter has is left out. */
function parseHistoryHash(hash: string): HistoryView {
  const list = parseListHash(hash);
  const { params } = parseHashGrammar(hash, []);
  const chosen = (key: string, valid: (value: string) => boolean) => {
    const value = params[key]?.[0];
    return value !== undefined && valid(value) ? value : 'all';
  };
  return {
    filters: {
      type: chosen('type', (value) => Object.hasOwn(sessionTypeConfig, value)),
      status: chosen('status', (value) => ENDED_STATUSES.includes(value)),
      userId: chosen('user', (value) => USER_ID.test(value)),
      date: chosen('date', (value) => DATE_RANGES.includes(value)),
      search: list.search.slice(0, SEARCH_MAX).trim(),
    },
    sort: list.sort && SORT_KEYS.includes(list.sort.key) ? (list.sort as SessionSort) : null,
    page: list.page,
    pageSize: list.pageSize ?? DEFAULT_VIEW.pageSize,
  };
}

function writeHistoryHash({ filters: { type, status, userId, date, search }, sort, page, pageSize }: HistoryView): void {
  const current = window.location.hash;
  const list = writeListHash(current, {
    ...parseListHash(current), search, sort, page, pageSize: pageSize === DEFAULT_VIEW.pageSize ? null : pageSize,
  });
  const own = (value: string) => (value === 'all' ? null : [value]);
  const next = writeHashKeys(list, { type: own(type), status: own(status), user: own(userId), date: own(date) }, []);
  if (next !== current) replaceUrl(window.location.pathname + window.location.search + next);
}

/** The filters as the server takes them: every filter covers all sessions, not the rows on the page. */
function filterQuery({ type, status, userId, date, search }: SessionFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (type !== 'all') params.set('type', type);
  if (status !== 'all') params.set('status', status);
  if (userId !== 'all') params.set('userId', userId);
  if (search) params.set('search', search);
  if (date === 'today') params.set('startDate', localMidnight().toISOString());
  if (date === 'yesterday') {
    params.set('startDate', localMidnight(1).toISOString());
    params.set('endDate', new Date(localMidnight().getTime() - 1).toISOString());
  }
  if (date === 'week' || date === 'month') {
    const days = date === 'week' ? 7 : 30;
    params.set('startDate', new Date(Date.now() - days * 86_400_000).toISOString());
  }
  return params;
}

export function normalizeRemoteSession(session: RemoteSessionApi): RemoteSession {
  return {
    id: session.id,
    deviceId: session.deviceId,
    deviceHostname: session.deviceHostname ?? session.device?.hostname ?? '-',
    deviceDisplayName: session.deviceDisplayName ?? session.device?.displayName ?? null,
    deviceOsType: session.deviceOsType ?? session.device?.osType ?? '-',
    orgId: session.orgId ?? session.device?.orgId ?? null,
    orgName: session.orgName ?? session.device?.orgName ?? null,
    userId: session.userId,
    userName: session.userName ?? session.user?.name ?? '-',
    userEmail: session.userEmail ?? session.user?.email ?? '-',
    userMissing: !(session.userName ?? session.user?.name),
    type: session.type,
    status: session.status,
    terminationPhase: session.terminationPhase ?? undefined,
    startedAt: session.startedAt ?? undefined,
    endedAt: session.endedAt ?? undefined,
    durationSeconds: session.durationSeconds ?? undefined,
    vncSeconds: session.vncSeconds ?? null,
    bytesTransferred: session.bytesTransferred ?? undefined,
    recordingUrl: session.recordingUrl ?? undefined,
    endReason: session.endReason ?? null,
    errorMessage: session.errorMessage ?? null,
    createdAt: session.createdAt
  };
}

export default function SessionHistory({ onViewDetails, onExport, exporting = false, className }: SessionHistoryProps) {
  const { t } = useTranslation('remote');
  const { permissions } = usePermissions();
  const permits = (permission: string) => {
    const [resource, action] = permission.split(':') as [PermissionResource, PermissionAction];
    return hasPermission(permissions, resource, action);
  };
  const [again, setAgain] = useState<RemoteSession | null>(null);
  const jwt = useJwtClaims();
  // The server lists a caller's own sessions; only a platform account gets those of everyone.
  const ofAllUsers = jwt.status === 'resolved' && jwt.claims.scope === 'system';

  // Filters and page live in the address, so that a reload or a link shows the same list.
  const shown = useRef(DEFAULT_VIEW);
  const [{ filters, sort, page, pageSize }, setView] = useHashState<HistoryView>(DEFAULT_VIEW, (hash) => {
    // The same view stays the same object, so that it is not asked for again.
    const next = parseHistoryHash(hash);
    return JSON.stringify(next) === JSON.stringify(shown.current) ? shown.current : next;
  });
  shown.current = { filters, sort, page, pageSize };
  const [searchText, setSearchText] = useState('');
  // The first request waits until the address was read.
  const [ready, setReady] = useState(false);
  useIsomorphicLayoutEffect(() => setReady(true), []);
  // A link, Back or Forward puts its search into the box.
  useIsomorphicLayoutEffect(() => {
    setSearchText((text) => (text.trim() === filters.search ? text : filters.search));
  }, [filters.search]);
  const [reload, setReload] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [sessions, setSessions] = useState<RemoteSession[]>([]);
  // `for`: the filters these totals are of, so that they never stand beside other filters.
  const [totals, setTotals] = useState<{ for: SessionFilters; total: number; stats: SessionStats } | null>(null);
  // Everyone seen so far: a filter on one user must not take the others out of the menu.
  const [users, setUsers] = useState<ReadonlyMap<string, string | null>>(new Map());
  const requestRef = useRef(0);
  // fetchWithAuth sends the organization chosen in the header; another one is another list.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [listOrgId, setListOrgId] = useState(currentOrgId);
  if (listOrgId !== currentOrgId) {
    setListOrgId(currentOrgId);
    setSessions([]);
    setTotals(null);
    setUsers(new Map());
    // The first organization of a visit is the one the address was opened for: its page and user stay.
    if (listOrgId) setView({ filters: { ...filters, userId: 'all' }, sort, page: 1, pageSize });
  }
  useIsomorphicLayoutEffect(() => {
    if (ready) writeHistoryHash(shown.current);
  }, [listOrgId]);

  const changeView = (change: Partial<HistoryView>) => {
    const next = { filters, sort, page: 1, pageSize, ...change };
    writeHistoryHash(next);
    setView(next);
  };
  // The text column starts at A, the others with the largest or newest.
  const changeSort = (key: SessionSort['key']) => changeView({
    sort: sort?.key === key
      ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: key === 'device' ? 'asc' : 'desc' },
  });
  const changeFilters = (change: Partial<SessionFilters>) => changeView({ filters: { ...filters, ...change } });

  useEffect(() => {
    const search = searchText.trim();
    if (search === filters.search) return;
    const timer = setTimeout(() => changeFilters({ search }), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  // `filters` holds everything `changeFilters` reads that can change meanwhile
  }, [searchText, filters, sort, pageSize]);

  useEffect(() => {
    if (!ready) return;
    const request = ++requestRef.current;
    const isCurrent = () => request === requestRef.current;
    setIsLoading(true);
    setError(null);

    const load = async () => {
      const params = filterQuery(filters);
      params.set('limit', String(pageSize));
      params.set('page', String(page));
      if (sort) {
        params.set('sort', sort.key);
        params.set('dir', sort.dir);
      }
      const response = await fetchWithAuth(`/remote/sessions/history?${params.toString()}`);
      const body = await response.json().catch(() => null);
      if (!response.ok) throw loadErrorFromStatus(response.status, body);
      if (!Array.isArray(body?.data) || typeof body.pagination?.total !== 'number' || !body.stats) {
        throw new Error('unexpected answer for the session history');
      }
      if (!isCurrent()) return;
      const rows = (body.data as RemoteSessionApi[]).map(normalizeRemoteSession);
      setSessions(rows);
      setTotals({ for: filters, total: body.pagination.total, stats: body.stats });
      setUsers((known) => new Map([...known, ...rows.map((row) => [row.userId, row.userMissing ? null : row.userName] as const)]));
      setIsLoading(false);
    };

    load().catch((err: unknown) => {
      if (!isCurrent()) return;
      const failure = loadErrorFromThrown(err);
      if (!failure) return; // the session ended: the auth redirect handles it
      setSessions([]);
      setTotals(null);
      setError(failure);
      setIsLoading(false);
    });

    return () => {
      requestRef.current += 1;
    };
  }, [ready, filters, sort, page, pageSize, reload, listOrgId]);

  const sorting = {
    activeSort: sort?.key ?? null,
    direction: sort?.dir ?? 'desc',
    onSort: changeSort,
    namespace: 'common',
    className: 'px-4 font-semibold',
  } as const;

  const stats = totals?.for === filters ? totals.stats : null;
  const total = totals?.for === filters ? totals.total : null;
  const isFiltered = filters !== NO_FILTERS && Object.keys(NO_FILTERS).some(
    (key) => filters[key as keyof SessionFilters] !== NO_FILTERS[key as keyof SessionFilters],
  );

  return (
    <div className={cn('rounded-lg border bg-card shadow-xs', className)}>
      {/* Header with stats */}
      <div className="border-b p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold">{t('sessionHistory.title')}</h2>
            <p className="text-sm text-muted-foreground">
              {ofAllUsers ? t('sessionHistory.subtitleAllUsers') : t('sessionHistory.subtitle')}
            </p>
          </div>
          {onExport && (
            <button
              type="button"
              // What is typed counts, also before the list has caught up with it.
              onClick={() => {
                if (!exporting) onExport(filterQuery({ ...filters, search: searchText.trim() }));
              }}
              aria-disabled={exporting || undefined}
              className="flex items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              <Download className="h-4 w-4" />
              {t('common:actions.export')}
            </button>
          )}
        </div>

        {/* Totals of every session that matches the filters. After a failed read there are none. */}
        {stats && (
        <div className="mt-4 grid gap-4 sm:grid-cols-4" data-testid="session-stats">
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4" />
              {t('sessionHistory.stats.totalSessions')}
            </div>
            <p className="mt-1 text-2xl font-bold">{formatNumber(stats.totalSessions)}</p>
          </div>
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4" />
              {t('sessionHistory.stats.totalDuration')}
            </div>
            <p className="mt-1 text-2xl font-bold">{stats.totalSessions === 0 ? <MissingValue reason="none" /> : formatDuration(stats.totalDurationSeconds)}</p>
          </div>
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4" />
              {t('sessionHistory.stats.averageDuration')}
            </div>
            <p className="mt-1 text-2xl font-bold">{stats.totalSessions === 0 ? <MissingValue reason="notApplicable" /> : formatDuration(stats.avgDurationSeconds)}</p>
          </div>
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <FolderSync className="h-4 w-4" />
              {t('sessionHistory.stats.dataTransferred')}
            </div>
            <p className="mt-1 text-2xl font-bold">{stats.totalSessions === 0 ? <MissingValue reason="none" /> : formatBytes(stats.totalBytesTransferred)}</p>
          </div>
        </div>
        )}
      </div>

      {/* Filters */}
      <div className="border-b p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center flex-wrap">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t('sessionHistory.searchPlaceholder')}
              aria-label={t('sessionHistory.searchPlaceholder')}
              maxLength={SEARCH_MAX}
              value={searchText}
              onChange={event => setSearchText(event.target.value)}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <FilterSelect
            label={t('sessionHistory.filters.typeFilterLabel')}
            value={filters.type}
            onChange={event => changeFilters({ type: event.target.value })}
            className="h-10"
          >
            <option value="all">{t('sessionHistory.filters.allTypes')}</option>
            <option value="terminal">{t('sessionHistory.types.terminal')}</option>
            <option value="desktop">{t('sessionHistory.types.desktop')}</option>
            <option value="file_transfer">{t('sessionHistory.types.fileTransfer')}</option>
          </FilterSelect>

          <FilterSelect
            label={t('common:labels.status')}
            value={filters.status}
            onChange={event => changeFilters({ status: event.target.value })}
            className="h-10"
          >
            <option value="all">{t('sessionHistory.filters.allStatuses')}</option>
            {ENDED_STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(/* i18n-dynamic */ sessionStatusConfig[status as SessionStatus].labelKey)}
              </option>
            ))}
          </FilterSelect>

          {ofAllUsers && (users.size > 1 || filters.userId !== 'all') && (
          <FilterSelect
            label={t('sessionHistory.filters.userFilterLabel')}
            value={filters.userId}
            onChange={event => changeFilters({ userId: event.target.value })}
            className="h-10"
          >
            <option value="all">{t('sessionHistory.filters.allUsers')}</option>
            {Array.from(users, ([id, name]) => (
              <option key={id} value={id}>{name ?? t('sessionHistoryPage.unknownUser')}</option>
            ))}
            {/* A link can name someone without a session in the list. */}
            {filters.userId !== 'all' && !users.has(filters.userId) && (
              <option value={filters.userId}>{t('sessionHistoryPage.unknownUser')}</option>
            )}
          </FilterSelect>
          )}

          <FilterSelect
            label={t('sessionHistory.filters.dateFilterLabel')}
            value={filters.date}
            onChange={event => changeFilters({ date: event.target.value })}
            className="h-10"
          >
            <option value="all">{t('sessionHistory.filters.allTime')}</option>
            <option value="today">{t('sessionHistory.filters.today')}</option>
            <option value="yesterday">{t('sessionHistory.filters.yesterday')}</option>
            <option value="week">{t('sessionHistory.filters.lastSevenDays')}</option>
            <option value="month">{t('sessionHistory.filters.lastThirtyDays')}</option>
          </FilterSelect>
        </div>
      </div>

      <StateRegion label={t('sessionHistory.title')}>
      {error ? (
        <div className="p-4">
          <ErrorState
            testId="session-history-error"
            title={t('sessionHistory.errors.load')}
            kind={error.kind === 'timeout' ? 'timeout' : 'error'}
            message={error.message}
            onRetry={error.retryable ? () => setReload((n) => n + 1) : undefined}
          />
        </div>
      ) : isLoading ? (
        <LoadingState layout="rows" columns={8} testId="session-history-loading" />
      ) : sessions.length === 0 && isFiltered ? (
        <NoMatchState
          object={t('common:stateParts.objects.sessions')}
          testId="session-history-no-match"
          onClearFilters={() => {
            setSearchText('');
            changeFilters(NO_FILTERS);
          }}
        />
      ) : (
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('common:labels.type')}</th>
              <SortableTh sortKey="device" label={t('common:labels.device')} {...sorting} />
              <th className="px-4 py-3">{t('common:labels.user')}</th>
              <SortableTh sortKey="started" label={t('sessionHistory.columns.started')} {...sorting} />
              <SortableTh sortKey="duration" label={t('sessionHistory.columns.duration')} {...sorting} />
              <th className="px-4 py-3">{t('sessionHistory.columns.data')}</th>
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {sessions.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('sessionHistory.noSessions')}
                </td>
              </tr>
            ) : (
              sessions.map(session => {
                const TypeIcon = sessionTypeConfig[session.type].icon;

                return (
                  <tr
                    key={session.id}
                    className="transition hover:bg-muted/40 cursor-pointer"
                    onClick={() => onViewDetails?.(session)}
                  >
                    <td className="px-4 py-3">
                      <div className={cn(
                        'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium',
                        sessionTypeConfig[session.type].color
                      )}>
                        <TypeIcon className="h-3 w-3" />
                        {t(/* i18n-dynamic */ sessionTypeConfig[session.type].labelKey)}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div>
                        <DeviceCell device={{ id: session.deviceId, name: deviceDisplayLabel(session.deviceDisplayName, session.deviceHostname, session.deviceId), hostname: session.deviceHostname, orgId: session.orgId, orgName: session.orgName }} />
                        <p className="text-xs text-muted-foreground capitalize">{session.deviceOsType}</p>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {session.userMissing ? (
                        <p className="text-sm font-medium"><MissingValue reason="unknown" /></p>
                      ) : (
                      <div>
                        <p className="text-sm font-medium"><UserLink id={session.userId} name={session.userName} /></p>
                        <p className="text-xs text-muted-foreground">{session.userEmail}</p>
                      </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatDateTime(session.startedAt || session.createdAt, (key, options) => t(/* i18n-dynamic */ key, options))}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {formatDuration(session.durationSeconds)}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {/* The server sends null for a session that moved 0 bytes and for one without a count. */}
                      {session.bytesTransferred === undefined ? <MissingValue reason="unknown" /> : formatBytes(session.bytesTransferred)}
                    </td>
                    <td className="px-4 py-3">
                      <span className={cn(
                        'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                        sessionStatusBadge(session).color
                      )}>
                        {t(/* i18n-dynamic */ sessionStatusBadge(session).labelKey)}
                      </span>
                      {endReasonLabelKey(session.endReason) && (
                        <p className="mt-1 text-xs text-muted-foreground" data-testid="session-end-reason">
                          {t(/* i18n-dynamic */ endReasonLabelKey(session.endReason)!)}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onViewDetails?.(session);
                          }}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                          title={t('sessionHistory.viewDetails')}
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                        <span role="presentation" onClick={(e) => e.stopPropagation()}>
                          <RowActions
                            row={session}
                            rowId={session.id}
                            rowLabel={deviceDisplayLabel(session.deviceDisplayName, session.deviceHostname, session.deviceId)}
                            permits={permits}
                            testId="session"
                            actions={[
                              {
                                id: 'connect',
                                label: t('sessionHistory.connectAgain.title'),
                                permission: connectAgainPermission(session.type),
                                appliesTo: () => true,
                                surfaces: ['row'],
                                run: async () => setAgain(session),
                              },
                              {
                                id: 'device',
                                label: t('sessionHistory.openDevice'),
                                permission: 'devices:read',
                                appliesTo: () => true,
                                surfaces: ['row'],
                                run: async () => void navigateTo(`/devices/${encodeURIComponent(session.deviceId)}`),
                              },
                            ]}
                          />
                        </span>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      )}
      </StateRegion>

      {total !== null && total > 0 && !error && (
        <ListPager
          page={page}
          pageSize={pageSize}
          total={total}
          pageRowCount={sessions.length}
          onPageChange={(next) => changeView({ page: next })}
          onPageSizeChange={(size) => changeView({ pageSize: size })}
          testId="session-history-pager"
        />
      )}
      {again && <ConnectAgainDialog session={again} onClose={() => setAgain(null)} />}
    </div>
  );
}
