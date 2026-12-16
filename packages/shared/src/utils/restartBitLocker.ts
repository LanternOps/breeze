import { semverCompare } from './semverCompare';

/**
 * Suspending BitLocker before a restart Breeze sends (#12321), shared by the
 * API (the decision, the delivery check) and the web console, so they cannot
 * drift.
 */

/**
 * First agent release that understands `suspendBitLocker` on a restart
 * (agent #13259). `null` until that release exists: the maintainers set it
 * then, as a one-line change (#13202). While it is null, no agent is sent the
 * key, so the policy switch has no effect.
 */
export const BITLOCKER_SUSPEND_MIN_AGENT_VERSION: string | null = null;

/**
 * Whether `agentVersion` is at least `minVersion`. Fails CLOSED: a missing
 * minimum, or an empty, missing, `dev` or otherwise unparseable version, is
 * unsupported. A prerelease of the minimum (the lab build) counts as the
 * minimum.
 */
export function agentVersionAtLeast(agentVersion: string | null | undefined, minVersion: string | null): boolean {
  if (minVersion === null || typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), minVersion);
  return cmp !== null && cmp >= 0;
}

/** Whether an agent version can suspend BitLocker before a restart. */
export function agentSupportsBitLockerSuspend(agentVersion: string | null | undefined): boolean {
  return agentVersionAtLeast(agentVersion, BITLOCKER_SUSPEND_MIN_AGENT_VERSION);
}

/** The restart commands the agent can suspend BitLocker for. */
export const RESTART_COMMAND_TYPES = ['reboot', 'reboot_safe_mode', 'force_reboot', 'schedule_reboot'] as const;

export type RestartCommandType = (typeof RESTART_COMMAND_TYPES)[number];

export function isRestartCommandType(type: string): type is RestartCommandType {
  return (RESTART_COMMAND_TYPES as readonly string[]).includes(type);
}
