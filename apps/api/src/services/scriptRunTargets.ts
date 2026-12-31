/**
 * #8598 — resolve a script run's `target` (saved device groups) to the concrete
 * device ids the unchanged admission pipeline (`executeScriptOnDevices`) runs on.
 *
 * Contract, in order:
 *  1. Every requested group must exist, sit in an org the caller can access and
 *     (for a site-restricted caller) carry a `siteId` inside the allowlist —
 *     mirroring `groupSiteAllowed` in routes/groups.ts. Any that fail are named
 *     together in ONE `GROUP_NOT_FOUND`, so a caller cannot tell "deleted" from
 *     "belongs to someone else". The run is never silently shrunk.
 *     The groups are read again after their members (#13520): one deleted
 *     meanwhile is named in the same `GROUP_NOT_FOUND`.
 *  2. Membership is read per owning org through
 *     `resolveDeploymentTargetsWithWarnings`, which keeps
 *     `eq(devices.orgId, orgId)` on every query and refuses + audits groups
 *     the shared judge refuses (`deviceGroupTargetJudge.ts`): rules, or rules of
 *     a referenced group, keyed on execution-refused agent-reported fields, and
 *     members the current definition does not explain. Members come from the
 *     shared execution member reader (`executionGroupMembers.ts`): the
 *     MATERIALIZED `device_group_memberships` for an ordinary group, never a
 *     live filter evaluation; a reviewed group's admitted devices once
 *     reviewed groups run.
 *  3. A site-restricted caller's allowlist is applied to the merged set.
 *  4. Dedupe, then: empty => `NO_TARGETS`; above `MAX_SCRIPT_RUN_TARGETS` =>
 *     `TOO_MANY_TARGETS` naming the count. No truncation, no batching.
 *
 * Partner groups (#13193). A partner-owned group is refused (400
 * `PARTNER_GROUP_TARGET_UNSUPPORTED`) unless the caller passes
 * `partnerGroups`. Only `POST /scripts/:id/execute` and its preview
 * (`scriptRunGroupPreview.ts`) pass it, built by
 * `scriptRunPartnerGroupAccess`; the AI path never does.
 *  - `denied` (a partner user with selected organization access or a site
 *    list): a group of the caller's own partner is refused with 403 and the
 *    requirement it misses.
 *  - `allowed` (a partner user with access to every organization and no site
 *    list): ids are lowercased, and the owner check (`partnerGroupTargets.ts`)
 *    reads only groups with no organization of the caller's partner; a value
 *    that is not a UUID reaches no query. Every other id goes through step 1,
 *    so another partner's group and an unknown id get the same
 *    `GROUP_NOT_FOUND`. The partner's groups are judged and read through the
 *    shared member reader (refusals audited against no organization,
 *    attributed to the partner), and their members are kept in the
 *    partner's organizations the caller can access, Quick Support and the
 *    holding organization excluded.
 *    The same cap holds across every organization. The result splits the run
 *    per organization (`byOrg`) so the route audits each one, naming in each
 *    only that organization's groups and the partner's groups, with members
 *    counted among that organization's devices.
 *
 * Side-effect-free apart from DB reads (and the refusal audits). Target reads
 * use the caller's short context that commits before dispatch (#7103); the
 * ownership refusal helper classifies supplied ids in system scope, including
 * partner groups hidden by org-session RLS. The AI path must call it BEFORE
 * creating an intent so the approved set is the executed set.
 */
import { and, inArray } from 'drizzle-orm';
import { db } from '../db';
import { deviceGroups, devices } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { PG_UUID_REGEX } from '../utils/uuid';
import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from './deviceGroupOwnership';
import { resolveDeploymentTargetsWithWarnings } from './deploymentTargetResolver';
import { warningsForRefusedExecutionGroups, type ExecutionTargetScan } from './executionTargetGating';
import {
  judgePartnerGroupTargets,
  readOwnPartnerGroupIds,
  readPartnerGroupMembers,
  readPartnerOwnerOrgIds,
} from './partnerGroupTargets';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import { canAccessSite, type UserPermissions } from './permissions';
import type { ScriptExecutionAuth } from './scriptExecution';

