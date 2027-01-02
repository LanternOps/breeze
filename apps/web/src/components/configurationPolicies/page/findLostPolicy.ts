import { fetchWithAuth } from '../../../stores/auth';
import type { OwnerChoice } from './policyOwner';

/** The create without an answer. */
export type LostPolicy = {
  name: string;
  owner: OwnerChoice;
  parentPolicyId: string | null;
  /** This browser's clock when it was sent. */
  sentAt: number;
  userId: string | null;
};

/** `refused`: the server answered, but not with what is stored. */
export type LostPolicySearch = { kind: 'found'; row: Record<string, unknown> } | { kind: 'absent' } | { kind: 'refused' };

/** The `Date` header counts in whole seconds. */
const CLOCK_SLACK_MS = 2_000;

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  if (response.status >= 400 && response.status < 500) return null;
  if (!response.ok) throw new Error(`${response.status}`);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object') throw new Error('not an API answer');
  return body as Record<string, unknown>;
}

/**
 * Looks for the policy that a create without an answer may have made: same name
 * and owner, made since it was sent, and still without a feature. Rejects when
 * the list cannot be read now.
 */
export async function findLostPolicy(lost: LostPolicy): Promise<LostPolicySearch> {
  const ownerOrgId = lost.owner.kind === 'org' ? lost.owner.orgId : null;
  const query = new URLSearchParams({ search: lost.name, limit: '100' });
  const listed = await fetchWithAuth(`/configuration-policies?${query}`, { orgIdOverride: ownerOrgId });
  const list = await readJson(listed);
  if (!list) return { kind: 'refused' };
  // Only the server's clock dates a policy: move our time over to it.
  const serverNow = Date.parse(listed.headers?.get('date') ?? '');
  const since = lost.sentAt + (Number.isNaN(serverNow) ? 0 : serverNow - Date.now()) - CLOCK_SLACK_MS;
  const rows = (Array.isArray(list.data) ? list.data : []) as Record<string, unknown>[];
  const candidates = rows.filter(
    (row) =>
      typeof row.id === 'string' &&
      row.name === lost.name &&
      (row.orgId ?? null) === ownerOrgId &&
      row.status === 'inactive' &&
      (row.parentPolicyId ?? null) === lost.parentPolicyId &&
      (!lost.userId || !row.createdBy || row.createdBy === lost.userId) &&
      Date.parse(String(row.createdAt)) >= since,
  );
  let refused = false;
  for (const row of candidates) {
    const read = await fetchWithAuth(`/configuration-policies/${String(row.id)}/features`);
    // Deleted since the list was read.
    if (read.status === 404) continue;
    const features = await readJson(read);
    if (!features) refused = true;
    else if (Array.isArray(features.data) && features.data.length === 0) return { kind: 'found', row };
  }
  return { kind: refused ? 'refused' : 'absent' };
}
