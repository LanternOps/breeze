/**
 * "Select all matching" on the Software Inventory titles list (#7947 W3,
 * `POST /software-inventory/query/targets`): the preflight that counts each
 * bulk action's titles when the bar opens, and the resolution that turns the
 * captured filter into title keys when the user confirms one action. Both are
 * reads; `POST /software-inventory/bulk` still receives the keys and reads
 * each title again in the organization's inventory.
 */
import {
  SOFTWARE_TITLE_BULK_ACTIONS,
  type SoftwareTitleBulkAction,
  type SoftwareTitleKey,
  type SoftwareTitleSkipReason,
} from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import type { MatchingCount, MatchingResolution } from '../../shared/list/types';
import { titleKeyFromRowId, type SoftwareTitleQuery } from './types';

export type SoftwareTitleResolution = MatchingResolution<SoftwareTitleKey, SoftwareTitleSkipReason> & {
  /** Clear: the titles among them that keep removing. Absent from an older API. */
  keepRemovingCount?: number;
};

/** A failed targets request, with the server's message when it sent one. */
export class SoftwareTitleTargetsError extends Error {
  readonly status?: number;

  constructor(message: string, extra: { status?: number; cause?: unknown } = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'SoftwareTitleTargetsError';
    this.status = extra.status;
  }
}

/** Whether the targets endpoint knows this action id (Approve, Deny, Clear). */
export function isSoftwareTitleBulkAction(id: string): id is SoftwareTitleBulkAction {
  return (SOFTWARE_TITLE_BULK_ACTIONS as readonly string[]).includes(id);
}

function requestFailed(): string {
  return i18n.t('policies:software.softwareInventory.bulk.resolveFailed');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isResolution = (value: unknown): value is SoftwareTitleResolution =>
  isRecord(value) &&
  Array.isArray(value.eligibleIds) &&
  typeof value.eligibleCount === 'number' &&
  typeof value.overCap === 'boolean' &&
  isRecord(value.skipped);

/** The list's filter as the endpoint reads it: one organization, no page and no sort. */
function targetsQuery(query: SoftwareTitleQuery & { orgId: string }) {
  return {
    orgId: query.orgId,
    ...(query.siteId ? { siteId: query.siteId } : {}),
    ...(query.search ? { search: query.search } : {}),
    ...(query.policyStatus && query.policyStatus.length > 0 ? { policyStatus: query.policyStatus } : {}),
  };
}

async function postTargets(
  query: SoftwareTitleQuery & { orgId: string },
  excluded: readonly string[],
  action: SoftwareTitleBulkAction,
): Promise<SoftwareTitleResolution> {
  let res: Response;
  try {
    res = await fetchWithAuth('/software-inventory/query/targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: targetsQuery(query), excluded: excluded.map(titleKeyFromRowId), action }),
      // The organization the selection was captured in, whatever the switcher shows now.
      orgIdOverride: query.orgId,
    });
  } catch (err) {
    throw new SoftwareTitleTargetsError(requestFailed(), { cause: err });
  }
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const error = isRecord(parsed) ? parsed.error : undefined;
    throw new SoftwareTitleTargetsError(typeof error === 'string' && error ? error : requestFailed(), {
      status: res.status,
    });
  }
  if (!isResolution(parsed)) throw new SoftwareTitleTargetsError(requestFailed(), { status: res.status });
  return parsed;
}

/**
 * Each action's title count for the matching set. Actions the endpoint does
 * not know are left out (the list shows them as unavailable); without one
 * organization nothing is asked, since the actions are blocked there anyway.
 */
export async function preflightSoftwareTitleTargets(
  query: SoftwareTitleQuery,
  excluded: readonly string[],
  actionIds: readonly string[],
): Promise<Record<string, MatchingCount>> {
  const { orgId } = query;
  if (!orgId) return {};
  const actions = actionIds.filter(isSoftwareTitleBulkAction);
  const answers = await Promise.all(actions.map((action) => postTargets({ ...query, orgId }, excluded, action)));
  const counts: Record<string, MatchingCount> = {};
  actions.forEach((action, i) => {
    const answer = answers[i]!;
    counts[action] = { eligible: answer.eligibleCount, overCap: answer.overCap, blockReason: null };
  });
  return counts;
}

/** The titles one action would change, with the skipped counts read in the same statement. */
export async function resolveSoftwareTitleTargets(
  query: SoftwareTitleQuery,
  excluded: readonly string[],
  action: SoftwareTitleBulkAction,
): Promise<SoftwareTitleResolution> {
  const { orgId } = query;
  if (!orgId) throw new SoftwareTitleTargetsError(i18n.t('policies:software.softwareInventory.chooseOrganizationToChange'));
  return postTargets({ ...query, orgId }, excluded, action);
}
