import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ObjectList, type ListColumn, type ListSource, type ObjectAction, type Page } from '../shared/list';
import { DRPlanName } from './DRPlanName';
import { drMinutesTaken, DrRunTime, DrStatusChip, drStatusLabel, drTypeLabel } from './drLabels';
import type { ExecutionList } from './drExecutionList';
import { EXECUTIONS_HASH_PREFIX } from './useDrAddress';
import { useInitiators } from './useInitiators';
import type { DRExecution, DRPlan, MoreState } from './useDrDashboardData';

type DRExecutionsTableProps = {
  /** Null until a read succeeded. */
  list: ExecutionList<DRExecution> | null;
  /** The last read failed; the page says so. */
  failed: boolean;
  more: MoreState;
  /** Null while they are read, or when they could not be (`plansFailed`). */
  plans: DRPlan[] | null;
  plansFailed: boolean;
  /** The plans that were looked for and are not among them. */
  soughtPlans: ReadonlySet<string>;
  /** The filters in one word: other rows are asked for when it changes. */
  filterKey: string;
  toolbar: ReactNode;
  /** What stands in place of the rows when there are none. */
  empty: ReactNode;
  onView: (execution: DRExecution) => void;
  onLoadMore: () => void;
};

const SORT_KEYS = ['type', 'plan', 'status', 'duration', 'started'];
/** Rows are there, and older ones are left: they have no order then. */
export const isInPart = (list: ExecutionList<DRExecution> | null): boolean => !!list?.hasMore && list.rows.length > 0;
const byId = (execution: DRExecution) => execution.id;
const NO_ROWS: DRExecution[] = [];
type PageQuery = { from: number; size: number };

type Wait = {
  query: PageQuery;
  /** Whether this page may still try again after a part that failed or held nothing. */
  tries: boolean;
  settle: (page: Page<DRExecution>) => void;
};

/**
 * The executions read so far, as a source that does not know how many there
 * are: its pages have no total. A page that begins behind the rows read so far
 * waits until those are read, or until reading on has failed or found nothing.
 */
function usePartSource(rows: DRExecution[], hasMore: boolean, more: MoreState, onLoadMore: () => void) {
  const latest = useRef({ rows, hasMore, more, onLoadMore });
  latest.current = { rows, hasMore, more, onLoadMore };
  const waits = useRef(new Set<Wait>());
  /** The page that was given up. Asked for again as it is, it does not repeat what failed: that is for Retry. */
  const givenUp = useRef<string | null>(null);

  const advance = useCallback(() => {
    for (const wait of [...waits.current]) {
      const now = latest.current;
      const { from, size } = wait.query;
      const short = now.rows.length <= from && now.hasMore;
      if (short && now.more === 'loading') continue;
      if (short && (now.more === 'idle' || wait.tries)) {
        wait.tries = false;
        now.onLoadMore();
        continue;
      }
      givenUp.current = short ? JSON.stringify(wait.query) : null;
      waits.current.delete(wait);
      wait.settle({ rows: now.rows.slice(from, from + size), total: null });
    }
  }, []);
  useEffect(advance, [advance, rows, hasMore, more]);

  const load = useCallback((query: PageQuery, signal: AbortSignal) => new Promise<Page<DRExecution>>((resolve) => {
    const wait: Wait = { query, tries: givenUp.current !== JSON.stringify(query), settle: resolve };
    waits.current.add(wait);
    signal.addEventListener('abort', () => waits.current.delete(wait));
    advance();
  }), [advance]);

  // The rows changed in place: the page on screen is taken from them again.
  const revision = useRef({ rows, count: 0 });
  if (revision.current.rows !== rows) revision.current = { rows, count: revision.current.count + 1 };
  return { load, revision: revision.current.count };
}

