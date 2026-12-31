import { useTranslation } from 'react-i18next';
import { Eye } from 'lucide-react';
import { ListCards } from '../shared/list/ListCards';
import { ListTable } from '../shared/list/ListTable';
import type { ListColumn } from '../shared/list/types';
import { DrStatusChip, drTypeLabel, formatDrDate, formatDrDuration } from './drLabels';
import { useInitiators } from './useInitiators';
import type { DRExecution } from './useDrDashboardData';

type DRExecutionsTableProps = {
  executions: DRExecution[];
  /** Whether older ones are left to read: the number of rows is then not the number there are. */
  hasMore: boolean;
  planNames: Record<string, string>;
  onView: (execution: DRExecution) => void;
};

const TEST_ID = 'dr-executions';
const byId = (execution: DRExecution) => execution.id;

export function DRExecutionsTable({ executions, hasMore, planNames, onView }: DRExecutionsTableProps) {
  const { t } = useTranslation('backup');
  const initiator = useInitiators(executions.map((execution) => execution.initiatedBy));

  const columns: ListColumn<DRExecution>[] = [
    {
      id: 'type', label: t('dRDashboard.type'), card: 'title',
      cell: (execution) => (
        <>
          <div className="font-medium text-foreground">{drTypeLabel(t, execution.executionType)}</div>
          <div className="text-xs text-muted-foreground">{planNames[execution.planId] ?? execution.planId.slice(0, 8)}</div>
        </>
      ),
    },
    { id: 'status', label: t('dRDashboard.status'), cell: (execution) => <DrStatusChip status={execution.status} /> },
    { id: 'duration', label: t('dRDashboard.duration'), cell: (execution) => formatDrDuration(execution.startedAt, execution.completedAt) },
    { id: 'initiator', label: t('dRDashboard.initiatedBy'), cell: (execution) => initiator(execution.initiatedBy) },
    {
      id: 'started', label: t('dRDashboard.started'),
      cell: (execution) => <span className="whitespace-nowrap">{formatDrDate(execution.startedAt)}</span>,
    },
  ];

  const renderRowActions = (execution: DRExecution) => (
    <div className="flex justify-end">
      <button
        type="button"
        onClick={() => onView(execution)}
        className="inline-flex h-8 items-center gap-1 rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted"
      >
        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        {t('dRDashboard.view')}
      </button>
    </div>
  );

  return (
    <ListTable
      testId={TEST_ID}
      label={t('dRDashboard.executionsTab')}
      columns={columns}
      rows={executions}
      getRowId={byId}
      sort={null}
      onSort={() => {}}
      total={hasMore ? null : executions.length}
      offset={0}
      renderRowActions={renderRowActions}
      cards={
        <ListCards
          testId={`${TEST_ID}-cards`}
          columns={columns}
          rows={executions}
          getRowId={byId}
          sort={null}
          onSortChange={() => {}}
          renderRowActions={renderRowActions}
        />
      }
    />
  );
}
