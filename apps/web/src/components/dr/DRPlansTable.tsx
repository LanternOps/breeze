import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { ListCards } from '../shared/list/ListCards';
import { ListTable } from '../shared/list/ListTable';
import { RowActions } from '../shared/list/RowActions';
import type { ListColumn, ObjectAction } from '../shared/list/types';
import { MissingValue } from '../shared/states';
import { DrStatusChip, formatDrDate } from './drLabels';
import type { DRPlan, DRPlanSize } from './useDrDashboardData';

type DRPlansTableProps = {
  plans: DRPlan[];
  sizes: Record<string, DRPlanSize | null>;
  onExecute: (plan: DRPlan) => void;
  onEdit: (plan: DRPlan) => void;
  onArchive: (plan: DRPlan) => void;
  onShowExecutions: (plan: DRPlan) => void;
};

const TEST_ID = 'dr-plans';
const byId = (plan: DRPlan) => plan.id;

export function DRPlansTable({ plans, sizes, onExecute, onEdit, onArchive, onShowExecutions }: DRPlansTableProps) {
  const { t } = useTranslation('backup');
  const { can } = usePermissions();
  const permits = (permission: string) => {
    const [resource, action] = permission.split(':');
    return can(resource as Parameters<typeof can>[0], action as Parameters<typeof can>[1]);
  };

  /** Why this plan cannot be started, before anything is asked of the server. */
  const startRefusal = (plan: DRPlan): string | null => {
    if (!permits('devices:execute')) return null; // not offered at all
    if (plan.status === 'archived') return t('dRDashboard.archivedCannotExecute');
    return sizes[plan.id]?.rebuilds && !permits('backup:write') ? t('dRDashboard.executeErrorBackupWriteRequired') : null;
  };

  const columns: ListColumn<DRPlan>[] = [
    {
      id: 'name', label: t('dRDashboard.name'), card: 'title',
      cell: (plan) => (
        <>
          <div className="font-medium text-foreground">{plan.name}</div>
          {plan.description && <div className="max-w-80 truncate text-xs text-muted-foreground" title={plan.description}>{plan.description}</div>}
        </>
      ),
    },
    { id: 'status', label: t('dRDashboard.status'), cell: (plan) => <DrStatusChip status={plan.status} /> },
    {
      id: 'targets', label: t('dRDashboard.rpoRto'),
      cell: (plan) => (
        <span className="whitespace-nowrap text-muted-foreground">
          {plan.rpoTargetMinutes ?? '—'}{t('dRDashboard.m')} {plan.rtoTargetMinutes ?? '—'}{t('dRDashboard.m2')}
        </span>
      ),
    },
    {
      id: 'groups', label: t('dRDashboard.groups'), align: 'right',
      cell: (plan) => (
        <span className="font-medium text-foreground" data-testid="dr-plan-group-count">
          {sizes[plan.id]?.groups
            ?? (sizes[plan.id] === null && <MissingValue reason="notReported" hint={t('dRDashboard.groupsUnread')} />)}
        </span>
      ),
    },
    {
      id: 'updated', label: t('dRDashboard.updated'),
      cell: (plan) => <span className="whitespace-nowrap text-muted-foreground">{formatDrDate(plan.updatedAt)}</span>,
    },
  ];

  const actionsFor = (plan: DRPlan): ObjectAction<DRPlan, never>[] => [
    {
      id: 'execute', label: t('dRDashboard.execute'), permission: 'devices:execute', primary: true, surfaces: ['row'],
      appliesTo: () => { const reason = startRefusal(plan); return reason === null ? true : { reason }; },
      run: async () => onExecute(plan),
    },
    { id: 'edit', label: t('dRDashboard.edit'), permission: 'devices:write', surfaces: ['row'], appliesTo: () => true, run: async () => onEdit(plan) },
    { id: 'executions', label: t('dRDashboard.showExecutions'), surfaces: ['row'], appliesTo: () => true, run: async () => onShowExecutions(plan) },
    {
      id: 'archive', label: t('dRDashboard.archive'), permission: 'devices:write', confirm: 'destructive', surfaces: ['row'],
      visibleFor: () => plan.status !== 'archived', appliesTo: () => true, run: async () => onArchive(plan),
    },
  ];

  const renderRowActions = (plan: DRPlan) => {
    const reason = startRefusal(plan);
    return (
      <div className="space-y-1">
        <RowActions row={plan} rowId={plan.id} rowLabel={plan.name} actions={actionsFor(plan)} permits={permits} testId={TEST_ID} />
        {reason && <p className="ml-auto max-w-56 text-right text-xs text-muted-foreground">{reason}</p>}
      </div>
    );
  };

  return (
    <ListTable
      testId={TEST_ID}
      label={t('dRDashboard.plansTab')}
      columns={columns}
      rows={plans}
      getRowId={byId}
      sort={null}
      onSort={() => {}}
      total={plans.length}
      offset={0}
      renderRowActions={renderRowActions}
      cards={
        <ListCards
          testId={`${TEST_ID}-cards`}
          columns={columns}
          rows={plans}
          getRowId={byId}
          sort={null}
          onSortChange={() => {}}
          renderRowActions={renderRowActions}
        />
      }
    />
  );
}
