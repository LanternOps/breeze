import type { JSX } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ListPager } from '../shared/list/ListPager';
import { MissingValue } from '../shared/states';
import { DateCell, formatBytes } from './c2cCells';
import { KeptListRegion } from './KeptListRegion';
import type { C2cItems } from './useC2cItems';

/** The Items tab. Its filters stand outside the region that loads, so they keep text and focus. */
export function C2CItemsTab({ items, onBrowse }: { items: C2cItems; onBrowse(): void }): JSX.Element {
  const { t } = useTranslation('common');
  const { list } = items;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            type="text"
            aria-label={t('longTail.c2c.C2CDashboard.searchItemsPlaceholder')}
            placeholder={t('longTail.c2c.C2CDashboard.searchItemsPlaceholder')}
            value={items.search}
            onChange={(e) => items.setSearch(e.target.value)}
            className="w-full rounded-md border bg-background py-2 pl-10 pr-3 text-sm"
          />
        </div>
        <select
          aria-label={t('common:labels.type')}
          value={items.itemType}
          onChange={(e) => items.setItemType(e.target.value)}
          className="rounded-md border bg-background px-3 py-2 text-sm"
        >
          <option value="">{t('longTail.c2c.C2CDashboard.filters.allTypes')}</option>
          <option value="email">{t('longTail.c2c.C2CDashboard.itemTypes.email')}</option>
          <option value="file">{t('longTail.c2c.C2CDashboard.itemTypes.file')}</option>
          <option value="calendar">{t('longTail.c2c.C2CDashboard.itemTypes.calendar')}</option>
          <option value="contact">{t('longTail.c2c.C2CDashboard.itemTypes.contact')}</option>
          <option value="chat">{t('longTail.c2c.C2CDashboard.itemTypes.chat')}</option>
        </select>
        <input
          type="text"
          aria-label={t('longTail.c2c.C2CDashboard.filterByUserEmail')}
          aria-describedby="c2c-items-user-hint"
          placeholder={t('longTail.c2c.C2CDashboard.filterByUserEmail')}
          value={items.userEmail}
          onChange={(e) => items.setUserEmail(e.target.value)}
          className="min-w-[260px] rounded-md border bg-background px-3 py-2 text-sm"
        />
        <button
          type="button"
          onClick={list.reload}
          className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm hover:bg-muted"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {t('common:actions.refresh')}
        </button>
        <button
          type="button"
          onClick={onBrowse}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('longTail.c2c.C2CDashboard.browseItems')}
        </button>
      </div>
      <p id="c2c-items-user-hint" className="text-xs text-muted-foreground">
        {t('longTail.c2c.C2CDashboard.userFilterHint')}
      </p>

      <KeptListRegion
        list={list}
        label={t('longTail.c2c.C2CDashboard.tabs.items')}
        errorTitle={t('longTail.c2c.C2CDashboard.errors.loadItems')}
        emptyText={t('longTail.c2c.C2CDashboard.empty.items')}
        columns={6}
        testId="c2c-items"
      >
        {(rows, emptyText) => (
          <div className="rounded-lg border">
            {items.older && (
              <p className="border-b px-4 py-2 text-xs text-muted-foreground" data-testid="c2c-items-older">
                {t('longTail.c2c.C2CDashboard.olderRows')}
              </p>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-4 py-3 text-left font-medium">{t('common:labels.type')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.nameOrSubject')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('common:labels.user')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.path')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('longTail.c2c.C2CDashboard.table.size')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.date')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">{emptyText}</td>
                    </tr>
                  ) : (
                    rows.map((item) => (
                      <tr key={item.id} className="border-b last:border-0 hover:bg-muted/30">
                        <td className="px-4 py-3">
                          <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">{item.itemType}</span>
                        </td>
                        <td className="px-4 py-3 max-w-[250px] truncate">{item.subjectOrName ?? <MissingValue reason="notReported" />}</td>
                        <td className="px-4 py-3 text-muted-foreground">{item.userEmail ?? <MissingValue reason="notReported" />}</td>
                        <td className="px-4 py-3 text-muted-foreground max-w-[200px] truncate">
                          {item.parentPath ?? <MissingValue reason="notReported" />}
                        </td>
                        <td className="px-4 py-3 text-right">{formatBytes(item.sizeBytes)}</td>
                        <td className="px-4 py-3 text-muted-foreground"><DateCell value={item.itemDate} /></td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <ListPager
              page={items.page}
              pageSize={items.pageSize}
              total={list.total}
              pageRowCount={rows.length}
              onPageChange={items.setPage}
              onPageSizeChange={items.setPageSize}
              testId="c2c-items-pager"
            />
          </div>
        )}
      </KeptListRegion>
    </div>
  );
}
