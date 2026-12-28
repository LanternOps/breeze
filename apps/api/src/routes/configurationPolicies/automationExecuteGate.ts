import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import {
  automationSettingsActOnDevices,
  isEnabledDeviceActingAutomationItem,
} from '../../services/automationDeviceActing';
import {
  automationItemName,
  automationItemTriggerSignature,
  matchLiveAutomationItems,
} from '../../services/configPolicyAutomationTriggers';

/**
 * Authorization for an `automation` feature-link settings write (Strix finding
 * on #13626).
 *
 * A policy automation that runs a script, runs a command or deploys software
 * acts on every device the policy reaches, on a schedule or an event, with no
 * per-run human in the loop. Saving one therefore needs the same grant as the
 * sibling device-acting links (HP CMSL warranty, auto-quarantine, security
 * agents, vendor updates): devices:execute plus a session that satisfies MFA.
 *
 * Compared with the link stored before the write, like the vendor-updates gate
 * (`armsBeyond`): only a write that makes devices do something they were not
 * already doing is gated. Concretely, the write is gated when the result holds
 * an ENABLED automation with a device-acting action whose execution signature
 * (its triggers, in both the legacy fields and the trigger list, its quiet
 * period, on-failure and the whole action list) is not already present,
 * enabled, in the stored link. So:
 *  - adding a device-acting action, or changing any action of an automation
 *    that has one, is gated;
 *  - changing the schedule, timezone, trigger, trigger list, event, quiet
 *    period or on-failure of an automation that has one is gated (it changes
 *    when or how often commands run);
 *  - enabling a disabled automation that has one is gated;
 *  - renaming or reordering one, editing an automation with no device-acting
 *    action, disabling one or removing one is not gated (removal and disabling
 *    are the fail-safe direction).
 * The name and sort order are not part of the signature: neither changes what
 * runs. A stored link whose actions no longer normalize matches nothing, so
 * the write is compared with nothing (fails closed).
 *
 * The link write is one door. Which devices a stored automation reaches is
 * set by the policy's assignments, its status and its parent, so every write
 * that widens that reach is a second door to the same capability (Strix
 * finding, round 2). Those doors ask `policyRunsDeviceActingAutomation` (or
 * `automationOverrideDeleteActsBeyond` for reverting to the parent's link)
 * and demand the same grant through `checkAutomationReachAllowed`:
 *  - adding an assignment, or editing its priority or filters
 *    (`assignmentGates.checkAddArming`, single POST and staged Apply);
 *  - creating a child, or copying a policy under a parent, whose parent runs one;
 *  - setting status active on a policy that runs one;
 *  - deleting an own automation link whose revert to the parent's acts beyond it;
 *  - the assistant's versions of the assignment, activation and delete writes.
 * Removing an assignment, deactivating, and anything else that only narrows
 * reach stay ungated, like the sibling gates (`oemUpdatesGate.ts`).
 */

export {
  DEVICE_ACTING_AUTOMATION_ACTION_TYPES,
  automationSettingsActOnDevices,
} from '../../services/automationDeviceActing';

export const AUTOMATION_EXECUTE_REQUIRED_CODE = 'AUTOMATION_EXECUTE_REQUIRED';
export const AUTOMATION_EXECUTE_REQUIRED_MESSAGE =
  'Automations that run scripts or commands or deploy software act on every device this policy reaches, so adding or changing them requires the devices:execute permission. You can still rename, disable or remove them, and edit automations that only notify or raise alerts.';
/** The same refusal, worded for the doors that widen reach rather than edit the automation. */
export const AUTOMATION_REACH_EXECUTE_REQUIRED_MESSAGE =
  'This policy has automations that run scripts or commands or deploy software. Assigning it, changing an assignment\'s priority or filters, activating it, or making a policy take on those automations from its parent puts them on more devices, so it requires the devices:execute permission. Removing an assignment or deactivating the policy does not.';

export type AutomationExecuteGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Canonical JSON with sorted keys and `undefined` dropped, so equal values compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (!isRecord(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) {
      if (v[key] !== undefined) sorted[key] = v[key];
    }
    return sorted;
  });
}

const UNMATCHABLE = Symbol('unmatchable');

