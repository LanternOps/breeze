/**
 * Sorting of a table, for `SortableTh` headers. `sortRows` is for rows that are
 * all loaded; a list that is read page by page sorts on the server instead and
 * sends `addSortParams`.
 *
 * In the address a sort is one value: `name`, or `-name` for descending.
 */
export type TableSort<K extends string> = { key: K; direction: 'asc' | 'desc' };

export function parseTableSort<K extends string>(value: string | undefined, keys: readonly K[]): TableSort<K> | null {
  const descending = value?.startsWith('-') ?? false;
  const key = keys.find((k) => k === (descending ? value!.slice(1) : value));
  return key ? { key, direction: descending ? 'desc' : 'asc' } : null;
}

/** '' for no sort, which takes the key out of the address. */
export function formatTableSort(sort: TableSort<string> | null): string {
  return sort ? `${sort.direction === 'desc' ? '-' : ''}${sort.key}` : '';
}

/** One press on a header: ascending, then descending, then the list's own order again. */
export function nextTableSort<K extends string>(current: TableSort<K> | null, key: K): TableSort<K> | null {
  if (current?.key !== key) return { key, direction: 'asc' };
  return current.direction === 'asc' ? { key, direction: 'desc' } : null;
}

/** Props of a `SortableTh`, by key and label. */
export const sortColumns = <K extends string>(sort: TableSort<K> | null, onPress: (key: K) => void, testId: string) =>
  (key: K, label: string) => ({
    label,
    sortKey: key,
    activeSort: sort?.key ?? null,
    direction: sort?.direction ?? ('asc' as const),
    onSort: onPress,
    namespace: 'common',
    testId: `${testId}-sort-${key}`,
  });

/** For a route that takes `sort` and `order`. Without a sort the server's own order holds. */
export function addSortParams(params: URLSearchParams, sort: TableSort<string> | null): void {
  if (!sort) return;
  params.set('sort', sort.key);
  params.set('order', sort.direction);
}

/** For `ListSortSelect`, which stands in for the headers on cards. */
export function sortSelectProps<K extends string>(sort: TableSort<K> | null, keys: readonly K[], onSort: (sort: TableSort<K> | null) => void) {
  return {
    sort: sort && { key: sort.key, dir: sort.direction },
    onSortChange: (next: { key: string; dir: 'asc' | 'desc' } | null) =>
      onSort(next && parseTableSort(`${next.dir === 'desc' ? '-' : ''}${next.key}`, keys)),
  };
}

type SortValue = string | number | null | undefined;
const isEmpty = (value: SortValue) => value === null || value === undefined || value === '';

/** A sorted copy. Rows without a value stay last in both directions; equal rows keep their order. */
export function sortRows<T, K extends string>(rows: readonly T[], sort: TableSort<K> | null, valueOf: Record<K, (row: T) => SortValue>): T[] {
  if (!sort) return [...rows];
  const turn = sort.direction === 'desc' ? -1 : 1;
  return rows
    .map((row) => ({ row, value: valueOf[sort.key](row) }))
    .sort((a, b) => {
      const [noA, noB] = [isEmpty(a.value), isEmpty(b.value)];
      if (noA || noB) return Number(noA) - Number(noB);
      if (typeof a.value === 'number' && typeof b.value === 'number') return turn * (a.value - b.value);
      return turn * String(a.value).localeCompare(String(b.value), undefined, { numeric: true, sensitivity: 'base' });
    })
    .map(({ row }) => row);
}
