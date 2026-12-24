/**
 * The number a target picker shows: how many devices a run started now would
 * reach, for the owner chosen in the form, as far as the caller may see it.
 */
import { z } from 'zod';
import type { DeviceTargetCount, FilterConditionGroup } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import { createExecutionTargetScan, inlineFilterHasExecutionRefusedFields, resolveExecutionSafeGroupIds } from './executionTargetGating';
import { hasAmbiguousRuleNode } from './deviceGroupTargetJudge';
import { collectGroupRefs } from './groupFilterRefs';

/** Whose devices the target is about: those of one organization, or of all organizations of the partner. */
export const targetOwnerSchema = z.enum(['organization', 'partner']);
export type TargetOwner = z.infer<typeof targetOwnerSchema>;

type CountAuth = Pick<AuthContext, 'scope' | 'partnerOrgAccess'>;

/** Why no number can be given for this owner, or null. */
export function targetOwnerProblem(owner: TargetOwner | undefined, orgId: string | undefined, auth: CountAuth): string | null {
  if (owner !== 'partner') return null;
  if (orgId) return 'owner=partner covers all organizations and cannot be combined with orgId';
  if (auth.scope === 'system') return 'owner=partner needs a caller that belongs to a partner';
  return null;
}

/** What the caller may not see is only said to exist: never how much, or whose. */
export function targetCountFields(
  owner: TargetOwner | undefined,
  organizationCount: number,
  auth: CountAuth,
  allowedSiteIds: readonly string[] | null | undefined,
): DeviceTargetCount | Record<string, never> {
  if (!owner) return {};
  const wholePartner = auth.scope === 'partner' && auth.partnerOrgAccess === 'all';
  return { organizationCount, partial: Boolean(allowedSiteIds) || (owner === 'partner' && !wholePartner) };
}

/** Judges a rule as a run does: in an organization that refuses it, the run reaches no device. */
export function createRunRuleJudge(filter: FilterConditionGroup) {
  const fields = inlineFilterHasExecutionRefusedFields(filter);
  const refusedEverywhere = fields.length > 0 || hasAmbiguousRuleNode(filter);
  const groupIds = refusedEverywhere ? [] : [...collectGroupRefs(filter)];
  const scan = createExecutionTargetScan(); // one per request: each group is read once for all organizations
  return {
    fields,
    async refusedIn(orgId: string): Promise<boolean> {
      if (refusedEverywhere) return true;
      if (groupIds.length === 0) return false;
      const { refusedGroups } = await resolveExecutionSafeGroupIds(groupIds, { orgId, members: { scope: 'group', scan } });
      return refusedGroups.length > 0;
    },
  };
}
