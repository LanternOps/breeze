// The field and the one-click filters the Software Inventory's filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../../shared/filter/types';
import { POLICY_STATUSES, POLICY_STATUS_FIELD } from './titleFilterQuery';
import type { PolicyStatus } from './types';

type T = TFunction<'policies'>;

const statusLabels = (t: T): Record<PolicyStatus, string> => ({
  no_policy: t('policies:software.softwareInventory.noPolicy'),
  allowed: t('policies:software.softwareInventory.allowed'),
  blocked: t('policies:software.softwareInventory.blocked'),
  audit: t('policies:software.softwareInventory.audit'),
});

export function softwareTitleFilterFields(t: T): FilterFieldDefinition[] {
  return [
    {
      key: POLICY_STATUS_FIELD,
      label: t('policies:software.softwareInventory.policyStatus'),
      category: 'software',
      categoryLabel: t('policies:inventoryFilters.category'),
      type: 'enum',
      // The list takes a choice of statuses, also for one.
      operators: ['in'],
      enumValues: [...POLICY_STATUSES],
      enumLabels: statusLabels(t),
    },
  ];
}

export const softwareTitleQuickFilters = (t: T): QuickFilter[] =>
  POLICY_STATUSES.map((status) => ({
    id: status,
    label: statusLabels(t)[status],
    condition: { field: POLICY_STATUS_FIELD, operator: 'in', value: [status] },
  }));
