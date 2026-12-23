import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import type { OverdueDevice } from './backupDashboardHelpers';

export type OverdueRow = OverdueDevice & { id: string };
/** Of all overdue devices: how many a run can start now, and why not the others (`blocked`: no usable configuration). */
export interface OverdueCounts { ready: number; offline: number; running: number; blocked: number }
export interface OverduePage {
  data: OverdueRow[];
  pagination: { limit: number; offset: number; total: number };
  counts: OverdueCounts;
}

/** One page of the devices whose backup is overdue, those that can start now first. Throws `ListFetchError` on a refusal. */
export async function fetchOverduePage(page: number, limit: number, orgId?: string): Promise<OverduePage> {
  const response = await fetchWithAuth(`/backup/overdue-devices?limit=${limit}&offset=${(page - 1) * limit}`, { orgIdOverride: orgId });
  if (!response.ok) throw new ListFetchError(response.status, `Overdue devices: ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body?.data) || typeof body.pagination?.total !== 'number' || typeof body.counts?.ready !== 'number') throw new Error('Overdue devices: not a list');
  return body as OverduePage;
}