export function DRExecutionsTable({
  list, failed, more, plans, plansFailed, soughtPlans, filterKey, toolbar, empty, onView, onLoadMore,
}: DRExecutionsTableProps) {
  const { t } = useTranslation('backup');
  const rows = list?.rows ?? NO_ROWS;
  const inPart = isInPart(list);
  const planOf = useMemo(() => new Map((plans ?? []).map((plan) => [plan.id, plan])), [plans]);
  const initiator = useInitiators(rows.map((execution) => execution.initiatedBy));
  const { load, revision } = usePartSource(rows, inPart, more, onLoadMore);

  // Only what is read completely has an order: the first row of a part need not be the first of all.
  const sortBy = (key: string) => (inPart ? { sortDisabledReason: t('backupHealth.sortNeedsAll') } : { sortKey: key });
  const columns: ListColumn<DRExecution>[] = [
    {
      id: 'type', ...sortBy('type'), label: t('dRDashboard.type'), card: 'title', locked: true,
      exportValue: (execution) => drTypeLabel(t, execution.executionType),
      cell: (execution) => <span className="font-medium text-foreground">{drTypeLabel(t, execution.executionType)}</span>,
    },
    {
      id: 'plan', ...sortBy('plan'), label: t('dRExecutionView.plan'),
      exportValue: (execution) => planOf.get(execution.planId)?.name ?? null,
      cell: (execution) => (
        <span className="text-muted-foreground md:inline-block md:min-w-40">
          <DRPlanName planId={execution.planId} plan={planOf.get(execution.planId) ?? null} unread={plansFailed ? 'failed' : plans && soughtPlans.has(execution.planId) ? undefined : 'loading'} />
        </span>
      ),
    },
    {
      id: 'status', ...sortBy('status'), label: t('dRDashboard.status'), exportValue: (execution) => drStatusLabel(t, execution.status),
      cell: (execution) => <DrStatusChip status={execution.status} />,
    },
    {
      id: 'duration', ...sortBy('duration'), label: t('dRDashboard.duration'),
      exportValue: (execution) => drMinutesTaken(execution.startedAt, execution.completedAt),
      cell: (execution) => <DrRunTime run={execution} of="duration" />,
    },
    // No order: the names are read on their own, and not every viewer may read them.
    { id: 'initiator', label: t('dRDashboard.initiatedBy'), cell: (execution) => initiator(execution.initiatedBy) },
    {
      id: 'started', ...sortBy('started'), label: t('dRDashboard.started'),
      exportValue: (execution) => (execution.startedAt && Date.parse(execution.startedAt)) || null,
      cell: (execution) => <DrRunTime run={execution} of="start" />,
    },
  ];

  const rowLabel = (execution: DRExecution) =>
    [drTypeLabel(t, execution.executionType), planOf.get(execution.planId)?.name].filter(Boolean).join(', ');
  const actions: ObjectAction<DRExecution, PageQuery>[] = [{
    id: 'view', label: t('dRDashboard.view'), primary: true, surfaces: ['row'], appliesTo: () => true,
    accessibleName: (execution) => `${t('dRDashboard.view')}: ${rowLabel(execution)}`,
    run: async (targets) => {
      const execution = targets.mode === 'ids' && rows.find(({ id }) => id === targets.ids[0]);
      if (execution) onView(execution);
    },
  }];

  const source: ListSource<DRExecution, PageQuery> = inPart
    ? { kind: 'server', toServerQuery: ({ page, pageSize }) => ({ from: (page - 1) * pageSize, size: pageSize }), load }
    : { kind: 'static', rows, loading: !list && !failed };

  // Nothing was ever read: the page says so above, and an empty list would say something else.
  if (!list && failed) return <div className="flex flex-wrap items-center gap-2">{toolbar}</div>;
  return (
    <ObjectList<DRExecution, PageQuery>
      listId="dr-executions"
      hashPrefix={EXECUTIONS_HASH_PREFIX}
      label={t('dRDashboard.executionsTab')}
      object={t('dRDashboard.executionsObject')}
      columns={columns}
      defaultColumns={columns.map(({ id }) => id)}
      source={source}
      getRowId={byId}
      getRowLabel={rowLabel}
      rowSelection={false}
      actions={actions}
      toolbar={toolbar}
      states={{ empty }}
      sortAllowed={(key) => !inPart && SORT_KEYS.includes(key)}
      sourceKey={filterKey}
      refreshToken={revision}
      testId="dr-executions"
    />
  );
}
