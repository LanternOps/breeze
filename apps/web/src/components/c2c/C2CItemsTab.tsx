import type { JSX } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { C2CItemsFilters } from './C2CItemsFilters';
import { C2CItemsTable } from './C2CItemsTable';
import type { C2cItems } from './useC2cItems';

/** The Items tab. Its filters stand outside the region that loads, so they keep text and focus. */
export function C2CItemsTab({ items, onBrowse }: { items: C2cItems; onBrowse(): void }): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <C2CItemsFilters items={items} searchScope={t('longTail.c2c.C2CDashboard.searchItemsPlaceholder')} testId="c2c-items-filter" />
        <button
          type="button"
          onClick={items.list.reload}
          className="inline-flex h-10 items-center gap-1 rounded-md border px-3 text-sm hover:bg-muted"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {t('common:actions.refresh')}
        </button>
        <button
          type="button"
          onClick={onBrowse}
          className="inline-flex h-10 items-center gap-1 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          {t('longTail.c2c.C2CDashboard.browseItems')}
        </button>
      </div>
      <C2CItemsTable
        items={items}
        listId="c2c-items"
        label={t('longTail.c2c.C2CDashboard.tabs.items')}
        errorTitle={t('longTail.c2c.C2CDashboard.errors.loadItems')}
        testId="c2c-items"
      />
    </div>
  );
}