/** Keep equal to the `deviceIds` cap in `executeScriptSchema` (scriptRunRequest.ts). */
export const MAX_SCRIPT_RUN_TARGETS = 500;

export type ScriptRunGroupTarget = { type: 'groups'; groupIds: string[] };

export type ResolvedScriptRunGroup = {
  id: string;
  /** The owning organization; null for a partner group. */
  orgId: string | null;
  /** Members of this group in the final (deduped, site-filtered) target set. */
  memberCount: number;
  /** Refused as an execution target (agent-reported field provenance). */
  refused: boolean;
};

/** Whether this caller's script run may target its partner's groups. */
export type ScriptRunPartnerGroupAccess =
  | { kind: 'allowed'; partnerId: string }
  | { kind: 'denied'; error: string };

export const PARTNER_GROUP_SCRIPT_RUN_SELECTED_ACCESS_ERROR =
  'Running a script on partner-wide device groups requires access to all organizations of the partner (orgAccess "all")';
export const PARTNER_GROUP_SCRIPT_RUN_SITE_LIST_ERROR =
  'Running a script on partner-wide device groups is not available to a user restricted to selected sites';

/**
 * The route's caller class. A partner user with access to every organization
 * and no site list may target groups of their own partner; any other partner
 * user is told what they lack. Organization scope, system scope (no partner to
 * pin the owner check to) and a partner context without a partner get
 * `undefined`: today's refusal.
 */
export function scriptRunPartnerGroupAccess(
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess'>,
  permissions: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
): ScriptRunPartnerGroupAccess | undefined {
  if (auth.scope !== 'partner' || !auth.partnerId) return undefined;
  if (!canManagePartnerWidePolicies(auth)) return { kind: 'denied', error: PARTNER_GROUP_SCRIPT_RUN_SELECTED_ACCESS_ERROR };
  // Defensive: the partner permission axis sets no site list today (permissions.ts resolvePartnerAxis).
  if (permissions?.allowedSiteIds) return { kind: 'denied', error: PARTNER_GROUP_SCRIPT_RUN_SITE_LIST_ERROR };
  return { kind: 'allowed', partnerId: auth.partnerId };
}

export type ScriptRunTargetFailureCode = 'GROUP_NOT_FOUND' | 'NO_TARGETS' | 'TOO_MANY_TARGETS' | ReturnType<typeof partnerGroupTargetRefusal>['code'];

/** One organization's share of a run that targets a partner group. */
export type ScriptRunOrgScope = {
  deviceIds: string[];
  /** That organization's own groups and the partner's groups, members counted in it only. */
  resolvedGroups: ResolvedScriptRunGroup[];
};

export type ResolveScriptRunTargetsResult =
  | {
      ok: true;
      deviceIds: string[];
      warnings: string[];
      resolvedGroups: ResolvedScriptRunGroup[];
      /** Each resolved device's organization, as the read that resolved it found it. */
      resolvedDeviceOrgIds: Record<string, string>;
      /** Devices of the groups left out because they are at sites outside the caller's access. */
      outsideSites: number;
      /** Only when a partner group is in the target: the run per organization, for its audit rows. */
      byOrg?: Record<string, ScriptRunOrgScope>;
    }
  | {
      ok: false;
      status: 400 | 403 | 404;
      error: string;
      code: ScriptRunTargetFailureCode;
      groupIds?: string[];
      count?: number;
      perGroupCounts?: { id: string; memberCount: number }[];
      warnings?: string[];
      resolvedGroups?: ResolvedScriptRunGroup[];
      /** `NO_TARGETS` and `TOO_MANY_TARGETS` only: as on a resolved run. */
      outsideSites?: number;
    };

function groupSiteAllowed(siteId: string | null, permissions: UserPermissions | undefined): boolean {
  if (!permissions?.allowedSiteIds) return true;
  return typeof siteId === 'string' && canAccessSite(permissions, siteId);
}

function groupNotFound(groupIds: string[]): Extract<ResolveScriptRunTargetsResult, { ok: false }> {
  return {
    ok: false,
    status: 404,
    code: 'GROUP_NOT_FOUND',
    error: `Device group(s) not found or not accessible: ${groupIds.join(', ')}`,
    groupIds,
  };
}

