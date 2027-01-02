import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Shield, Rocket, Package, FolderTree, Clock, Zap, Bell,
  FileText, Loader2, XCircle, RefreshCw, MessageSquare,
  ChevronRight, AlertTriangle, CheckCircle2
} from 'lucide-react';
import { cn, widthPercentClass, friendlyFetchError } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { fetchWithAuth } from '../../stores/auth';
import { getOrgScope, orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { useAiStore } from '@/stores/aiStore';
import { usePermissions } from '@/lib/permissions';
import { replaceUrl } from '@/lib/replaceUrl';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { encodeAlertsHash } from '../alerts/alertsHash';
import { statusOrder, type AlertSeverity } from '../alerts/alertConfig';
import { DEFAULT_LIST_STATE, serializeListHash } from '../configurationPolicies/policyListQuery';
import { encodePatchesHash } from '../patches/patchesHash';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import FindingsFeed from './FindingsFeed';
import FixPickerModal from './FixPickerModal';
import RunProgressPanel from './RunProgressPanel';
import { hashWithRun, runIdFromHash } from './findingFilterQuery';
import type { FleetFindingDetail } from '@/services/fleetFindings';

// ─── Types ──────────────────────────────────────────────────────────────

/** A figure of the strip. Null when it was not read: it is drawn as "—", never
 *  as a 0 that would say there is nothing. */
type Figure = number | null;

interface FleetStats {
  policies: { total: Figure; active: Figure; nonCompliantDevices: Figure };
  deployments: { total: Figure; active: Figure; pending: Figure; completed: Figure; failed: Figure };
  patches: { pendingPatches: Figure; installedPatches: Figure; failedPatches: Figure };
  alerts: { critical: number; high: number; medium: number; low: number; total: number; active: Figure } | null;
  automationCount: Figure;
  // Also null in fleet view, where the per-org maintenance endpoint is skipped.
  maintenanceActive: Figure;
  groupCount: Figure;
  reportCount: Figure;
}

// ─── Where a figure leads ───────────────────────────────────────────────

// Only the lists that show exactly the rows a figure counts. The others have
// none: deployments and maintenance windows are listed on no page, and patches
// are counted once for each device.
const POLICIES_HREF = '/configuration-policies';
const ACTIVE_POLICIES_HREF = `${POLICIES_HREF}#${serializeListHash({ ...DEFAULT_LIST_STATE, status: 'active' })}`;
/** The total counts alerts of every status, which the page alone does not list. */
const ALL_ALERTS_HREF = `/alerts${encodeAlertsHash({ status: statusOrder })}`;
/** The figures by severity count the active alerts. */
const activeAlertsHref = (severity: AlertSeverity): string => `/alerts${encodeAlertsHash({ status: ['active'], severity: [severity] })}`;
/** Without the partner-wide groups, as the figure. */
const GROUPS_HREF = '/devices/groups#owner=organization';

// ─── Quick Actions ──────────────────────────────────────────────────────

/** The prompt is what the person then reads in the conversation, so it is in their language too. */
const quickActions = [
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.checkCompliance', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.checkCompliance', icon: Shield },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.activeDeployments', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.activeDeployments', icon: Rocket },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.criticalPatches', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.criticalPatches', icon: Package },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.alertOverview', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.alertOverview', icon: Bell },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.maintenanceWindows', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.maintenanceWindows', icon: Clock },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.runAutomations', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.runAutomations', icon: Zap },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.deviceGroups', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.deviceGroups', icon: FolderTree },
  { labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.generateReport', promptKey: 'longTail.fleet.FleetOrchestrationPage.quickActionPrompts.generateReport', icon: FileText },
];

// ─── Data Fetching ──────────────────────────────────────────────────────

/** The reads that fill the page. */
type FleetRead =
  | 'policies' | 'activePolicies' | 'policyCompliance' | 'deployments' | 'patchCompliance'
  | 'alerts' | 'automations' | 'maintenance' | 'groups' | 'reports';