type LinkLike = { featureType: string; inlineSettings?: unknown };
export type AutomationPolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<LinkLike> | null;
  /** The parent as loaded: null or absent while `parentPolicyId` is set means it could not be read. */
  parentPolicy?: { featureLinks?: ReadonlyArray<LinkLike> | null } | null;
};

/** Marks a parent that is set but could not be loaded. */
const UNRESOLVED_PARENT = Symbol('automation_unresolved_parent');

function automationLinks(links: ReadonlyArray<LinkLike> | null | undefined): LinkLike[] {
  return (links ?? []).filter((link) => link.featureType === 'automation');
}

/** The parent's automation links a policy inherits, [] with no parent, or UNRESOLVED_PARENT. */
function inheritedAutomationLinks(policy: AutomationPolicyLike): LinkLike[] | typeof UNRESOLVED_PARENT {
  if (!policy.parentPolicyId) return [];
  if (!policy.parentPolicy) return UNRESOLVED_PARENT;
  return automationLinks(policy.parentPolicy.featureLinks);
}

/**
 * True when the automation link IN EFFECT on a policy holds an enabled
 * device-acting automation: its own link, else the one it inherits whole (as
 * config_policy_effective_feature_links resolves it, and as the worker reads
 * it). A parent that is set but could not be read fails CLOSED: "can't tell"
 * must not read as "no parent".
 */
export function policyRunsDeviceActingAutomation(policy: AutomationPolicyLike): boolean {
  const own = automationLinks(policy.featureLinks);
  const links = own.length > 0 ? own : inheritedAutomationLinks(policy);
  if (links === UNRESOLVED_PARENT) return true;
  return links.some((link) => automationSettingsActOnDevices(link.inlineSettings));
}

/**
 * Deleting a policy's own automation link reverts it to its parent's. True when
 * that revert has the policy's devices run a device-acting automation the
 * deleted override did not, compared as a link write would compare it. An
 * unreadable parent fails closed; with no parent the revert is to nothing.
 */
export async function automationOverrideDeleteActsBeyond(policy: AutomationPolicyLike): Promise<boolean> {
  const inherited = inheritedAutomationLinks(policy);
  if (inherited === UNRESOLVED_PARENT) return true;
  const own = automationLinks(policy.featureLinks);
  // One automation link per policy (unique per feature type); several are
  // compared as one list so a second never escapes the comparison.
  const items = (links: LinkLike[]) => ({
    items: links.flatMap((link) => (isRecord(link.inlineSettings) && Array.isArray(link.inlineSettings.items) ? link.inlineSettings.items : [])),
  });
  return actsOnDevicesBeyond(items(own), items(inherited));
}

/**
 * The execution signature of each enabled automation in `settings` that has a
 * device-acting action. Defaults follow the write path's decomposition
 * (configurationPolicy.ts), which is what the runtime reads. An item whose
 * actions do not normalize gets UNMATCHABLE: it can never equal a stored one.
 */
async function deviceActingSignatures(settings: unknown): Promise<Array<string | typeof UNMATCHABLE>> {
  if (!isRecord(settings) || !Array.isArray(settings.items)) return [];
  let runtime: typeof import('../../services/automationRuntime') | undefined;
  const signatures: Array<string | typeof UNMATCHABLE> = [];
  for (const item of settings.items) {
    if (!isEnabledDeviceActingAutomationItem(item)) continue;
    const rawActions = item.actions as unknown[];
    // Lazy, as configurationPolicy.ts does, and only once a device-acting item
    // is found: the runtime module pulls in the command queue and dispatchers.
    runtime ??= await import('../../services/automationRuntime');
    let actions: unknown;
    try {
      actions = runtime.normalizeAutomationActions(rawActions);
    } catch (error) {
      // Only a validation failure is "unmatchable"; anything else is a bug and surfaces as one.
      if (!(error instanceof runtime.AutomationValidationError)) throw error;
      signatures.push(UNMATCHABLE);
      continue;
    }
    // When it runs: the legacy trigger fields and the trigger list (#13837),
    // as sent, so a change to either is a change; a `triggers` value that is
    // not a list of schedules and events matches nothing.
    const triggers = automationItemTriggerSignature(item);
    if (!triggers) {
      signatures.push(UNMATCHABLE);
      continue;
    }
    signatures.push(canonical({
      ...triggers,
      onFailure: item.onFailure === 'continue' || item.onFailure === 'notify' ? item.onFailure : 'stop',
      actions,
    }));
  }
  return signatures;
}

