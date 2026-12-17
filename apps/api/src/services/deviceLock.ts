import {
  LOCK_MIN_AGENT_VERSION,
  lockUnsupportedReason,
  type LockUnsupportedReason,
} from '@breeze/shared';

/**
 * Lock a device's signed-in session (#14375). Admission is the device
 * command route's, single and bulk, with Reboot's permission, trust and
 * offline handling; this adds the one refusal Reboot does not have: a device
 * whose agent cannot lock its session is never sent `lock`.
 *
 * The minimum version and the OS rule live in @breeze/shared so the Devices
 * list counts the same devices as skipped as this API does.
 */
export { LOCK_MIN_AGENT_VERSION };

export type LockRefusalCode = 'LOCK_NOT_SUPPORTED' | 'AGENT_UPGRADE_REQUIRED';

export interface LockRefusal {
  reason: LockUnsupportedReason;
  code: LockRefusalCode;
  message: string;
  /** Present when an agent upgrade would make the device lockable. */
  minAgentVersion?: string;
}

/** Why `lock` must not be sent to this device, or null when it may be. */
export function lockRefusal(device: { osType: string | null; agentVersion: string | null }): LockRefusal | null {
  const reason = lockUnsupportedReason(device.osType, device.agentVersion);
  if (reason === null) return null;
  if (reason === 'os_not_supported') {
    return {
      reason,
      code: 'LOCK_NOT_SUPPORTED',
      message: device.osType === 'macos'
        ? 'Lock is not supported on macOS: the agent has no supported way to lock a signed-in user\'s screen there.'
        : 'Lock is not supported on this device\'s operating system.',
    };
  }
  return {
    reason,
    code: 'AGENT_UPGRADE_REQUIRED',
    message: `Lock needs Breeze agent ${LOCK_MIN_AGENT_VERSION} or later; update this device's agent first.`,
    minAgentVersion: LOCK_MIN_AGENT_VERSION,
  };
}
