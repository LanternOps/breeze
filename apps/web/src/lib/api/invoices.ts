import { fetchWithAuth } from '../../stores/auth';

/** Which of these drafts hold the billing period of a contract; null when that is not known. */
export async function readDraftsOfContracts(ids: readonly string[]): Promise<string[] | null> {
  try {
    const res = await fetchWithAuth(`/invoices/drafts/of-contracts?ids=${ids.join(',')}`);
    const data = res.ok ? ((await res.json()) as { data?: unknown } | null)?.data : undefined;
    return Array.isArray(data) && data.every((id) => typeof id === 'string') ? data : null;
  } catch {
    return null;
  }
}
