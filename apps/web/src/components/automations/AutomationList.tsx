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
  MoreHorizontal,
  ArrowRightLeft,
  Bot,
  Loader2
} from 'lucide-react';
import type { FlowConversionFidelity, FlowConversionFinding, FlowConversionState } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { ErrorState, MissingValue } from '../shared/states';
import { formatNumber } from '@/lib/i18n/format';
import { formatDate } from '@/lib/dateTimeFormat';
import { FilterSelect } from '../shared/FilterSelect';
import { FidelityBadge } from './conversion/FidelityBadge';
import { CHIP_TONE } from '../shared/chipTones';

export type TriggerType = 'schedule' | 'event' | 'webhook' | 'manual';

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

/** How much of the server's list the rows are. `read` and `total` count what the server sends, `hidden` the rows of it that are no jobs. */
export type JobListRead = {
  state: 'reading' | 'complete' | 'limit' | 'changed' | 'failed';
  read: number;
  total: number;
  hidden: number;
};

type AutomationListProps = {
  automations: Automation[];
  /** Absent: the rows are the whole list. */
  read?: JobListRead;
  onReadAgain?: () => void;
  onEdit?: (automation: Automation) => void;
  onDelete?: (automation: Automation) => void;
  onRun?: (automation: Automation) => void;
  /** The jobs that are being started now, by id. */
  running?: ReadonlySet<string>;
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
    color: CHIP_TONE.neutral
  },
  event: {
    label: 'trigger.event',
    icon: Zap,
    color: CHIP_TONE.neutral
  },
  webhook: {
    label: 'trigger.webhook',
    icon: Webhook,
    color: CHIP_TONE.neutral
  },
  manual: {
    label: 'trigger.manual',
    icon: Hand,
    color: CHIP_TONE.neutral
  }
};

type ScriptsT = TFunction<'scripts'>;

/** When the last run was; null for a date that cannot be read. */
function lastRunText(dateString: string, timezone: string, t: ScriptsT): string | null {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return null;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return t('automationList.relativeTime.justNow');
  if (diffMins < 60) return t('automationList.relativeTime.minutesAgo', { count: diffMins });
  if (diffHours < 24) return t('automationList.relativeTime.hoursAgo', { count: diffHours });
  if (diffDays < 7) return t('automationList.relativeTime.daysAgo', { count: diffDays });
  return formatDate(date, { timeZone: timezone });
}

/** The item goes with its menu: a window it opens gives the focus back to the menu's button. */
function focusMenuButton(item: HTMLElement) {
  const button = item.parentElement?.previousElementSibling;
  if (button instanceof HTMLElement) button.focus();
}

