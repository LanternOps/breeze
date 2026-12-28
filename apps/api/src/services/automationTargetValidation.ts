/**
 * #8598 — server-side validation of an automation's `conditions` when it is a
 * target config (`DeploymentTargetConfig`). `routes/automations.ts` accepts
 * `conditions: z.unknown()`, so before this an empty `groupIds`, a cross-org
 * id or a typo'd `type` all persisted. A typo is the dangerous one: the runtime
 * (`isDeploymentTargetConfig`) does not recognise the object and falls through
 * to "every device in the owner org".
 *
 * Passes untouched (no DB read): `undefined`, `null`, a legacy condition array,
 * and an empty object `{}` — all of which the runtime already treats as "no
 * target config", and none of which carry an id to check.
 *
 * Partner-wide automations (orgId NULL) may not use `devices`, or `groups`
 * naming an organization's group: such an id lives in exactly one org, so the
 * target would silently match one org of the many the automation fans out to.
 * They may name groups of their own partner (`org_id` NULL, `partner_id` the
 * automation's), which the runtime resolves across its owner orgs from stored
 * membership. Any other id (another partner's group, or one that does not
 * exist) answers `PARTNER_GROUP_TARGET_UNSUPPORTED`. `all` and `filter` fan
 * out per org and stay allowed.
 *
 * Org-owned automations keep refusing partner groups.
 *
 * Once the owner check passes, a `groups` target is judged by the save rule
 * (`groupTargetSaveRule.ts`): a group the execution-target judge refuses for a
 * broken definition answers `GROUP_TARGET_BROKEN`; a group refused only for
 * device-reported fields passes, and the result carries the warning.
 *
 * Runs in the caller's DB context, except the partner-group read, which is
 * pinned to the automation's partner (`findPartnerOwnedGroupIdsOfPartner`). A
 * missing id and an id of another org or partner get the same message, so the
 * response does not reveal whether it exists.
 */
import { and, inArray, isNotNull } from 'drizzle-orm';
import { ERROR_CODES, automationTargetConfigSchema } from '@breeze/shared';
import { db } from '../db';
import {
  findPartnerOwnedGroupIds,
  findPartnerOwnedGroupIdsOfPartner,
  partnerGroupTargetRefusal,
} from './deviceGroupOwnership';
import { deviceGroups, devices } from '../db/schema';
import { checkGroupTargetsForSave } from './groupTargetSaveRule';
import type { RefusalCaller } from './groupRefusalDisclosure';

export type AutomationTargetValidationResult =
  /** `warnings`: present when a target group runs on no device until its rule changes. */
  | { ok: true; warnings?: string[] }
  | {
    ok: false;
    error: string;
    code:
      | 'INVALID_TARGET'
      | typeof ERROR_CODES.FILTER_TOO_LARGE
      | typeof ERROR_CODES.GROUP_TARGET_BROKEN
      | ReturnType<typeof partnerGroupTargetRefusal>['code'];
    groupIds?: string[];
    deviceIds?: string[];
  };

/** The save rule over a `groups` target whose owner check passed. */
async function judgeGroupsTarget(groupIds: string[], orgId: string | null, caller: RefusalCaller): Promise<AutomationTargetValidationResult> {
  const check = await checkGroupTargetsForSave(groupIds, orgId ? { orgId } : {}, caller);
  if (!check.ok) return { ok: false, error: check.body.error, code: check.body.code, groupIds: check.body.groupIds };
  return check.warnings.length > 0 ? { ok: true, warnings: check.warnings } : { ok: true };
}

export const PARTNER_WIDE_ID_TARGET_ERROR =
  'Partner-wide automations cannot target specific devices or an organization\'s device groups, because each belongs to a single organization. Use one of the partner\'s device groups, "all devices" or a filter target instead.';

/** A partner-wide automation's group id that is not one of its partner's groups (and not a visible organization group). */
function notPartnerGroupRefusal(ids: string[]): AutomationTargetValidationResult {
  return {
    ok: false,
    error: `Device group(s) not found among this partner's device groups: ${ids.join(', ')}`,
    code: ERROR_CODES.PARTNER_GROUP_TARGET_UNSUPPORTED,
    groupIds: ids,
  };
}

/**
 * The owner check for a partner-wide `groups` target: every id must name a
 * group of the automation's partner. The partner-group read is pinned to that
 * partner, so another partner's group is not found, exactly like an unknown id.
 */
