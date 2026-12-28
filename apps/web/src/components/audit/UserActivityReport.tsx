import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, Download, TrendingUp, User, Users } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useStableT } from '@/lib/i18n/useStableT';
import { useLatest } from '../organizations/record/orgRecordFetch';
import { StateRegion, useStateRegion } from '../shared/states/StateRegion';
import { AuditCorrectionMark, useAuditCorrectionText, type AuditCorrectionFields } from './AuditCorrectionMark';

type ActivityEntry = AuditCorrectionFields & {
  id: string;
  userName: string;
  timestamp: string;
  action: string;
  resource: string;
  ipAddress: string;
};

/** Entries counted, and how many of them a later entry corrects. */
type ActionCount = { count: number; corrected: number };

type UserOption = {
  id: string;
  name: string;
};

/** Why a read failed, in words for the page. */
type Failure = { failure: string };
/** What a read gave; null while it runs. */
type ReadState<T> = T | Failure | null;

const isFailure = (value: unknown): value is Failure =>
  typeof value === 'object' && value !== null && 'failure' in value;

const activityPath = (userId: string) =>
  userId === 'all' ? '/audit-logs?limit=100' : `/audit-logs?limit=100&userId=${encodeURIComponent(userId)}`;

const formatTimestamp = (value: string, timezone?: string) => formatDateTime(value, { timeZone: timezone });

interface UserActivityReportProps {
  timezone?: string;
}

function ReportLoading() {
  const { t } = useTranslation('common');
  return (
    <div role="status" aria-label={t('stateParts.loading')} data-state-loading="" className="flex h-48 items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
    </div>
  );
}

/** Drawn in a `StateRegion`, which keeps keyboard focus when Retry takes the button away. */
function ReportError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation('admin');
  const region = useStateRegion();
  return (
    <div className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
      <p role="alert">{message}</p>
      <button
        type="button"
        data-state-retry=""
        onClick={event => {
          region?.retryStarted(event.currentTarget);
          onRetry();
        }}
        className="text-sm text-primary hover:underline"
      >
        {t('audit.userActivityReport.retry')}
      </button>
    </div>
  );
}

