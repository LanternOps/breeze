import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  Layers,
  Search,
  ChevronLeft,
  ChevronRight,
  Play,
  Pencil,
  Trash2,
  Clock,
  Webhook,
  Zap,
  Hand,
  Calendar,
  CheckCircle,
  XCircle,
  AlertTriangle,
  MoreHorizontal,
  ArrowRightLeft,
  Bot,
  Ban
} from 'lucide-react';
import type { FlowConversionFidelity, FlowConversionFinding, FlowConversionState } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { FilterSelect } from '../shared/FilterSelect';
import { FidelityBadge } from './conversion/FidelityBadge';

export type TriggerType = 'schedule' | 'event' | 'webhook' | 'manual';
export type AutomationStatus = 'idle' | 'running' | 'success' | 'failed' | 'skipped';

export type AutomationRun = {
  id: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'success' | 'failed' | 'partial' | 'skipped';
  devicesTotal: number;
  devicesSuccess: number;
  devicesFailed: number;
};

export type Automation = {
  id: string;
  name: string;
  // null = partner-wide ("all orgs") automation (#2133); undefined when the
  // caller did not supply ownership info.
  orgId?: string | null;
  description?: string;
  triggerType: TriggerType;
  triggerConfig?: {
    cronExpression?: string;
    eventType?: string;
    webhookUrl?: string;
  };
  actions?: { type: string; runAs?: string }[];
  enabled: boolean;
  lastRunAt?: string;
  lastRunStatus?: AutomationStatus;
  recentRuns?: AutomationRun[];
  createdAt: string;
  updatedAt: string;
  // Non-null when this automation is seeded and owned by an AI agent (#3824).
  // Managed rows are read-only here: the API 409s on edit, delete, toggle and
  // manual trigger, so the UI must not offer any of the four.
  managedByAgentId?: string | null;
  // Non-null when this automation was compiled from a monitor definition
  // (#5287). These rows never reach this list — AutomationsPage filters them
  // out before render, since a compiled automation is an implementation
  // detail of its monitor, not a job an operator manages directly — but the
  // field is declared on the shared type for completeness and so a future
  // caller doesn't have to guess its shape.
  managedByMonitorId?: string | null;
  // #5221 W06 (Decision 9): the Job's latest conversion generation, or null.
  // A `switched` row is frozen — the API 409s `automation_converted` on every
  // write — so the list renders it read-only with a link to its flow.
  conversion?: { id: string; state: FlowConversionState; flowId: string } | null;
};

/** The "Move to Flows" column (#5221 W06). Present only while Flows are enabled. */
export type MoveToFlowsColumn = {
  /** Fidelity of each live conversion, by automation id (unconverted rows are absent). */
  fidelityByAutomation: ReadonlyMap<string, { fidelity: FlowConversionFidelity; findings: readonly FlowConversionFinding[] }>;
  onOpen: (automation: Automation) => void;
};

export type TriggerFilter = 'all' | 'schedule' | 'event' | 'webhook' | 'manual';

type AutomationListProps = {
  automations: Automation[];
  onEdit?: (automation: Automation) => void;
  onDelete?: (automation: Automation) => void;
  onRun?: (automation: Automation) => void;
  onToggle?: (automation: Automation, enabled: boolean) => void;
  onViewHistory?: (automation: Automation) => void;
  pageSize?: number;
  timezone?: string;
  /** #5288: when provided, the trigger filter is controlled by the parent (Jobs tabs). */
  triggerFilter?: TriggerFilter;
  onTriggerFilterChange?: (value: TriggerFilter) => void;
  moveToFlows?: MoveToFlowsColumn;
};

const triggerConfig: Record<TriggerType, { label: string; icon: typeof Clock; color: string }> = {
  schedule: {
    label: 'trigger.schedule',
    icon: Clock,
    color: 'bg-blue-500/20 text-blue-700 border-blue-500/40'
  },
  event: {
    label: 'trigger.event',
    icon: Zap,
    color: 'bg-purple-500/20 text-purple-700 border-purple-500/40'
  },
  webhook: {
    label: 'trigger.webhook',
    icon: Webhook,
    color: 'bg-green-500/20 text-green-700 border-green-500/40'
  },
  manual: {
    label: 'trigger.manual',
    icon: Hand,
    color: 'bg-gray-500/20 text-gray-700 border-gray-500/40'
  }
};

