/** A page of the list as it was read. */
export interface ReadPage {
  total: number | null;
  rowIds: readonly string[];
}

/**
 * The rows of a page that are gone from the list when the same page is read
 * again. A row can also leave a page for the one before or after it, and the
 * server is not asked which: a row counts as gone when the page holds
 * everything there is, when the rows before and after it are still there, when
 * the total fell by the rows that left, or when it is one an action was just
 * run on. On a later page the first rows may have
 * moved up to the page before, so they count only in the last case.
 */
export function goneRows(before: ReadPage, now: ReadPage & { page: number }, actedOn: readonly string[]): string[] {
  const there = new Set(now.rowIds);
  const missing = before.rowIds.filter((id) => !there.has(id));
  if (missing.length === 0) return [];
  if (now.total !== null && now.total <= now.rowIds.length) return missing;
  const fell = before.total !== null && now.total !== null && before.total - now.total >= missing.length;
  const firstLeft = now.page > 1 ? before.rowIds.findIndex((id) => there.has(id)) : 0;
  const unsure = new Set(before.rowIds.slice(0, firstLeft === -1 ? before.rowIds.length : firstLeft));
  const lastLeft = before.rowIds.findLastIndex((id) => there.has(id));
  /** Not pushed to the page before or after: a row that stood outside of it is still here. */
  const between = (id: string) => !unsure.has(id) && before.rowIds.indexOf(id) < lastLeft;
  return missing.filter((id) => actedOn.includes(id) || between(id) || (fell && !unsure.has(id)));
}
