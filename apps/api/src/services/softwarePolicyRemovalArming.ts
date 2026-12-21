/**
 * Removal arming, the pure decision (#8959 W4a). `autoRemove` on a blocklist
 * rule ("keep removing") uninstalls that title from every device the list
 * governs, so arming it needs devices.execute and MFA
 * (softwarePolicyAuthorization.ts asserts it). Imports nothing that reaches the
 * database, so the AI tools can decide before loading the permission lookup.
 */
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_CODE, PROTECTED_SOFTWARE_TITLE_MESSAGE } from './softwareProtectedTitles';

/**
 * A policy write is conditional on the approval generation of the row its
 * gates judged; when that row has changed since, nothing is saved.
 */
export const SOFTWARE_POLICY_CHANGED_MESSAGE = 'This policy changed while you were editing it. Reload and try again.';
export const SOFTWARE_POLICY_CHANGED_CODE = 'SOFTWARE_POLICY_CHANGED' as const;

export const ARM_REMOVE_EXECUTE_DENIED_MESSAGE =
  'Turning on automatic removal of a title (autoRemove on a blocklist rule) uninstalls it from managed devices, '
  + 'so it requires the devices.execute permission, the same permission as removing software from devices.';

/** A policy's state as far as removal arming reads it. */
export type SoftwarePolicyRemovalArmingState = {
  mode: string | null | undefined;
  enforceMode: boolean | null | undefined;
  isActive?: boolean | null;
  rules: unknown;
};

/** The subset of a policy write that can change removal arming; an absent field keeps its stored value. */
export type SoftwarePolicyRemovalArmingPatch = {
  mode?: string | null;
  enforceMode?: boolean | null;
  isActive?: boolean | null;
  rules?: unknown;
};

function readSoftwareRules(rules: unknown): Array<Record<string, unknown>> {
  if (!rules || typeof rules !== 'object') return [];
  const software = (rules as Record<string, unknown>).software;
  return Array.isArray(software)
    ? software.filter((rule): rule is Record<string, unknown> => !!rule && typeof rule === 'object')
    : [];
}

const lowerText = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Nothing is armed unless the policy is an active blocklist with enforcement on. */
function blocklistMayArm(state: SoftwarePolicyRemovalArmingState): boolean {
  return state.mode === 'blocklist' && state.enforceMode === true && state.isActive !== false;
}

/** A rule keyed by everything that decides what it matches. */
function removalRuleKey(rule: Record<string, unknown>): string {
  return JSON.stringify([
    lowerText(rule.name),
    lowerText(rule.vendor),
    text(rule.minVersion),
    text(rule.maxVersion),
    text(rule.catalogId),
    rule.literalName === true,
  ]);
}

/** Every armed `autoRemove` rule of a policy state, by its match key. */
function armedRemovalRuleKeys(state: SoftwarePolicyRemovalArmingState): Set<string> {
  const keys = new Set<string>();
  if (!blocklistMayArm(state)) return keys;
  for (const rule of readSoftwareRules(state.rules)) {
    if (rule.autoRemove === true) keys.add(removalRuleKey(rule));
  }
  return keys;
}

/** A policy's state as far as removal of its titles reads it: arming plus the list-wide automatic uninstall option. */
export type SoftwarePolicyRemovalState = SoftwarePolicyRemovalArmingState & { remediationOptions: unknown };

/**
 * The rules whose titles a policy state removes (#14736): on an active,
 * enforced blocklist, each `autoRemove` rule, and every rule while the
 * list-wide automatic uninstall option is on (the blocklist answer of
 * softwarePolicyService.evaluateRuleArming). None for any other state.
 */
export function rulesArmedForRemoval(state: SoftwarePolicyRemovalState): Array<Record<string, unknown>> {
  if (!blocklistMayArm(state)) return [];
  const options = state.remediationOptions;
  const listWide = !!options && typeof options === 'object' && (options as Record<string, unknown>).autoUninstall === true;
  return readSoftwareRules(state.rules).filter((rule) => listWide || rule.autoRemove === true);
}

/**
 * True when a save stops removing some rule's titles (#14736): a rule the
 * stored state armed for removal is not armed, with the same match, in the
 * saved state. Decides whether the save has queued uninstalls to cancel.
 */
export function disarmsRemoval(before: SoftwarePolicyRemovalState, after: SoftwarePolicyRemovalState): boolean {
  const armedBefore = rulesArmedForRemoval(before);
  if (armedBefore.length === 0) return false;
  const armedAfter = new Set(rulesArmedForRemoval(after).map(removalRuleKey));
  return armedBefore.some((rule) => !armedAfter.has(removalRuleKey(rule)));
}

/**
 * True when the write leaves an armed `autoRemove` rule that the stored policy
 * did not have armed: a rule that gains the flag, a flagged rule whose match
 * changes (a dropped vendor widens it), or a flagged list whose enforcement,
 * activation or mode turns it on. An armed rule left as it was needs nothing.
 */
export function willBeArmedForRemoval(
  stored: SoftwarePolicyRemovalArmingState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
): boolean {
  const resulting: SoftwarePolicyRemovalArmingState = {
    mode: patch.mode !== undefined ? patch.mode : stored?.mode,
    enforceMode: patch.enforceMode !== undefined ? patch.enforceMode : stored?.enforceMode,
    isActive: patch.isActive !== undefined ? patch.isActive : (stored ? stored.isActive : true),
    rules: patch.rules !== undefined ? patch.rules : stored?.rules,
  };
  const before = stored ? armedRemovalRuleKeys(stored) : new Set<string>();
  for (const key of armedRemovalRuleKeys(resulting)) {
    if (!before.has(key)) return true;
  }
  return false;
}

/**
 * A rule that names the Breeze agent or Breeze Assist can never carry
 * `autoRemove`: the command queue refuses every uninstall of them, so the flag
 * could only fail. Refused up front with the queue's message and code.
 */
export function protectedAutoRemoveRefusal(
  rules: unknown,
): { error: string; code: typeof PROTECTED_SOFTWARE_TITLE_CODE } | null {
  const hit = readSoftwareRules(rules).some(
    (rule) => rule.autoRemove === true && typeof rule.name === 'string' && isProtectedSoftwareTitle(rule.name),
  );
  return hit ? { error: PROTECTED_SOFTWARE_TITLE_MESSAGE, code: PROTECTED_SOFTWARE_TITLE_CODE } : null;
}
