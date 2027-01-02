/**
 * Assignment-time notice for a configuration policy assigned to a device group
 * the execution-target judge refuses (`executionTargetGating.ts`).
 *
 * A reviewed group (refused only because its rules match on fields the device
 * reports about itself: hostname, tags, custom fields, ...) runs such features
 * on the devices a person admitted, and gets no notice here. While reviewed
 * groups do not run (`reviewedGroupsExecute`), it gets one as before.
 *
 * The resolver never lets such a group GRANT an execution-gated feature: most
 * of them do not apply through it at all, and `remote_access` and
 * `containment` apply only where they are stricter than what the device
 * otherwise gets. Nothing about that is visible when the assignment is made,
 * so every door that adds an assignment (the single POST, the staged Apply,
 * the AI tool) works out these warnings before it writes and returns them
 * with its result. The assignment itself is not refused: the
 * protective features of the same policy still apply through the group, and a
 * restricting remote_access row is a legitimate use.
 */
import { eq, inArray } from 'drizzle-orm';
import type { PolicyAssignmentEffect } from '@breeze/shared';
import { db, withDbTransaction } from '../db';
import { configPolicyEffectiveFeatureLinks, deviceGroups } from '../db/schema';
import {
  isExecutionGatedFeatureType,
  isRestrictOnlyFromSelfReportedGroup,
  type ConfigFeatureType,
} from './configFeatureTypes';
import {
  isMissingRequestedGroup,
  type RefusedExecutionGroup,
} from './executionTargetGating';
import { judgeGroupExecution, reviewedGroupsExecute } from './executionGroupMembers';
import {
  refusalDisclosureFor,
  refusalWarningsForCaller,
  shownRefusal,
  type RefusalCaller,
  type RefusalDisclosure,
} from './groupRefusalDisclosure';
import type { GroupTargetRefusalReason } from './deviceGroupTargetJudge';
import type { AuthContext } from '../middleware/auth';
import { readablePolicyIds } from './configPolicyReadable';

/** What the execution-gated features of a policy do through a refused group. */
interface GatedFeatureOutcome {
  /** Features that apply through the group only where they are stricter. */
  restrictOnly: string[];
  /** The helper applies only its permission level, and only to lower it. */
  helperCeiling: boolean;
  /** Execution-gated features that do not apply through the group at all. */
  notApplied: string[];
}

/**
 * One assignment notice. The parts let a client word it in the user's
 * language; `message` is the same notice in English (API clients, the
 * assistant).
 *  - `self_reported_group`: the group's rules use fields the device reports
 *    about itself;
 *  - `broken_group`: the group's definition is broken (`reason`: a reference
 *    that is unavailable, a cycle, the reference limit, members its rules do
 *    not explain, rules that cannot be read), so it selects no execution target
 *    until someone fixes it. The policy's other features still apply.
 *    A refusal decided by a referenced group the caller may not read is this
 *    notice with `reason` `unavailable` and no `causeGroupId`, whatever the
 *    judge's reason (`groupRefusalDisclosure.ts`).
 */
export type GroupAssignmentWarning = GatedFeatureOutcome & {
  groupId: string;
  /** Null when the caller cannot read the group's name. */
  groupName: string | null;
  message: string;
} & (
  | { code: 'self_reported_group'; refusedFields: string[] }
  | { code: 'broken_group'; reason: Exclude<GroupTargetRefusalReason, 'refused_fields'>; causeGroupId?: string }
);

/** The sentences that say what the gated features do through a refused group. */
function outcomeSentences(outcome: GatedFeatureOutcome): string[] {
  const parts: string[] = [];
  if (outcome.restrictOnly.length > 0) {
    parts.push(
      `Through this group, ${outcome.restrictOnly.join(', ')} can only restrict a device: each setting applies only where it is stricter than what the device otherwise gets.`,
    );
  }
  if (outcome.helperCeiling) {
    // helperPermissions.ts: the permission level is a ceiling, nothing else applies.
    parts.push(
      'Through this group, helper applies only its permission level, and only where it is lower than what the device otherwise gets; its other settings will not apply.',
    );
  }
  if (outcome.notApplied.length > 0) {
    parts.push(`${outcome.notApplied.join(', ')} will not apply to devices through this group.`);
  }
  return parts;
}

