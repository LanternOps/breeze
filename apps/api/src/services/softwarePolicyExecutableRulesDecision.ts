/**
 * The pure decision behind the PAM executable-rules check: does a software
 * policy write change what the PAM bridge evaluates? Kept free of permission
 * and database imports so every writer (HTTP route, AI and MCP tools) can call
 * it cheaply; the authorization lives in
 * `softwarePolicyExecutableRulesAuthorization.ts`.
 */

import { isDeepStrictEqual } from 'node:util';

export type SoftwarePolicyExecutableGovernanceStored = {
  mode: string | null | undefined;
  /** Normalized `rules.executable[]` as currently stored, if any. */
  executable: readonly unknown[] | undefined;
  /**
   * The stored active flag. A policy that is not active governs nothing, and
   * setting it active again is a write that puts its executable rules into
   * force. Every production caller passes it; absent reads as active.
   */
  isActive?: boolean | null;
};

export type SoftwarePolicyExecutableGovernancePatch = {
  mode?: string | null;
  /**
   * Normalized `rules.executable[]` this write supplies. `undefined` means
   * the write did not touch `rules` at all (distinct from an explicit empty
   * array, which clears executable rules).
   */
  executable?: readonly unknown[] | undefined;
  /** The active flag this write sets; `undefined` keeps the stored value. */
  isActive?: boolean | undefined;
};

/** Same rules in the same order. The key order inside a rule means nothing: jsonb returns keys in its own. */
function executableRulesEqual(
  a: readonly unknown[] | undefined,
  b: readonly unknown[] | undefined
): boolean {
  return isDeepStrictEqual(a ?? [], b ?? []);
}

/**
 * True when the post-write state changes what PAM's bridge evaluates:
 *   1. the write sets or changes `rules.executable[]` while the resulting
 *      mode is `allowlist`/`blocklist` (the modes the bridge actually reads), or
 *   2. an existing policy's mode is switched while it carries `executable[]`
 *      rules on either side of the write (activates/deactivates PAM effect).
 *   3. the write leaves the policy's executable rules in force (active, in
 *      `allowlist`/`blocklist`, with rules) where they were not in force
 *      before — e.g. setting an inactive or soft-deleted policy active again.
 * A bare `audit`-mode create/update with executable rules is not governed —
 * audit mode never reaches the PAM bridge.
 */
export function willChangePamGovernedExecutableRules(
  stored: SoftwarePolicyExecutableGovernanceStored | null,
  patch: SoftwarePolicyExecutableGovernancePatch
): boolean {
  const storedMode = stored?.mode ?? null;
  const nextMode = patch.mode !== undefined ? patch.mode : storedMode;

  const storedExecutable = stored?.executable;
  const executableTouched = patch.executable !== undefined;
  const nextExecutable = executableTouched ? patch.executable : storedExecutable;

  const storedCount = storedExecutable?.length ?? 0;
  const nextCount = nextExecutable?.length ?? 0;

  if (
    executableTouched
    && (nextMode === 'allowlist' || nextMode === 'blocklist')
    && !executableRulesEqual(storedExecutable, nextExecutable)
    && (storedCount > 0 || nextCount > 0)
  ) {
    return true;
  }

  if (
    stored !== null
    && nextMode !== storedMode
    && (storedCount > 0 || nextCount > 0)
  ) {
    return true;
  }

  if (stored !== null) {
    const storedActive = stored.isActive !== false;
    const nextActive = patch.isActive !== undefined ? patch.isActive : storedActive;
    if (
      !executableRulesInForce(storedMode, storedCount, storedActive)
      && executableRulesInForce(nextMode, nextCount, nextActive)
    ) {
      return true;
    }
  }

  return false;
}

/** True when the PAM bridge reads these rules: active, a list mode, at least one rule. */
export function executableRulesInForce(mode: string | null | undefined, count: number, active: boolean): boolean {
  return active && (mode === 'allowlist' || mode === 'blocklist') && count > 0;
}
