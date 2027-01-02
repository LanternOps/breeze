import { fetchWithAuth } from '../../stores/auth';
import { ListFetchError } from '../../lib/fetchAllPages';
import type { AttentionItem } from './backupDashboardHelpers';

export interface AttentionPage {
  data: AttentionItem[];
  pagination: { limit: number; offset: number; total: number };
  /** There can be more entries than `total`. */
  attentionTotalIsMinimum: boolean;
  /** Some of the checks could not be made. */
  attentionError: boolean;
}

/** One page of everything that needs attention, in the order of the overview. Throws `ListFetchError` on a refusal. */
export async function fetchAttentionPage(page: number, limit: number, orgId?: string): Promise<AttentionPage> {
  const response = await fetchWithAuth(`/backup/attention-items?limit=${limit}&offset=${(page - 1) * limit}`, { orgIdOverride: orgId });
  if (!response.ok) throw new ListFetchError(response.status, `Backup alerts: ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body?.data) || typeof body.pagination?.total !== 'number'
    || typeof body.attentionTotalIsMinimum !== 'boolean' || typeof body.attentionError !== 'boolean') throw new Error('Backup alerts: not a list');
  return body as AttentionPage;
}