/**
 * Pure: the warning for each refused group, given the policy's feature types,
 * worded as `disclosure` allows. A requested group that is itself not found,
 * or that the caller may not read (`disclosure.groupShown`), gets none: the
 * assignment's own target check answers for it.
 */
export function warningsForSelfReportedGroupAssignment(
  featureTypes: readonly string[],
  refusedGroups: readonly RefusedExecutionGroup[],
  groupNames: ReadonlyMap<string, string>,
  disclosure: RefusalDisclosure,
): GroupAssignmentWarning[] {
  const gated = [...new Set(featureTypes)]
    .filter((ft) => isExecutionGatedFeatureType(ft as ConfigFeatureType))
    .sort();
  if (gated.length === 0) return [];
  const restrictOnly = gated.filter((ft) => isRestrictOnlyFromSelfReportedGroup(ft as ConfigFeatureType));
  const helper = gated.includes('helper');
  const notApplied = gated.filter((ft) => !isRestrictOnlyFromSelfReportedGroup(ft as ConfigFeatureType) && ft !== 'helper');
  const outcome: GatedFeatureOutcome = { restrictOnly, helperCeiling: helper, notApplied };

  return refusedGroups
    .filter((group) => !isMissingRequestedGroup(group) && disclosure.groupShown(group))
    .map((group): GroupAssignmentWarning => {
      const groupName = groupNames.get(group.id) ?? null;
      const label = groupName ? `"${groupName}"` : group.id;
      const shown = shownRefusal(group, disclosure);
      if (shown.reason !== 'refused_fields') {
        // The judge's own reason and fix text (as the caller may see it), about the group by name.
        const [cause] = refusalWarningsForCaller([group], disclosure);
        const intro = (cause ?? '').replace(`Device group ${group.id} `, `Device group ${label} `);
        return {
          code: 'broken_group',
          groupId: group.id,
          groupName,
          reason: shown.reason,
          ...(shown.causeGroupId ? { causeGroupId: shown.causeGroupId } : {}),
          ...outcome,
          restrictOnly: [...restrictOnly],
          notApplied: [...notApplied],
          message: [intro, ...outcomeSentences(outcome), "The policy's other features still apply through this group."].join(' '),
        };
      }
      const parts = [
        `Device group ${label} matches on field(s) the device reports about itself (${shown.fields.join(', ')}).`,
        ...outcomeSentences(outcome),
        'Key the group on server-controlled fields (site, organization, OS) for these features to apply in full.',
      ];
      return {
        code: 'self_reported_group',
        groupId: group.id,
        groupName,
        refusedFields: shown.fields,
        ...outcome,
        restrictOnly: [...restrictOnly],
        notApplied: [...notApplied],
        message: parts.join(' '),
      };
    });
}

/**
 * Warnings for the device-group targets among `targets`, for policy
 * `configPolicyId` (its effective feature types, own and inherited). Reads in
 * the caller's DB context, in a savepoint: callers ask before they write, and
 * a failed lookup gives no warnings rather than failing the assignment (the
 * resolver enforces the rule whatever the notice says). Only a failed name
 * read is softer: the notice is kept and names the group by its id.
 * `caller`: who assigns, which narrows what the notice says about a
 * referenced group (`groupRefusalDisclosure.ts`).
 */
