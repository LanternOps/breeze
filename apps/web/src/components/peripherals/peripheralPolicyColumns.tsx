import type { MouseEvent } from 'react';
import { Layers } from 'lucide-react';
import type { TFunction } from 'i18next';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { RowOrganization } from '../security/RowOrganization';
import { CHIP_TONE } from '../shared/chipTones';
import HashLink from '../shared/HashLink';
import type { ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { targetSummary } from './PeripheralPolicyTargets';
import { deviceClassLabel, policyActionLabel } from './peripheralPolicyFilter';
import { policyHash, type PeripheralPolicy } from './peripheralView';

const CHIP = 'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium';
const ACTION_TONE: Record<string, string> = {
  allow: CHIP_TONE.success,
  block: CHIP_TONE.danger,
  read_only: CHIP_TONE.warning,
  alert: CHIP_TONE.warning,
};

export const POLICY_COLUMNS = ['name', 'organization', 'appliesTo', 'deviceClass', 'action', 'active', 'exceptions', 'created'];

export interface PolicyColumnOptions {
  t: TFunction<'peripherals'>;
  orgName(orgId: string): string | undefined;
  /** The policy that is open above the list. */
  openId: string | null;
  onOpen(policyId: string, event: MouseEvent): void;
  /** Why these rows cannot be sorted, when they are not all policies. */
  sortDisabledReason?: string;
}

export function peripheralPolicyColumns({ t, orgName, openId, onOpen, sortDisabledReason }: PolicyColumnOptions): ListColumn<PeripheralPolicy>[] {
  const activeLabel = (policy: PeripheralPolicy) => (policy.isActive ? t('common:labels.yes') : t('common:labels.no'));
  const columns: ListColumn<PeripheralPolicy>[] = [
    {
      id: 'name', label: t('common:labels.name'), locked: true, card: 'title', sortKey: 'name', exportValue: (policy) => policy.name,
      cell: (policy) => {
        const open = policy.id === openId;
        return (
          <span className="flex flex-wrap items-center gap-2">
            <HashLink
              hash={policyHash(policy.id, window.location.hash)}
              onClick={(event) => onOpen(policy.id, event)}
              aria-current={open ? 'true' : undefined}
              className={`break-words font-medium text-primary-ink hover:underline ${open ? 'rounded-sm bg-primary/15 px-1.5' : ''}`}
            >
              {policy.name}
            </HashLink>
            {policy.orgId === null && (
              <span
                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.info}`}
                title={t('peripherals:peripheralPoliciesList.partnerWideTitle')}
                data-testid="peripheral-policy-partner-wide-badge"
              >
                <Layers className="h-3 w-3" aria-hidden="true" />
                {t('peripherals:peripheralPoliciesList.allOrgs')}
              </span>
            )}
          </span>
        );
      },
    },
    {
      id: 'organization', label: t('common:labels.organization'), available: ({ scope }) => scope === 'all',
      sortKey: 'organization', exportValue: (policy) => (policy.orgId ? orgName(policy.orgId) ?? null : null),
      cell: (policy) => (policy.orgId === null ? <MissingValue reason="notApplicable" /> : <RowOrganization orgId={policy.orgId} />),
    },
    {
      id: 'appliesTo', label: t('peripherals:peripheralPolicyForm.appliesTo'), sortKey: 'appliesTo', exportValue: (policy) => targetSummary(policy, t) ?? null,
      cell: (policy) => {
        const summary = targetSummary(policy, t);
        return summary ? <span className="text-muted-foreground">{summary}</span> : <MissingValue reason="unknown" />;
      },
    },
    {
      id: 'deviceClass', label: t('peripherals:peripheralPoliciesList.classFilterLabel'), sortKey: 'deviceClass', exportValue: (policy) => deviceClassLabel(t, policy.deviceClass),
      cell: (policy) => <span className={`${CHIP} ${CHIP_TONE.neutral}`}>{deviceClassLabel(t, policy.deviceClass)}</span>,
    },
    {
      id: 'action', label: t('peripherals:peripheralPoliciesList.actionFilterLabel'), sortKey: 'action', exportValue: (policy) => policyActionLabel(t, policy.action),
      cell: (policy) => <span className={`${CHIP} ${ACTION_TONE[policy.action] ?? CHIP_TONE.neutral}`}>{policyActionLabel(t, policy.action)}</span>,
    },
    {
      id: 'active', label: t('common:states.active'), sortKey: 'active', exportValue: activeLabel,
      cell: (policy) => <span className={`${CHIP} ${policy.isActive ? CHIP_TONE.success : CHIP_TONE.neutral}`}>{activeLabel(policy)}</span>,
    },
    {
      id: 'exceptions', label: t('peripherals:peripheralPoliciesList.columns.exceptions'), sortKey: 'exceptions', exportValue: (policy) => policy.exceptions?.length ?? 0,
      cell: (policy) => <span className="text-muted-foreground">{formatNumber(policy.exceptions?.length ?? 0)}</span>,
    },
    {
      id: 'created', label: t('peripherals:peripheralPoliciesList.columns.created'), sortKey: 'created', exportValue: (policy) => policy.createdAt ?? null,
      cell: (policy) => (policy.createdAt ? <span className="text-muted-foreground">{formatDate(policy.createdAt)}</span> : <MissingValue reason="unknown" />),
    },
  ];
  if (!sortDisabledReason) return columns;
  return columns.map(({ sortKey: _sortKey, ...column }) => ({ ...column, sortDisabledReason }));
}
