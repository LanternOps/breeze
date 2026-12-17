import {
  LOCK_MIN_AGENT_VERSION,
  LOCK_OFFLINE_WAIT_MINUTES,
  lockSkipReason,
  type LockSkipReason,
  type LockUnsupportedReason,
} from '@breeze/shared';
import { deliveryTtlMs, type OfflinePolicy } from './commandOfflinePolicy';

/**
 * Lock a device's signed-in session (#14375). Admission is the device
 * command route's, single and bulk, with Reboot's permission and trust
 * handling. This adds what Reboot does not have: a device whose agent cannot
 * lock its session is never sent `lock`, and a lock for an offline device
 * waits at most 15 minutes, then expires and never runs.
 *
 * The minimum version and the OS rule live in @breeze/shared so the Devices
 * list counts the same devices as skipped as this API does.
 */
export { LOCK_MIN_AGENT_VERSION };

export type LockRefusalCode = 'LOCK_NOT_SUPPORTED' | 'AGENT_UPGRADE_REQUIRED';

export interface LockRefusal {
  reason: LockUnsupportedReason;
  /** The shared skip reason the console words: macOS, any other OS, or an old agent. */
  skipReason: LockSkipReason;
  code: LockRefusalCode;
  message: string;
  /** Present when an agent upgrade would make the device lockable. */
  minAgentVersion?: string;
}

/** Why `lock` must not be sent to this device, or null when it may be. */
export function lockRefusal(device: { osType: string | null; agentVersion: string | null }): LockRefusal | null {
  const skipReason = lockSkipReason(device.osType, device.agentVersion);
  if (skipReason === null) return null;
  if (skipReason === 'lockAgentUpgrade') {
    return {
      reason: 'agent_upgrade_required',
      skipReason,
      code: 'AGENT_UPGRADE_REQUIRED',
      message: `Lock needs Breeze agent ${LOCK_MIN_AGENT_VERSION} or later; update this device's agent first.`,
      minAgentVersion: LOCK_MIN_AGENT_VERSION,
    };
  }
  return {
    reason: 'os_not_supported',
    skipReason,
    code: 'LOCK_NOT_SUPPORTED',
    message: skipReason === 'lockMacos'
      ? 'Lock is not supported on macOS: the agent has no supported way to lock a signed-in user\'s screen there.'
      : 'Lock is not supported on this device\'s operating system.',
  };
}

/** The longest a queued lock may wait for an offline device. */
export const LOCK_MAX_DELIVERY_MS = LOCK_OFFLINE_WAIT_MINUTES * 60 * 1000;

/**
 * Delivery window for `lock`: the shared live_only window (the registry's class
 * for `lock`), capped at LOCK_MAX_DELIVERY_MS. DEVICE_COMMAND_QUEUE_LIVE_ONLY_TTL_MINUTES
 * has no upper bound (it also serves disk cleanup), so an operator may shorten
 * the window but never stretch a lock past 15 minutes. The row's `deliver_by`
 * is this deadline: the claim never takes the row after it, so a device that
 * reconnects later never receives the lock, and the reaper records it with
 * lockExpiredMessage.
 */
export function lockOfflinePolicy(): OfflinePolicy {
  return { kind: 'queue', deliverWithinMs: Math.min(deliveryTtlMs('live_only'), LOCK_MAX_DELIVERY_MS) };
}

/** What the device's command history says about a lock that aged out unsent. */
export function lockExpiredMessage(deliverBy: Date): string {
  return `Lock expired: the device did not reconnect before ${deliverBy.toISOString()}, so the lock was never sent`;
}
