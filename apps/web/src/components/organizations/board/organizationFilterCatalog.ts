// The fields the filter bar of the organizations list offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { statusLabelKeys } from '@/lib/orgStatus';
import { CHECKED_FIELDS, STATUS_OPERATORS, STATUS_VALUES } from './boardFilterQuery';

export function organizationFilterFields(t: TFunction<['organizations', 'settings', 'common']>): FilterFieldDefinition[] {
  const own = { category: 'organization', categoryLabel: t('organizations:orgBoard.title') };
  return [
    // Also one that `supports` refuses: a link can name it, and the bar then says it by its name.
    ...CHECKED_FIELDS.map((key): FilterFieldDefinition => ({
      ...own, key, label: t(/* i18n-dynamic */ `organizations:orgBoard.band.${key}`), type: 'boolean', operators: ['equals'],
    })),
    {
      ...own,
      key: 'status',
      label: t('organizations:orgBoard.columns.status'),
      type: 'enum',
      operators: [...STATUS_OPERATORS],
      enumValues: [...STATUS_VALUES],
      enumLabels: Object.fromEntries(STATUS_VALUES.map((v) => [v, t(/* i18n-dynamic */ `settings:${statusLabelKeys[v]}`)])),
    },
  ];
}
