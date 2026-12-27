import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import {
  Brain,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Loader2,
  Pencil,
  RefreshCw,
  ThumbsDown,
  ThumbsUp,
  XCircle
} from 'lucide-react';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { ActionError, runAction, handleActionError } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import AlertSubjectChip from './AlertSubjectChip';
import { CONFIRM_BULK_FROM, isOpenTicketStatus } from './alertConfig';
import {
  buildRcaTicketNote, confidenceText, evidenceDomId, evidenceMetadataDetails, formatGroupDateTime, formatPercent, knownLabel,
  type AlertGroup, type AlertItem, type RcaEvidenceItem, type RcaResult,
} from './correlatedRca';
import type { AlertSeverity, AlertStatus } from './AlertList';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
import CreateTicketFromAlertDialog from './CreateTicketFromAlertDialog';
import RemediationSuggestionsPanel from '../remediation/RemediationSuggestionsPanel';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { EmptyState } from '../shared/EmptyState';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import MaturityBadge from '../shared/MaturityBadge';

/** GET /alerts/correlations answers with at most this many groups, the most recent first. */
const GROUP_LIMIT = 50;

type FeedbackOutcome = 'split' | 'dismissed';
type GroupTicket = { group: AlertGroup; rca: RcaResult; openTicket: { internalNumber: string | null } | null; checkFailed: boolean };

/** What "Resolve group" resolves: every alert of the group that is not finished yet. */
function unfinishedAlerts(group: AlertGroup): AlertItem[] {
  return group.alerts.filter((alert) => alert.status !== 'resolved' && alert.status !== 'dismissed');
}

function DeviceName({ alert }: { alert: AlertItem }) {
  if (!alert.device) return null;
  return <EntityLink kind="device" id={alert.deviceId ?? ''} name={alert.device} tone="muted" />;
}


const severityStyles: Record<AlertSeverity, string> = {
  critical: 'bg-red-500/15 text-red-700 border-red-500/35',
  high: 'bg-orange-500/15 text-orange-700 border-orange-500/35',
  medium: 'bg-yellow-500/15 text-yellow-700 border-yellow-500/35',
  low: 'bg-blue-500/15 text-blue-700 border-blue-500/35',
  info: 'bg-gray-500/15 text-gray-700 border-gray-500/35'
};

const statusStyles: Partial<Record<AlertStatus | string, string>> = {
  active: 'bg-red-500/15 text-red-700 border-red-500/35',
  acknowledged: 'bg-yellow-500/15 text-yellow-700 border-yellow-500/35',
  resolved: 'bg-emerald-500/15 text-emerald-700 border-emerald-500/35',
  suppressed: 'bg-slate-500/15 text-slate-700 border-slate-500/35'
};

