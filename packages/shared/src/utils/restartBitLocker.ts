import { semverCompare } from './semverCompare';

/**
 * Suspending BitLocker before a restart Breeze sends (#12321), shared by the
 * API (the decision, the delivery check) and the web console, so they cannot
 * drift.
 */

/**
 * First agent release that understands `suspendBitLocker` on a restart
 * (agent #13259): 0.133.0. `null` would mean no release carries it: no agent
 * is sent the key, so the policy switch has no effect (#13202).
 */
export const BITLOCKER_SUSPEND_MIN_AGENT_VERSION: string | null = '0.133.0';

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

/**
 * The restarts an operator can choose for (#13203): the console restart routes
 * and force reboot. Patch, maintenance and vendor-update restarts
 * (`schedule_reboot`) follow the policy only.
 */
export const OPERATOR_RESTART_TYPES = ['reboot', 'reboot_safe_mode', 'force_reboot'] as const;

export function isOperatorRestartType(type: string): boolean {
  return (OPERATOR_RESTART_TYPES as readonly string[]).includes(type);
}

/** The per-restart BitLocker choices an operator can make (#13203). */
export const RESTART_BITLOCKER_CHOICES = ['policy', 'none'] as const;

export type RestartBitLockerChoice = (typeof RESTART_BITLOCKER_CHOICES)[number];

export function isRestartBitLockerChoice(value: unknown): value is RestartBitLockerChoice {
  return typeof value === 'string' && (RESTART_BITLOCKER_CHOICES as readonly string[]).includes(value);
}
