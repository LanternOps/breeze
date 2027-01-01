// Reads one finding (`GET /security/findings/:kind/:id`) for the drawer, and for
// the texts that an incident takes from it.
import type { FindingDetail, FindingDetailAnswer, FindingKind } from '@breeze/shared';
import { fetchForOrg } from '@/lib/orgFetch';
import { loadErrorFromStatus, type LoadError } from '../../shared/states/loadError';

export interface ReadFindingOptions {
  /** The organization of the finding, where it is known. */
  orgId?: string;
  signal?: AbortSignal;
  /** What a server that does not have the route yet is told as. */
  noRoute: string;
}

/**
 * The finding, or 'gone' when the server says that it is not there or that the
 * viewer may not see it: it does not tell the two apart. A 404 that does not
 * name the finding is a server without the route. Rejects with a `LoadError`.
 */
export async function readFinding(kind: FindingKind, id: string, { orgId, signal, noRoute }: ReadFindingOptions): Promise<FindingDetail | 'gone'> {
  const res = await fetchForOrg(orgId, `/security/findings/${kind}/${encodeURIComponent(id)}`, { signal });
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    if (res.status === 404) {
      if ((body as { notFound?: unknown } | null)?.notFound === 'finding') return 'gone';
      throw { kind: 'error', message: noRoute, retryable: true } satisfies LoadError;
    }
    throw loadErrorFromStatus(res.status, body);
  }
  const answer = (await res.json()) as Partial<FindingDetailAnswer> | null;
  if (!answer?.data?.key) throw { kind: 'error', retryable: true } satisfies LoadError;
  return answer.data;
}
