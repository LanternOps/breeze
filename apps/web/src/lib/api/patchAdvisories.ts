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

/** Why a list read did not produce rows: the caller is not a platform admin, or the read failed. */
export class AdvisoryListError extends Error {
  constructor(readonly kind: 'unauthorized' | 'error', message: string) {
    super(message);
    this.name = 'AdvisoryListError';
  }
}

// Advisories are instance-level: the list route rejects any query key it does not know, and
// `fetchWithAuth` would otherwise add the ambient `?orgId=` to every request.
export async function listPatchAdvisories(): Promise<AdminPatchAdvisory[]> {
  const res = await fetchWithAuth('/admin/patch-advisories', { skipOrgIdInjection: true });
  if (res.status === 401 || res.status === 403) throw new AdvisoryListError('unauthorized', `patch advisories: ${res.status}`);
  if (!res.ok) throw new AdvisoryListError('error', `patch advisories: ${res.status}`);
  const body = (await res.json()) as { data?: AdminPatchAdvisory[] };
  // A 200 with no list is a failed read, not "no advisories".
  if (!Array.isArray(body.data)) throw new AdvisoryListError('error', 'patch advisories: malformed response');
  return body.data;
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
