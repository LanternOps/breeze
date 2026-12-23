import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import type { OverdueDevice } from './backupDashboardHelpers';

export type OverdueRow = OverdueDevice & { id: string };
export interface OverduePage {
  data: OverdueRow[];
  pagination: { limit: number; offset: number; total: number };
}

/** One page of the devices whose backup is overdue. Throws `ListFetchError` on a refusal. */
export async function fetchOverduePage(page: number, limit: number, orgId?: string): Promise<OverduePage> {
  const response = await fetchWithAuth(`/backup/overdue-devices?limit=${limit}&offset=${(page - 1) * limit}`, { orgIdOverride: orgId });
  if (!response.ok) throw new ListFetchError(response.status, `Overdue devices: ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body?.data) || typeof body.pagination?.total !== 'number') throw new Error('Overdue devices: not a list');
  return body as OverduePage;
}