/** What the route of each read asks for: the right to read this. */
const READ_AREAS: Record<FleetRead, 'devices' | 'alerts' | 'automations' | 'reports'> = {
  policies: 'devices', activePolicies: 'devices', policyCompliance: 'devices', deployments: 'devices', patchCompliance: 'devices',
  alerts: 'alerts', automations: 'automations', maintenance: 'devices', groups: 'devices', reports: 'reports',
};

/** `mayRead`: a read that the person may not do is left out, and is no failure. */
async function fetchFleetStats(mayRead: (name: FleetRead) => boolean): Promise<{ stats: FleetStats; failedEndpoints: FleetRead[] }> {
  const failedEndpoints: FleetRead[] = [];
  /** The body of one read; null when it failed or is not for this person. `namesOrg`: the path says which organization, so none is added. */
  const read = async (name: FleetRead, path: string, namesOrg = false): Promise<Record<string, unknown> | null> => {
    if (!mayRead(name)) return null;
    try {
      const res = namesOrg ? await fetchWithAuth(path, { skipOrgIdInjection: true }) : await fetchWithAuth(path);
      if (res.ok) return await res.json();
    } catch {
      // Named below, like a refused read.
    }
    failedEndpoints.push(name);
    return null;
  };
  // Maintenance windows are per-org (the endpoint 400s with no org); in fleet
  // view we skip that one call.
  const scope = getOrgScope();
  const fleetView = scope.scope === 'all';
  // As on the policies page: the partner-wide policies that apply to the
  // organization in view, not all of them.
  const appliesTo = scope.scope === 'org' ? `&appliesToOrgId=${encodeURIComponent(scope.orgId)}` : '';

  // The counts come from the total each list sends, so one row is enough:
  // the rows of a page are not the number of objects.
  const [
    policies, activePolicies, policyCompliance, deployments, patchCompliance,
    alerts, automations, maintenance, groups, reports,
  ] = await Promise.all([
    read('policies', `/configuration-policies?limit=1${appliesTo}`, true),
    read('activePolicies', `/configuration-policies?status=active&limit=1${appliesTo}`, true),
    read('policyCompliance', '/policies/compliance/stats'),
    read('deployments', '/deployments?counts=status&limit=1'),
    read('patchCompliance', '/patches/compliance'),
    read('alerts', '/alerts/summary'),
    read('automations', '/automations?limit=1'),
    fleetView ? null : read('maintenance', '/maintenance/active'),
    read('groups', '/groups'),
    read('reports', '/reports?limit=1'),
  ]);

  const complianceOverview = part(part(policyCompliance, 'data') ?? policyCompliance, 'complianceOverview');
  const patchSummary = part(part(patchCompliance, 'data') ?? patchCompliance, 'summary');
  const alertBySeverity = part(alerts, 'bySeverity');
  const alertTotal = figure(alerts?.total);
  const byStatus = part(deployments, 'byStatus');
  /** A status with no deployments is not in the answer: that is a real 0. */
  const deploymentsIn = (...statuses: string[]): Figure =>
    byStatus && statuses.reduce((sum, status) => sum + (figure(byStatus[status]) ?? 0), 0);
  // What is open now is in the dates of a window, not in its stored status. One answer for each date of it.
  const openDates = maintenance?.data;

  return { failedEndpoints, stats: {
    policies: {
      total: listTotal(policies),
      active: listTotal(activePolicies),
      nonCompliantDevices: figure(complianceOverview?.non_compliant),
    },
    deployments: {
      total: listTotal(deployments),
      active: deploymentsIn('running', 'downloading', 'installing'),
      pending: deploymentsIn('pending'),
      completed: deploymentsIn('completed'),
      failed: deploymentsIn('failed'),
    },
    patches: {
      pendingPatches: figure(patchSummary?.pending),
      installedPatches: figure(patchSummary?.installed),
      failedPatches: figure(patchSummary?.failed),
    },
    // The summary leaves out a severity that has no alerts: that one is 0.
    alerts: alertBySeverity && alertTotal !== null ? {
      critical: figure(alertBySeverity?.critical) ?? 0,
      high: figure(alertBySeverity?.high) ?? 0,
      medium: figure(alertBySeverity?.medium) ?? 0,
      low: figure(alertBySeverity?.low) ?? 0,
      total: alertTotal,
      active: figure(part(alerts, 'byStatus')?.active),
    } : null,
    automationCount: listTotal(automations),
    maintenanceActive: Array.isArray(openDates)
      ? new Set(openDates.map((date: Record<string, unknown>) => date.windowId)).size
      : null,
    groupCount: listTotal(groups),
    reportCount: listTotal(reports),
  } };
}

