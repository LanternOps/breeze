/**
 * Removal arming, the pure decision (#8959 W4a). A policy uninstalls software
 * by itself in two ways: `autoRemove` on a denying rule ("keep removing") for
 * that title, and `remediationOptions.autoUninstall` for every title a
 * blocklist names, or an allowlist denies or does not name. The denying rules
 * are `software` on a blocklist and `denied` on an allowlist. A write that makes a policy
 * uninstall more than before needs devices.execute and MFA
 * (softwarePolicyAuthorization.ts asserts it). Imports nothing that reaches the
 * database, so the AI tools can decide before loading the permission lookup.
 */
import { ERROR_CODES, SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS, SOFTWARE_RULE_LISTS, type SoftwareRuleList } from '@breeze/shared';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_CODE, PROTECTED_SOFTWARE_TITLE_MESSAGE } from './softwareProtectedTitles';
import { matchesRuleName } from './softwareRuleNameMatch';
import { compareSoftwareVersions } from './softwarePolicyVersionCompare';
import { readRuleList, rulesCanMeet, softwareRuleIdentity, type StoredRule } from './softwarePolicyRuleLists';

/**
 * A policy write is conditional on the approval generation of the row its
 * gates judged; when that row has changed since, nothing is saved.
 */
export const SOFTWARE_POLICY_CHANGED_MESSAGE = 'This policy changed while you were editing it. Reload and try again.';
export const SOFTWARE_POLICY_CHANGED_CODE = 'SOFTWARE_POLICY_CHANGED' as const;

export const ARM_REMOVE_EXECUTE_DENIED_MESSAGE =
  'This change makes the policy uninstall more software from managed devices automatically (autoRemove on a blocklist '
  + 'rule, or remediationOptions.autoUninstall for everything a blocklist names or an allowlist does not), so it '
  + 'requires the devices.execute permission, the same permission as removing software from devices.';

/**
 * A policy's state as far as removal of its titles reads it.
 * `remediationOptions` is required: it holds the list-wide automatic
 * uninstall option, so a caller loads it together with the rules.
 */
export type SoftwarePolicyRemovalState = {
  mode: string | null | undefined;
  enforceMode: boolean | null | undefined;
  isActive?: boolean | null;
  rules: unknown;
  remediationOptions: unknown;
};

/** The subset of a policy write that can change removal arming; an absent field keeps its stored value. */
export type SoftwarePolicyRemovalArmingPatch = {
  mode?: string | null;
  enforceMode?: boolean | null;
  isActive?: boolean | null;
  rules?: unknown;
  /** Replaces the stored options as a whole, as the writes do. */
  remediationOptions?: unknown;
};

const lowerText = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Nothing is uninstalled unless the policy is active with enforcement on. */
function mayArm(state: SoftwarePolicyRemovalState): boolean {
  return state.enforceMode === true && state.isActive !== false;
}

/** The option for every title of the policy; absent or any other value means off, as the compliance worker reads it. */
function uninstallsListWide(state: SoftwarePolicyRemovalState): boolean {
  const options = state.remediationOptions;
  return !!options && typeof options === 'object' && (options as Record<string, unknown>).autoUninstall === true;
}

function allowsUnknown(rules: unknown): boolean {
  return !!rules && typeof rules === 'object' && (rules as Record<string, unknown>).allowUnknown === true;
}

/** Hours between a finding and its uninstall. Not set means no wait (the compliance worker reads it from here). */
export function readRemovalGracePeriodHours(remediationOptions: unknown): number {
  const value = remediationOptions && typeof remediationOptions === 'object'
    ? (remediationOptions as Record<string, unknown>).gracePeriod
    : undefined;
  return typeof value === 'number'
    ? Math.max(0, Math.min(24 * 90, Math.floor(value)))
    : SOFTWARE_POLICY_UNSET_GRACE_PERIOD_HOURS;
}

/** The state a write leaves: each field of the patch, else the stored one. A new policy is active. */
function resultingState(
  stored: SoftwarePolicyRemovalState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
): SoftwarePolicyRemovalState {
  return {
    mode: patch.mode !== undefined ? patch.mode : stored?.mode,
    enforceMode: patch.enforceMode !== undefined ? patch.enforceMode : stored?.enforceMode,
    isActive: patch.isActive !== undefined ? patch.isActive : (stored ? stored.isActive : true),
    rules: patch.rules !== undefined ? patch.rules : stored?.rules,
    remediationOptions: patch.remediationOptions !== undefined ? patch.remediationOptions : stored?.remediationOptions,
  };
}

