/**
 * #12321 / #13202 — whether a restart Breeze sends asks the device to suspend
 * BitLocker first.
 *
 * One decision for every restart lane: `prepareDeviceCommand` (console,
 * bulk, force reboot, patch and maintenance restarts, OEM updates, fleet
 * findings, AI suggested fixes) and the mobile quick action's own insert.
 *
 *  - Not a restart type, or not Windows: unchanged, and the policy is not read.
 *  - The operator's one-restart choice `none` (#13203): unchanged, decided
 *    right here, so the policy is not read, no `policy_unavailable` audit is
 *    written and neither the delay nor the agent-version refusal applies.
 *    `policy` (or no choice) behaves as absent.
 *  - Policy (`rebootSuspendBitLocker` on the device's effective patch policy)
 *    off, or unreadable: unchanged. An unreadable policy restarts as today and
 *    leaves one audit entry; nothing throws.
 *  - Policy on: a `reboot` / `reboot_safe_mode` with a `delay` above 0 is
 *    refused (the agent refuses a delayed suspend); an agent below the minimum
 *    is refused (the restart is not sent); otherwise the command carries the
 *    key and the row the server-only `bitlocker_suspend` marker.
 *
 * The key itself is added by `withRestartSuspendKey` (restartSuspendFence.ts),
 * never by this module, and never as `false`.
 */
import {
  agentVersionAtLeast,
  BITLOCKER_SUSPEND_MIN_AGENT_VERSION,
  isRestartCommandType,
  type RestartBitLockerChoice,
} from '@breeze/shared';
import { withDbTransaction } from '../db';
import { requestLikeFromSnapshot, writeAuditEvent } from './auditEvents';
import { resolvePatchConfigPolicyForDevice } from './featureConfigResolver';

export type RestartBitLockerDevice = {
  id: string;
  orgId: string;
  osType: string;
  agentVersion: string | null;
  hostname?: string | null;
};

export type RestartBitLockerDecision =
  /** Not a restart, not Windows, policy off or unreadable, or the feature not released. */
  | { kind: 'unchanged' }
  /** Add the key to the payload and set the row's `bitlocker_suspend` marker. */
  | { kind: 'suspend' }
  /** Policy on, agent below the minimum: the restart is not sent. */
  | { kind: 'agent_too_old'; agentVersion: string | null; minAgentVersion: string }
  /** Policy on, a `reboot` / `reboot_safe_mode` with a delay: the agent would refuse it. */
  | { kind: 'delay_not_allowed' };

/** `true` / `false` from the device's effective patch policy; `'unknown'` when the read failed. */
export type RestartBitLockerPolicy = boolean | 'unknown';

export const BITLOCKER_POLICY_UNAVAILABLE_AUDIT_ACTION = 'device.reboot.bitlocker_policy_unavailable';

export const BITLOCKER_SUSPEND_DELAY_MESSAGE =
  'BitLocker suspension needs an immediate restart; send it without a delay.';

export function bitLockerAgentTooOldMessage(minAgentVersion: string): string {
  return `This device's patch policy suspends BitLocker before restarts, and its agent is too old to do that. `
    + `Update the agent to ${minAgentVersion} or later.`;
}

/** The two types whose `delay` the agent refuses to combine with a suspend. */
const DELAY_REFUSED_TYPES: ReadonlySet<string> = new Set(['reboot', 'reboot_safe_mode']);

/**
 * The device's switch. The read runs in its own transaction (a savepoint under
 * the caller's held context) with the catch OUTSIDE it, so a failed read
 * cannot abort the caller's transaction.
 */
export async function readRestartBitLockerPolicy(deviceId: string): Promise<RestartBitLockerPolicy> {
  try {
    const resolved = await withDbTransaction(() => resolvePatchConfigPolicyForDevice(deviceId));
    return resolved?.settings?.rebootSuspendBitLocker === true;
  } catch (err) {
    console.warn(
      `[restartBitLocker] could not read the BitLocker restart policy for device ${deviceId}; restarting without a suspend:`,
      err instanceof Error ? err.message : String(err),
    );
    return 'unknown';
  }
}

function auditPolicyUnavailable(device: RestartBitLockerDevice, type: string): void {
  try {
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId: device.orgId,
      action: BITLOCKER_POLICY_UNAVAILABLE_AUDIT_ACTION,
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname ?? null,
      actorType: 'system',
      result: 'failure',
      details: { commandType: type },
    });
  } catch (err) {
    // The restart still goes out; a lost audit row must not stop it.
    console.error('[restartBitLocker] failed to write the policy-unavailable audit entry:', err);
  }
}

/**
 * Parity with the agent (agent/internal/remote/tools/system.go): it clamps a
 * negative delay to 0 and refuses a suspend only for a delay above 0. A value
 * that is not a number is refused here too; the agent fails that command.
 */
function hasPositiveDelay(payload: Record<string, unknown>): boolean {
  const delay = payload.delay;
  if (delay === undefined || delay === null) return false;
  const minutes = Number(delay);
  return !Number.isFinite(minutes) || minutes > 0;
}

export async function decideRestartBitLocker(
  device: RestartBitLockerDevice,
  type: string,
  payload: Record<string, unknown>,
  options: { choice?: RestartBitLockerChoice } = {},
): Promise<RestartBitLockerDecision> {
  if (!isRestartCommandType(type) || device.osType !== 'windows') return { kind: 'unchanged' };

  // #13203: the operator chose to send this one restart without a suspend.
  if (options.choice === 'none') return { kind: 'unchanged' };

  // RULING (contributor, #13202): while BITLOCKER_SUSPEND_MIN_AGENT_VERSION is
  // null, no agent release carries the suspend, so the feature is not
  // available: every restart goes out as today. A placeholder must never
  // refuse a restart, so this comes before the policy read and before the
  // delay and version refusals. The maintainers set the minimum when the
  // agent side ships.
  const minAgentVersion = BITLOCKER_SUSPEND_MIN_AGENT_VERSION;
  if (minAgentVersion === null) return { kind: 'unchanged' };

  const policy = await readRestartBitLockerPolicy(device.id);
  if (policy === 'unknown') {
    auditPolicyUnavailable(device, type);
    return { kind: 'unchanged' };
  }
  if (!policy) return { kind: 'unchanged' };

  // `schedule_reboot` keeps its `delayMinutes`: the agent suspends when the
  // final one-minute countdown starts, one minute before the restart (at
  // scheduling time when `delayMinutes` is 1).
  if (DELAY_REFUSED_TYPES.has(type) && hasPositiveDelay(payload)) return { kind: 'delay_not_allowed' };

  if (!agentVersionAtLeast(device.agentVersion, minAgentVersion)) {
    return { kind: 'agent_too_old', agentVersion: device.agentVersion, minAgentVersion };
  }
  return { kind: 'suspend' };
}