type StatusKey = 'idle' | 'running' | 'success' | 'failed' | 'partial' | 'skipped';
const statusConfig: Record<StatusKey, { label: string; color: string; icon: typeof CheckCircle }> = {
  idle: { label: 'status.idle', color: 'text-gray-500', icon: Clock },
  running: { label: 'status.running', color: 'text-blue-500', icon: Clock },
  success: { label: 'status.success', color: 'text-green-500', icon: CheckCircle },
  failed: { label: 'status.failed', color: 'text-red-500', icon: XCircle },
  partial: { label: 'status.partial', color: 'text-yellow-500', icon: AlertTriangle },
  skipped: { label: 'status.skipped', color: 'text-gray-500', icon: Ban }
};

type ScriptsT = TFunction<'scripts'>;

function formatDate(dateString: string, timezone: string, t: ScriptsT): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return t('automationList.relativeTime.justNow');
  if (diffMins < 60) return t('automationList.relativeTime.minutesAgo', { count: diffMins });
  if (diffHours < 24) return t('automationList.relativeTime.hoursAgo', { count: diffHours });
  if (diffDays < 7) return t('automationList.relativeTime.daysAgo', { count: diffDays });
  return date.toLocaleDateString([], { timeZone: timezone });
}

export default function AutomationList({
  automations,
  onEdit,
  onDelete,
  onRun,
  onToggle,
  onViewHistory,
  pageSize = 10,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  triggerFilter: controlledTriggerFilter,
  onTriggerFilterChange,
  moveToFlows
}: AutomationListProps) {
  const { t } = useTranslation('scripts');
  const { t: tf } = useTranslation('flows');
  const [query, setQuery] = useState('');
  const [internalTriggerFilter, setInternalTriggerFilter] = useState<TriggerFilter>('all');
  const triggerFilter = controlledTriggerFilter ?? internalTriggerFilter;
  const setTriggerFilter = (value: TriggerFilter) => {
    if (onTriggerFilterChange) onTriggerFilterChange(value);
    if (controlledTriggerFilter === undefined) setInternalTriggerFilter(value);
  };
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);

  // Reset to page 1 whenever the resolved trigger filter changes, including
  // when a parent drives it via the controlled prop (e.g. the Jobs tab strip)
  // rather than this list's own <select> onChange — otherwise a page number
  // that no longer exists in the narrowed result set strands the view on a
  // silently-empty page (PR #5648 review).
  useEffect(() => {
    setCurrentPage(1);
  }, [triggerFilter]);

  const filteredAutomations = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return automations.filter(automation => {
      const matchesQuery =
        normalizedQuery.length === 0
          ? true
          : automation.name.toLowerCase().includes(normalizedQuery) ||
            automation.description?.toLowerCase().includes(normalizedQuery);
      const matchesTrigger = triggerFilter === 'all' ? true : automation.triggerType === triggerFilter;
      const matchesStatus =
        statusFilter === 'all'
          ? true
          : statusFilter === 'enabled'
            ? automation.enabled
            : !automation.enabled;

      return matchesQuery && matchesTrigger && matchesStatus;
    });
  }, [automations, query, triggerFilter, statusFilter]);

  const totalPages = Math.ceil(filteredAutomations.length / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedAutomations = filteredAutomations.slice(startIndex, startIndex + pageSize);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('automationList.title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('automationList.summary', { shown: filteredAutomations.length, total: automations.length })}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center flex-wrap">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t('automationList.searchPlaceholder')}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setCurrentPage(1);
              }}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-48"
            />
          </div>
          <FilterSelect
            label={t('automationList.filters.triggerLabel')}
            value={triggerFilter}
            onChange={event => {
              setTriggerFilter(event.target.value as TriggerFilter);
              setCurrentPage(1);
            }}
            className="w-full sm:w-36"
          >
            <option value="all">{t('automationList.filters.allTriggers')}</option>
            <option value="schedule">{t('automationList.trigger.schedule')}</option>
            <option value="event">{t('automationList.trigger.event')}</option>
            <option value="webhook">{t('automationList.trigger.webhook')}</option>
            <option value="manual">{t('automationList.trigger.manual')}</option>
          </FilterSelect>
          <FilterSelect
            label={t('automationList.filters.statusLabel')}
            value={statusFilter}
            onChange={event => {
              setStatusFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="w-full sm:w-32"
          >
            <option value="all">{t('automationList.filters.allStatus')}</option>
            <option value="enabled">{t('common:states.enabled')}</option>
            <option value="disabled">{t('common:states.disabled')}</option>
          </FilterSelect>
        </div>
      </div>

      {paginatedAutomations.length === 0 ? (
        // Rendered as a plain block outside the table (not a colSpan cell)
        // deliberately: a colSpan td matches the table's full (often
        // wider-than-viewport) width, so centered text inside it gets cut off
        // by the visible edge of the scroll container instead of wrapping (#7155).
        <div className="mt-6 rounded-md border px-4 py-6 text-center text-sm text-muted-foreground">
          {t('automationList.empty')}
        </div>
      ) : (
      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('common:labels.name')}</th>
              <th className="px-4 py-3">{t('automationList.headers.trigger')}</th>
              <th className="px-4 py-3">{t('automationList.headers.lastRun')}</th>
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              <th className="px-4 py-3">{t('common:states.enabled')}</th>
              {moveToFlows && <th className="px-4 py-3">{tf('conversion.column.heading')}</th>}
              <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {paginatedAutomations.map(automation => {
                const TriggerIcon = triggerConfig[automation.triggerType].icon;
                const lastStatus = (automation.lastRunStatus ?? 'idle') as StatusKey;
                const StatusIcon = statusConfig[lastStatus].icon;
                const isManaged = typeof automation.managedByAgentId === 'string';
                const movedFlowId = automation.conversion?.state === 'switched' ? automation.conversion.flowId : null;
                // A switched Job is frozen like a managed one; the hint says where it lives now.
                const locked = isManaged || movedFlowId !== null;
                const lockedHint = movedFlowId !== null
                  ? tf('conversion.errors.automation_converted')
                  : t('automationList.managedByAgentHint');
                const liveFidelity = moveToFlows?.fidelityByAutomation.get(automation.id);

                return (
                  <tr key={automation.id} className="transition hover:bg-muted/40">
                    <td className="px-4 py-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-medium">{automation.name}</p>
                          {automation.orgId === null && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                              title={t('automationList.partnerWideTitle')}
                              data-testid="automation-partner-wide-badge"
                            >
                              <Layers className="h-3 w-3" />
                              {t('automationList.allOrgs')}
                            </span>
                          )}
                          {automation.actions?.some(action => action.type === 'run_script' && action.runAs === 'elevated') && (
                            <span
                              className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
                              data-testid="automation-elevated-badge"
                            >
                              {t('automationList.elevated')}
                            </span>
                          )}
                          {isManaged && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-200"
                              title={t('automationList.managedByAgentHint')}
                              data-testid="automation-managed-by-agent-badge"
                            >
                              <Bot className="h-3 w-3" />
                              {t('automationList.managedByAgent')}
                            </span>
                          )}
                        </div>
                        {automation.description && (
                          <p className="text-xs text-muted-foreground truncate max-w-xs">
                            {automation.description}
                          </p>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium',
                          triggerConfig[automation.triggerType].color
                        )}
                      >
                        <TriggerIcon className="h-3 w-3" />
                        {t(/* i18n-dynamic */ `automationList.${triggerConfig[automation.triggerType].label}`)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {automation.lastRunAt ? (
                        <div className="flex items-center gap-1">
                          <Calendar className="h-3 w-3" />
                          {formatDate(automation.lastRunAt, timezone, t)}
                        </div>
                      ) : (
                        <span className="text-muted-foreground/60">{t('automationList.never')}</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <StatusIcon className={cn('h-4 w-4', statusConfig[lastStatus].color)} />
                        <span className={cn('text-sm', statusConfig[lastStatus].color)}>
                          {t(/* i18n-dynamic */ `automationList.${statusConfig[lastStatus].label}`)}
                        </span>
                      </div>
                      {automation.recentRuns && automation.recentRuns.length > 0 && (
                        <button
                          type="button"
                          onClick={() => onViewHistory?.(automation)}
                          className="mt-1 text-xs text-primary hover:underline"
                        >
                          {t('automationList.actions.viewHistory')}
                        </button>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <label
                        className={cn('relative inline-flex items-center', locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')}
                        title={locked ? lockedHint : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={automation.enabled}
                          onChange={e => onToggle?.(automation, e.target.checked)}
                          disabled={locked}
                          data-testid={`automation-toggle-${automation.id}`}
                          className="peer sr-only"
                        />
                        <div className="h-6 w-11 rounded-full bg-muted peer-checked:bg-primary peer-focus:ring-2 peer-focus:ring-ring after:absolute after:u-left-px-2 after:u-top-px-2 after:h-5 after:w-5 after:rounded-full after:bg-white after:transition-all peer-checked:after:translate-x-full" />
                      </label>
                    </td>
                    {moveToFlows && (
                      <td className="px-4 py-3" data-testid={`automation-move-cell-${automation.id}`}>
                        {movedFlowId ? (
                          <div className="flex flex-col items-start gap-1">
                            <a
                              href={`/flows/${movedFlowId}`}
                              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                              data-testid={`automation-moved-link-${automation.id}`}
                            >
                              <ArrowRightLeft className="h-3 w-3" />
                              {tf('conversion.state.switched')}
                            </a>
                            {/* The panel holds Revert. */}
                            <button
                              type="button"
                              onClick={() => moveToFlows.onOpen(automation)}
                              className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                              data-testid={`automation-move-${automation.id}`}
                            >
                              {tf('conversion.column.view')}
                            </button>
                          </div>
                        ) : isManaged ? null : (
                          <div className="flex flex-col items-start gap-1">
                            {liveFidelity && (
                              <FidelityBadge fidelity={liveFidelity.fidelity} findings={liveFidelity.findings} />
                            )}
                            <button
                              type="button"
                              onClick={() => moveToFlows.onOpen(automation)}
                              className="text-xs font-medium text-primary hover:underline"
                              data-testid={`automation-move-${automation.id}`}
                            >
                              {liveFidelity ? tf('conversion.column.view') : tf('conversion.column.move')}
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => onRun?.(automation)}
                          disabled={!automation.enabled || locked}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
                          title={locked ? lockedHint : t('automationList.actions.runNow')}
                          data-testid={`automation-run-${automation.id}`}
                        >
                          <Play className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onEdit?.(automation)}
                          disabled={locked}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
                          title={locked ? lockedHint : t('common:actions.edit')}
                          data-testid={`automation-edit-${automation.id}`}
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                        <div className="relative">
                          <button
                            type="button"
                            onClick={() => setMenuOpenId(menuOpenId === automation.id ? null : automation.id)}
                            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                            data-testid={`automation-menu-${automation.id}`}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </button>
                          {menuOpenId === automation.id && (
                            <div className="absolute right-0 top-full z-10 mt-1 w-40 rounded-md border bg-card shadow-lg">
                              <button
                                type="button"
                                onClick={() => {
                                  onViewHistory?.(automation);
                                  setMenuOpenId(null);
                                }}
                                className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-muted"
                              >
                                <Clock className="h-4 w-4" />
                                {t('automationList.actions.runHistory')}
                              </button>
                              <button
                                type="button"
                                disabled={locked}
                                title={locked ? lockedHint : undefined}
                                data-testid={`automation-delete-${automation.id}`}
                                onClick={() => {
                                  onDelete?.(automation);
                                  setMenuOpenId(null);
                                }}
                                className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-destructive hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                <Trash2 className="h-4 w-4" />
                                {t('common:actions.delete')}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      )}

      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t('automationList.pagination.showing', {
              start: startIndex + 1,
              end: Math.min(startIndex + pageSize, filteredAutomations.length),
              total: filteredAutomations.length
            })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              aria-label={t('common:actions.previousPage')}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm">
              {t('automationList.pagination.page', { page: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              aria-label={t('common:actions.nextPage')}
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