/** The list whose rules remove what they name, by mode. An audit policy removes nothing. */
function removingRules(state: SoftwarePolicyRemovalState): StoredRule[] {
  if (state.mode === 'blocklist') return readRuleList(state.rules, 'software');
  return state.mode === 'allowlist' ? readRuleList(state.rules, 'denied') : [];
}

/**
 * The rules whose titles a policy state removes (#14736): on an active,
 * enforced policy, each denying rule with `autoRemove`, and every denying rule
 * while the list-wide automatic uninstall option is on. `allowUnknown` does not
 * matter here: a denied title is removed from an open allowlist too. What a
 * strict allowlist removes because no rule names it is not among them
 * (uninstallsUnnamedSoftware).
 */
export function rulesArmedForRemoval(state: SoftwarePolicyRemovalState): StoredRule[] {
  if (!mayArm(state)) return [];
  const listWide = uninstallsListWide(state);
  return removingRules(state).filter((rule) => listWide || rule.autoRemove === true);
}

/** An active, enforced allowlist with the list-wide option on that does not allow unknown software: it removes every title that no allow rule covers. */
export function uninstallsUnnamedSoftware(state: SoftwarePolicyRemovalState): boolean {
  return state.mode === 'allowlist' && mayArm(state) && uninstallsListWide(state) && !allowsUnknown(state.rules);
}

/** The one definition of "this policy uninstalls software by itself": it has a rule armed for removal, or removes what it does not name. */
export function policyUninstallsByItself(state: SoftwarePolicyRemovalState): boolean {
  return uninstallsUnnamedSoftware(state) || rulesArmedForRemoval(state).length > 0;
}

/**
 * True when `wide` matches every title that `narrow` matches (the match of
 * softwarePolicyService.matchesSoftwareRule). A wildcard name matched against
 * the other rule's name as text answers it for names: the text's own `*` can
 * only be taken up by a wildcard.
 */
function ruleCovers(wide: Record<string, unknown>, narrow: Record<string, unknown>): boolean {
  const wideName = text(wide.name).trim();
  const narrowName = text(narrow.name).trim();
  const exact = wide.literalName === true || !wideName.includes('*');
  if (exact && narrow.literalName !== true && narrowName.includes('*')) return false;
  if (!matchesRuleName(wideName, narrowName, { literal: exact })) return false;
  if (lowerText(wide.vendor) && lowerText(wide.vendor) !== lowerText(narrow.vendor)) return false;
  const [wideCatalog, wideMin, wideMax] = [wide.catalogId, wide.minVersion, wide.maxVersion].map((value) => text(value).trim());
  const [catalog, min, max] = [narrow.catalogId, narrow.minVersion, narrow.maxVersion].map((value) => text(value).trim());
  if (wideCatalog && wideCatalog !== catalog) return false;
  if (wideMin && (!min || compareSoftwareVersions(min, wideMin) < 0)) return false;
  if (wideMax && (!max || compareSoftwareVersions(max, wideMax) > 0)) return false;
  return true;
}

/**
 * True when a save stops removing some rule's titles (#14736): a rule the
 * stored state armed for removal is not armed, with the same match, in the
 * saved state. Decides whether the save may have queued uninstalls to cancel;
 * disarmedUninstallNames says which.
 */
export function disarmsRemoval(before: SoftwarePolicyRemovalState, after: SoftwarePolicyRemovalState): boolean {
  const armedBefore = rulesArmedForRemoval(before);
  if (armedBefore.length === 0) return false;
  const armedAfter = new Set(rulesArmedForRemoval(after).map(softwareRuleIdentity));
  return armedBefore.some((rule) => !armedAfter.has(softwareRuleIdentity(rule)));
}

/**
 * True when an allowlist removes a title that it did not remove before, or may.
 * Before, it removed what an armed denial covers and, if it removed unnamed
 * software, what no allow rule covers.
 */