/** The requested groups no longer present, read the same way their existence was first checked. */
async function deletedGroupIds(groups: { id: string; orgId: string | null }[], partnerId: string | undefined): Promise<string[]> {
  const orgGroupIds = groups.filter((group) => group.orgId !== null).map((group) => group.id);
  const partnerGroupIds = groups.filter((group) => group.orgId === null).map((group) => group.id);
  const present = new Set([
    ...(orgGroupIds.length > 0
      ? (await db.select({ id: deviceGroups.id }).from(deviceGroups).where(inArray(deviceGroups.id, orgGroupIds))).map((row) => row.id)
      : []),
    ...(partnerId && partnerGroupIds.length > 0 ? await readOwnPartnerGroupIds(partnerId, partnerGroupIds) : []),
  ]);
  return groups.filter((group) => !present.has(group.id)).map((group) => group.id);
}

function partnerGroupRefusal(
  groupIds: string[],
  access: ScriptRunPartnerGroupAccess | undefined,
): Extract<ResolveScriptRunTargetsResult, { ok: false }> {
  const refusal = partnerGroupTargetRefusal(groupIds);
  return access?.kind === 'denied'
    ? { ok: false, status: 403, ...refusal, error: access.error }
    : { ok: false, status: 400, ...refusal };
}

export async function resolveScriptRunTargets(input: {
  auth: Pick<ScriptExecutionAuth, 'canAccessOrg'>;
  permissions: UserPermissions | undefined;
  target: ScriptRunGroupTarget;
  /** Only `POST /scripts/:id/execute` and its preview pass this (`scriptRunPartnerGroupAccess`). */
  partnerGroups?: ScriptRunPartnerGroupAccess;
  /** The judge's group reads, for a caller that also words the verdicts (`scriptRunGroupPreview.ts`). */
  scan?: ExecutionTargetScan;
}): Promise<ResolveScriptRunTargetsResult> {
  const { auth, permissions, scan } = input;
  const partner = input.partnerGroups?.kind === 'allowed' ? input.partnerGroups : undefined;
  // For the partner path, lowercase, as the database returns ids, so the owner
  // check and every comparison below match.
  const requestedIds = [...new Set(partner
    ? input.target.groupIds.map((groupId) => groupId.toLowerCase())
    : input.target.groupIds)];

  // The caller's own partner's groups, read only for that partner. Without the
  // option, classify supplied ids before the caller-scoped lookup: org-session
  // RLS cannot see partner groups, and they get the specific refusal.
  let ownPartnerGroupIds = new Set<string>();
  if (partner) {
    ownPartnerGroupIds = await readOwnPartnerGroupIds(partner.partnerId, requestedIds);
  } else {
    const requestedPartnerGroupIds = await findPartnerOwnedGroupIds(requestedIds);
    if (requestedPartnerGroupIds.length > 0) return partnerGroupRefusal(requestedPartnerGroupIds, input.partnerGroups);
  }

  const orgCandidateIds = requestedIds.filter((groupId) =>
    !ownPartnerGroupIds.has(groupId) && (!partner || PG_UUID_REGEX.test(groupId)));
  const groupRows = orgCandidateIds.length > 0
    ? await db
      .select({ id: deviceGroups.id, orgId: deviceGroups.orgId, siteId: deviceGroups.siteId })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, orgCandidateIds))
    : [];
  if (!partner) {
    const partnerGroupIds = groupRows.filter((row) => row.orgId === null).map((row) => row.id);
    if (partnerGroupIds.length > 0) return partnerGroupRefusal(partnerGroupIds, input.partnerGroups);
  }
  // With the option, a group with no organization here is not the caller's
  // partner's (the owner check did not return it): not found, like an unknown id.
  const orgGroups = groupRows.filter((row): row is typeof row & { orgId: string } => row.orgId !== null);
  const groupsById = new Map(orgGroups.map((row) => [row.id, row]));

  const unusable = requestedIds.filter((groupId) => {
    if (ownPartnerGroupIds.has(groupId)) return false;
    const group = groupsById.get(groupId);
    return !group || !auth.canAccessOrg(group.orgId) || !groupSiteAllowed(group.siteId, permissions);
  });
  if (unusable.length > 0 || requestedIds.length === 0) return groupNotFound(unusable);

  const groups: { id: string; orgId: string | null }[] = requestedIds.map((groupId) =>
    ownPartnerGroupIds.has(groupId) ? { id: groupId, orgId: null } : groupsById.get(groupId)!);

  const resolved = new Set<string>();
  const warnings: string[] = [];
  const refusedIds = new Set<string>();
  /** Each resolved device's organization, as the read that resolved it found it. */
  const orgByDevice = new Map<string, string>();
  /** Which resolved device came from which group: the partner member read's rows and the per-org resolver's group members. */
  const membershipRows: { groupId: string; deviceId: string }[] = [];

  // The caller's partner's groups: the gate and their members (the shared
  // member reader), kept to the partner's organizations the caller can access.
  const partnerGroupIds = groups.filter((group) => group.orgId === null).map((group) => group.id);
  if (partner && partnerGroupIds.length > 0) {
    const judged = await judgePartnerGroupTargets(partner.partnerId, partnerGroupIds, ...(scan ? [{ scan }] : []));
    if (judged.missing.length > 0) return groupNotFound(judged.missing.map((group) => group.id));
    for (const group of judged.refused) refusedIds.add(group.id);
    warnings.push(...warningsForRefusedExecutionGroups(judged.refused));
    if (judged.groups.length > 0) {
      const ownerOrgIds = (await readPartnerOwnerOrgIds(partner.partnerId)).filter((orgId) => auth.canAccessOrg(orgId));
      const members = await readPartnerGroupMembers({
        partnerId: partner.partnerId,
        groups: judged.groups,
        ownerOrgIds,
      });
      for (const member of members) {
        // The read is already limited to these organizations; checked again per row.
        if (!auth.canAccessOrg(member.orgId)) continue;
        resolved.add(member.deviceId);
        orgByDevice.set(member.deviceId, member.orgId);
        membershipRows.push({ groupId: member.groupId, deviceId: member.deviceId });
      }
    }
  }

  // Per owning org, so the shared resolver's org predicate always applies. Its
  // verdicts (one per requested group) also decide the summary below.
  const idsByOrg = new Map<string, string[]>();
  for (const group of groups) {
    if (group.orgId === null) continue;
    idsByOrg.set(group.orgId, [...(idsByOrg.get(group.orgId) ?? []), group.id]);
  }
  for (const [orgId, groupIds] of idsByOrg) {
    const result = await resolveDeploymentTargetsWithWarnings({
      orgId,
      targetConfig: { type: 'groups', groupIds },
      ...(scan ? { scan } : {}),
    });
    for (const deviceId of result.deviceIds) {
      resolved.add(deviceId);
      orgByDevice.set(deviceId, orgId);
    }
    for (const group of result.refusedGroups) refusedIds.add(group.id);
    warnings.push(...result.warnings);
    for (const group of result.groupMembers ?? []) {
      for (const deviceId of group.deviceIds) membershipRows.push({ groupId: group.groupId, deviceId });
    }
  }

  const groupSummary = (memberCounts: Map<string, number>): ResolvedScriptRunGroup[] => groups.map((group) => ({
    id: group.id,
    orgId: group.orgId,
    memberCount: memberCounts.get(group.id) ?? 0,
    refused: refusedIds.has(group.id),
  }));

  // `membershipRows` (which resolved device came from which group) feed the
  // counts shown to the caller only. An organization group's rows are the
  // members the per-org resolver returned for it (accepted groups only); a
  // partner group's rows are the ones its member read returned. The counts
  // below also keep them to the final set and the group's organization, so a
  // row the org-scoped resolver dropped can never inflate a count.

  // #13520: a group deleted while its members were read contributes none, which
  // would shrink the run silently. Answer as a request a moment later would.
  const gone = await deletedGroupIds(groups, partner?.partnerId);
  if (gone.length > 0) return groupNotFound(gone);

  if (resolved.size === 0) {
    const everyGroupRefused = groups.every((group) => refusedIds.has(group.id));
    return {
      ok: false,
      status: 400,
      code: 'NO_TARGETS',
      error: everyGroupRefused
        ? 'Every requested device group was refused as an execution target; nothing was run'
        : 'The requested device group(s) have no members; nothing was run',
      count: 0,
      warnings,
      resolvedGroups: groupSummary(new Map()),
      outsideSites: 0,
    };
  }

  let finalIds = [...resolved];
  let outsideSites = 0;
  if (permissions?.allowedSiteIds) {
    const allowedSiteIds = permissions.allowedSiteIds;
    const inSite = allowedSiteIds.length > 0
      ? await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(inArray(devices.id, finalIds), inArray(devices.siteId, allowedSiteIds)))
      : [];
    const inSiteIds = new Set(inSite.map((row) => row.id));
    const inSiteFinalIds = finalIds.filter((deviceId) => inSiteIds.has(deviceId));
    outsideSites = finalIds.length - inSiteFinalIds.length;
    finalIds = inSiteFinalIds;
    if (outsideSites > 0) {
      warnings.push(`${outsideSites} device(s) in the selected group(s) are at sites outside your access and were excluded`);
    }
  }

  const finalSet = new Set(finalIds);
  const memberCounts = new Map<string, number>();
  /** Per organization, members counted among that organization's devices only. */
  const memberCountsByOrg = new Map<string, Map<string, number>>();
  const counted = new Set<string>();
  const groupOrgById = new Map(groups.map((group) => [group.id, group.orgId]));
  for (const row of membershipRows) {
    if (!finalSet.has(row.deviceId)) continue;
    // An organization group counts only devices resolved in its organization,
    // the member read's `devices.org_id = group org`: a stale row cannot inflate it.
    const groupOrgId = groupOrgById.get(row.groupId);
    if (groupOrgId && orgByDevice.get(row.deviceId) !== groupOrgId) continue;
    const key = `${row.groupId}:${row.deviceId}`;
    if (counted.has(key)) continue;
    counted.add(key);
    memberCounts.set(row.groupId, (memberCounts.get(row.groupId) ?? 0) + 1);
    const orgId = orgByDevice.get(row.deviceId)!;
    const orgCounts = memberCountsByOrg.get(orgId) ?? new Map<string, number>();
    orgCounts.set(row.groupId, (orgCounts.get(row.groupId) ?? 0) + 1);
    memberCountsByOrg.set(orgId, orgCounts);
  }
  const resolvedGroups = groupSummary(memberCounts);

  if (finalIds.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'NO_TARGETS',
      error: 'None of the devices in the requested device group(s) are at sites you can access; nothing was run',
      count: 0,
      warnings,
      resolvedGroups,
      outsideSites,
    };
  }

  if (finalIds.length > MAX_SCRIPT_RUN_TARGETS) {
    return {
      ok: false,
      status: 400,
      code: 'TOO_MANY_TARGETS',
      error: `The selected device group(s) resolve to ${finalIds.length} devices, above the limit of ${MAX_SCRIPT_RUN_TARGETS} per script run; split the run into smaller groups`,
      count: finalIds.length,
      perGroupCounts: resolvedGroups.map((group) => ({ id: group.id, memberCount: group.memberCount })),
      warnings,
      resolvedGroups,
      outsideSites,
    };
  }

  const resolvedDeviceOrgIds = Object.fromEntries(finalIds.map((deviceId) => [deviceId, orgByDevice.get(deviceId)!]));
  if (partnerGroupIds.length === 0) return { ok: true, deviceIds: finalIds, warnings, resolvedGroups, resolvedDeviceOrgIds, outsideSites };

  // Each organization's record names only what that organization may see: its
  // own groups and the partner's groups, with members counted among its own
  // devices. Another organization's groups and counts never appear in it.
  const byOrg: Record<string, ScriptRunOrgScope> = {};
  for (const deviceId of finalIds) {
    const orgId = orgByDevice.get(deviceId)!;
    byOrg[orgId] ??= {
      deviceIds: [],
      resolvedGroups: groupSummary(memberCountsByOrg.get(orgId) ?? new Map())
        .filter((group) => group.orgId === null || group.orgId === orgId),
    };
    byOrg[orgId].deviceIds.push(deviceId);
  }
  return { ok: true, deviceIds: finalIds, warnings, resolvedGroups, resolvedDeviceOrgIds, outsideSites, byOrg };
}
