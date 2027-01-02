import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DeploymentTargetConfig as SharedDeploymentTargetConfig, FilterConditionGroup } from '@breeze/shared';
import { db } from '../db';
import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from './deviceGroupOwnership';
import { devices } from '../db/schema';
import { evaluateFilter } from './filterEngine';
import {
  auditRefusedExecutionGroups,
  claimRefusalAuditWindow,
  isMissingRequestedGroup,
  resolveExecutionSafeGroupIds,
  warningForRefusedInlineFilter,
  warningsForRefusedExecutionGroups,
  inlineFilterHasExecutionRefusedFields,
  type ExecutionTargetScan,
  type RefusedExecutionGroup,
} from './executionTargetGating';
import { readExecutionGroupMembers } from './executionGroupMembers';
import { collectGroupRefs } from './groupFilterRefs';
import { hasAmbiguousRuleNode } from './deviceGroupTargetJudge';
import { refusedFilterFieldsReason } from './targetFilterRefusal';
import { writeAuditEvent, requestLikeFromSnapshot } from './auditEvents';

export type DeploymentTargetConfig = SharedDeploymentTargetConfig;

export interface ResolveTargetOptions {
  orgId: string;
  targetConfig: DeploymentTargetConfig;
  /**
   * Resolve for this one device only: every statement that selects devices
   * also requires `devices.id = onlyDeviceId`, and everything that decides
   * whether the target can be used (group judgement, refusals, warnings) runs
   * as without it. The result is the full result restricted to the device.
   */
  onlyDeviceId?: string;
  /** `groups` only: the judge's group reads, shared with the caller's other judgements of one request. */
  scan?: ExecutionTargetScan;
}

export interface ResolvedDeploymentTargets {
  deviceIds: string[];
  /**
   * Human-readable warnings for anything excluded from the target set for
   * field-provenance reasons (see `executionTargetGating.ts`). Empty
   * when nothing was excluded. An interactive caller (create/preview
   * endpoints) should surface these in its response — the audit log entry
   * alone is not enough visibility.
   */
  warnings: string[];
  /**
   * The requested groups refused as execution targets, each with its reason
   * and the group that decided it. A requested group not found in the org is
   * left out of the target set without a refusal, as before.
   */
  refusedGroups: RefusedExecutionGroup[];
  /**
   * `groups` target only: each requested group that runs, with its members
   * among `deviceIds`, in request order. For a caller that reports per-group
   * counts without reading membership itself.
   */
  groupMembers?: Array<{ groupId: string; deviceIds: string[] }>;
  /**
   * `filter` target only: the whole filter was refused, so `deviceIds` is empty
   * whatever the filter matches. The reason is the one entry of `warnings`.
   */
  filterRefused?: true;
}

const NONE_REFUSED: RefusedExecutionGroup[] = [];

/**
 * Resolve deployment targets to org-scoped device IDs, plus any
 * field-provenance warnings. Prefer this over `resolveDeploymentTargets` at
 * any interactive (human-facing) call site so the caller can surface the
 * warnings; background/dispatch callers that only need the device list can
 * keep using the plain wrapper below.
 */