/** The object under `key`, or null. */
function part(body: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  const value = body?.[key];
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function figure(value: unknown): Figure {
  return typeof value === 'number' ? value : null;
}

/** The total a list sends, beside its rows or under `pagination`. */
function listTotal(body: Record<string, unknown> | null): Figure {
  return figure(body?.total) ?? figure(part(body, 'pagination')?.total);
}

function known(figures: Record<string, Figure>): Record<string, number> {
  return Object.fromEntries(Object.entries(figures).filter((entry): entry is [string, number] => entry[1] !== null));
}

/** More than none, and known. */
const some = (value: Figure): value is number => value !== null && value > 0;

// ─── Component ──────────────────────────────────────────────────────────

export default function FleetOrchestrationPage() {
  const { t } = useTranslation('common');
  const [stats, setStats] = useState<FleetStats | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>(null);
  const error = failure === null ? null : friendlyFetchError(failure, t('longTail.fleet.FleetOrchestrationPage.errors.loadFailed'));
  const [warnings, setWarnings] = useState<FleetRead[]>([]);
  /** The title on this page of what each read fills. */
  const partLabels: Record<FleetRead, string> = {
    policies: t('longTail.fleet.FleetOrchestrationPage.cards.policies'),
    activePolicies: t('longTail.fleet.FleetOrchestrationPage.cards.policies'),
    policyCompliance: t('longTail.fleet.FleetOrchestrationPage.policyCompliance'),
    deployments: t('longTail.fleet.FleetOrchestrationPage.cards.activeDeployments'),
    patchCompliance: t('longTail.fleet.FleetOrchestrationPage.patchPosture'),
    alerts: t('longTail.fleet.FleetOrchestrationPage.cards.alerts'),
    automations: t('longTail.fleet.FleetOrchestrationPage.cards.automations'),
    maintenance: t('longTail.fleet.FleetOrchestrationPage.cards.maintenance'),
    groups: t('longTail.fleet.FleetOrchestrationPage.cards.groups'),
    reports: t('longTail.fleet.FleetOrchestrationPage.cards.reports'),
  };
  const failedParts = [...new Set(warnings.map((name) => partLabels[name]))];

  // Remediation flow: the drawer raises the intent, the picker builds the
  // request, and the progress panel takes over once a run exists. Kept here
  // (not in the drawer) so the progress panel survives closing the drawer.
  const [remediationTarget, setRemediationTarget] = useState<FleetFindingDetail | null>(null);
  // The open run is in the address, so a reload reads it again. Its organization
  // is that of the finding it was started for, or what the answer says.
  const [activeRunId, setActiveRunId] = useHashState<string | null>(null, runIdFromHash);
  const [runOrg, setRunOrg] = useState<{ runId: string; orgId: string } | null>(null);
  const [runsRevision, setRunsRevision] = useState(0);
  usePageHistory();

  const openRun = useCallback((runId: string) => {
    setActiveRunId(runId);
    window.location.hash = hashWithRun(window.location.hash, runId);
  }, [setActiveRunId]);
  const closeRun = useCallback(() => {
    setActiveRunId(null);
    replaceUrl(window.location.pathname + window.location.search + hashWithRun(window.location.hash, null));
  }, [setActiveRunId]);
  // Closed, also by Back: the history of the finding under it has this run, or its latest counts.
  const shownRunId = useRef(activeRunId);
  useEffect(() => {
    if (shownRunId.current && !activeRunId) setRunsRevision((n) => n + 1);
    shownRunId.current = activeRunId;
  }, [activeRunId]);

  // The page follows the organization switcher (#13852): the stat strip
  // reloads for the switcher's organization, and an open remediation of
  // another organization's finding closes. On "All organizations" every
  // finding belongs, so nothing closes.
  const orgScope = useOrgScope();
  const scopeKey = orgScopeKey(orgScope);
  const switcherOrgId = orgScope.scope === 'org' ? orgScope.orgId : null;
  useEffect(() => {
    if (!switcherOrgId) return;
    setRemediationTarget((cur) => (cur && cur.orgId !== switcherOrgId ? null : cur));
  }, [switcherOrgId]);
  const activeRunOrgId = runOrg && runOrg.runId === activeRunId ? runOrg.orgId : null;
  useEffect(() => {
    if (switcherOrgId && activeRunOrgId && activeRunOrgId !== switcherOrgId) closeRun();
  }, [switcherOrgId, activeRunOrgId, closeRun]);

  const { can, permissions } = usePermissions();
  // Until the permissions are known everything is asked for, as for a person who may read all of it.
  const closedReads = permissions
    ? (Object.keys(READ_AREAS) as FleetRead[]).filter((name) => !can(READ_AREAS[name], 'read')).join()
    : '';

  // A monotonic load id: an answer for an organization the switcher has since
  // left is dropped instead of overwriting the current one's stats.
  const statsSeq = useRef(0);

  const loadStats = async () => {
    const seq = ++statsSeq.current;
    const isCurrent = () => seq === statsSeq.current;
    try {
      setIsLoading(true);
      setError(null);
      setWarnings([]);
      const { stats: data, failedEndpoints } = await fetchFleetStats((name) => !closedReads.split(',').includes(name));
      if (!isCurrent()) return;
      setStats(data);
      if (failedEndpoints.length > 0) {
        setWarnings(failedEndpoints);
      }
    } catch (err) {
      if (!isCurrent()) return;
      setError(err);
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  };

  // What the assistant is told of the page, under the title that is on screen:
  // the texts of a language can arrive after the figures.
  const title = t('longTail.fleet.FleetOrchestrationPage.title');
  useEffect(() => {
    if (!stats) return;
    useAiStore.getState().setPageContext({
      type: 'custom',
      label: title,
      data: {
        page: 'fleet',
        // A figure that was not read is left out, so the assistant is never
        // told there are none.
        ...known({
          policyCount: stats.policies.total,
          activePolicies: stats.policies.active,
          activeDeployments: stats.deployments.active,
          pendingPatches: stats.patches.pendingPatches,
          failedPatches: stats.patches.failedPatches,
          automationCount: stats.automationCount,
          maintenanceActive: stats.maintenanceActive,
          groupCount: stats.groupCount,
        }),
        ...(stats.alerts ? { activeAlerts: stats.alerts.total, criticalAlerts: stats.alerts.critical } : {}),
        hint: 'User is on the Fleet Orchestration page. You have fleet-level tools: manage_configuration_policy, get_configuration_policy, configuration_policy_compliance, list_configuration_policies, apply_configuration_policy, remove_configuration_policy_assignment, preview_configuration_change, get_effective_configuration, manage_deployments, manage_patches, manage_groups, manage_maintenance_windows, manage_automations, manage_alert_rules, generate_report. Use these to help with fleet operations.',
      },
    });
  }, [stats, title]);

  // One Refresh for the figures and the findings.
  const [refreshes, setRefreshes] = useState(0);
  const [readingFindings, setReadingFindings] = useState(false);
  const refresh = () => {
    setRefreshes((n) => n + 1);
    void loadStats();
  };

  // Loads once the switcher has resolved, and again on every switch and when
  // the permissions turn out to close or open a part of it. The
  // requests take the switcher's organization from fetchWithAuth.
  useEffect(() => {
    if (orgScope.status === 'loading') return;
    // The figures on screen are those of the organization just left.
    setStats(null);
    loadStats();
  }, [scopeKey, closedReads]);

  // #6396: the assistant sidebar is unmounted for roles without
  // ai_sessions:use, so every AI launcher on this page is gated on it too —
  // a chip click must not silently open nothing and 403 in the background.
  const canUseAi = can('ai_sessions', 'use');
  const handleQuickAction = (prompt: string) => {
    if (!canUseAi) return;
    // On the tab the user picked: a Wisp thread a Wisp page left bound must
    // not receive a prompt sent from this page.
    void useAiStore.getState().askOnPickedTab(prompt);
  };

  // The stat strip is now secondary: a failure or a slow load in the stats
  // endpoints degrades THAT STRIP ONLY. It no longer replaces the page, because
  // the findings feed is the primary content and its data comes from a
  // different endpoint entirely — blanking it on an unrelated failure would
  // hide real findings behind an unrelated outage.
  const s = stats;

  return (
    <div className="space-y-6 p-6">
      {/* Header */}
      <PageHeader
        title={title}
        description={t('longTail.fleet.FleetOrchestrationPage.description')}
        actions={
          <button
            type="button"
            onClick={refresh}
            data-testid="fleet-refresh"
            className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted transition-colors"
          >
            <RefreshCw className={cn('h-4 w-4', (isLoading || readingFindings) && 'animate-spin')} />
            {t('common:actions.refresh')}
          </button>
        }
      />

      {/* Partial failure warning */}
      {warnings.length > 0 && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-4">
          <div className="flex items-center gap-2 text-warning-ink">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="text-sm">
              {t('longTail.fleet.FleetOrchestrationPage.partialWarning', { endpoints: failedParts.join(', ') })}
            </span>
          </div>
        </div>
      )}

      {/* Stats failure — inline and scoped to the strip; the findings feed
          below is unaffected and still renders. */}
      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4" data-testid="fleet-stats-error">
          <div className="flex items-center gap-2 text-destructive-ink">
            <XCircle className="h-4 w-4 shrink-0" />
            <span className="text-sm font-medium">{error}</span>
          </div>
        </div>
      )}

      {/* Summary strip — the former stat cards, demoted to a single compact row
          above the findings feed. Breeze AI is asked below, under the actions. */}
      {isLoading && !error && (
        <div className="flex items-center justify-center rounded-lg border bg-card p-6 shadow-xs" data-testid="fleet-stats-loading">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      )}
      {s && !error && (
        <div
          className="flex flex-wrap items-stretch gap-2 rounded-lg border bg-card p-3 shadow-xs"
          data-testid="fleet-stat-strip"
        >
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.policies')}
            testId="policies"
            icon={Shield}
            value={s.policies.total}
            accent="blue"
            href={POLICIES_HREF}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.activeDeployments')}
            testId="deployments"
            icon={Rocket}
            value={s.deployments.active}
            accent={s.deployments.active === null ? 'gray' : some(s.deployments.failed) ? 'red' : 'green'}
            badge={some(s.deployments.failed) ? t('longTail.fleet.FleetOrchestrationPage.cards.failedCount', { count: s.deployments.failed }) : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.patches')}
            testId="patches"
            icon={Package}
            value={s.patches.pendingPatches}
            accent={s.patches.pendingPatches === null ? 'gray' : some(s.patches.failedPatches) ? 'red' : 'yellow'}
            badge={some(s.patches.failedPatches) ? t('longTail.fleet.FleetOrchestrationPage.cards.failedCount', { count: s.patches.failedPatches }) : undefined}
            pageHref="/patches"
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.alerts')}
            testId="alerts"
            icon={Bell}
            value={s.alerts?.total ?? null}
            accent={!s.alerts ? 'gray' : s.alerts.critical > 0 ? 'red' : s.alerts.high > 0 ? 'yellow' : 'green'}
            href={ALL_ALERTS_HREF}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.groups')}
            testId="groups"
            icon={FolderTree}
            value={s.groupCount}
            accent="blue"
            href={GROUPS_HREF}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.automations')}
            testId="automations"
            icon={Zap}
            value={s.automationCount}
            accent="purple"
            pageHref="/jobs"
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.maintenance')}
            testId="maintenance"
            icon={Clock}
            value={s.maintenanceActive}
            accent={s.maintenanceActive == null ? 'gray' : s.maintenanceActive > 0 ? 'yellow' : 'green'}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.reports')}
            testId="reports"
            icon={FileText}
            value={s.reportCount}
            accent="blue"
            pageHref="/reports"
          />
        </div>
      )}

      {/* Findings feed — the primary content of this page. */}
      <FindingsFeed onRemediate={setRemediationTarget} onOpenRun={openRun} runsRevision={runsRevision} refreshes={refreshes} onReading={setReadingFindings} />

      {remediationTarget && (
        <FixPickerModal
          key={remediationTarget.id}
          finding={remediationTarget}
          onClose={() => setRemediationTarget(null)}
          onRunStarted={(runId) => {
            setRunOrg({ runId, orgId: remediationTarget.orgId });
            openRun(runId);
            setRemediationTarget(null);
          }}
        />
      )}

      {/* After the findings feed: of two drawers the later one in the document
          is on top, so the run covers the finding it belongs to. */}
      {activeRunId && (
        <RunProgressPanel
          key={activeRunId}
          runId={activeRunId}
          onClose={closeRun}
          onLoaded={(run) => setRunOrg({ runId: run.id, orgId: run.orgId })}
        />
      )}

      {/* Quick Actions */}
      {canUseAi && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2 mb-4">
            <MessageSquare className="h-5 w-5 text-primary" />
            <h2 className="text-lg font-semibold">{t('longTail.fleet.FleetOrchestrationPage.aiFleetActions')}</h2>
            <span className="text-xs text-muted-foreground ml-2">{t('longTail.fleet.FleetOrchestrationPage.aiFleetActionsHint')}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {quickActions.map((action) => (
              <button
                key={action.labelKey}
                onClick={canUseAi ? () => handleQuickAction(t(/* i18n-dynamic */ action.promptKey)) : undefined}
                className="flex items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium
                           hover:bg-primary hover:text-primary-foreground hover:border-primary
                           transition-colors cursor-pointer"
              >
                <action.icon className="h-4 w-4" />
                {t(/* i18n-dynamic */ action.labelKey)}
                <ChevronRight className="h-3 w-3 opacity-50" />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Status Overview Panels — omitted entirely when the stats never loaded,
          rather than rendered against fabricated zeros. */}
      {s && (
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Deployment Status */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold mb-4 flex items-center gap-2">
            <Rocket className="h-4 w-4" />
            {t('longTail.fleet.FleetOrchestrationPage.deploymentStatus')}
          </h3>
          <div className="space-y-3">
            <StatusBar label={t('common:states.active')} value={s.deployments.active} total={s.deployments.total} color="bg-primary" />
            <StatusBar label={t('common:states.pending')} value={s.deployments.pending} total={s.deployments.total} color="bg-warning" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.status.completed')} value={s.deployments.completed} total={s.deployments.total} color="bg-success" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.status.failed')} value={s.deployments.failed} total={s.deployments.total} color="bg-destructive" />
          </div>
        </div>

        {/* Alert Breakdown */}
        {s.alerts && <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold mb-4 flex items-center gap-2">
            <Bell className="h-4 w-4" />
            {t('longTail.fleet.FleetOrchestrationPage.alertBreakdown')}
            <span className="font-normal text-muted-foreground">{t('common:states.active')}</span>
          </h3>
          <div className="space-y-3">
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.critical')} value={s.alerts.critical} total={s.alerts.active ?? s.alerts.total} href={activeAlertsHref('critical')} testId="fleet-alerts-critical" color="bg-red-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.high')} value={s.alerts.high} total={s.alerts.active ?? s.alerts.total} href={activeAlertsHref('high')} testId="fleet-alerts-high" color="bg-orange-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.medium')} value={s.alerts.medium} total={s.alerts.active ?? s.alerts.total} href={activeAlertsHref('medium')} testId="fleet-alerts-medium" color="bg-yellow-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.low')} value={s.alerts.low} total={s.alerts.active ?? s.alerts.total} href={activeAlertsHref('low')} testId="fleet-alerts-low" color="bg-blue-500" />
          </div>
        </div>}

        {/* Patch Posture */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold mb-4 flex items-center gap-2">
            <Package className="h-4 w-4" />
            {t('longTail.fleet.FleetOrchestrationPage.patchPosture')}
          </h3>
          <div className="grid grid-cols-3 gap-4 text-center">
            <MiniStat
              label={t('common:states.pending')}
              value={s.patches.pendingPatches}
              icon={AlertTriangle}
              color="text-warning-ink"
            />
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.installed')}
              value={s.patches.installedPatches}
              icon={CheckCircle2}
              color="text-success-ink"
            />
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.status.failed')}
              value={s.patches.failedPatches}
              icon={XCircle}
              color={some(s.patches.failedPatches) ? 'text-destructive-ink' : 'text-success-ink'}
            />
          </div>
          <div className="mt-4 flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
            {some(s.patches.pendingPatches) && (
              <a href={`/patches${encodePatchesHash({ status: 'needs-patches' })}`} onClick={(event) => claimSamePageHashClick(event)} className={ENTITY_LINK_CLASS}>
                {t('dashboard.patch.viewPendingDevices')}
              </a>
            )}
            {some(s.patches.failedPatches) && (
              <a href={`/patches${encodePatchesHash({ status: 'failed' })}`} onClick={(event) => claimSamePageHashClick(event)} className={ENTITY_LINK_CLASS}>
                {t('dashboard.patch.viewFailedDevices')}
              </a>
            )}
          </div>
        </div>

        {/* Policy Compliance */}
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold mb-4 flex items-center gap-2">
            <Shield className="h-4 w-4" />
            {t('longTail.fleet.FleetOrchestrationPage.policyCompliance')}
          </h3>
          <div className="grid grid-cols-3 gap-4 text-center">
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.cards.policies')}
              value={s.policies.total}
              icon={Shield}
              color="text-primary-ink"
              href={POLICIES_HREF}
              testId="fleet-policies-total"
            />
            <MiniStat
              label={t('common:states.active')}
              value={s.policies.active}
              icon={CheckCircle2}
              color="text-success-ink"
              href={ACTIVE_POLICIES_HREF}
              testId="fleet-policies-active"
            />
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.nonCompliant')}
              value={s.policies.nonCompliantDevices}
              icon={AlertTriangle}
              color={some(s.policies.nonCompliantDevices) ? 'text-destructive-ink' : 'text-success-ink'}
            />
          </div>
        </div>
      </div>
      )}
    </div>
  );
}