function formatScore(value: number | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0.00';
  return formatNumber(value, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function EvidenceLinks({ evidenceIds, timeline }: { evidenceIds: string[]; timeline: RcaEvidenceItem[] }) {
  const { t } = useTranslation('alerts');
  const linkedItems = evidenceIds
    .map((id) => timeline.find((item) => item.id === id))
    .filter((item): item is RcaEvidenceItem => Boolean(item));

  if (linkedItems.length === 0) return null;

  return (
    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">{t('correlatedAlertGroups.evidence')}</span>
      {linkedItems.map((item) => (
        // bare-hash-anchor-exempt: scroll-to-element jump to a DOM id, not hash-driven UI state
        <a
          key={item.id}
          href={`#${evidenceDomId(item.id)}`}
          className="inline-flex max-w-full items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={t('correlatedAlertGroups.openEvidence', { title: item.title })}
        >
          <FileText className="h-3 w-3 shrink-0" />
          <span className="truncate">{item.title}</span>
        </a>
      ))}
    </div>
  );
}

export default function CorrelatedAlertGroups() {
  const { t } = useTranslation('alerts');
  const mlFlags = useMlFeatureFlags();
  const [groups, setGroups] = useState<AlertGroup[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [rcaByGroup, setRcaByGroup] = useState<Record<string, RcaResult | undefined>>({});
  const [ticket, setTicket] = useState<GroupTicket | null>(null);
  // The group and the number of alerts the question named.
  const [resolveTarget, setResolveTarget] = useState<{ group: AlertGroup; count: number } | null>(null);
  // What was recorded about a grouping since the page was opened; the server
  // does not return it with the groups.
  const [recorded, setRecorded] = useState<Record<string, FeedbackOutcome[]>>({});
  const [refreshFailed, setRefreshFailed] = useState(false);
  const scope = useOrgScope();
  const organizations = useOrgStore((state) => state.organizations);
  const organizationsPending = useOrgStore((state) => !state.organizationsLoaded && !state.error);
  const orgNames = useMemo(() => new Map(organizations.map((org) => [org.id, org.name])), [organizations]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);

  const summary = useMemo(() => {
    const incidentCount = groups.length;
    const memberCount = groups.reduce((sum, group) => sum + (group.memberCount ?? group.alerts.length), 0);
    const suppressedAlerts = Math.max(memberCount - incidentCount, 0);
    const avgReduction = groups.length === 0
      ? 0
      : groups.reduce((sum, group) => sum + (group.noiseReductionPercent ?? 0), 0) / groups.length;
    return { incidentCount, memberCount, suppressedAlerts, avgReduction };
  }, [groups]);
  const rcaDisabled = mlFlags.isDisabled('ml.rca.enabled');
  const alertCorrelationDisabled = mlFlags.isDisabled('ml.alert_correlation.enabled');

  // One request per key at a time. The ref, not the state, is what stops the
  // second of two quick presses: it runs before the next render.
  const running = useRef(new Set<string>());
  const [runningKeys, setRunningKeys] = useState<ReadonlySet<string>>(new Set());
  const once = async (key: string, work: () => Promise<void>) => {
    if (running.current.has(key)) return;
    running.current.add(key);
    setRunningKeys(new Set(running.current));
    try {
      await work();
    } finally {
      running.current.delete(key);
      setRunningKeys(new Set(running.current));
    }
  };

  // `background` re-reads groups that are already shown: they stay on screen,
  // the open ones stay open, and a failure is said above them.
  const newestRead = useRef(0);
  const fetchGroups = useCallback(async ({ background = false }: { background?: boolean } = {}) => {
    const read = ++newestRead.current;
    if (!background) {
      setIsLoading(true);
      setError(null);
    }

    try {
      const response = await fetchWithAuth('/alerts/correlations');
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const data = await response.json();
      const nextGroups = (data?.groups ?? data?.data) as AlertGroup[];
      if (!Array.isArray(nextGroups)) throw new Error('alert groups: malformed answer');
      if (read !== newestRead.current) return;
      setGroups(nextGroups);
      setError(null);
      setRefreshFailed(false);
      setExpandedGroups((previous) => {
        const stillValid = new Set([...previous].filter((id) => nextGroups.some((group) => group.id === id)));
        // The first group starts open; a refresh never opens or closes one.
        if (!background && stillValid.size === 0 && nextGroups[0]) stillValid.add(nextGroups[0].id);
        return stillValid;
      });
    } catch (err) {
      if (read !== newestRead.current) return;
      const loadError = loadErrorFromThrown(err);
      // Groups a person may no longer read do not stay under a notice.
      if (background && loadError?.kind !== 'forbidden') setRefreshFailed(true);
      else setError(loadError);
    } finally {
      if (read === newestRead.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!mlFlags.loaded) return;
    if (alertCorrelationDisabled) {
      setGroups([]);
      setExpandedGroups(new Set());
      setError(null);
      setIsLoading(false);
      return;
    }
    void fetchGroups();
  }, [alertCorrelationDisabled, fetchGroups, mlFlags.loaded]);

  /** 404 and 409: the group is gone or changed, so what is on screen is old. */
  const handleRefusal = (err: unknown, fallback: string) => {
    handleActionError(err, fallback);
    if (err instanceof ActionError && (err.status === 404 || err.status === 409)) void fetchGroups({ background: true });
  };

  const toggleGroup = (groupId: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };

  const handleAcknowledgeGroup = (group: AlertGroup) => once(group.id, async () => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/alerts/correlations/${group.id}/acknowledge`, { method: 'POST' }),
        errorFallback: t('correlatedAlertGroups.actions.acknowledgeFailed'),
        successMessage: t('correlatedAlertGroups.actions.acknowledged'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
    } catch (err) {
      handleRefusal(err, t('correlatedAlertGroups.actions.acknowledgeFailed'));
      return;
    }
    await fetchGroups({ background: true });
  });

  // Same rule as a bulk action in the alerts list: a question from
  // CONFIRM_BULK_FROM alerts on, with the number it is about.
  const requestResolveGroup = (group: AlertGroup) => {
    const count = unfinishedAlerts(group).length;
    if (count >= CONFIRM_BULK_FROM) setResolveTarget({ group, count });
    else void resolveGroup(group, null);
  };

  const resolveGroup = (group: AlertGroup, asked: number | null) => once(group.id, async () => {
    try {
      await runAction<{ updated?: number }>({
        request: () => fetchWithAuth(`/alerts/correlations/${group.id}/resolve`, { method: 'POST' }),
        errorFallback: t('correlatedAlertGroups.actions.resolveFailed'),
        // The server resolves what the group holds now, so the number is its own.
        successMessage: (result) => {
          const count = result?.updated ?? unfinishedAlerts(group).length;
          return asked === null || count === asked
            ? t('correlatedAlertGroups.actions.resolvedCount', { count })
            : t('correlatedAlertGroups.actions.resolvedChanged', { count, asked });
        },
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
    } catch (err) {
      handleRefusal(err, t('correlatedAlertGroups.actions.resolveFailed'));
      return;
    }
    await fetchGroups({ background: true });
  });

  const handleExplainGroup = (group: AlertGroup) => once(`explain:${group.id}`, async () => {
    if (rcaDisabled) return;
    try {
      const result = await runAction<{ data?: RcaResult; rca?: RcaResult }>({
        request: () => fetchWithAuth(`/alerts/correlations/${group.id}/explain`, {
          method: 'POST',
          body: JSON.stringify({ windowHours: 6, maxEvidenceItems: 30 })
        }),
        errorFallback: t('correlatedAlertGroups.actions.explainFailed'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      const rca = result.data ?? result.rca;
      if (!rca) {
        showToast({ message: t('correlatedAlertGroups.actions.emptyRca'), type: 'error' });
        return;
      }
      setRcaByGroup((prev) => ({ ...prev, [group.id]: rca }));
      setExpandedGroups((prev) => new Set(prev).add(group.id));
    } catch (err) {
      handleRefusal(err, t('correlatedAlertGroups.actions.explainFailed'));
    }
  });

  const sendRcaFeedback = (group: AlertGroup, eventType: 'rca.helpful' | 'rca.not_helpful' | 'rca.edited' | 'rca.used_in_ticket') => once(`${eventType}:${group.id}`, async () => {
    const outcome = eventType.replace('rca.', '') as 'helpful' | 'not_helpful' | 'edited' | 'used_in_ticket';
    try {
      const rca = rcaByGroup[group.id];
      await runAction({
        request: () => fetchWithAuth(`/alerts/correlations/${group.id}/rca-feedback`, {
          method: 'POST',
          body: JSON.stringify({
            eventType,
            outcome,
            metadata: {
              source: 'correlated_alert_groups_ui',
              candidateCount: rca?.rootCauseCandidates.length ?? null,
              evidenceCount: rca?.timeline.length ?? null,
              gapCount: rca?.gaps.length ?? null,
            }
          })
        }),
        errorFallback: t('correlatedAlertGroups.actions.rcaFeedbackFailed'),
        successMessage: t('correlatedAlertGroups.actions.rcaFeedbackRecorded'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
    } catch (err) {
      handleRefusal(err, t('correlatedAlertGroups.actions.rcaFeedbackFailed'));
    }
  });

  // The dialog opens with the answer, so it can say that a ticket is already
  // open, or that this could not be checked, before anyone fills it in.
  const requestTicket = (group: AlertGroup, rca: RcaResult) => once(`ticket:${group.id}`, async () => {
    let openTicket: GroupTicket['openTicket'] = null;
    let checkFailed = false;
    try {
      const response = await fetchWithAuth(`/alerts/${group.rootCause.id}/tickets`);
      if (!response.ok) throw new Error(`linked tickets: ${response.status}`);
      const linked = ((await response.json())?.data ?? []) as { internalNumber: string | null; status: string }[];
      openTicket = linked.find((item) => isOpenTicketStatus(item.status)) ?? null;
    } catch (err) {
      console.error('[alerts] reading the tickets of a group failed', err);
      checkFailed = true;
    }
    // A dialog that was opened for another group meanwhile stays.
    setTicket((current) => current ?? { group, rca, openTicket, checkFailed });
  });

  const sendCorrelationFeedback = (group: AlertGroup, eventType: 'correlation.split' | 'correlation.dismissed') => once(group.id, async () => {
    const outcome = eventType.replace('correlation.', '') as FeedbackOutcome;
    const isSplit = eventType === 'correlation.split';
    try {
      await runAction({
        request: () => fetchWithAuth(`/alerts/correlations/${group.id}/feedback`, {
          method: 'POST',
          body: JSON.stringify({
            eventType,
            outcome,
            alertIds: isSplit ? group.alerts.map((alert) => alert.id) : [],
            metadata: {
              source: 'correlated_alert_groups_ui',
              memberCount: group.memberCount ?? group.alerts.length,
              correlationScore: group.correlationScore,
              noiseReductionPercent: group.noiseReductionPercent ?? null,
            }
          })
        }),
        errorFallback: t('correlatedAlertGroups.actions.correlationFeedbackFailed'),
        successMessage: isSplit
          ? t('correlatedAlertGroups.actions.markedIncorrect')
          : t('correlatedAlertGroups.actions.dismissed'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
    } catch (err) {
      handleRefusal(err, t('correlatedAlertGroups.actions.correlationFeedbackFailed'));
      return;
    }
    setRecorded((prev) => ({ ...prev, [group.id]: [...new Set([...(prev[group.id] ?? []), outcome])] }));
  });

  // One region around every state and the groups, so that Retry keeps focus.
  const inRegion = (content: ReactNode) => <StateRegion label={t('correlatedAlertGroups.correlatedAlertGroups')}>{content}</StateRegion>;
  const alertsLink = (
    <a href="/alerts" className="inline-flex items-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
      {t('correlatedAlertGroups.openAlerts')}
    </a>
  );

  if (isLoading) {
    return inRegion(
      <div role="status" data-state-loading="" className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex h-48 items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      </div>,
    );
  }

  if (alertCorrelationDisabled) {
    return inRegion(
      <EmptyState
        icon={<Brain className="h-7 w-7" />}
        title={t('correlatedAlertGroups.alertCorrelationDisabled')}
        headingLevel={2}
        description={t('correlatedAlertGroups.correlatedAlertGroupsAreHiddenBecauseAlert')}
        intro={<p className="mx-auto max-w-sm text-sm text-muted-foreground">{t('correlatedAlertGroups.whereSwitchedOn')}</p>}
        action={alertsLink}
        testId="alert-groups-disabled"
      />,
    );
  }

  if (error) {
    return inRegion(
      <LoadErrorState
        error={error}
        title={t('correlatedAlertGroups.loadFailed')}
        onRetry={() => void fetchGroups()}
        testId="alert-groups-error"
      />,
    );
  }

  // The server answers with every group the person may see, whatever the header
  // says, so a group names its organization unless that is the selected one.
  const orgNameOf = (group: AlertGroup) => {
    if (!group.orgId || group.orgId === scope.orgId) return null;
    return orgNames.get(group.orgId) ?? (organizationsPending ? null : t('correlatedAlertGroups.unknownOrganization'));
  };
  // The question names it unless the person can only see this one.
  const resolveTargetOrg = resolveTarget && (orgNameOf(resolveTarget.group)
    ?? (resolveTarget.group.orgId && orgNames.size !== 1
      ? orgNames.get(resolveTarget.group.orgId) ?? t('correlatedAlertGroups.unknownOrganization')
      : null));
  const atLimit = groups.length >= GROUP_LIMIT;
  const tileScope = atLimit && (
    <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.tileScope', { limit: GROUP_LIMIT })}</p>
  );

  return inRegion(
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-4">
        <div className="rounded-md border bg-card px-4 py-3">
          <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.incidents')}</p>
          <p className="mt-1 text-xl font-semibold">{summary.incidentCount}</p>
          {tileScope}
        </div>
        <div className="rounded-md border bg-card px-4 py-3">
          <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.groupedAlerts')}</p>
          <p className="mt-1 text-xl font-semibold">{summary.memberCount}</p>
          {tileScope}
        </div>
        <div className="rounded-md border bg-card px-4 py-3">
          <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.inboxReduction')}</p>
          <p className="mt-1 text-xl font-semibold">{summary.suppressedAlerts}</p>
          {tileScope}
        </div>
        <div className="rounded-md border bg-card px-4 py-3">
          <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.avgNoiseCut')}</p>
          <p className="mt-1 text-xl font-semibold">{formatPercent(summary.avgReduction)}</p>
          {tileScope}
        </div>
      </div>

      <div className="rounded-lg border bg-card shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
          <div>
            <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
              {t('correlatedAlertGroups.correlatedAlertGroups')}
              <MaturityBadge feature="alert_correlations" />
            </h2>
            <p className="text-sm text-muted-foreground">{t('correlatedAlertGroups.clusterAlertsByLikelyIncidentAndShared')}</p>
            {atLimit && (
              <p className="text-sm text-muted-foreground" data-testid="groups-limit-note">
                {t('correlatedAlertGroups.limitNote', { limit: GROUP_LIMIT })}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => void fetchGroups({ background: true })}
            className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t('correlatedAlertGroups.refresh')}
          </button>
        </div>

        {refreshFailed && (
          <p role="alert" data-testid="groups-refresh-failed" className="border-b bg-warning/10 px-6 py-2 text-sm text-warning-ink">
            {t('correlatedAlertGroups.refreshFailed')}
          </p>
        )}

        <div className="divide-y">
          {groups.length === 0 ? (
            <EmptyState
              variant="plain"
              icon={<Brain className="h-7 w-7" />}
              title={t('correlatedAlertGroups.noCorrelatedAlertGroupsFound')}
              description={t('correlatedAlertGroups.emptyDescription')}
              action={alertsLink}
              testId="alert-groups-empty"
            />
          ) : (
            groups.map(group => {
              const nonDeviceOwner = group.rootCause.ownerKind === 'topology_site' || group.rootCause.ownerKind === 'backup_workload';
              const isExpanded = expandedGroups.has(group.id);
              const groupRca = rcaByGroup[group.id];
              const isBusy = runningKeys.has(group.id);
              const isExplaining = runningKeys.has(`explain:${group.id}`);
              const orgName = orgNameOf(group);
              return (
                <section key={group.id}>
                  <div className="flex flex-col gap-3 px-4 py-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        onClick={() => toggleGroup(group.id)}
                        aria-expanded={isExpanded}
                        className="flex w-full min-w-0 items-start gap-3 text-left"
                      >
                        {isExpanded ? (
                          <ChevronDown className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
                        )}
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{group.rootCause.title}</p>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span
                              className={cn(
                                'rounded-full border px-2 py-0.5 font-medium',
                                severityStyles[group.rootCause.severity]
                              )}
                            >
                              {t(/* i18n-dynamic */ `correlatedAlertGroups.severity.${group.rootCause.severity}`)}
                            </span>
                            {group.status && (
                              <span
                                className={cn(
                                  'rounded-full border px-2 py-0.5 font-medium',
                                  statusStyles[group.status] ?? 'bg-muted text-muted-foreground border-border'
                                )}
                              >
                                {t(/* i18n-dynamic */ `correlatedAlertGroups.status.${group.status}`)}
                              </span>
                            )}
                            <span>{group.relatedCount} {t('correlatedAlertGroups.related')}</span>
                            <span>{t('correlatedAlertGroups.score')} {formatScore(group.correlationScore)}</span>
                            <span>{formatPercent(group.noiseReductionPercent)} {t('correlatedAlertGroups.noiseCut')}</span>
                          </div>
                        </div>
                      </button>

                      {/* Links, so beside the button that opens the group and not inside it. */}
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-7 text-xs">
                        {group.orgId && orgName && <EntityLink kind="org" id={group.orgId} name={orgName} />}
                        {nonDeviceOwner ? <AlertSubjectChip {...group.rootCause} /> : <DeviceName alert={group.rootCause} />}
                        {recorded[group.id]?.map((outcome) => (
                          <span key={outcome} className="text-muted-foreground">
                            {t(/* i18n-dynamic */ `correlatedAlertGroups.recorded.${outcome}`)}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 lg:justify-end">
                      <button
                        type="button"
                        onClick={() => void handleExplainGroup(group)}
                        disabled={isBusy || isExplaining || rcaDisabled}
                        title={rcaDisabled ? t('correlatedAlertGroups.rcaDisabledForOrganization') : undefined}
                        className="inline-flex h-8 items-center gap-2 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      >
                        {isExplaining ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Brain className="h-3.5 w-3.5" />}
                        {rcaDisabled ? t('correlatedAlertGroups.rcaDisabled') : t('correlatedAlertGroups.explainIncident')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleAcknowledgeGroup(group)}
                        disabled={isBusy || isExplaining}
                        className="inline-flex h-8 items-center gap-2 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      >
                        {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle className="h-3.5 w-3.5" />}
                        {t('correlatedAlertGroups.acknowledgeGroup')}
                      </button>
                      {unfinishedAlerts(group).length > 0 && (
                        <button
                          type="button"
                          onClick={() => requestResolveGroup(group)}
                          disabled={isBusy || isExplaining}
                          className="inline-flex h-8 items-center gap-2 rounded-md border border-destructive/40 px-3 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                        >
                          {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                          {t('correlatedAlertGroups.resolveGroup')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void sendCorrelationFeedback(group, 'correlation.split')}
                        disabled={isBusy || isExplaining}
                        className="inline-flex h-8 items-center gap-2 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      >
                        {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ThumbsDown className="h-3.5 w-3.5" />}
                        {t('correlatedAlertGroups.markWrongGroup')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void sendCorrelationFeedback(group, 'correlation.dismissed')}
                        disabled={isBusy || isExplaining}
                        className="inline-flex h-8 items-center gap-2 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      >
                        {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                        {t('correlatedAlertGroups.dismissGrouping')}
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t bg-muted/20 px-4 py-4">
                      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(320px,0.9fr)]">
                        <div className="space-y-3">
                          <div className="grid gap-2 sm:grid-cols-3">
                            <div className="rounded-md border bg-background px-3 py-2">
                              <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.firstSeen')}</p>
                              <p className="text-sm font-medium">{formatGroupDateTime(t, group.firstSeenAt ?? group.rootCause.triggeredAt)}</p>
                            </div>
                            <div className="rounded-md border bg-background px-3 py-2">
                              <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.lastSeen')}</p>
                              <p className="text-sm font-medium">{formatGroupDateTime(t, group.lastSeenAt)}</p>
                            </div>
                            <div className="rounded-md border bg-background px-3 py-2">
                              <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.members')}</p>
                              <p className="text-sm font-medium">{group.memberCount ?? group.alerts.length}</p>
                            </div>
                          </div>

                          <div className="space-y-2">
                            {group.alerts.map(alert => (
                              <div
                                key={alert.id}
                                className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-background px-3 py-2"
                              >
                                <div className="min-w-0">
                                  <a href={`/alerts/${alert.id}`} className="inline-flex max-w-full items-center gap-1 text-sm font-medium hover:underline">
                                    <span className="truncate">{alert.title}</span>
                                    <ExternalLink className="h-3 w-3 shrink-0" />
                                  </a>
                                  <div className="text-xs text-muted-foreground">
                                    {alert.ownerKind === 'topology_site' || alert.ownerKind === 'backup_workload'
                                      ? <AlertSubjectChip {...alert} /> : <DeviceName alert={alert} />}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span
                                    className={cn(
                                      'rounded-full border px-2 py-0.5 chart-legend-xs font-medium',
                                      severityStyles[alert.severity]
                                    )}
                                  >
                                    {t(/* i18n-dynamic */ `correlatedAlertGroups.severity.${alert.severity}`)}
                                  </span>
                                  <span
                                    className={cn(
                                      'rounded-full border px-2 py-0.5 chart-legend-xs font-medium',
                                      statusStyles[alert.status] ?? 'bg-muted text-muted-foreground border-border'
                                    )}
                                  >
                                    {t(/* i18n-dynamic */ `correlatedAlertGroups.status.${alert.status}`)}
                                  </span>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>

                        <div className="rounded-md border bg-background">
                          <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
                            <div>
                              <h3 className="text-sm font-semibold">{t('correlatedAlertGroups.incidentRca')}</h3>
                              <p className="text-xs text-muted-foreground">{t('correlatedAlertGroups.evidenceIsGatheredOnDemand')}</p>
                            </div>
                            {groupRca && (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void sendRcaFeedback(group, 'rca.helpful')}
                                  className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                                  aria-label={t('correlatedAlertGroups.markRcaHelpful')}
                                >
                                  <ThumbsUp className="h-4 w-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void sendRcaFeedback(group, 'rca.not_helpful')}
                                  className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                                  aria-label={t('correlatedAlertGroups.markRcaNotHelpful')}
                                >
                                  <ThumbsDown className="h-4 w-4" />
                                </button>
                              </div>
                            )}
                          </div>

                          {!groupRca ? (
                            <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-4 py-8 text-center text-sm text-muted-foreground">
                              <Brain className="h-8 w-8" />
                              <button
                                type="button"
                                onClick={() => void handleExplainGroup(group)}
                                disabled={isExplaining || rcaDisabled}
                                title={rcaDisabled ? t('correlatedAlertGroups.rcaDisabledForOrganization') : undefined}
                                className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                              >
                                {isExplaining ? <Loader2 className="h-4 w-4 animate-spin" /> : <Brain className="h-4 w-4" />}
                                {rcaDisabled ? t('correlatedAlertGroups.rcaDisabled') : t('correlatedAlertGroups.explainIncident')}
                              </button>
                            </div>
                          ) : (
                            <div className="space-y-4 p-4">
                              <div className="space-y-2">
                                {groupRca.rootCauseCandidates.length === 0 ? (
                                  <p className="text-sm text-muted-foreground">{t('correlatedAlertGroups.noLikelyCauseCandidatesWereFound')}</p>
                                ) : (
                                  groupRca.rootCauseCandidates.map((candidate, index) => (
                                    <div key={`${candidate.summary}-${index}`} className="rounded-md border bg-muted/20 px-3 py-2">
                                      <div className="flex items-center justify-between gap-3">
                                        <p className="text-sm font-medium">{t('correlatedAlertGroups.candidate')} {index + 1}</p>
                                        <span className="rounded-full border bg-background px-2 py-0.5 text-xs">
                                          {confidenceText(t, candidate.confidence)}
                                        </span>
                                      </div>
                                      <p className="mt-1 text-sm text-muted-foreground">{candidate.summary}</p>
                                      <EvidenceLinks evidenceIds={candidate.supportingEvidenceIds} timeline={groupRca.timeline} />
                                    </div>
                                  ))
                                )}
                              </div>

                              {groupRca.suggestedNextSteps && groupRca.suggestedNextSteps.length > 0 && (
                                <div>
                                  <div className="mb-2 flex items-center gap-2 text-sm font-medium">
                                    <FileText className="h-4 w-4" />
                                    {t('correlatedAlertGroups.suggestedNextSteps')}
                                  </div>
                                  <div className="space-y-2">
                                    {groupRca.suggestedNextSteps.map((step) => (
                                      <div key={step.title} className="rounded-md border bg-muted/20 px-3 py-2">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <p className="text-sm font-medium">{step.title}</p>
                                          <span className="rounded-full border bg-background px-2 py-0.5 chart-legend-xs text-muted-foreground">
                                            {knownLabel(t, 'riskTier', step.riskTier)}
                                          </span>
                                        </div>
                                        <p className="mt-1 text-xs text-muted-foreground">{step.rationale}</p>
                                        <EvidenceLinks evidenceIds={step.evidenceIds} timeline={groupRca.timeline} />
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              <div>
                                <div className="mb-2 flex items-center gap-2 text-sm font-medium">
                                  <Clock className="h-4 w-4" />
                                  {t('correlatedAlertGroups.evidenceTimeline')}
                                </div>
                                <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                                  {groupRca.timeline.map((item) => {
                                    const metadataDetails = evidenceMetadataDetails(t, item);
                                    return (
                                      <div key={item.id} id={evidenceDomId(item.id)} className="scroll-mt-4 rounded-md border px-3 py-2">
                                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                          <span>{formatGroupDateTime(t, item.timestamp)}</span>
                                          <span className="rounded-full border bg-muted px-2 py-0.5">{knownLabel(t, 'evidenceSource', item.source)}</span>
                                          <span>{item.type}</span>
                                        </div>
                                        <p className="mt-1 text-sm font-medium">{item.title}</p>
                                        <p className="mt-0.5 text-xs text-muted-foreground">{item.summary}</p>
                                        {metadataDetails.length > 0 && (
                                          <dl className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
                                            {metadataDetails.map((detail) => (
                                              <div key={`${item.id}:${detail.label}`} className="min-w-0">
                                                <dt className="font-medium text-foreground">{detail.label}</dt>
                                                <dd className="truncate text-muted-foreground" title={detail.value}>{detail.value}</dd>
                                              </div>
                                            ))}
                                          </dl>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>

                              {groupRca.gaps.length > 0 && (
                                <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2">
                                  <p className="text-sm font-medium">{t('correlatedAlertGroups.evidenceGaps')}</p>
                                  <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                                    {groupRca.gaps.map((gap) => <li key={gap}>{gap}</li>)}
                                  </ul>
                                </div>
                              )}

                              <RemediationSuggestionsPanel
                                sourceType="rca"
                                sourceId={groupRca.groupId}
                                orgId={groupRca.scope.orgId}
                                deviceId={!nonDeviceOwner ? groupRca.scope.deviceIds[0] : undefined}
                              />

                              <button
                                type="button"
                                onClick={() => void requestTicket(group, groupRca)}
                                disabled={runningKeys.has(`ticket:${group.id}`)}
                                className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
                              >
                                <FileText className="h-4 w-4" />
                                {t('correlatedAlertGroups.createTicketFromRca')}
                              </button>
                              <button
                                type="button"
                                onClick={() => void sendRcaFeedback(group, 'rca.edited')}
                                className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
                              >
                                <Pencil className="h-4 w-4" />
                                {t('correlatedAlertGroups.markEdited')}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>
      {resolveTarget && (
        <ConfirmDialog
          open
          onClose={() => setResolveTarget(null)}
          onConfirm={() => {
            setResolveTarget(null);
            void resolveGroup(resolveTarget.group, resolveTarget.count);
          }}
          title={t('correlatedAlertGroups.resolveQuestion')}
          message={(
            <>
              {t('correlatedAlertGroups.resolveMessage', { count: resolveTarget.count, title: resolveTarget.group.rootCause.title })}
              {resolveTargetOrg && (
                <span className="mt-1 block font-medium text-foreground">
                  {t('common:labels.organization')}: {resolveTargetOrg}
                </span>
              )}
            </>
          )}
          confirmLabel={t('correlatedAlertGroups.resolveGroup')}
          confirmTestId="group-resolve-confirm"
        />
      )}
      {ticket && (
        <CreateTicketFromAlertDialog
          alertId={ticket.group.rootCause.id}
          alertTitle={ticket.group.rootCause.title}
          alertSeverity={ticket.group.rootCause.severity}
          initialDescription={buildRcaTicketNote(t, ticket.group, ticket.rca)}
          hasOpenTicket={ticket.openTicket !== null}
          openTicketNumber={ticket.openTicket?.internalNumber ?? null}
          duplicateCheckFailed={ticket.checkFailed}
          onClose={() => setTicket(null)}
          onCreated={() => {
            setTicket(null);
            void sendRcaFeedback(ticket.group, 'rca.used_in_ticket');
          }}
        />
      )}
    </div>,
  );
}