export async function resolveDeploymentTargetsWithWarnings(
  options: ResolveTargetOptions,
): Promise<ResolvedDeploymentTargets> {
  const { orgId, targetConfig, onlyDeviceId } = options;
  const onlyDevice = onlyDeviceId === undefined ? undefined : eq(devices.id, onlyDeviceId);

  switch (targetConfig.type) {
    case 'devices': {
      const requestedIds = targetConfig.deviceIds ?? [];
      if (requestedIds.length === 0) return { deviceIds: [], warnings: [], refusedGroups: NONE_REFUSED };

      const validDevices = await db
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            eq(devices.orgId, orgId),
            inArray(devices.id, requestedIds),
            onlyDevice,
          ),
        );

      return { deviceIds: validDevices.map((device) => device.id), warnings: [], refusedGroups: NONE_REFUSED };
    }

    case 'groups': {
      const requestedIds = targetConfig.groupIds ?? [];
      if (requestedIds.length === 0) return { deviceIds: [], warnings: [], refusedGroups: NONE_REFUSED };

      const partnerGroupIds = await findPartnerOwnedGroupIds(requestedIds);
      const partnerGroupWarnings = partnerGroupIds.length > 0 ? [partnerGroupTargetRefusal(partnerGroupIds).error] : [];
      const orgGroupIds = requestedIds.filter((id) => !partnerGroupIds.includes(id));
      if (orgGroupIds.length === 0) return { deviceIds: [], warnings: partnerGroupWarnings, refusedGroups: NONE_REFUSED };
      // The shared execution member reader judges the groups (pinned to this
      // org) and reads the members of those that run.
      const { groups, refusedGroups } = await filterOutExecutionRefusedGroups(orgId, orgGroupIds, onlyDeviceId, options.scan);
      const warnings = [...partnerGroupWarnings, ...warningsForRefusedExecutionGroups(refusedGroups)];
      const memberIds = [...new Set(groups.flatMap((group) => group.deviceIds))];
      if (memberIds.length === 0) {
        return { deviceIds: [], warnings, refusedGroups, groupMembers: groups.map((group) => ({ groupId: group.groupId, deviceIds: [] })) };
      }

      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            sql`${devices.id} = ANY(${sql.param(memberIds)}::uuid[])`,
            eq(devices.orgId, orgId),
            onlyDevice,
          ),
        );
      const deviceIds = [...new Set(rows.map((row) => row.id))];
      const resolved = new Set(deviceIds);

      return {
        deviceIds,
        warnings,
        refusedGroups,
        groupMembers: groups.map((group) => ({
          groupId: group.groupId,
          deviceIds: [...new Set(group.deviceIds)].filter((deviceId) => resolved.has(deviceId)),
        })),
      };
    }

    case 'filter': {
      if (!targetConfig.filter) return { deviceIds: [], warnings: [], refusedGroups: NONE_REFUSED };
      const filter = targetConfig.filter as FilterConditionGroup;

      // A node that is both a condition and a group reads differently to the
      // field and reference collectors below than to the engine: unreadable.
      if (hasAmbiguousRuleNode(filter)) {
        auditRefusedInlineFilter(orgId, { refusedFields: [], reason: 'unreadable_rules' });
        return {
          deviceIds: [],
          warnings: ['This inline filter target was refused because its rules cannot be read; edit the filter and save it again.'],
          refusedGroups: NONE_REFUSED,
          filterRefused: true,
        };
      }

      // Same field-provenance gate as the `groups` case, applied to an inline filter
      // attached directly to a deployment/automation/script run instead of a
      // saved `device_groups` row. There is no stored `filterFieldsUsed` to
      // read for an ad hoc filter, so it is classified live.
      const refusedFields = inlineFilterHasExecutionRefusedFields(filter);
      if (refusedFields.length > 0) {
        auditRefusedInlineFilter(orgId, { refusedFields });
        return {
          deviceIds: [],
          warnings: [refusedFilterFieldsReason(refusedFields)],
          refusedGroups: NONE_REFUSED,
          filterRefused: true,
        };
      }

      // A group the filter includes or excludes decides its members too, so
      // each one is judged as a group target of this org. Any refusal, a group
      // not found included, refuses the whole filter.
      const referenced = [...collectGroupRefs(filter)];
      if (referenced.length > 0) {
        const { refusedGroups } = await resolveExecutionSafeGroupIds(referenced, { orgId, members: { scope: 'group' } });
        const refused = refusedGroups[0];
        if (refused) {
          auditRefusedInlineFilter(orgId, { refusedFields: refused.refusedFields, reason: refused.reason, causeGroupId: refused.causeGroupId });
          return { deviceIds: [], warnings: [warningForRefusedInlineFilter(refused)], refusedGroups: NONE_REFUSED, filterRefused: true };
        }
      }

      const result = await evaluateFilter(filter, {
        orgId,
        machineSoftwareOnly: true,
        ...(onlyDeviceId === undefined ? {} : { allowedDeviceIds: [onlyDeviceId] }),
      });
      return { deviceIds: [...new Set(result.deviceIds)], warnings: [], refusedGroups: NONE_REFUSED };
    }

    case 'all': {
      const orgDevices = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.orgId, orgId), onlyDevice));

      return { deviceIds: orgDevices.map((device) => device.id), warnings: [], refusedGroups: NONE_REFUSED };
    }

    default: {
      const _exhaustive: never = targetConfig.type;
      return { deviceIds: [], warnings: [], refusedGroups: NONE_REFUSED };
    }
  }
}