// ─── Sub-components ──────────────────────────────────────────────────────

const accentColors = {
  blue: 'text-primary-ink',
  green: 'text-success-ink',
  yellow: 'text-warning-ink',
  red: 'text-destructive-ink',
  purple: 'text-muted-foreground',
  gray: 'text-muted-foreground',
} as const;

/** The former full-size StatCard, compacted into a single-line chip. The stats
 *  are now context for the findings feed rather than the page's headline, so
 *  each one is icon + number + label on one row instead of a 6-unit card. */
function StatChip({
  title, testId, icon: Icon, value, accent, badge, href, pageHref,
}: {
  title: string;
  /** Stable, locale-independent slug. `title` is translated, so deriving the
   *  test id from it yielded `fleet-stat-Richtlinien` in de-DE and broke the
   *  repo's data-testid convention (E2E selectors must not depend on locale). */
  testId: string;
  icon: React.ComponentType<{ className?: string }>;
  value: Figure;
  accent: keyof typeof accentColors;
  badge?: string;
  /** The list of exactly the rows that `value` counts. */
  href?: string;
  /** The page that the title names, for a figure whose rows no list shows as they are counted. */
  pageHref?: string;
}) {
  // A figure that was not read was refused or failed: its list would be, too.
  const opens = value !== null;
  const figureText = <span className="text-lg font-semibold leading-none">{value === null ? '—' : formatNumber(value)}</span>;
  return (
    <div
      data-testid={`fleet-stat-${testId}`}
      className="flex flex-1 min-w-[13rem] flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-3 py-2"
    >
      <Icon className={cn('h-4 w-4 shrink-0', accentColors[accent])} />
      {opens && href ? (
        <a href={href} onClick={(event) => claimSamePageHashClick(event)} className={cn(ENTITY_LINK_CLASS, 'gap-2')}>
          {figureText}
          <span className="truncate text-xs text-muted-foreground">{title}</span>
        </a>
      ) : (
        <>
          {figureText}
          {opens && pageHref ? (
            <a href={pageHref} onClick={(event) => claimSamePageHashClick(event)} className={cn(ENTITY_LINK_CLASS, 'text-xs text-muted-foreground')}>
              <span className="min-w-0 truncate">{title}</span>
            </a>
          ) : (
            <span className="truncate text-xs text-muted-foreground">{title}</span>
          )}
        </>
      )}
      {badge && (
        <span className="ml-auto shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive-ink">
          {badge}
        </span>
      )}
    </div>
  );
}

