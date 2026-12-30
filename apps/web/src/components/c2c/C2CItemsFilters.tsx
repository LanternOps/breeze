import { useId, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { isItemType, ITEM_TYPES, useItemTypeLabel } from './c2cItemTypes';
import type { C2cItems } from './useC2cItems';

const BOX = 'flex min-h-10 min-w-0 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring max-sm:w-full';

/** The filters of the backed-up items, the same ones wherever the items are shown. */
export function C2CItemsFilters({ items, searchScope, testId }: { items: C2cItems; searchScope: string; testId: string }): JSX.Element {
  const { t } = useTranslation('common');
  const typeLabel = useItemTypeLabel();
  const hintId = useId();
  return (
    <>
      <div className={BOX}>
        <SearchBox value={items.search} onChange={(search) => items.setFilter({ search })} scope={searchScope} testId={`${testId}-search`} />
      </div>
      <FilterSelect
        label={t('common:labels.type')}
        value={items.itemType}
        onChange={(event) => items.setFilter({ itemType: event.target.value })}
        data-testid={`${testId}-type`}
      >
        <option value="">{t('longTail.c2c.C2CDashboard.filters.allTypes')}</option>
        {items.itemType && !isItemType(items.itemType) && (
          <option value={items.itemType}>{t('longTail.c2c.C2CDashboard.filters.unknownType', { type: items.itemType })}</option>
        )}
        {ITEM_TYPES.map((type) => <option key={type} value={type}>{typeLabel(type)}</option>)}
      </FilterSelect>
      <div className="max-sm:w-full sm:w-80" role="group" aria-label={t('common:labels.user')} aria-describedby={hintId}>
        <div className={BOX}>
          <SearchBox
            value={items.userEmail}
            onChange={(userEmail) => items.setFilter({ userEmail })}
            scope={t('longTail.c2c.C2CDashboard.filterByUserEmail')}
            testId={`${testId}-user`}
          />
        </div>
      </div>
      <p id={hintId} className="order-last w-full text-xs text-muted-foreground">
        {t('longTail.c2c.C2CDashboard.userFilterHint')}
      </p>
    </>
  );
}