function allowlistRemovesMore(before: SoftwarePolicyRemovalState, after: SoftwarePolicyRemovalState): boolean {
  const removedUnnamed = uninstallsUnnamedSoftware(before);
  const allowedBefore = readRuleList(before.rules, 'software');
  const deniedBefore = rulesArmedForRemoval(before);
  if (uninstallsUnnamedSoftware(after)) {
    if (!removedUnnamed) return true;
    // Each title that was allowed is still allowed, or was denied anyway.
    const covering = [...readRuleList(after.rules, 'software'), ...deniedBefore];
    if (allowedBefore.some((rule) => !covering.some((next) => ruleCovers(next, rule)))) return true;
  }
  return rulesArmedForRemoval(after).some((denial) =>
    !deniedBefore.some((known) => ruleCovers(known, denial))
    && !(removedUnnamed && !allowedBefore.some((rule) => rulesCanMeet(denial, rule))));
}

/**
 * True when the write takes away, or disarms, a denial whose titles still wait
 * and an older rule removes some of them sooner (#15435). Each title waits from
 * its own denial's `since`; the older rule waits from an earlier one. A denial
 * without `since` has no wait of its own to lose.
 */
function endsWaitSooner(before: SoftwarePolicyRemovalState, after: SoftwarePolicyRemovalState, now: Date): boolean {
  const graceBefore = readRemovalGracePeriodHours(before.remediationOptions) * 3_600_000;
  if (graceBefore === 0) return false;
  const graceAfter = readRemovalGracePeriodHours(after.remediationOptions) * 3_600_000;
  // A damaged time counts as now in softwareRemovalWait, so it never counts as over here.
  const startOf = (rule: StoredRule): number => {
    if (rule.since === undefined || rule.since === null) return -Infinity;
    const time = typeof rule.since === 'string' ? Date.parse(rule.since) : NaN;
    return Number.isNaN(time) ? Infinity : time;
  };
  const armedAfter = rulesArmedForRemoval(after);
  const kept = new Set(armedAfter.map(softwareRuleIdentity));
  const allowed = readRuleList(after.rules, 'software');
  return rulesArmedForRemoval(before).some((rule) => {
    const due = startOf(rule) + graceBefore;
    if (due <= now.getTime() || kept.has(softwareRuleIdentity(rule))) return false;
    if (armedAfter.some((other) => startOf(other) + graceAfter >= due && ruleCovers(other, rule))) return false;
    return armedAfter.some((other) => startOf(other) + graceAfter < due && rulesCanMeet(other, rule))
      || (uninstallsUnnamedSoftware(after) && !allowed.some((other) => ruleCovers(other, rule)));
  });
}

/**
 * True when the write makes the policy uninstall more by itself than the
 * stored policy does (`stored` is null on create), so it needs devices.execute
 * and MFA:
 *  - it uninstalls by itself from now on (policyUninstallsByItself);
 *  - it changes mode and still does;
 *  - its grace period gets shorter;
 *  - it ends the wait of a denial whose titles another rule of the policy
 *    removes sooner (endsWaitSooner);
 *  - a blocklist has an armed rule that was not armed with the same match: one
 *    added, flagged, or changed in what it matches (also when the new match is
 *    narrower);
 *  - an allowlist has an armed denial of a title that it may not have removed
 *    before, starts to remove unnamed software, or, where it does, no longer
 *    covers a rule it had: one taken away or narrowed.
 * A save that leaves such a policy as it was, or that makes it uninstall less,
 * needs nothing.
 */
export function willBeArmedForRemoval(
  stored: SoftwarePolicyRemovalState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
  now: Date = new Date(),
): boolean {
  const resulting = resultingState(stored, patch);
  if (!policyUninstallsByItself(resulting)) return false;
  if (!stored || !policyUninstallsByItself(stored) || stored.mode !== resulting.mode) return true;
  if (readRemovalGracePeriodHours(resulting.remediationOptions) < readRemovalGracePeriodHours(stored.remediationOptions)) {
    return true;
  }
  if (endsWaitSooner(stored, resulting, now)) return true;
  if (resulting.mode === 'allowlist') return allowlistRemovesMore(stored, resulting);
  const before = new Set(rulesArmedForRemoval(stored).map(softwareRuleIdentity));
  return rulesArmedForRemoval(resulting).some((rule) => !before.has(softwareRuleIdentity(rule)));
}

/**
 * An allowlist with enforcement and automatic uninstall on that has no software
 * rule and does not allow unknown software: every application counts as a
 * violation. A rule with a blank name is none, as the rule normalizer reads it,
 * and denied titles keep nothing, so a list with only those counts as well.
 */
function uninstallsEverySoftware(state: SoftwarePolicyRemovalState): boolean {
  return state.mode === 'allowlist'
    && state.enforceMode === true
    && uninstallsListWide(state)
    && !allowsUnknown(state.rules)
    && !readRuleList(state.rules, 'software').some((rule) => text(rule.name).trim() !== '');
}

