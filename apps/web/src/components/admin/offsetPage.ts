import type { Page } from '../shared/list';

/**
 * One page of a list that is read with an offset. When the last row of this page is gone, it is the last page
 * that has one, which the pager of the list moves to.
 */
export async function readOffsetPage<Row>(
  read: (offset: number) => Promise<Page<Row> & { total: number }>,
  { offset, limit, signal }: { offset: number; limit: number; signal: AbortSignal },
): Promise<Page<Row>> {
  const answer = await read(offset);
  if (answer.rows.length > 0 || answer.total === 0 || signal.aborted) return answer;
  return read(Math.floor((answer.total - 1) / limit) * limit);
}