/**
 * Resolve deployment targets to org-scoped device IDs.
 *
 * Thin wrapper over `resolveDeploymentTargetsWithWarnings` that drops the
 * warnings — kept so existing (mostly background/dispatch) callers that only
 * need the device list don't have to change. Prefer the `*WithWarnings`
 * variant for anything human-facing.
 */
export async function resolveDeploymentTargets(
  options: ResolveTargetOptions,
): Promise<string[]> {
  const { deviceIds } = await resolveDeploymentTargetsWithWarnings(options);
  return deviceIds;
}

/**
 * Records a refused inline filter at most once per window
 * (`claimRefusalAuditWindow`). Everything else in the row is fixed, so two
 * refusals write different rows exactly when their org or details differ; the
 * key is built from the whole details object, with its keys and the refused
 * fields in a stable order.
 */
function auditRefusedInlineFilter(orgId: string, details: Record<string, unknown>): void {
  const action = 'deployment_target.filter_refused_agent_reported_fields';
  if (!claimRefusalAuditWindow([orgId, action, refusalDetailsKey(details)])) return;
  writeAuditEvent(requestLikeFromSnapshot({}), {
    orgId,
    action,
    resourceType: 'deployment_target',
    resourceId: null,
    result: 'success',
    actorType: 'system',
    details,
  });
}

/** `details` as [name, value] pairs sorted by name, `refusedFields` sorted, undefined values left out (as the stored row leaves them). */
function refusalDetailsKey(details: Record<string, unknown>): Array<[string, unknown]> {
  return Object.keys(details)
    .sort()
    .filter((name) => details[name] !== undefined)
    .map((name) => {
      const value = details[name];
      return [name, name === 'refusedFields' && Array.isArray(value) ? [...value].sort() : value];
    });
}

/**
 * A dynamic group's rules can match on agent-reported device attributes
 * (hostname, tags, custom fields, deviceRole, ...) — a device's own agent
 * reports the high-targeting-value subset of those (`filterEngine.ts`'s
 * field-provenance table). When such a group is used as an execution target
 * (script, policy, automation, patch or deployment run — every caller of
 * resolveDeploymentTargets), the device's own report would decide whether it
 * is in the group and receives whatever that group's assignment grants.
 *
 * Default-safe behavior: a group is judged by `deviceGroupTargetJudge.ts` on
 * its current rules, on every group those rules reference and on whether its
 * members are the ones its current definition explains. A refused group's
 * members are simply excluded from the resolved set, the same way a group
 * with no matching rows would be, and the refusal is audit-logged (against
 * the requested group, naming the group that decided it) plus surfaced as a
 * warning. A static group, a dynamic group whose rules key only on
 * server-controlled fields, or one that keys only on low-targeting-value
 * agent-reported facts (OS/hardware/metrics — tier 2, e.g. the docs' own
 * "Windows Servers with >90% disk" example) is unaffected. This does not
 * change group membership itself, or any non-execution read of a group
 * (views, reports, alert scoping all read device_group_memberships or
 * evaluate a filter directly, not through this resolver) — only whether the
 * group is honored as a deployment target.
 *
 * There is intentionally no opt-in override yet: refusing every
 * execution-refused-field group is the conservative default pending
 * further product design on what an audited per-group opt-in should look
 * like (recorded as a follow-up item).
 */
async function filterOutExecutionRefusedGroups(
  orgId: string,
  requestedGroupIds: string[],
  onlyDeviceId: string | undefined,
  scan: ExecutionTargetScan | undefined,
): Promise<{ groups: Array<{ groupId: string; deviceIds: string[] }>; refusedGroups: RefusedExecutionGroup[] }> {
  // The requested groups are judged within this org — a group id from another
  // org simply won't be found and is dropped, matching the pre-existing
  // behavior of this resolver. A group they reference that is not found
  // refuses the group that references it. A one-device resolution reads that
  // device's rows only; the groups are still judged whole.
  const read = await readExecutionGroupMembers(requestedGroupIds, {
    orgId,
    ...(scan ? { scan } : {}),
    ...(onlyDeviceId === undefined ? {} : { deviceIds: [onlyDeviceId] }),
  });
  const refusedGroups = read.refusedGroups.filter((group) => !isMissingRequestedGroup(group));

  auditRefusedExecutionGroups(orgId, 'device_group.execution_target_refused_agent_reported_fields', refusedGroups);

  return { groups: read.groups.map((group) => ({ groupId: group.groupId, deviceIds: group.deviceIds })), refusedGroups };
}