/** A figure on its own, which opens the rows it counts where a list shows them. */
function FigureLink({ value, label, href, testId, className }: {
  value: Figure;
  label: string;
  href?: string;
  testId?: string;
  className: string;
}) {
  if (value === null || !href) return <span className={className}>{value === null ? '—' : formatNumber(value)}</span>;
  return (
    <a href={href} onClick={(event) => claimSamePageHashClick(event)} data-testid={testId} aria-label={`${formatNumber(value)} ${label}`} className={cn(ENTITY_LINK_CLASS, className)}>
      {formatNumber(value)}
    </a>
  );
}

function StatusBar({ label, value, total, color, href, testId }: {
  label: string;
  value: Figure;
  total: Figure;
  color: string;
  href?: string;
  testId?: string;
}) {
  const pct = value !== null && some(total) ? Math.round((value / total) * 100) : 0;
  return (
    <div className="flex items-center gap-3">
      <span className="text-sm text-muted-foreground w-20">{label}</span>
      <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
        <div
          className={cn('h-full rounded-full transition-all', color, widthPercentClass(pct))}
        />
      </div>
      <span className="flex w-10 justify-end">
        <FigureLink value={value} label={label} href={href} testId={testId} className="text-sm font-medium" />
      </span>
    </div>
  );
}

function MiniStat({ label, value, icon: Icon, color, href, testId }: {
  label: string;
  value: Figure;
  icon: React.ComponentType<{ className?: string }>;
  color: string;
  href?: string;
  testId?: string;
}) {
  return (
    <div className="flex flex-col items-center gap-1">
      <Icon className={cn('h-5 w-5', color)} />
      <FigureLink value={value} label={label} href={href} testId={testId} className="text-xl font-bold" />
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}
