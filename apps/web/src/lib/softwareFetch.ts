import { fetchWithAuth } from '../stores/auth';
import { fetchAllPages, ListFetchError } from './fetchAllPages';

/**
 * Loads every title of the software catalog. `GET /software/catalog` answers 50
 * rows by default and at most 100, so one request offers a short list with
 * nothing on screen to say so. Throws when any page fails: a partial list looks
 * the same as a complete one.
 *
 * `orgId` reads the catalog as that organization has it, whatever the header
 * shows; null reads it without one. Left out: the organization in the header.
 * `truncated` is true when the walk stopped at its upper bound.
 */
export async function fetchAllSoftware<T = Record<string, unknown>>(
  { orgId, signal }: { orgId?: string | null; signal?: AbortSignal } = {},
): Promise<{ data: T[]; truncated: boolean }> {
  let truncated = false;
  const options = { ...(orgId === undefined ? {} : { orgIdOverride: orgId }), ...(signal ? { signal } : {}) };
  const data = await fetchAllPages<T>(async (page, limit) => {
    const response = await fetchWithAuth(`/software/catalog?limit=${limit}&page=${page}`, options);
    if (!response.ok) {
      throw new ListFetchError(response.status, `Failed to fetch software titles (status ${response.status})`);
    }
    return response.json();
  }, { aliasKeys: ['catalog'], strictShape: true, onTruncated: () => { truncated = true; } });
  if (data === null) throw new Error('Software catalog response was empty');
  return { data, truncated };
}