/**
 * `next` with the quiet period the save keeps for an item that does not send
 * one: the value of the stored item it is (matchLiveAutomationItems). An item
 * the save stores as a new one is left without, and gets the default.
 */
function withKeptQuietPeriods(previous: unknown, next: unknown): unknown {
  if (!isRecord(previous) || !Array.isArray(previous.items) || !isRecord(next) || !Array.isArray(next.items)) return next;
  const stored = previous.items.flatMap((item, index) => (
    isRecord(item) && typeof item.itemKey === 'string'
      ? [{ itemKey: item.itemKey, name: automationItemName(item, index), quietPeriodMinutes: item.quietPeriodMinutes }]
      : []
  ));
  const matched = matchLiveAutomationItems(
    next.items.map((item, index) => {
      const row = isRecord(item) ? item : {};
      return { itemKey: row.itemKey, name: automationItemName(row, index) };
    }),
    stored,
  );
  const items = next.items.map((item, index) => {
    if (!isRecord(item) || item.quietPeriodMinutes !== undefined) return item;
    const kept = stored.find((row) => row.itemKey === matched[index])?.quietPeriodMinutes;
    return kept === undefined ? item : { ...item, quietPeriodMinutes: kept };
  });
  return { ...next, items };
}

/**
 * True when saving `next` over `previous` makes devices do something the
 * stored link did not already have them do (see the module comment). Each
 * stored automation can vouch for one saved automation only, so duplicating a
 * device-acting automation is gated too.
 */
export async function automationWriteActsOnDevicesBeyond(previous: unknown, next: unknown): Promise<boolean> {
  return actsOnDevicesBeyond(previous, withKeptQuietPeriods(previous, next));
}

/** The comparison itself, of two settings taken as they are. */
async function actsOnDevicesBeyond(previous: unknown, next: unknown): Promise<boolean> {
  const stored = new Map<string, number>();
  for (const signature of await deviceActingSignatures(previous)) {
    if (signature === UNMATCHABLE) continue;
    stored.set(signature, (stored.get(signature) ?? 0) + 1);
  }
  for (const signature of await deviceActingSignatures(next)) {
    if (signature === UNMATCHABLE) return true;
    const count = stored.get(signature) ?? 0;
    if (count === 0) return true;
    stored.set(signature, count - 1);
  }
  return false;
}

/** devices:execute plus a session that satisfies MFA. Fails closed when permissions were not resolved. */
export function checkAutomationExecuteAllowed(
  auth: Pick<AuthContext, 'token'>,
  perms: UserPermissions | undefined,
  message: string = AUTOMATION_EXECUTE_REQUIRED_MESSAGE,
): AutomationExecuteGateResult {
  // Every route behind requireConfigPolicyWrite has permissions resolved, so
  // `undefined` means the middleware chain changed shape: deny.
  if (
    !perms
    || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)
  ) {
    return {
      allowed: false,
      body: { error: message, code: AUTOMATION_EXECUTE_REQUIRED_CODE },
    };
  }
  // A belt to the route-level requireMfa(), as in the sibling gates: the helper
  // states the whole requirement and stays correct if a route is reshaped.
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

/**
 * The gate for a feature-link POST (`previous` null) or PATCH (`previous` = the
 * stored link's settings). A write that acts on no new device work passes
 * without reading permissions.
 */
export async function checkAutomationLinkWrite(
  auth: Pick<AuthContext, 'token'>,
  perms: UserPermissions | undefined,
  previous: unknown,
  next: unknown,
): Promise<AutomationExecuteGateResult> {
  if (!(await automationWriteActsOnDevicesBeyond(previous, next))) return { allowed: true };
  return checkAutomationExecuteAllowed(auth, perms);
}

/**
 * The grant for a write that widens which devices a policy's device-acting
 * automation reaches (see the module comment): the same devices:execute plus
 * MFA, the same codes, worded for that door.
 */
export function checkAutomationReachAllowed(
  auth: Pick<AuthContext, 'token'>,
  perms: UserPermissions | undefined,
): AutomationExecuteGateResult {
  return checkAutomationExecuteAllowed(auth, perms, AUTOMATION_REACH_EXECUTE_REQUIRED_MESSAGE);
}
