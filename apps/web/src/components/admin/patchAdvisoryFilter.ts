// The filter of the patch advisories: what `GET /admin/patch-advisories` can be asked for.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { AdvisoryState } from '@/lib/api/patchAdvisories';

export const ADVISORY_STATES: readonly AdvisoryState[] = ['candidate', 'active', 'withdrawn', 'expired'];

export function patchAdvisoryFilterFields(t: TFunction<'admin'>): FilterFieldDefinition[] {
  return [{
    key: 'state',
    label: t('admin:patchAdvisories.columns.state'),
    category: 'patchAdvisory',
    categoryLabel: t('admin:patchAdvisories.title'),
    type: 'enum',
    operators: ['equals'],
    enumValues: [...ADVISORY_STATES],
    enumLabels: Object.fromEntries(ADVISORY_STATES.map((state) => [state, t(/* i18n-dynamic */ `admin:patchAdvisories.state.${state}`)])),
  }];
}