export default function AutomationList({
  automations,
  read,
  onReadAgain,
  onEdit,
  onDelete,
  onRun,
  running,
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

  const whole = !read || read.state === 'complete';
  const counts = { read: formatNumber(read?.read ?? 0), total: formatNumber(read?.total ?? 0) };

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
  // Fewer jobs than before (another read, a deleted one): the last page, not an empty one.
  const page = Math.min(currentPage, Math.max(1, totalPages));
  // As the number on the Jobs tab: a job that lives on as a flow, or that an AI agent keeps, is listed beside them.
  const isOwn = (automation: Automation) => automation.conversion?.state !== 'switched' && typeof automation.managedByAgentId !== 'string';
  const movedCount = automations.filter((automation) => automation.conversion?.state === 'switched').length;
  const agentCount = automations.filter((automation) => !isOwn(automation)).length - movedCount;
  const startIndex = (page - 1) * pageSize;
  const paginatedAutomations = filteredAutomations.slice(startIndex, startIndex + pageSize);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('automationList.title')}</h2>
          {whole ? (
            <p data-testid="automations-summary" className="text-sm text-muted-foreground">
              {[
                t('automationList.summary', {
                  shown: formatNumber(filteredAutomations.filter(isOwn).length),
                  total: formatNumber(automations.filter(isOwn).length),
                }),
                movedCount > 0 && t('automationList.movedToFlows', { count: movedCount, formatted: formatNumber(movedCount) }),
                agentCount > 0 && t('automationList.managedByAgents', { count: agentCount, formatted: formatNumber(agentCount) }),
              ].filter(Boolean).join(' · ')}
            </p>
          ) : read?.state === 'reading' ? (
            <p role="status" data-testid="automations-reading" className="text-sm text-muted-foreground">
              {t('automationList.read.reading', counts)}
            </p>
          ) : read?.state === 'limit' ? (
            <p data-testid="automations-cut" className="text-sm font-medium text-foreground">
              {t('automationList.read.limit', counts)}
              {read.hidden > 0 && ` ${t('automationList.read.monitors', { count: read.hidden })}`}
            </p>
          ) : null}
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

      {(read?.state === 'failed' || read?.state === 'changed') && (
        <div className="mt-4">
          <ErrorState
            size="sm"
            title={t(/* i18n-dynamic */ `automationList.read.${read.state}`, counts)}
            onRetry={onReadAgain}
            testId={`automations-read-${read.state}`}
          />
        </div>
      )}

      {paginatedAutomations.length === 0 ? (
        // Rendered as a plain block outside the table (not a colSpan cell)
        // deliberately: a colSpan td matches the table's full (often
        // wider-than-viewport) width, so centered text inside it gets cut off
        // by the visible edge of the scroll container instead of wrapping (#7155).
        <div data-testid="automations-empty" className="mt-6 rounded-md border px-4 py-6 text-center text-sm text-muted-foreground">
          {whole
            ? t('automationList.empty')
            : read?.state === 'reading'
              ? t('automationList.read.emptySoFar', counts)
              : t('automationList.read.emptyPart', counts)}
        </div>
      ) : (
      <div className="mt-6 overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('common:labels.name')}</th>
              <th className="px-4 py-3">{t('automationList.headers.trigger')}</th>
              <th className="px-4 py-3">{t('automationList.headers.lastRun')}</th>
              <th className="px-4 py-3">{t('common:states.enabled')}</th>
              {moveToFlows && <th className="px-4 py-3">{tf('conversion.column.heading')}</th>}
              <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {paginatedAutomations.map(automation => {
                const TriggerIcon = triggerConfig[automation.triggerType].icon;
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
                              className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink"
                              title={t('automationList.partnerWideTitle')}
                              data-testid="automation-partner-wide-badge"
                            >
                              <Layers className="h-3 w-3" />
                              {t('automationList.allOrgs')}
                            </span>
                          )}
                          {automation.actions?.some(action => action.type === 'run_script' && action.runAs === 'elevated') && (
                            <span
                              className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium bg-warning/15 text-warning-ink"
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
                          {lastRunText(automation.lastRunAt, timezone, t) ?? <MissingValue reason="unknown" />}
                        </div>
                      ) : (
                        <span className="text-muted-foreground/60">{t('automationList.never')}</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <label
                        className={cn('relative inline-flex items-center', locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')}
                        title={locked ? lockedHint : undefined}
                      >
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={t('automationList.actions.enabledNamed', { name: automation.name })}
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
                          disabled={!automation.enabled || locked || running?.has(automation.id)}
                          aria-label={running?.has(automation.id) ? t('automationsPage.run.starting') : t('automationList.actions.runNowNamed', { name: automation.name })}
                          aria-busy={running?.has(automation.id) || undefined}
                          className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
                          title={locked ? lockedHint : running?.has(automation.id) ? t('automationsPage.run.starting') : t('automationList.actions.runNow')}
                          data-testid={`automation-run-${automation.id}`}
                        >
                          {running?.has(automation.id) ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                        </button>
                        <button
                          type="button"
                          onClick={() => onEdit?.(automation)}
                          aria-label={t('automationList.actions.editNamed', { name: automation.name })}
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
                            aria-label={t('automationList.actions.moreNamed', { name: automation.name })}
                            aria-expanded={menuOpenId === automation.id}
                            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
                            data-testid={`automation-menu-${automation.id}`}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </button>
                          {menuOpenId === automation.id && (
                            <div className="absolute right-0 top-full z-10 mt-1 w-40 rounded-md border bg-card shadow-lg">
                              <button
                                type="button"
                                onClick={(event) => {
                                  focusMenuButton(event.currentTarget);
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
                                onClick={(event) => {
                                  focusMenuButton(event.currentTarget);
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
              onClick={() => setCurrentPage(Math.max(1, page - 1))}
              disabled={page === 1}
              aria-label={t('common:actions.previousPage')}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm">
              {t('automationList.pagination.page', { page: page, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(Math.min(totalPages, page + 1))}
              disabled={page === totalPages}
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