export default function UserActivityReport({ timezone }: UserActivityReportProps) {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const formatAuditAction = useAuditActionFormatter();
  const correctionText = useAuditCorrectionText();
  /** A number of actions, followed by how many of them were corrected, if any were. */
  const withCorrected = (total: string, corrected: number) =>
    corrected > 0 ? t('audit.correction.totalWithCorrected', { total, count: corrected }) : total;
  const [people, setPeople] = useState<ReadState<UserOption[]>>(null);
  const [activityRead, setActivityRead] = useState<ReadState<ActivityEntry[]>>(null);
  const [selectedUserId, setSelectedUserId] = useState('all');
  const peopleLatest = useLatest<ReadState<UserOption[]>>();
  const activityLatest = useLatest<ReadState<ActivityEntry[]>>();

  /**
   * Reads one path. A failure is a value, not a rejection, so `useLatest` drops
   * it as well when it belongs to an earlier choice. Null after a 401: the page
   * goes to the login and keeps its loading state until then.
   */
  const read = useCallback(async <T,>(path: string, failed: () => string, parse: (body: Record<string, unknown>) => T): Promise<ReadState<T>> => {
    try {
      const res = await fetchWithAuth(path);
      if (res.status === 401) {
        void navigateTo('/login', { replace: true });
        return null;
      }
      if (!res.ok) return { failure: failed() };
      return parse(await res.json());
    } catch (err) {
      return { failure: err instanceof Error ? err.message : stableT('audit.userActivityReport.errors.loadData') };
    }
  }, [stableT]);

  const loadPeople = useCallback(async () => {
    setPeople(null);
    const result = await peopleLatest.run(read(
      '/users?limit=100',
      () => stableT('audit.userActivityReport.errors.fetchUsers'),
      body => ((body.users || []) as UserOption[]).map(({ id, name }) => ({ id, name })),
    ));
    if (result !== undefined) setPeople(result);
  }, [peopleLatest, read, stableT]);

  const loadActivity = useCallback(async () => {
    setActivityRead(null);
    const result = await activityLatest.run(read(
      activityPath(selectedUserId),
      () => stableT('audit.userActivityReport.errors.fetchActivity'),
      body => ((body.entries || body.logs || []) as Array<ActivityEntry & { user?: { name: string } }>)
        // A correcting entry is a note on another entry, not something a person did.
        .filter(entry => !entry.corrects)
        .map(entry => ({
          id: entry.id,
          userName: entry.userName || entry.user?.name || stableT('audit.userActivityReport.unknown'),
          timestamp: entry.timestamp,
          action: entry.action,
          resource: entry.resource,
          ipAddress: entry.ipAddress,
          correction: entry.correction
        })),
    ));
    if (result !== undefined) setActivityRead(result);
  }, [activityLatest, read, selectedUserId, stableT]);

  useEffect(() => { void loadPeople(); }, [loadPeople]);
  useEffect(() => { void loadActivity(); }, [loadActivity]);

  /** Clears the read in the same render, so that no numbers stand under another name. */
  const choosePerson = (userId: string) => {
    setSelectedUserId(userId);
    setActivityRead(null);
  };

  /** Reads again what failed, and only that. */
  const retry = () => {
    if (isFailure(people)) void loadPeople();
    if (isFailure(activityRead)) void loadActivity();
  };

  const users: UserOption[] = [
    { id: 'all', name: t('audit.userActivityReport.allUsers') },
    ...(Array.isArray(people) ? people : [])
  ];
  const selectedUserLabel =
    users.find(user => user.id === selectedUserId)?.name ?? t('audit.userActivityReport.allUsers');

  const activity = useMemo(() => (Array.isArray(activityRead) ? activityRead : []), [activityRead]);

  const stats = useMemo(() => {
    const counts: Record<string, ActionCount> = {};
    activity.forEach(entry => {
      const known = (counts[entry.action] ??= { count: 0, corrected: 0 });
      known.count += 1;
      if (entry.correction) known.corrected += 1;
    });
    return counts;
  }, [activity]);

  const totalActions = activity.length;
  const totalCorrected = activity.filter(entry => entry.correction).length;
  const topAction = useMemo(() => {
    return Object.entries(stats).reduce(
      (acc, [action, { count, corrected }]) => {
        if (count > acc.count) return { action, count, corrected };
        return acc;
      },
      { action: 'n/a', count: 0, corrected: 0 }
    );
  }, [stats]);
  const sortedTimeline = [...activity].sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );

  const handleExportActivity = async () => {
    try {
      const params = selectedUserId !== 'all' ? `?userId=${selectedUserId}` : '';
      const response = await fetchWithAuth(`/audit-logs/export${params}`);

      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }

      if (response.ok) {
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `user-activity-${new Date().toISOString().split('T')[0]}.csv`;
        a.click();
        window.URL.revokeObjectURL(url);
      }
    } catch {
      // Handle error silently or show notification
    }
  };

  const failure = isFailure(people) ? people.failure : isFailure(activityRead) ? activityRead.failure : null;
  const peopleKnown = Array.isArray(people);

  return (
    <div className="space-y-6 rounded-lg border bg-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('audit.userActivityReport.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('audit.userActivityReport.description')}</p>
        </div>
        {peopleKnown && (
          <button
            type="button"
            onClick={handleExportActivity}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Download className="h-4 w-4" />
            {t('audit.userActivityReport.exportActivity')}
          </button>
        )}
      </div>

      {peopleKnown && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm">
            <Users className="h-4 w-4 text-muted-foreground" />
            <select
              value={selectedUserId}
              onChange={event => choosePerson(event.target.value)}
              className="bg-transparent text-sm font-medium text-foreground outline-hidden"
            >
              {users.map(user => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </div>
          <span className="text-sm text-muted-foreground">
            {t('audit.userActivityReport.selectedActivity', { user: selectedUserLabel })}
          </span>
        </div>
      )}

      <StateRegion label={t('audit.userActivityReport.title')}>
        {failure !== null ? (
          <ReportError message={failure} onRetry={retry} />
        ) : !peopleKnown || activityRead === null ? (
          <ReportLoading />
        ) : (
          <div className="space-y-6">
            <div className="grid gap-4 md:grid-cols-3">
              <div className="rounded-lg border bg-background p-4">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <Activity className="h-4 w-4 text-muted-foreground" />
                  {t('audit.userActivityReport.totalActions')}
                </div>
                <p data-testid="user-activity-total" className="mt-3 text-2xl font-semibold">{withCorrected(String(totalActions), totalCorrected)}</p>
              </div>
              <div className="rounded-lg border bg-background p-4">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <TrendingUp className="h-4 w-4 text-muted-foreground" />
                  {t('audit.userActivityReport.topAction')}
                </div>
                <p className="mt-3 text-2xl font-semibold">
                  {topAction.action === 'n/a' ? t('audit.userActivityReport.notApplicable') : formatAuditAction(topAction.action)}
                </p>
                <p data-testid="user-activity-top-count" className="text-sm text-muted-foreground">
                  {withCorrected(t('audit.userActivityReport.occurrences', { count: topAction.count }), topAction.corrected)}
                </p>
              </div>
              <div className="rounded-lg border bg-background p-4">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <User className="h-4 w-4 text-muted-foreground" />
                  {t('audit.userActivityReport.distinctActions')}
                </div>
                <p data-testid="user-activity-distinct" className="mt-3 text-2xl font-semibold">{Object.keys(stats).length}</p>
              </div>
            </div>

            <div className="grid gap-6 lg:grid-cols-[1.2fr_0.8fr]">
              <div className="rounded-lg border bg-background p-4">
                <h3 className="text-sm font-semibold">{t('audit.userActivityReport.activityTimeline')}</h3>
                <div className="mt-4 space-y-4">
                  {sortedTimeline.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('audit.userActivityReport.noActivity')}</p>
                  ) : (
                    sortedTimeline.slice(0, 10).map((entry, index) => (
                      <div key={entry.id} data-testid="user-activity-timeline-entry" className="flex items-start gap-4">
                        <div
                          className={cn(
                            'mt-1 h-3 w-3 rounded-full border-2 border-primary bg-background',
                            index === 0 && 'bg-primary'
                          )}
                        />
                        <div className="flex-1 border-l border-dashed border-muted pl-4">
                          <p className="text-xs text-muted-foreground">{formatTimestamp(entry.timestamp, timezone)}</p>
                          <p className="text-sm font-medium text-foreground">
                            {formatAuditAction(entry.action)} - {entry.resource}
                          </p>
                          {entry.correction && (
                            <AuditCorrectionMark
                              outcome={entry.correction.outcome}
                              sentence={correctionText.sentence(entry.correction)}
                              className="my-1"
                            />
                          )}
                          <p className="text-xs text-muted-foreground">
                            {entry.ipAddress && entry.ipAddress.trim() ? entry.ipAddress : '-'}
                          </p>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="rounded-lg border bg-background p-4">
                <h3 className="text-sm font-semibold">{t('audit.userActivityReport.actionsByType')}</h3>
                <div className="mt-4 space-y-3">
                  {Object.keys(stats).length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('audit.userActivityReport.noActionsRecorded')}</p>
                  ) : (
                    Object.entries(stats).map(([action, { count, corrected }]) => (
                      <div key={action} className="flex items-center justify-between text-sm">
                        <span className="text-muted-foreground">{formatAuditAction(action)}</span>
                        <span data-testid={`user-activity-type-${action}`} className="font-medium text-foreground">{withCorrected(String(count), corrected)}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="rounded-lg border bg-background p-4">
              <h3 className="text-sm font-semibold">{t('audit.userActivityReport.recentActions')}</h3>
              <div className="mt-4 overflow-x-auto rounded-md border">
                <table className="min-w-full divide-y text-sm">
                  <thead className="bg-muted/40">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('audit.userActivityReport.table.time')}</th>
                      <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('audit.userActivityReport.table.action')}</th>
                      <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('audit.userActivityReport.table.resource')}</th>
                      <th className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('audit.userActivityReport.table.ip')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {sortedTimeline.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-4 text-center text-muted-foreground">
                          {t('audit.userActivityReport.noRecentActions')}
                        </td>
                      </tr>
                    ) : (
                      sortedTimeline.slice(0, 5).map(entry => (
                        <tr key={entry.id} data-testid="user-activity-recent-row">
                          <td className="px-3 py-2 text-muted-foreground">{formatTimestamp(entry.timestamp, timezone)}</td>
                          <td className="px-3 py-2 text-foreground">
                            {formatAuditAction(entry.action)}
                            {entry.correction && (
                              <AuditCorrectionMark
                                outcome={entry.correction.outcome}
                                sentence={correctionText.sentence(entry.correction)}
                                className="ml-2"
                              />
                            )}
                          </td>
                          <td className="px-3 py-2 text-foreground">{entry.resource}</td>
                          <td className="px-3 py-2 text-muted-foreground">
                            {entry.ipAddress && entry.ipAddress.trim() ? entry.ipAddress : '-'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </StateRegion>
    </div>
  );
}
