import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { ListSort } from './parts';

function parseSort(value: string): ListSort | null {
  const i = value.lastIndexOf(':');
  if (i < 0) return null;
  const dir = value.slice(i + 1);
  if (dir !== 'asc' && dir !== 'desc') return null;
  return { key: value.slice(0, i), dir };
}

/** Shows and changes the order of a list where no column header does: on cards, or while columns are folded away. */
export function ListSortSelect({ options, sort, busy = false, onSortChange, testId, className }: {
  options: readonly { key: string; label: string }[];
  sort: ListSort | null;
  /** Another order is being read: `sort` is still that of the rows on screen. */
  busy?: boolean;
  onSortChange(sort: ListSort | null): void;
  /** Also the id of the select. */
  testId: string;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const known = options.some((o) => o.key === sort?.key);
  return (
    <div className={cn('mb-3 flex items-center gap-2', className)}>
      <label htmlFor={testId} className="text-sm text-muted-foreground">
        {t('list.sort.label')}
      </label>
      <select
        id={testId}
        data-testid={testId}
        value={sort && known ? `${sort.key}:${sort.dir}` : ''}
        onChange={(e) => onSortChange(parseSort(e.target.value))}
        aria-busy={busy || undefined}
        className={cn('h-9 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm', busy && 'opacity-60')}
      >
        <option value="">{t('list.sort.none')}</option>
        {options.flatMap(({ key, label }) =>
          (['asc', 'desc'] as const).map((dir) => (
            <option key={`${key}:${dir}`} value={`${key}:${dir}`}>
              {dir === 'asc' ? t('list.sort.optionAsc', { column: label }) : t('list.sort.optionDesc', { column: label })}
            </option>
          )),
        )}
      </select>
    </div>
  );
}
