import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { formatNumber } from '@/lib/i18n/format';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { MissingValue } from '../shared/states';
import { DrDate, DrMinutes, DrStatusChip, drStatusLabel } from './drLabels';
import { PLANS_HASH_PREFIX } from './useDrAddress';
import type { DRPlan, DRPlanSize } from './useDrDashboardData';

type DRPlansTableProps = {
  /** The plans that match the filters. */
  plans: DRPlan[];
  sizes: Record<string, DRPlanSize | null>;
  toolbar: ReactNode;
  /** What stands in place of the rows when no plan matches. */
  empty: ReactNode;
  /** The filters in one word: a change starts at the first page. */
  narrowKey: string;
  onExecute: (plan: DRPlan) => void;
  onEdit: (plan: DRPlan) => void;
  onArchive: (plan: DRPlan) => void;
  onShowExecutions: (plan: DRPlan) => void;
};

const SORT_KEYS = ['name', 'status', 'rpo', 'rto', 'groups', 'updated'];
const byId = (plan: DRPlan) => plan.id;
const byName = (plan: DRPlan) => plan.name;

export function DRPlansTable({ plans, sizes, toolbar, empty, narrowKey, onExecute, onEdit, onArchive, onShowExecutions }: DRPlansTableProps) {
  const { t } = useTranslation('backup');
  const { can } = usePermissions();

  /** Why this plan cannot be started, before anything is asked of the server. */
  const startRefusal = (plan: DRPlan): string | null => {
    if (!can('devices', 'execute')) return null; // not offered at all
    if (plan.status === 'archived') return t('dRDashboard.archivedCannotExecute');
    return sizes[plan.id]?.rebuilds && !can('backup', 'write') ? t('dRDashboard.executeErrorBackupWriteRequired') : null;
  };

  const groupCount = (plan: DRPlan): ReactNode => {
    const size = sizes[plan.id];
    if (size) return formatNumber(size.groups);
    if (size === null) return <MissingValue reason="notReported" hint={t('dRDashboard.groupsUnread')} />;
    return <span className="font-normal text-muted-foreground">{t('common:stateParts.loading')}</span>;
  };

  const columns: ListColumn<DRPlan>[] = [
    {
      id: 'name', sortKey: 'name', label: t('dRDashboard.name'), card: 'title', locked: true, exportValue: byName,
      cell: (plan) => {
        const refusal = startRefusal(plan);
        return (
          <>
            <div className="font-medium text-foreground">{plan.name}</div>
            {plan.description && <div className="max-w-80 truncate text-xs text-muted-foreground" title={plan.description}>{plan.description}</div>}
            {refusal && <p className="max-w-80 text-xs font-normal text-muted-foreground">{refusal}</p>}
          </>
        );
      },
    },
    {
      id: 'status', sortKey: 'status', label: t('dRDashboard.status'), exportValue: (plan) => drStatusLabel(t, plan.status),
      cell: (plan) => <DrStatusChip status={plan.status} />,
    },
    {
      id: 'rpo', sortKey: 'rpo', label: t('dRDashboard.rpoTarget'), exportValue: (plan) => plan.rpoTargetMinutes,
      cell: (plan) => <span className="text-muted-foreground" data-testid="dr-plan-rpo"><DrMinutes value={plan.rpoTargetMinutes} /></span>,
    },
    {
      id: 'rto', sortKey: 'rto', label: t('dRDashboard.rtoTarget'), exportValue: (plan) => plan.rtoTargetMinutes,
      cell: (plan) => <span className="text-muted-foreground" data-testid="dr-plan-rto"><DrMinutes value={plan.rtoTargetMinutes} /></span>,
    },
    {
      // A count that is not known is no number to the order either: those plans come last, not as 0.
      id: 'groups', sortKey: 'groups', label: t('dRDashboard.groups'), align: 'right', exportValue: (plan) => sizes[plan.id]?.groups ?? null,
      cell: (plan) => <span className="font-medium text-foreground" data-testid="dr-plan-group-count">{groupCount(plan)}</span>,
    },
    {
      id: 'updated', sortKey: 'updated', label: t('dRDashboard.updated'), exportValue: (plan) => Date.parse(plan.updatedAt) || null,
      cell: (plan) => <span className="text-muted-foreground"><DrDate value={plan.updatedAt} /></span>,
    },
  ];

  const forPlan = (targets: { mode: string; ids?: string[] }, act: (plan: DRPlan) => void) => {
    const plan = plans.find(({ id }) => id === targets.ids?.[0]);
    if (plan) act(plan);
  };
  const actions: ObjectAction<DRPlan, unknown>[] = [
    {
      id: 'execute', label: t('dRDashboard.execute'), permission: 'devices:execute', primary: true, surfaces: ['row'],
      appliesTo: (plan) => { const reason = startRefusal(plan); return reason === null ? true : { reason }; },
      run: async (targets) => forPlan(targets, onExecute),
    },
    { id: 'edit', label: t('dRDashboard.edit'), permission: 'devices:write', surfaces: ['row'], appliesTo: () => true, run: async (targets) => forPlan(targets, onEdit) },
    { id: 'executions', label: t('dRDashboard.showExecutions'), surfaces: ['row'], appliesTo: () => true, run: async (targets) => forPlan(targets, onShowExecutions) },
    {
      id: 'archive', label: t('dRDashboard.archive'), permission: 'devices:write', confirm: 'destructive', surfaces: ['row'],
      visibleFor: (plan) => plan.status !== 'archived', appliesTo: () => true, run: async (targets) => forPlan(targets, onArchive),
    },
  ];

  return (
    <ObjectList<DRPlan>
      listId="dr-plans"
      hashPrefix={PLANS_HASH_PREFIX}
      label={t('dRDashboard.plansTab')}
      object={t('dRDashboard.plansObject')}
      columns={columns}
      defaultColumns={columns.map(({ id }) => id)}
      source={{ kind: 'static', rows: plans }}
      getRowId={byId}
      getRowLabel={byName}
      rowSelection={false}
      actions={actions}
      toolbar={toolbar}
      states={{ empty }}
      sortAllowed={(key) => SORT_KEYS.includes(key)}
      narrowKey={narrowKey}
      testId="dr-plans"
    />
  );
}
