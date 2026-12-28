/**
 * What a caller is told about why the execution-target judge refused a device
 * group (feature #13824).
 *
 * The judge decides whether a group is refused the same way for every caller:
 * it reads the whole reference graph in the organization. The answer says why
 * only as far as the caller may read, as the group read routes decide it
 * (`canReadGroup`, `groupSiteAllowed`), and a group that is not found counts as
 * one the caller may not read:
 *  - the requested group itself: a caller who may not read it is told what a
 *    group that is not found gets (reason `unavailable`, no fields, no cause
 *    group, the not-found sentence). Its ids come from the client on the save
 *    paths, so nothing here assumes a route checked them first;
 *  - a group the requested group's rules reference (directly or further
 *    along) that decided the refusal: a caller who may not read it gets reason
 *    `unavailable`, no fields and no cause group id.
 * Otherwise the refusal is reported in full.
 *
 * Every response that carries a refusal's reason, fields or cause group goes
 * through this module: `POST /groups/execution-verdicts`, the save rule's 400
 * body and warnings (`groupTargetSaveRule.ts`, used by the automation,
 * deployment and software deployment saves) and the configuration policy
 * assignment notice (`configPolicyGroupGating.ts`).
 */
import { inArray } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { GroupTargetRefusalReason } from './deviceGroupTargetJudge';
import { canReadGroup, type GroupReadAuth } from './deviceGroupReadAccess';
import { warningsForRefusedExecutionGroups, type RefusedExecutionGroup } from './executionTargetGating';
import { groupSiteAllowed } from './groupSiteAccess';
import type { UserPermissions } from './permissions';

/** The caller a refusal is reported to. */
export type RefusalCaller = GroupReadAuth & Pick<AuthContext, 'allowedSiteIds'>;

/** What one answer may say about each refusal. */
export interface RefusalDisclosure {
  /** False when the caller may not read the requested group itself (or it is not found). */
  groupShown(group: RefusedExecutionGroup): boolean;
  /** False when the group is not shown, or the cause is a referenced group the caller may not read. */
  causeShown(group: RefusedExecutionGroup): boolean;
}

/** A refusal as reported to the caller. */
export interface ShownRefusal {
  reason: GroupTargetRefusalReason;
  /** Device-reported fields; empty unless `reason` is `refused_fields`. */
  fields: string[];
  /** Absent when the cause is not shown. */
  causeGroupId?: string;
}

const isSelfCaused = (group: RefusedExecutionGroup): boolean =>
  group.causeGroupId.toLowerCase() === group.id.toLowerCase();

/**
 * Reads, in one statement, the requested groups of `refused` and the groups
 * that caused their refusals, and answers what the caller may be told about
 * each. `perms`: the route's permissions, when it has them; their site
 * allowlist is used over the auth context's (the two mirror each other).
 * Reads in the caller's DB context; a failed read throws.
 */
export async function refusalDisclosureFor(
  refused: readonly RefusedExecutionGroup[],
  caller: RefusalCaller,
  perms?: Pick<UserPermissions, 'allowedSiteIds'>,
): Promise<RefusalDisclosure> {
  const ids = [...new Set(refused.flatMap((group) => [group.id.toLowerCase(), group.causeGroupId.toLowerCase()]))];
  const readable = new Set<string>();
  if (ids.length > 0) {
    const rows = await db
      .select({ id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, siteId: deviceGroups.siteId })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, ids));
    const sites = perms ?? caller;
    for (const row of rows) {
      if (await canReadGroup(row, caller) && groupSiteAllowed(row, sites)) readable.add(row.id.toLowerCase());
    }
  }
  const groupShown = (group: RefusedExecutionGroup) => readable.has(group.id.toLowerCase());
  return {
    groupShown,
    causeShown: (group) => groupShown(group) && (isSelfCaused(group) || readable.has(group.causeGroupId.toLowerCase())),
  };
}

/** Pure: the refusal as the caller may see it. */
export function shownRefusal(group: RefusedExecutionGroup, disclosure: RefusalDisclosure): ShownRefusal {
  if (!disclosure.causeShown(group)) return { reason: 'unavailable', fields: [] };
  return {
    reason: group.reason,
    fields: group.reason === 'refused_fields' ? [...group.refusedFields] : [],
    causeGroupId: group.causeGroupId,
  };
}

/**
 * Pure: the warning for each refused group, as the caller may see it
 * (`warningsForRefusedExecutionGroups` otherwise). A group the caller may not
 * read gets the sentence of a group that is not found.
 */
export function refusalWarningsForCaller(refused: readonly RefusedExecutionGroup[], disclosure: RefusalDisclosure): string[] {
  return refused.map((group) => {
    if (!disclosure.groupShown(group)) {
      return warningsForRefusedExecutionGroups([{ id: group.id, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: group.id }])[0]!;
    }
    return disclosure.causeShown(group)
      ? warningsForRefusedExecutionGroups([group])[0]!
      : `Device group ${group.id} was excluded from this execution target because a device group its rules reference is not available here; review the groups its rules reference.`;
  });
}
