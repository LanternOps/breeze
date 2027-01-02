import { fetchAllPages } from '@/lib/fetchAllPages';
import type { Alert } from './AlertList';

/**
 * Of the alerts a bulk action is about, those that are still in the list with
 * the status the person saw. The server dismisses an alert from any status, and
 * an alert of another page is not read again by itself, so this is asked just
 * before the action is sent.
 *
 * `readPage` answers one page of GET /alerts with the filter of the list, for
 * the time in which these alerts were triggered. They are neighbours in that
 * order, so that is little more than the alerts themselves. Null: the session
 * ended. An alert that no page has counts as changed.
 */
export async function readUnchangedAlerts(
  asked: readonly Alert[],
  readPage: (query: { page: number; pageSize: number; startDate: string; endDate: string }) => Promise<unknown>,
): Promise<Alert[] | null> {
  const times = asked.map((alert) => Date.parse(alert.triggeredAt));
  const startDate = new Date(Math.min(...times)).toISOString();
  // The database keeps finer time than the answer gives.
  const endDate = new Date(Math.max(...times) + 1).toISOString();
  const now = await fetchAllPages<{ id: string; status: string }>(
    (page, pageSize) => readPage({ page, pageSize, startDate, endDate }),
    { aliasKeys: ['alerts'], strictShape: true },
  );
  if (!now) return null;
  const statusOf = new Map(now.map((row) => [row.id, row.status]));
  return asked.filter((alert) => statusOf.get(alert.id) === alert.status);
}
