import { useMemo, useState, useEffect, useCallback } from 'react';
import {
  Search,
  ChevronLeft,
  ChevronRight,
  Eye,
  Terminal,
  Monitor,
  FolderSync,
  Clock,
  User,
  Calendar,
  Filter,
  Download,
  Loader2
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { DeviceCell } from '../shared/list';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { fetchWithAuth } from '@/stores/auth';
import { formatDateTime as formatUserDateTime, formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { endReasonLabelKey } from './sessionEndReason';
import '@/lib/i18n';

const DATE_LOCALE = 'en-US';
const DATE_TIME_ZONE = 'UTC';
const FALLBACK_LABEL = '-';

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
  userId: string;
  userName: string;
  userEmail: string;
  type: SessionType;
  status: SessionStatus;
  terminationPhase?: SessionTerminationPhase;
  startedAt?: string;
  endedAt?: string;
  durationSeconds?: number;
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
  device?: { hostname?: string; displayName?: string | null; osType?: string };
  user?: { name?: string; email?: string };
};

export type SessionHistoryProps = {
  sessions?: RemoteSession[];
  loading?: boolean;
  onViewDetails?: (session: RemoteSession) => void;
  onExport?: () => void;
  pageSize?: number;
  limit?: number;
  className?: string;
};

const sessionTypeConfig: Record<SessionType, { labelKey: string; icon: typeof Terminal; color: string }> = {
  terminal: { labelKey: 'sessionHistory.types.terminal', icon: Terminal, color: 'text-green-600 bg-green-500/10' },
  desktop: { labelKey: 'sessionHistory.types.desktop', icon: Monitor, color: 'text-blue-600 bg-blue-500/10' },
  file_transfer: { labelKey: 'sessionHistory.types.fileTransfer', icon: FolderSync, color: 'text-purple-600 bg-purple-500/10' }
};

const sessionStatusConfig: Record<SessionStatus, { labelKey: string; color: string }> = {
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
function formatDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null) return '-';
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}

