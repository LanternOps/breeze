import type { TFunction } from 'i18next';
import { Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../lib/permissions';
import { useAuthStore } from '../../stores/auth';
import { RowOrganization } from '../security/RowOrganization';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states';
import { Switch } from '../shared/Switch';
import { DATA_TYPE_COLORS } from './constants';

export type Policy = {
  id: string;
  // null = partner-wide ("All organizations") policy (#2131)
  orgId: string | null;
  partnerId?: string | null;
  name: string;
  scope: Record<string, unknown>;
  detectionClasses: unknown;
  schedule: Record<string, unknown> | null;
  isActive: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

const recurs = ({ schedule }: Pick<Policy, 'schedule'>): boolean => schedule?.type === 'interval' || schedule?.type === 'cron';
const isPaused = (policy: Policy): boolean => recurs(policy) && policy.schedule?.enabled === false;

/** What the person may do with a policy, as `/sensitive-data/policies` asks for it. */
export function usePolicyAccess() {
  const { t } = useTranslation('security');
  const { permissions, can } = usePermissions();
  const mayWrite = can('devices', 'write');
  const mayRun = can('devices', 'execute');
  const partnerWideRefused = useAuthStore((s) => s.user?.canManagePartnerWide) === false;
  const changeable = (policy: Policy): true | { reason: string } =>
    policy.orgId === null && partnerWideRefused ? { reason: t('sensitiveDataPoliciesTab.access.partnerWide') } : true;
  /** Why a policy with this schedule cannot be on, or null when it can: one that starts scans by itself needs someone who may start them. */
  const scheduleRefusal = (schedule: Policy['schedule']): string | null =>
    recurs({ schedule }) && schedule?.enabled !== false && !mayRun ? t('sensitiveDataPoliciesTab.access.schedule') : null;
  /** Why this policy cannot be switched on or off, or null when it can. */
  const toggleRefusal = (policy: Policy): string | null => {
    const verdict = changeable(policy);
    if (verdict !== true) return verdict.reason;
    return policy.isActive ? null : scheduleRefusal(policy.schedule);
  };
  return { mayWrite, /** Known not to be allowed to make or change a policy of every organization. */ partnerWideRefused, /** Known not to be allowed: not merely still being read. */ refused: permissions !== undefined && !mayWrite, changeable, toggleRefusal, scheduleRefusal };
}

interface PolicyColumnsProps {
  t: TFunction;
  dataTypeLabel: (value: string) => string;
  orgName: (orgId: string) => string | undefined;
  mayWrite: boolean;
  refusalOf: (policy: Policy) => string | null;
  /** A change of this policy is on its way. */
  isSwitching: (policyId: string) => boolean;
  onToggle: (policy: Policy) => void;
}

/** The route answers with every policy, so the columns sort over all of them. */
export function policyColumns({ t, dataTypeLabel, orgName, mayWrite, refusalOf, isSwitching, onToggle }: PolicyColumnsProps): ListColumn<Policy>[] {
  const scheduleLabel = ({ schedule }: Policy): string => {
    if (schedule?.type === 'interval') return t('sensitiveDataPoliciesTab.schedule.everyMinutes', { minutes: schedule.intervalMinutes });
    if (schedule?.type !== 'cron') return t('sensitiveDataPoliciesTab.schedule.manual');
    return `${String(schedule.cron ?? 'cron')} (${typeof schedule.timezone === 'string' && schedule.timezone ? schedule.timezone : 'UTC'})`;
  };
  return [
    {
      id: 'name', label: t('sensitiveDataPoliciesTab.table.name'), locked: true, card: 'title', sortKey: 'name', exportValue: (policy) => policy.name,
      cell: (policy) => (
        <div className="flex flex-wrap items-center gap-2 font-medium">
          <span className="break-words">{policy.name}</span>
          {policy.orgId === null && (
            <span
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
              title={t('sensitiveDataPoliciesTab.badges.partnerWideTitle')}
              data-testid="sensitive-policy-partner-wide-badge"
            >
              <Layers className="h-3 w-3" />
              {t('sensitiveDataPoliciesTab.badges.allOrgs')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'organization', label: t('common:labels.organization'), available: ({ scope }) => scope === 'all',
      sortKey: 'organization', exportValue: (policy) => (policy.orgId ? orgName(policy.orgId) ?? null : null),
      cell: (policy) => (policy.orgId === null ? <MissingValue reason="notApplicable" /> : <RowOrganization orgId={policy.orgId} />),
    },
    {
      id: 'detectionClasses', label: t('sensitiveDataPoliciesTab.table.detectionClasses'),
      cell: ({ detectionClasses }) => (
        <div className="flex flex-wrap gap-1">
          {(Array.isArray(detectionClasses) ? detectionClasses as string[] : []).map((cls) => (
            <span key={cls} className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${DATA_TYPE_COLORS[cls] ?? ''}`}>
              {dataTypeLabel(cls)}
            </span>
          ))}
        </div>
      ),
    },
    {
      id: 'schedule', label: t('sensitiveDataPoliciesTab.table.schedule'), sortKey: 'schedule', exportValue: scheduleLabel,
      cell: (policy) => (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{scheduleLabel(policy)}</span>
          {isPaused(policy) && (
            <span
              className="inline-flex items-center rounded-full border border-yellow-500/40 bg-yellow-500/15 px-2 py-0.5 text-xs font-medium text-yellow-700"
              title={t('sensitiveDataPoliciesTab.schedule.pausedTitle')}
              data-testid="sensitive-policy-schedule-paused"
            >
              {t('sensitiveDataPoliciesTab.schedule.paused')}
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'active', label: t('sensitiveDataPoliciesTab.table.active'), sortKey: 'active', exportValue: (policy) => (policy.isActive ? 1 : 0),
      cell: (policy) => {
        const refusal = refusalOf(policy);
        return (
          <Switch
            checked={policy.isActive}
            onToggle={() => onToggle(policy)}
            disabled={!mayWrite || refusal !== null || isSwitching(policy.id)}
            title={mayWrite ? refusal ?? undefined : undefined}
            ariaLabel={t('sensitiveDataLabels.a11y.togglePolicyActive', { name: policy.name })}
          />
        );
      },
    },
  ];
}