export async function selfReportedGroupAssignmentWarnings(
  configPolicyId: string,
  targets: ReadonlyArray<{ level: string; targetId: string }>,
  caller: RefusalCaller,
): Promise<GroupAssignmentWarning[]> {
  const groupIds = [...new Set(targets.filter((t) => t.level === 'device_group').map((t) => t.targetId))];
  if (groupIds.length === 0) return [];
  try {
    return await withDbTransaction(() => readWarnings(configPolicyId, groupIds, caller));
  } catch (err) {
    console.warn(
      `[ConfigPolicyGroupGating] assignment notice for policy ${configPolicyId} could not be worked out:`,
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

async function readWarnings(configPolicyId: string, groupIds: string[], caller: RefusalCaller): Promise<GroupAssignmentWarning[]> {
  const linkRows = await db
    .selectDistinct({ featureType: configPolicyEffectiveFeatureLinks.featureType })
    .from(configPolicyEffectiveFeatureLinks)
    .where(eq(configPolicyEffectiveFeatureLinks.configPolicyId, configPolicyId));
  const featureTypes = linkRows.map((r) => String(r.featureType));
  if (!featureTypes.some((ft) => isExecutionGatedFeatureType(ft as ConfigFeatureType))) return [];

  const judged = await judgeGroupExecution(groupIds);
  // A group whose devices a person admits runs these features on the admitted
  // ones, so a warning that they will not apply would be wrong.
  // Refused for any other reason, a group keeps its warning.
  const admits = (group: RefusedExecutionGroup) => reviewedGroupsExecute()
    && group.reason === 'refused_fields' && judged.kinds.get(group.id.toLowerCase()) === 'admissions';
  const refusedGroups = judged.refusedGroups.filter((group) => !admits(group));
  if (refusedGroups.length === 0) return [];
  const disclosure = await refusalDisclosureFor(refusedGroups, caller);
  // A failed name read keeps the notice and names the group by its id. Its own
  // savepoint, so the failure cannot abort the lookup around it.
  let nameRows: Array<{ id: string; name: string }> = [];
  try {
    nameRows = await withDbTransaction(() => db
      .select({ id: deviceGroups.id, name: deviceGroups.name })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, refusedGroups.map((g) => g.id))));
  } catch (err) {
    console.warn(
      `[ConfigPolicyGroupGating] group names for the notice on policy ${configPolicyId} could not be read:`,
      err instanceof Error ? err.message : err,
    );
  }
  return warningsForSelfReportedGroupAssignment(featureTypes, refusedGroups, new Map(nameRows.map((r) => [r.id, r.name])), disclosure);
}

/**
 * What a policy assignment to a device group does, per feature type of the
 * policy (its effective links, own and inherited): for a group the
 * execution-target judge refuses, the execution-gated features skip it
 * (`EXECUTION_GATED_FEATURE_TYPES`, the classification the resolver applies)
 * and the rest still apply; for a group it allows, everything applies.
 * `remote_access`, `containment` and `helper` count as skipping: through a
 * refused group they can only restrict a device, never grant it anything.
 *
 * Null when the caller may not read the policy (`readablePolicyIds`), so an
 * unknown policy and an unreadable one look the same. Reads in the caller's
 * DB context.
 */
export async function policyAssignmentEffect(
  policyId: string,
  auth: AuthContext,
): Promise<{ whenRefused: PolicyAssignmentEffect; whenAllowed: PolicyAssignmentEffect } | null> {
  const [readable] = await readablePolicyIds(auth, [policyId]);
  if (!readable) return null;
  const linkRows = await db
    .selectDistinct({ featureType: configPolicyEffectiveFeatureLinks.featureType })
    .from(configPolicyEffectiveFeatureLinks)
    .where(eq(configPolicyEffectiveFeatureLinks.configPolicyId, policyId));
  const featureTypes = [...new Set(linkRows.map((r) => String(r.featureType)))].sort();
  const skips = featureTypes.filter((ft) => isExecutionGatedFeatureType(ft as ConfigFeatureType));
  return {
    whenRefused: { skips, applies: featureTypes.filter((ft) => !skips.includes(ft)) },
    whenAllowed: { skips: [], applies: featureTypes },
  };
}
