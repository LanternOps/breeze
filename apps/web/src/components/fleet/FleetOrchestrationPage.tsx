import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Shield, Rocket, Package, FolderTree, Clock, Zap, Bell,
  FileText, Loader2, XCircle, RefreshCw, MessageSquare,
  ChevronRight, AlertTriangle, CheckCircle2
} from 'lucide-react';
import { cn, widthPercentClass } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { fetchWithAuth } from '../../stores/auth';
import { getOrgScope, orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { useAiStore } from '@/stores/aiStore';
import { usePermissions } from '@/lib/permissions';
import { modalAbove, trapTab, useOverlayFocusRecovery } from '../shared/overlayFocus';
import FindingsFeed from './FindingsFeed';
import FixPickerModal from './FixPickerModal';
import RunProgressPanel from './RunProgressPanel';
import type { FleetFindingDetail } from '@/services/fleetFindings';

// ─── Types ──────────────────────────────────────────────────────────────

/** A figure of the strip. Null when it was not read: it is drawn as "—", never
 *  as a 0 that would say there is nothing. */
type Figure = number | null;

interface FleetStats {
  policies: { total: Figure; active: Figure; nonCompliantDevices: Figure };
  deployments: { total: Figure; active: Figure; pending: Figure; completed: Figure; failed: Figure };
  patches: { pendingPatches: Figure; installedPatches: Figure; failedPatches: Figure };
  alerts: { critical: number; high: number; medium: number; low: number; total: number } | null;
  automationCount: Figure;
  // Also null in fleet view, where the per-org maintenance endpoint is skipped.
  maintenanceActive: Figure;
  groupCount: Figure;
  reportCount: Figure;
}

// ─── Quick Actions ──────────────────────────────────────────────────────

const quickActions = [
  { label: 'Check compliance', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.checkCompliance', prompt: 'Show me a compliance summary for all configuration policies', icon: Shield },
  { label: 'Active deployments', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.activeDeployments', prompt: 'List all active deployments and their progress', icon: Rocket },
  { label: 'Critical patches', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.criticalPatches', prompt: 'What critical patches are pending approval?', icon: Package },
  { label: 'Alert overview', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.alertOverview', prompt: 'Give me a summary of active alerts by severity', icon: Bell },
  { label: 'Maintenance windows', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.maintenanceWindows', prompt: 'What maintenance windows are active right now?', icon: Clock },
  { label: 'Run automations', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.runAutomations', prompt: 'List all enabled automations and their recent run history', icon: Zap },
  { label: 'Device groups', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.deviceGroups', prompt: 'Show me all device groups and their member counts', icon: FolderTree },
  { label: 'Generate report', labelKey: 'longTail.fleet.FleetOrchestrationPage.quickActions.generateReport', prompt: 'Generate an executive summary report for the fleet', icon: FileText },
];

// ─── Data Fetching ──────────────────────────────────────────────────────

/** The reads that fill the page. */
type FleetRead =
  | 'policies' | 'activePolicies' | 'policyCompliance' | 'deployments' | 'patchCompliance'
  | 'alerts' | 'automations' | 'maintenance' | 'groups' | 'reports';

async function fetchFleetStats(): Promise<{ stats: FleetStats; failedEndpoints: FleetRead[] }> {
  const failedEndpoints: FleetRead[] = [];
  /** The body of one read; null when it failed. `namesOrg`: the path says which organization, so none is added. */
  const read = async (name: FleetRead, path: string, namesOrg = false): Promise<Record<string, unknown> | null> => {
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
    fleetView ? null : read('maintenance', '/maintenance/windows'),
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
  const windows = maintenance?.data;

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
    } : null,
    automationCount: listTotal(automations),
    maintenanceActive: Array.isArray(windows)
      ? windows.filter((w: Record<string, unknown>) => w.status === 'active' || w.isActive).length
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
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<FleetRead[]>([]);
  /** The title on this page of what each read fills. */
  const partLabels: Record<FleetRead, string> = {
    policies: t('longTail.fleet.FleetOrchestrationPage.cards.policies'),
    activePolicies: t('longTail.fleet.FleetOrchestrationPage.cards.policies'),
    policyCompliance: t('longTail.fleet.FleetOrchestrationPage.policyCompliance'),
    deployments: t('longTail.fleet.FleetOrchestrationPage.cards.deployments'),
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
  // The run with the organization of the finding it was started for.
  const [activeRun, setActiveRun] = useState<{ id: string; orgId: string } | null>(null);
  const activeRunId = activeRun?.id ?? null;
  const runPanelRef = useRef<HTMLElement>(null);

  // The run-progress panel opens over the finding drawer, whose focus trap
  // would otherwise keep the keyboard out of it: it takes focus when it opens
  // and hands it back when it closes (Remediate, inside the drawer), so the
  // next Escape reaches the drawer however the panel was closed. A return
  // target that has gone (the drawer closed with it, on an organization
  // switch) gets nothing.
  useEffect(() => {
    if (!activeRunId) return;
    const returnTo = document.activeElement;
    runPanelRef.current?.focus();
    return () => {
      if (returnTo instanceof HTMLElement && returnTo.isConnected) returnTo.focus();
    };
  }, [activeRunId]);

  // The panel's own Tab trap and focus recovery (shared with the Drawer). It
  // stays a hand-drawn overlay — the shared Drawer would add a second header
  // over RunProgressPanel's own — so Shift+Tab must be stopped here from
  // dropping the keyboard into the drawer under its backdrop, and a Retry that
  // unmounts on success must not leave focus on the page body. Escape needs
  // nothing: RunProgressPanel hears it on `window`.
  useOverlayFocusRecovery(runPanelRef, {
    active: activeRunId !== null,
    isTopLayer: () => !!runPanelRef.current && !modalAbove(runPanelRef.current, false),
  });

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
    setActiveRun((cur) => (cur && cur.orgId !== switcherOrgId ? null : cur));
  }, [switcherOrgId]);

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
      const { stats: data, failedEndpoints } = await fetchFleetStats();
      if (!isCurrent()) return;
      setStats(data);
      if (failedEndpoints.length > 0) {
        setWarnings(failedEndpoints);
      }

      useAiStore.getState().setPageContext({
        type: 'custom',
        label: 'Findings',
        data: {
          page: 'fleet',
          // A figure that was not read is left out, so the assistant is never
          // told there are none.
          ...known({
            policyCount: data.policies.total,
            activePolicies: data.policies.active,
            activeDeployments: data.deployments.active,
            pendingPatches: data.patches.pendingPatches,
            failedPatches: data.patches.failedPatches,
            automationCount: data.automationCount,
            maintenanceActive: data.maintenanceActive,
            groupCount: data.groupCount,
          }),
          ...(data.alerts ? { activeAlerts: data.alerts.total, criticalAlerts: data.alerts.critical } : {}),
          hint: 'User is on the Fleet Orchestration page. You have fleet-level tools: manage_configuration_policy, get_configuration_policy, configuration_policy_compliance, list_configuration_policies, apply_configuration_policy, remove_configuration_policy_assignment, preview_configuration_change, get_effective_configuration, manage_deployments, manage_patches, manage_groups, manage_maintenance_windows, manage_automations, manage_alert_rules, generate_report. Use these to help with fleet operations.',
        },
      });
    } catch (err) {
      if (!isCurrent()) return;
      setError(err instanceof Error ? err.message : t('longTail.fleet.FleetOrchestrationPage.errors.loadFailed'));
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  };

  // Loads once the switcher has resolved, and again on every switch. The
  // requests take the switcher's organization from fetchWithAuth.
  useEffect(() => {
    if (orgScope.status === 'loading') return;
    // The figures on screen are those of the organization just left.
    setStats(null);
    loadStats();
  }, [scopeKey]);

  // #6396: the assistant sidebar is unmounted for roles without
  // ai_sessions:use, so every AI launcher on this page is gated on it too —
  // a chip click must not silently open nothing and 403 in the background.
  const canUseAi = usePermissions().can('ai_sessions', 'use');
  const handleQuickAction = (prompt: string) => {
    if (!canUseAi) return;
    // On the tab the user picked: a Wisp thread a Wisp page left bound must
    // not receive a prompt sent from this page.
    const store = useAiStore.getState();
    void store.openOnPickedTab().then(() => useAiStore.getState().sendMessage(prompt));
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
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('longTail.fleet.FleetOrchestrationPage.title')}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {t('longTail.fleet.FleetOrchestrationPage.description')}
          </p>
        </div>
        <button
          onClick={loadStats}
          className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted transition-colors"
        >
          <RefreshCw className="h-4 w-4" />
          {t('common:actions.refresh')}
        </button>
      </div>

      {/* Partial failure warning */}
      {warnings.length > 0 && (
        <div className="rounded-lg border border-yellow-500/40 bg-yellow-500/10 p-4">
          <div className="flex items-center gap-2 text-yellow-700 dark:text-yellow-400">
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
          <div className="flex items-center gap-2 text-destructive">
            <XCircle className="h-4 w-4 shrink-0" />
            <span className="text-sm font-medium">{error}</span>
          </div>
        </div>
      )}

      {/* Summary strip — the former stat cards, demoted to a single compact row
          above the findings feed. Same data, same AI quick-action targets. */}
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
            onClick={canUseAi ? () => handleQuickAction('Show me a compliance summary for all configuration policies') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.deployments')}
            testId="deployments"
            icon={Rocket}
            value={s.deployments.active}
            accent={s.deployments.active === null ? 'gray' : some(s.deployments.failed) ? 'red' : 'green'}
            badge={some(s.deployments.failed) ? t('longTail.fleet.FleetOrchestrationPage.cards.failedCount', { count: s.deployments.failed }) : undefined}
            onClick={canUseAi ? () => handleQuickAction('List all active deployments and their progress') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.patches')}
            testId="patches"
            icon={Package}
            value={s.patches.pendingPatches}
            accent={s.patches.pendingPatches === null ? 'gray' : some(s.patches.failedPatches) ? 'red' : 'yellow'}
            badge={some(s.patches.failedPatches) ? t('longTail.fleet.FleetOrchestrationPage.cards.failedCount', { count: s.patches.failedPatches }) : undefined}
            onClick={canUseAi ? () => handleQuickAction('What critical patches are pending approval?') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.alerts')}
            testId="alerts"
            icon={Bell}
            value={s.alerts?.total ?? null}
            accent={!s.alerts ? 'gray' : s.alerts.critical > 0 ? 'red' : s.alerts.high > 0 ? 'yellow' : 'green'}
            onClick={canUseAi ? () => handleQuickAction('Give me a summary of active alerts by severity') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.groups')}
            testId="groups"
            icon={FolderTree}
            value={s.groupCount}
            accent="blue"
            onClick={canUseAi ? () => handleQuickAction('Show me all device groups and their member counts') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.automations')}
            testId="automations"
            icon={Zap}
            value={s.automationCount}
            accent="purple"
            onClick={canUseAi ? () => handleQuickAction('List all enabled automations and their recent run history') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.maintenance')}
            testId="maintenance"
            icon={Clock}
            value={s.maintenanceActive}
            accent={s.maintenanceActive == null ? 'gray' : s.maintenanceActive > 0 ? 'yellow' : 'green'}
            onClick={canUseAi ? () => handleQuickAction('What maintenance windows are active right now?') : undefined}
          />
          <StatChip
            title={t('longTail.fleet.FleetOrchestrationPage.cards.reports')}
            testId="reports"
            icon={FileText}
            value={s.reportCount}
            accent="blue"
            onClick={canUseAi ? () => handleQuickAction('Generate an executive summary report for the fleet') : undefined}
          />
        </div>
      )}

      {/* Findings feed — the primary content of this page. */}
      <FindingsFeed onRemediate={setRemediationTarget} />

      {remediationTarget && (
        <FixPickerModal
          finding={remediationTarget}
          onClose={() => setRemediationTarget(null)}
          onRunStarted={(runId) => {
            setActiveRun({ id: runId, orgId: remediationTarget.orgId });
            setRemediationTarget(null);
          }}
        />
      )}

      {/* Into the body like the finding drawer it opens over, and after it:
          the later layer at the same z-index is the one on top, so the panel
          and its backdrop cover the drawer (a backdrop click closes the panel
          alone). */}
      {activeRunId && typeof document !== 'undefined' && createPortal(
        <>
          <div
            className="fixed inset-0 z-50 bg-black/40"
            onClick={() => setActiveRun(null)}
            data-testid="run-progress-backdrop"
            aria-hidden="true"
          />
          <aside
            ref={runPanelRef}
            role="dialog"
            aria-modal="true"
            aria-label={t('longTail.fleet.RunProgress.heading')}
            tabIndex={-1}
            onKeyDown={(e) => { if (runPanelRef.current) trapTab(e, runPanelRef.current); }}
            className="fixed right-0 top-0 z-50 h-full w-full max-w-2xl shadow-2xl focus:outline-hidden"
          >
            <RunProgressPanel runId={activeRunId} onClose={() => setActiveRun(null)} />
          </aside>
        </>,
        document.body,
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
                key={action.label}
                onClick={canUseAi ? () => handleQuickAction(action.prompt) : undefined}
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
            <StatusBar label={t('common:states.active')} value={s.deployments.active} total={s.deployments.total} color="bg-blue-500" />
            <StatusBar label={t('common:states.pending')} value={s.deployments.pending} total={s.deployments.total} color="bg-yellow-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.status.completed')} value={s.deployments.completed} total={s.deployments.total} color="bg-green-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.status.failed')} value={s.deployments.failed} total={s.deployments.total} color="bg-red-500" />
          </div>
        </div>

        {/* Alert Breakdown */}
        {s.alerts && <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="text-sm font-semibold mb-4 flex items-center gap-2">
            <Bell className="h-4 w-4" />
            {t('longTail.fleet.FleetOrchestrationPage.alertBreakdown')}
          </h3>
          <div className="space-y-3">
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.critical')} value={s.alerts.critical} total={s.alerts.total} color="bg-red-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.high')} value={s.alerts.high} total={s.alerts.total} color="bg-orange-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.medium')} value={s.alerts.medium} total={s.alerts.total} color="bg-yellow-500" />
            <StatusBar label={t('longTail.fleet.FleetOrchestrationPage.severity.low')} value={s.alerts.low} total={s.alerts.total} color="bg-blue-500" />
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
              color="text-yellow-500"
            />
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.installed')}
              value={s.patches.installedPatches}
              icon={CheckCircle2}
              color="text-green-500"
            />
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.status.failed')}
              value={s.patches.failedPatches}
              icon={XCircle}
              color={some(s.patches.failedPatches) ? 'text-red-500' : 'text-green-500'}
            />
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
              color="text-blue-500"
            />
            <MiniStat
              label={t('common:states.active')}
              value={s.policies.active}
              icon={CheckCircle2}
              color="text-green-500"
            />
            <MiniStat
              label={t('longTail.fleet.FleetOrchestrationPage.nonCompliant')}
              value={s.policies.nonCompliantDevices}
              icon={AlertTriangle}
              color={some(s.policies.nonCompliantDevices) ? 'text-red-500' : 'text-green-500'}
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
  blue: 'text-blue-500',
  green: 'text-green-500',
  yellow: 'text-yellow-500',
  red: 'text-red-500',
  purple: 'text-purple-500',
  gray: 'text-muted-foreground',
} as const;

/** The former full-size StatCard, compacted into a single-line chip. The stats
 *  are now context for the findings feed rather than the page's headline, so
 *  each one is icon + number + label on one row instead of a 6-unit card. */
function StatChip({
  title, testId, icon: Icon, value, accent, badge, onClick,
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
  onClick?: () => void;
}) {
  return (
    <button
      onClick={onClick}
      data-testid={`fleet-stat-${testId}`}
      className="flex flex-1 min-w-[9rem] items-center gap-2 rounded-md border px-3 py-2 text-left transition-colors hover:bg-muted/50 cursor-pointer"
    >
      <Icon className={cn('h-4 w-4 shrink-0', accentColors[accent])} />
      <span className="text-lg font-semibold leading-none">
        {value === null ? '—' : formatNumber(value)}
      </span>
      <span className="truncate text-xs text-muted-foreground">{title}</span>
      {badge && (
        <span className="ml-auto shrink-0 rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-900/30 dark:text-red-400">
          {badge}
        </span>
      )}
    </button>
  );
}

function StatusBar({ label, value, total, color }: {
  label: string;
  value: Figure;
  total: Figure;
  color: string;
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
      <span className="text-sm font-medium w-10 text-right">{value === null ? '—' : formatNumber(value)}</span>
    </div>
  );
}

function MiniStat({ label, value, icon: Icon, color }: {
  label: string;
  value: Figure;
  icon: React.ComponentType<{ className?: string }>;
  color: string;
}) {
  return (
    <div className="flex flex-col items-center gap-1">
      <Icon className={cn('h-5 w-5', color)} />
      <span className="text-xl font-bold">{value === null ? '—' : formatNumber(value)}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}