// Format bytes
function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || bytes === 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
  return `${formatNumber(bytes / (1024 * 1024 * 1024), { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
}

// Format date/time
function isSameUtcDate(a: Date, b: Date): boolean {
  return a.getUTCFullYear() === b.getUTCFullYear()
    && a.getUTCMonth() === b.getUTCMonth()
    && a.getUTCDate() === b.getUTCDate();
}

function formatDateTime(dateString: string | undefined, translate: (key: string, options?: Record<string, unknown>) => string): string {
  if (!dateString) return '-';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const isToday = isSameUtcDate(date, now);

  if (isToday) {
    return translate('sessionHistory.todayAt', { time: formatUserTime(date, {
      locale: DATE_LOCALE,
      hour: '2-digit',
      minute: '2-digit',
      timeZone: DATE_TIME_ZONE
    }) });
  }

  const yesterday = new Date(now);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const isYesterday = isSameUtcDate(date, yesterday);

  if (isYesterday) {
    return translate('sessionHistory.yesterdayAt', { time: formatUserTime(date, {
      locale: DATE_LOCALE,
      hour: '2-digit',
      minute: '2-digit',
      timeZone: DATE_TIME_ZONE
    }) });
  }

  return formatUserDateTime(date, {
    locale: DATE_LOCALE,
    month: 'short',
    day: 'numeric',
    year: date.getUTCFullYear() !== now.getUTCFullYear() ? 'numeric' : undefined,
    hour: '2-digit',
    minute: '2-digit',
    timeZone: DATE_TIME_ZONE
  });
}

export function normalizeRemoteSession(session: RemoteSessionApi): RemoteSession {
  return {
    id: session.id,
    deviceId: session.deviceId,
    deviceHostname: session.deviceHostname ?? session.device?.hostname ?? FALLBACK_LABEL,
    deviceDisplayName: session.deviceDisplayName ?? session.device?.displayName ?? null,
    deviceOsType: session.deviceOsType ?? session.device?.osType ?? FALLBACK_LABEL,
    userId: session.userId,
    userName: session.userName ?? session.user?.name ?? FALLBACK_LABEL,
    userEmail: session.userEmail ?? session.user?.email ?? FALLBACK_LABEL,
    type: session.type,
    status: session.status,
    terminationPhase: session.terminationPhase ?? undefined,
    startedAt: session.startedAt ?? undefined,
    endedAt: session.endedAt ?? undefined,
    durationSeconds: session.durationSeconds ?? undefined,
    bytesTransferred: session.bytesTransferred ?? undefined,
    recordingUrl: session.recordingUrl ?? undefined,
    endReason: session.endReason ?? null,
    errorMessage: session.errorMessage ?? null,
    createdAt: session.createdAt
  };
}

export default function SessionHistory({
  sessions: propSessions,
  loading = false,
  onViewDetails,
  onExport,
  pageSize = 10,
  limit,
  className
}: SessionHistoryProps) {
  const { t } = useTranslation('remote');
  const [sessions, setSessions] = useState<RemoteSession[]>(propSessions ?? []);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [userFilter, setUserFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [isLoading, setIsLoading] = useState(loading || !propSessions);

  // Get unique users for filter
  const uniqueUsers = useMemo(() => {
    const users = new Map<string, { name: string; email: string }>();
    for (const session of sessions) {
      if (!users.has(session.userId)) {
        users.set(session.userId, { name: session.userName, email: session.userEmail });
      }
    }
    return Array.from(users.entries()).map(([id, data]) => ({ id, ...data }));
  }, [sessions]);

  // Filter sessions
  const filteredSessions = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const now = new Date();

    return sessions.filter(session => {
      const matchesQuery = normalizedQuery.length === 0
        ? true
        : session.deviceHostname.toLowerCase().includes(normalizedQuery) ||
          (session.deviceDisplayName ?? '').toLowerCase().includes(normalizedQuery) ||
          session.userName.toLowerCase().includes(normalizedQuery) ||
          session.userEmail.toLowerCase().includes(normalizedQuery);

      const matchesType = typeFilter === 'all' ? true : session.type === typeFilter;

      const matchesUser = userFilter === 'all' ? true : session.userId === userFilter;

      let matchesDate = true;
      if (dateFilter !== 'all') {
        const sessionDate = new Date(session.createdAt);
        const diffMs = now.getTime() - sessionDate.getTime();
        const diffDays = diffMs / (1000 * 60 * 60 * 24);

        switch (dateFilter) {
          case 'today':
            matchesDate = isSameUtcDate(sessionDate, now);
            break;
          case 'yesterday': {
            const yesterday = new Date(now);
            yesterday.setUTCDate(yesterday.getUTCDate() - 1);
            matchesDate = isSameUtcDate(sessionDate, yesterday);
            break;
          }
          case 'week':
            matchesDate = diffDays <= 7;
            break;
          case 'month':
            matchesDate = diffDays <= 30;
            break;
        }
      }

      return matchesQuery && matchesType && matchesUser && matchesDate;
    });
  }, [sessions, query, typeFilter, userFilter, dateFilter]);

  // Pagination
  const totalPages = Math.ceil(filteredSessions.length / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedSessions = filteredSessions.slice(startIndex, startIndex + pageSize);

  // Stats
  const stats = useMemo(() => {
    const filtered = filteredSessions;
    const totalDuration = filtered.reduce((sum, s) => sum + (s.durationSeconds || 0), 0);
    const avgDuration = filtered.length > 0 ? totalDuration / filtered.length : 0;
    const totalBytes = filtered.reduce((sum, s) => sum + (s.bytesTransferred || 0), 0);
    const byType = {
      terminal: filtered.filter(s => s.type === 'terminal').length,
      desktop: filtered.filter(s => s.type === 'desktop').length,
      file_transfer: filtered.filter(s => s.type === 'file_transfer').length
    };

    return {
      total: filtered.length,
      totalDuration,
      avgDuration: Math.round(avgDuration),
      totalBytes,
      byType
    };
  }, [filteredSessions]);

  // Fetch sessions from API
  const fetchSessions = useCallback(async () => {
    setIsLoading(true);
    try {
      const params = new URLSearchParams();
      if (typeFilter !== 'all') params.set('type', typeFilter);
      if (userFilter !== 'all') params.set('userId', userFilter);
      params.set('limit', String(limit ?? 100));

      const response = await fetchWithAuth(`/remote/sessions/history?${params.toString()}`);

      if (response.ok) {
        const data = await response.json();
        const normalized = (data.data ?? []).map((session: RemoteSessionApi) => normalizeRemoteSession(session));
        setSessions(normalized);
      }
    } catch (error) {
      console.error('Failed to fetch sessions:', error);
    } finally {
      setIsLoading(false);
    }
  }, [typeFilter, userFilter, limit]);

  // Use prop sessions if provided
  useEffect(() => {
    if (propSessions) {
      setSessions(propSessions);
      setIsLoading(loading);
      return;
    }
    void fetchSessions();
  }, [propSessions, loading, fetchSessions]);

  return (
    <div className={cn('rounded-lg border bg-card shadow-xs', className)}>
      {/* Header with stats */}
      <div className="border-b p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold">{t('sessionHistory.title')}</h2>
            <p className="text-sm text-muted-foreground">
              {t('sessionHistory.subtitle')}
            </p>
          </div>
          {onExport && (
            <button
              type="button"
              onClick={onExport}
              className="flex items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              <Download className="h-4 w-4" />
              {t('common:actions.export')}
            </button>
          )}
        </div>

        {/* Stats Cards */}
        <div className="mt-4 grid gap-4 sm:grid-cols-4">
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4" />
              {t('sessionHistory.stats.totalSessions')}
            </div>
            <p className="mt-1 text-2xl font-bold">{stats.total}</p>
          </div>
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4" />
              {t('sessionHistory.stats.totalDuration')}
            </div>
            <p className="mt-1 text-2xl font-bold">{formatDuration(stats.totalDuration)}</p>
          </div>
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Clock className="h-4 w-4" />
              {t('sessionHistory.stats.averageDuration')}
            </div>
            <p className="mt-1 text-2xl font-bold">{formatDuration(stats.avgDuration)}</p>
          </div>
          <div className="rounded-lg border bg-muted/30 p-4">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <FolderSync className="h-4 w-4" />
              {t('sessionHistory.stats.dataTransferred')}
            </div>
            <p className="mt-1 text-2xl font-bold">{formatBytes(stats.totalBytes)}</p>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="border-b p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center flex-wrap">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t('sessionHistory.searchPlaceholder')}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setCurrentPage(1);
              }}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <FilterSelect
            label={t('sessionHistory.filters.typeFilterLabel')}
            value={typeFilter}
            onChange={event => {
              setTypeFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="h-10"
          >
            <option value="all">{t('sessionHistory.filters.allTypes')}</option>
            <option value="terminal">{t('sessionHistory.types.terminal')}</option>
            <option value="desktop">{t('sessionHistory.types.desktop')}</option>
            <option value="file_transfer">{t('sessionHistory.types.fileTransfer')}</option>
          </FilterSelect>

          <FilterSelect
            label={t('sessionHistory.filters.userFilterLabel')}
            value={userFilter}
            onChange={event => {
              setUserFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="h-10"
          >
            <option value="all">{t('sessionHistory.filters.allUsers')}</option>
            {uniqueUsers.map(user => (
              <option key={user.id} value={user.id}>{user.name}</option>
            ))}
          </FilterSelect>

          <FilterSelect
            label={t('sessionHistory.filters.dateFilterLabel')}
            value={dateFilter}
            onChange={event => {
              setDateFilter(event.target.value);
              setCurrentPage(1);
            }}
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

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('common:labels.type')}</th>
              <th className="px-4 py-3">{t('common:labels.device')}</th>
              <th className="px-4 py-3">{t('common:labels.user')}</th>
              <th className="px-4 py-3">{t('sessionHistory.columns.started')}</th>
              <th className="px-4 py-3">{t('sessionHistory.columns.duration')}</th>
              <th className="px-4 py-3">{t('sessionHistory.columns.data')}</th>
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {isLoading ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center">
                  <Loader2 className="h-6 w-6 animate-spin mx-auto text-muted-foreground" />
                </td>
              </tr>
            ) : paginatedSessions.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('sessionHistory.noSessions')}
                </td>
              </tr>
            ) : (
              paginatedSessions.map(session => {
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
                        <DeviceCell device={{ id: session.deviceId, name: deviceDisplayLabel(session.deviceDisplayName, session.deviceHostname, session.deviceId), hostname: session.deviceHostname }} showOrg={false} />
                        <p className="text-xs text-muted-foreground capitalize">{session.deviceOsType}</p>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div>
                        <p className="text-sm font-medium">{session.userName}</p>
                        <p className="text-xs text-muted-foreground">{session.userEmail}</p>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatDateTime(session.startedAt || session.createdAt, (key, options) => t(/* i18n-dynamic */ key, options))}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {formatDuration(session.durationSeconds)}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatBytes(session.bytesTransferred)}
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
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between border-t px-4 py-3">
          <p className="text-sm text-muted-foreground">
            {t('sessionHistory.showing', { start: startIndex + 1, end: Math.min(startIndex + pageSize, filteredSessions.length), total: filteredSessions.length })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm">
              {t('sessionHistory.page', { current: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
