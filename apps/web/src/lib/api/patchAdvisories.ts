import { readBody } from '../../components/shared/states/useRead';
import { fetchWithAuth } from '../../stores/auth';

export type AdvisoryState = 'candidate' | 'active' | 'withdrawn' | 'expired';
export type AdvisorySeverity = 'removes_app' | 'fails_to_install';

/**
 * One row of `GET /admin/patch-advisories` (platform admins only). The counts are computed by
 * the server on each read from the eligible partners' install attempts; only this page sees
 * them, a tenant never does.
 */
export interface AdminPatchAdvisory {
  id: string;
  origin: 'instance' | 'feed';
  provider: string;
  packageId: string;
  version: string;
  severity: AdvisorySeverity;
  failureClass: string | null;
  state: AdvisoryState;
  firstFlaggedAt: string | null;
  activatedAt: string | null;
  expiresAt: string | null;
  withdrawnAt: string | null;
  withdrawalReason: string | null;
  publishState: 'none' | 'approved';
  reviewedBy: { id: string; name: string | null } | null;
  counts: { windowDays: number; partners: number; devices: number; attempts: number };
}

/** The list read was refused: the session has ended (401), or the caller is not a platform admin (403). */
export class AdvisoryListRefused extends Error {
  constructor(readonly status: number) {
    super(`patch advisories: ${status}`);
    this.name = 'AdvisoryListRefused';
  }
}

/** What `GET /admin/patch-advisories` sorts by. The counts are computed for the rows of one page, so they are not among them. */
export type AdvisorySort = 'package' | 'version' | 'severity' | 'state' | 'expires';
export interface AdvisoryQuery {
  limit: number;
  offset: number;
  search?: string;
  state?: AdvisoryState;
  /** Absent: candidates first, then active ones, each newest first. */
  sort?: AdvisorySort;
  order?: 'asc' | 'desc';
}

// Advisories are instance-level: the list route rejects any query key it does not know, and
// `fetchWithAuth` would otherwise add the ambient `?orgId=` to every request.
export async function listPatchAdvisories(query: AdvisoryQuery, signal?: AbortSignal): Promise<{ rows: AdminPatchAdvisory[]; total: number }> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value));
  const res = await fetchWithAuth(`/admin/patch-advisories?${params}`, { skipOrgIdInjection: true, signal });
  if (res.status === 401 || res.status === 403) throw new AdvisoryListRefused(res.status);
  const body = await readBody<{ data?: AdminPatchAdvisory[]; pagination?: { total?: number } }>(res);
  // A 200 with no list, or with no total, is a failed read, not "no advisories".
  if (!Array.isArray(body?.data) || typeof body.pagination?.total !== 'number') throw new Error('patch advisories: malformed response');
  return { rows: body.data, total: body.pagination.total };
}

const post = (id: string, action: 'activate' | 'withdraw' | 'publish-approval', body?: unknown) =>
  fetchWithAuth(`/admin/patch-advisories/${encodeURIComponent(id)}/${action}`, {
    skipOrgIdInjection: true,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Candidate to active. Returns the raw response, for `runAction`. */
export const activatePatchAdvisory = (id: string) => post(id, 'activate');

/** Candidate or active to withdrawn, with the reason the server requires. Returns the raw response, for `runAction`. */
export const withdrawPatchAdvisory = (id: string, reason: string) => post(id, 'withdraw', { reason });

/**
 * Approve (true) or revoke (false) an active instance advisory for the next signed-feed publication.
 * Returns the raw response, for `runAction`.
 */
export const setPatchAdvisoryPublishApproval = (id: string, approved: boolean) => post(id, 'publish-approval', { approved });
