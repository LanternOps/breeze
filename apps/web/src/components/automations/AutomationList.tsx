import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { pageFromHash, useHashParam } from '@/lib/useHashParam';
import type { TFunction } from 'i18next';
import { Layers, Clock, Webhook, Zap, Hand, Calendar, ArrowRightLeft, Bot } from 'lucide-react';
import type { FilterFieldDefinition, FlowConversionFidelity, FlowConversionFinding, FlowConversionState } from '@breeze/shared';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { cn } from '@/lib/utils';
import { EmptyState, ErrorState, MissingValue } from '../shared/states';
import { formatNumber } from '@/lib/i18n/format';
import { formatDate } from '@/lib/dateTimeFormat';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { OrgName, useOrgName } from '../scripts/ScriptScope';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter';
import type { JobTarget } from './JobRunTarget';
import { FilterSelect } from '../shared/FilterSelect';
import { decodeListFilter, ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { opensPage } from '../shared/list/opensPage';
import { useOrgStore } from '../../stores/orgStore';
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
  /** What a run started now works on; null when it cannot be put into words. */
  target?: JobTarget | null;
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
  /** An action is offered when the page hands it down: the page knows who may do what. */
  /** The page a job is edited on; absent for a person who may not. */
  editHref?: (automation: Automation) => string;
  onDelete?: (automation: Automation) => void;
  onRun?: (automation: Automation) => void;
  /** The jobs that are being started now, by id. */
  running?: ReadonlySet<string>;
  onToggle?: (automation: Automation, enabled: boolean) => void;
  onViewHistory?: (automation: Automation) => void;
  /** False for a person who cannot change what applies to every organization. */
  managesPartnerWide?: boolean;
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

const STATUS_VALUES = { status: ['enabled', 'disabled'] } as const;
const DEFAULT_COLUMNS = ['name', 'organization', 'trigger', 'lastRun', 'enabled', 'move'];
/** The keys of the list in the address are `jobs.…`: the tabs, a run history and the panel stand before them. */
export const JOBS_HASH_PREFIX = 'jobs';

/** The fields of the Jobs filter, for a `t` of the `scripts` namespace. */
export const jobFilterFields = (t: TFunction): FilterFieldDefinition[] => [{
  key: 'status', label: t('automationList.filters.statusLabel'), category: 'job', categoryLabel: t('automationList.title'),
  type: 'enum', operators: ['equals'], enumValues: [...STATUS_VALUES.status],
  enumLabels: { enabled: t('common:states.enabled'), disabled: t('common:states.disabled') },
}];

const NO_JOBS: Automation[] = [];

function matchesJob(automation: Automation, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const status = valueOfField(filter, 'status');
  if (status !== null && automation.enabled !== (status === 'enabled')) return false;
  const needle = search.trim().toLowerCase();
  return needle === ''
    || automation.name.toLowerCase().includes(needle)
    || Boolean(automation.description?.toLowerCase().includes(needle));
}

// As the number on the Jobs tab: a job that lives on as a flow, or that an AI agent keeps, is listed beside them.
const isOwn = (automation: Automation) => automation.conversion?.state !== 'switched' && typeof automation.managedByAgentId !== 'string';

const movedFlowOf = (automation: Automation): string | null =>
  (automation.conversion?.state === 'switched' ? automation.conversion.flowId : null);

function JobOrganization({ orgId }: { orgId: string }) {
  const name = useOrgName(orgId);
  return name ? <OrgName orgId={orgId} name={name} /> : <MissingValue reason="unknown" />;
}

export default function AutomationList({
  automations,
  read,
  onReadAgain,
  editHref,
  onDelete,
  onRun,
  running,
  onToggle,
  onViewHistory,
  managesPartnerWide = true,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  triggerFilter = 'all',
  onTriggerFilterChange,
  moveToFlows
}: AutomationListProps) {
  const { t } = useTranslation('scripts');
  const { t: tf } = useTranslation('flows');
  const { organizations } = useOrgStore();

  const whole = !read || read.state === 'complete';
  // Once the read has ended, an order of a part would look like one of all.
  const cut = !whole && read?.state !== 'reading';
  const counts = { read: formatNumber(read?.read ?? 0), total: formatNumber(read?.total ?? 0) };
  const rows = useMemo(
    () => (triggerFilter === 'all' ? automations : automations.filter((automation) => automation.triggerType === triggerFilter)),
    [automations, triggerFilter],
  );
  const movedCount = automations.filter((automation) => movedFlowOf(automation) !== null).length;
  const agentCount = automations.filter((automation) => !isOwn(automation)).length - movedCount;

  /** Why nobody, or not this person, changes or starts the job here; null when they can. */
  const lockOf = (automation: Automation): string | null => {
    // A switched job is frozen like a managed one; the hint says where it lives now.
    if (movedFlowOf(automation) !== null) return tf('conversion.errors.automation_converted');
    if (typeof automation.managedByAgentId === 'string') return t('automationList.managedByAgentHint');
    if (automation.orgId === null && !managesPartnerWide) return t('automationList.partnerWideLocked');
    return null;
  };
  const isRunning = (automation: Automation) => running?.has(automation.id) ?? false;

  const allColumns: ListColumn<Automation>[] = [
    {
      id: 'name',
      label: t('common:labels.name'),
      sortKey: 'name',
      locked: true,
      card: 'title',
      exportValue: (automation) => automation.name,
      cell: (automation) => (
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {editHref && lockOf(automation) === null ? (
              <a href={editHref(automation)} onClick={(event) => claimSamePageHashClick(event)} className={cn(ENTITY_LINK_CLASS, 'text-sm font-medium')}>
                <span className="break-words">{automation.name}</span>
              </a>
            ) : (
              <p className="break-words text-sm font-medium">{automation.name}</p>
            )}
            {automation.orgId === null && (
              <span
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink"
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
            {typeof automation.managedByAgentId === 'string' && (
              <span
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-200"
                title={t('automationList.managedByAgentHint')}
                data-testid="automation-managed-by-agent-badge"
              >
                <Bot className="h-3 w-3" />
                {t('automationList.managedByAgent')}
              </span>
            )}
          </div>
          {automation.description && (
            <p className="max-w-xs truncate text-xs text-muted-foreground" title={automation.description}>
              {automation.description}
            </p>
          )}
        </div>
      ),
    },
    {
      id: 'organization',
      label: t('common:labels.organization'),
      sortKey: 'organization',
      available: ({ scope }) => scope === 'all',
      exportValue: (automation) => organizations.find(({ id }) => id === automation.orgId)?.name ?? null,
      // A job of every organization says so beside its name.
      cell: (automation) => (automation.orgId ? <JobOrganization orgId={automation.orgId} /> : null),
    },
    {
      id: 'trigger',
      label: t('automationList.headers.trigger'),
      sortKey: 'trigger',
      exportValue: (automation) => t(/* i18n-dynamic */ `automationList.${triggerConfig[automation.triggerType].label}`),
      cell: (automation) => {
        const { icon: TriggerIcon, color, label } = triggerConfig[automation.triggerType];
        return (
          <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', color)}>
            <TriggerIcon className="h-3 w-3" />
            {t(/* i18n-dynamic */ `automationList.${label}`)}
          </span>
        );
      },
    },
    {
      id: 'lastRun',
      label: t('automationList.headers.lastRun'),
      sortKey: 'lastRun',
      exportValue: (automation) => {
        const time = automation.lastRunAt ? Date.parse(automation.lastRunAt) : NaN;
        return Number.isNaN(time) ? null : time;
      },
      cell: (automation) => (automation.lastRunAt ? (
        <span className="flex items-center gap-1 text-muted-foreground">
          <Calendar className="h-3 w-3" />
          {lastRunText(automation.lastRunAt, timezone, t) ?? <MissingValue reason="unknown" />}
        </span>
      ) : (
        <span className="text-muted-foreground">{t('automationList.never')}</span>
      )),
    },
    {
      id: 'enabled',
      label: t('common:states.enabled'),
      sortKey: 'enabled',
      exportValue: (automation) => (automation.enabled ? 0 : 1),
      cell: (automation) => {
        if (!onToggle) return automation.enabled ? t('common:states.enabled') : t('common:states.disabled');
        const lock = lockOf(automation);
        return (
          <label
            className={cn('relative inline-flex items-center', lock !== null ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')}
            title={lock ?? undefined}
          >
            <input
              type="checkbox"
              role="switch"
              aria-label={t('automationList.actions.enabledNamed', { name: automation.name })}
              checked={automation.enabled}
              onChange={e => onToggle(automation, e.target.checked)}
              disabled={lock !== null}
              data-testid={`automation-toggle-${automation.id}`}
              className="peer sr-only"
            />
            <div className="h-6 w-11 rounded-full bg-muted peer-checked:bg-primary peer-focus:ring-2 peer-focus:ring-ring after:absolute after:u-left-px-2 after:u-top-px-2 after:h-5 after:w-5 after:rounded-full after:bg-white after:transition-all peer-checked:after:translate-x-full" />
          </label>
        );
      },
    },
  ];
  if (moveToFlows) {
    allColumns.push({
      id: 'move',
      label: tf('conversion.column.heading'),
      cell: (automation) => {
        const movedFlowId = movedFlowOf(automation);
        const liveFidelity = moveToFlows.fidelityByAutomation.get(automation.id);
        if (movedFlowId === null && typeof automation.managedByAgentId === 'string') return null;
        return (
          <div className="flex flex-col items-start gap-1" data-testid={`automation-move-cell-${automation.id}`}>
            {movedFlowId ? (
              <a
                href={`/flows/${movedFlowId}`}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                data-testid={`automation-moved-link-${automation.id}`}
              >
                <ArrowRightLeft className="h-3 w-3" />
                {tf('conversion.state.switched')}
              </a>
            ) : liveFidelity ? (
              <FidelityBadge fidelity={liveFidelity.fidelity} findings={liveFidelity.findings} />
            ) : null}
            {/* The panel of a moved job holds Revert. */}
            <button
              type="button"
              onClick={() => moveToFlows.onOpen(automation)}
              className={cn('text-xs hover:underline', movedFlowId ? 'text-muted-foreground hover:text-foreground' : 'font-medium text-primary')}
              data-testid={`automation-move-${automation.id}`}
            >
              {movedFlowId || liveFidelity ? tf('conversion.column.view') : tf('conversion.column.move')}
            </button>
          </div>
        );
      },
    });
  }
  const columns = cut
    ? allColumns.map(({ sortKey, ...column }) => ({ ...column, ...(sortKey && { sortDisabledReason: t('automationList.sortCut') }) }))
    : allColumns;

  const actions: ObjectAction<Automation, never>[] = [];
  const unlessLocked = (automation: Automation) => {
    const reason = lockOf(automation);
    return reason === null ? true : { reason };
  };
  const offer = (
    action: Pick<ObjectAction<Automation, never>, 'id' | 'label' | 'rowLabel' | 'accessibleName' | 'primary' | 'confirm'>,
    act: ((automation: Automation) => unknown) | undefined,
    appliesTo: (automation: Automation) => true | { reason: string } = unlessLocked,
  ) => {
    if (!act) return;
    actions.push({
      ...action,
      surfaces: ['row'],
      appliesTo,
      run: async (targets) => {
        const automation = targets.mode === 'ids' ? automations.find(({ id }) => id === targets.ids[0]) : undefined;
        if (automation) await act(automation);
      },
    });
  };
  offer({
    id: 'run',
    label: t('common:actions.run'),
    rowLabel: (automation) => (isRunning(automation) ? t('automationsPage.run.starting') : undefined),
    accessibleName: (automation) => (isRunning(automation)
      ? t('automationsPage.run.starting')
      : t('automationList.actions.runNowNamed', { name: automation.name })),
    primary: true,
  }, onRun, (automation) => {
    const reason = lockOf(automation)
      ?? (isRunning(automation) ? t('automationsPage.run.starting') : null)
      ?? (automation.enabled ? null : t('automationList.runDisabled'));
    return reason === null ? true : { reason };
  });
  if (editHref) {
    actions.push({
      id: 'edit', label: t('common:actions.edit'), surfaces: ['row'], appliesTo: unlessLocked, ...opensPage(editHref),
    });
  }
  offer({ id: 'history', label: t('automationList.actions.runHistory') }, onViewHistory, () => true);
  offer({ id: 'delete', label: t('common:actions.delete'), confirm: 'destructive' }, onDelete);

  const supports = useMemo(() => oneValuePerField(STATUS_VALUES, t('automationList.filters.notHere')), [t]);
  const fields = useMemo(() => jobFilterFields(t), [t]);
  // A link can name a page of jobs that are still on their way: the list waits for it, instead of going to the last page there is so far.
  const [pageParam] = useHashParam(`${JOBS_HASH_PREFIX}.page`);
  const [sizeParam] = useHashParam(`${JOBS_HASH_PREFIX}.size`);
  const [searchParam] = useHashParam(`${JOBS_HASH_PREFIX}.q`);
  const [filterParam] = useHashParam(`${JOBS_HASH_PREFIX}.filters`);
  const awaitsPage = useMemo(() => {
    const before = (pageFromHash(pageParam) - 1) * (Number(sizeParam) || 50);
    if (read?.state !== 'reading' || before === 0) return false;
    const state = { search: searchParam, filter: filterParam ? decodeListFilter(filterParam) : null };
    return rows.filter((row) => matchesJob(row, state)).length <= before;
  }, [read?.state, rows, pageParam, sizeParam, searchParam, filterParam]);
  const source: ListSource<Automation, never> = {
    kind: 'static', rows: awaitsPage ? NO_JOBS : rows, loading: awaitsPage, whole: true, supports, matches: matchesJob,
  };
  // Of a part, "no jobs" says nothing about the others.
  const noneInPart = whole ? null : (
    <EmptyState
      title={read?.state === 'reading' ? t('automationList.read.emptySoFar', counts) : t('automationList.read.emptyPart', counts)}
      testId="automations-empty"
    />
  );

  return (
    <div className="rounded-lg border bg-card p-4 shadow-xs sm:p-6">
      <h2 className="text-lg font-semibold">{t('automationList.title')}</h2>
      {read?.state === 'reading' ? (
        <p role="status" data-testid="automations-reading" className="text-sm text-muted-foreground">
          {t('automationList.read.reading', counts)}
        </p>
      ) : read?.state === 'limit' ? (
        <p data-testid="automations-cut" className="text-sm font-medium text-foreground">
          {t('automationList.read.limit', counts)}
          {read.hidden > 0 && ` ${t('automationList.read.monitors', { count: read.hidden })}`}
        </p>
      ) : null}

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

      <div className="mt-4">
        <ObjectList<Automation, never>
          listId="jobs"
          hashPrefix={JOBS_HASH_PREFIX}
          label={t('automationList.title')}
          object={t('automationList.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={source}
          sortAllowed={() => !cut}
          narrowKey={triggerFilter}
          getRowId={(automation) => automation.id}
          getRowLabel={(automation) => automation.name}
          rowSelection={false}
          actions={actions}
          toolbar={(list) => (
            <>
              {whole && !list.held && (
                <p data-testid="automations-summary" className="w-full text-sm text-muted-foreground">
                  {[
                    t('automationList.summary', {
                      shown: formatNumber(rows.filter((automation) => isOwn(automation) && matchesJob(automation, list)).length),
                      total: formatNumber(automations.filter(isOwn).length),
                    }),
                    movedCount > 0 && t('automationList.movedToFlows', { count: movedCount, formatted: formatNumber(movedCount) }),
                    agentCount > 0 && t('automationList.managedByAgents', { count: agentCount, formatted: formatNumber(agentCount) }),
                  ].filter(Boolean).join(' · ')}
                </p>
              )}
              <FilterSelect
                label={t('automationList.filters.triggerLabel')}
                value={triggerFilter}
                onChange={event => onTriggerFilterChange?.(event.target.value as TriggerFilter)}
                className="w-full sm:w-36"
              >
                <option value="all">{t('automationList.filters.allTriggers')}</option>
                <option value="schedule">{t('automationList.trigger.schedule')}</option>
                <option value="event">{t('automationList.trigger.event')}</option>
                <option value="webhook">{t('automationList.trigger.webhook')}</option>
                <option value="manual">{t('automationList.trigger.manual')}</option>
              </FilterSelect>
              <FilterBar
                state={list}
                fields={fields}
                supports={supports}
                advanced={false}
                search={{ scope: t('automationList.searchPlaceholder'), wait: false }}
                testId="automations-filter"
              />
            </>
          )}
          states={{
            empty: noneInPart ?? <EmptyState title={t('automationList.empty')} testId="automations-empty" />,
            ...(noneInPart && { noMatch: noneInPart }),
          }}
          testId="automations"
        />
      </div>
    </div>
  );
}
