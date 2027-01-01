import type { ObjectAction } from './types';

/**
 * For an entry of the row that only opens a page, spread into its action:
 * `...opensPage((row) => entityHref('flow', row.id))`. It is a link, so nothing is left to run.
 */
export function opensPage<Row, Q = unknown>(href: (row: Row) => string): Pick<ObjectAction<Row, Q>, 'href' | 'run'> {
  return { href, run: async () => undefined };
}