async function validatePartnerWideGroupsTarget(
  partnerId: string | null,
  groupIds: string[],
  caller: RefusalCaller,
): Promise<AutomationTargetValidationResult> {
  if (!partnerId) return invalid(PARTNER_WIDE_ID_TARGET_ERROR);
  // Lowercase, as the database returns ids, so an owned id in uppercase hex matches.
  const requested = [...new Set(groupIds.map((id) => id.toLowerCase()))];
  const own = new Set(await findPartnerOwnedGroupIdsOfPartner(requested, partnerId));
  const others = requested.filter((id) => !own.has(id));
  if (others.length === 0) return judgeGroupsTarget(requested, null, caller);

  // An organization group the caller can see keeps today's refusal and steer.
  const orgGroups = await db
    .select({ id: deviceGroups.id, orgId: deviceGroups.orgId })
    .from(deviceGroups)
    .where(and(inArray(deviceGroups.id, others), isNotNull(deviceGroups.orgId)));
  const orgGroupIds = new Set(orgGroups.map((row) => row.id));
  if (orgGroupIds.size > 0) {
    return invalid(PARTNER_WIDE_ID_TARGET_ERROR, { groupIds: others.filter((id) => orgGroupIds.has(id)) });
  }
  return notPartnerGroupRefusal(others);
}

function invalid(error: string, extra: { groupIds?: string[]; deviceIds?: string[] } = {}): AutomationTargetValidationResult {
  return { ok: false, error, code: 'INVALID_TARGET', ...extra };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idsOutsideOwnerOrg(requested: string[], rows: { id: string; orgId: string | null }[], ownerOrgId: string): string[] {
  const orgById = new Map(rows.map((row) => [row.id, row.orgId]));
  return [...new Set(requested)].filter((id) => orgById.get(id) !== ownerOrgId);
}

export async function validateAutomationTargetConditions(input: {
  owner: { orgId: string | null; partnerId: string | null };
  conditions: unknown;
  /** Who saves: narrows what a refusal says about a referenced group (`groupRefusalDisclosure.ts`). */
  caller: RefusalCaller;
}): Promise<AutomationTargetValidationResult> {
  const { owner, conditions, caller } = input;

  if (conditions === undefined || conditions === null || Array.isArray(conditions)) return { ok: true };
  if (!isPlainObject(conditions)) {
    return invalid('Automation conditions must be a target configuration object or a condition list');
  }
  if (Object.keys(conditions).length === 0) return { ok: true };

  const parsed = automationTargetConfigSchema.safeParse(conditions);
  if (!parsed.success) {
    // A filter over the limits is named first, with its own message and code.
    const tooLarge = parsed.error.issues.find(
      (i) => i.code === 'custom' && (i.params as { code?: unknown } | undefined)?.code === ERROR_CODES.FILTER_TOO_LARGE,
    );
    const issue = tooLarge ?? parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    const error = `Invalid automation target: ${where}${issue?.message ?? 'unrecognised target configuration'}`;
    return tooLarge ? { ok: false, error, code: ERROR_CODES.FILTER_TOO_LARGE } : invalid(error);
  }
  const target = parsed.data;

  if (target.type !== 'groups' && target.type !== 'devices') return { ok: true };

  if (target.type === 'groups' && !owner.orgId) {
    return validatePartnerWideGroupsTarget(owner.partnerId, target.groupIds ?? [], caller);
  }

  if (target.type === 'groups') {
    const partnerGroupIds = await findPartnerOwnedGroupIds(target.groupIds ?? []);
    if (partnerGroupIds.length > 0) return { ok: false, ...partnerGroupTargetRefusal(partnerGroupIds) };
  }

  if (!owner.orgId) return invalid(PARTNER_WIDE_ID_TARGET_ERROR);

  if (target.type === 'groups') {
    const requested = target.groupIds ?? [];
    const rows = await db
      .select({ id: deviceGroups.id, orgId: deviceGroups.orgId })
      .from(deviceGroups)
      .where(inArray(deviceGroups.id, requested));
    const bad = idsOutsideOwnerOrg(requested, rows, owner.orgId);
    if (bad.length > 0) {
      return invalid(`Device group(s) not found in this automation's organization: ${bad.join(', ')}`, { groupIds: bad });
    }
    return judgeGroupsTarget(requested, owner.orgId, caller);
  }

  const requested = target.deviceIds ?? [];
  const rows = await db
    .select({ id: devices.id, orgId: devices.orgId })
    .from(devices)
    .where(inArray(devices.id, requested));
  const bad = idsOutsideOwnerOrg(requested, rows, owner.orgId);
  if (bad.length > 0) {
    return invalid(`Device(s) not found in this automation's organization: ${bad.join(', ')}`, { deviceIds: bad });
  }
  return { ok: true };
}