/**
 * Refuses a write that leaves a policy in that state (`stored` is null on
 * create), whichever field brings it there, and one that sets such a policy
 * active. Any other write to a policy already in that state is accepted.
 */
export function emptyAllowlistRefusal(
  stored: SoftwarePolicyRemovalState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
): { error: string; code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY'; field: 'remediationOptions.autoUninstall' } | null {
  const resulting = resultingState(stored, patch);
  if (!uninstallsEverySoftware(resulting)) return null;
  const activates = stored?.isActive === false && resulting.isActive !== false;
  if (stored && uninstallsEverySoftware(stored) && !activates) return null;
  return {
    error: 'An allowlist without software rules that does not allow unknown software cannot have automatic uninstall on. '
      + 'Add or keep a software rule, allow unknown software, or turn automatic uninstall off.',
    code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY',
    field: 'remediationOptions.autoUninstall',
  };
}

/** The rule lists a save names; one that is no array counts as left out. */
type GivenRuleLists = Partial<Record<SoftwareRuleList, unknown>>;

type CarriedListRefusal = { error: string; code: 'SOFTWARE_LIST_REQUIRED_FOR_MODE' };

/**
 * A policy that holds `approved` or `denied` changes its mode only in a save
 * that sends each list it has: none of them means the same in another mode.
 */
export function carriedRuleListsRefusal(
  stored: { mode: string; rules: unknown },
  mode: unknown,
  given: GivenRuleLists | undefined,
): CarriedListRefusal | null {
  if (typeof mode !== 'string' || mode === stored.mode) return null;
  const held = SOFTWARE_RULE_LISTS.filter((list) => readRuleList(stored.rules, list).length > 0);
  if (!held.some((list) => list !== 'software')) return null;
  const missing = held.filter((list) => !Array.isArray(given?.[list]));
  if (missing.length === 0) return null;
  return {
    error: `The stored lists were made for ${stored.mode} mode. To change to ${mode} mode, read the policy and send every list `
      + `it has in the same request (an empty list clears one). Missing: ${missing.join(', ')}.`,
    code: ERROR_CODES.SOFTWARE_LIST_REQUIRED_FOR_MODE,
  };
}

/**
 * A software list is what an allowlist keeps and what a blocklist or audit
 * policy finds. For a caller that shows nobody the stored list (the
 * assistant's tools): changing the mode to or from allowlist needs the list
 * for the new mode, so the stored one never turns into its opposite unseen.
 * Any change of mode needs every list of a policy with `approved` or `denied`.
 */
export function carriedSoftwareListRefusal(
  stored: { mode: string; rules: unknown },
  mode: unknown,
  given: GivenRuleLists | undefined,
): CarriedListRefusal | null {
  const carried = carriedRuleListsRefusal(stored, mode, given);
  if (carried) return carried;
  if (Array.isArray(given?.software) || typeof mode !== 'string') return null;
  if ((stored.mode === 'allowlist') === (mode === 'allowlist')) return null;
  if (readRuleList(stored.rules, 'software').length === 0) return null;
  return {
    error: `The stored software list was made for ${stored.mode} mode and would mean the opposite in ${mode} mode. `
      + 'Read the policy, and send the software list for the new mode in the same call.',
    code: ERROR_CODES.SOFTWARE_LIST_REQUIRED_FOR_MODE,
  };
}

/**
 * A rule that names the Breeze agent or Breeze Assist can never carry
 * `autoRemove`: the command queue refuses every uninstall of them, so the flag
 * could only fail. Refused up front with the queue's message and code.
 * `lists`: the lists a save gives, for a caller that must not refuse a change
 * for a rule that is stored already.
 */
export function protectedAutoRemoveRefusal(
  rules: unknown,
  lists: readonly SoftwareRuleList[] = SOFTWARE_RULE_LISTS,
): { error: string; code: typeof PROTECTED_SOFTWARE_TITLE_CODE } | null {
  const hit = lists.flatMap((list) => readRuleList(rules, list)).some(
    (rule) => rule.autoRemove === true && typeof rule.name === 'string' && isProtectedSoftwareTitle(rule.name),
  );
  return hit ? { error: PROTECTED_SOFTWARE_TITLE_MESSAGE, code: PROTECTED_SOFTWARE_TITLE_CODE } : null;
}
