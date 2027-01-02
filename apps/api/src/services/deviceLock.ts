import {
  LOCK_MIN_AGENT_VERSION,
  LOCK_OFFLINE_WAIT_MINUTES,
  lockSkipReason,
  type LockSkipReason,
  type LockUnsupportedReason,
} from '@breeze/shared';
import { deliveryTtlMs, type OfflinePolicy } from './commandOfflinePolicy';
import { COMMAND_MIN_AGENT_VERSION } from './commandMinVersion';

/**
 * Lock a device's signed-in session (#14375). Admission is the device
 * command route's, single and bulk, with Reboot's permission and trust
 * handling. This adds what Reboot does not have: a device whose agent cannot
 * lock its session is never sent `lock`, and a lock for an offline device
 * waits at most 15 minutes, then expires and never runs.
 *
 * The OS rule lives in @breeze/shared so the Devices list counts the same
 * devices as skipped as this API does. The minimum agent version is read from
 * the command minimum table (`COMMAND_MIN_AGENT_VERSION.lock`, the shared
 * LOCK_MIN_AGENT_VERSION), by admission (`lockRefusal`) and by delivery
 * (`lockDeliveryCancel`, applied in `partitionClaimable`), so a lock queued
 * for a supported agent is still refused if that agent is rolled back before
 * it reconnects.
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

/** The agent version `lock` needs: the command minimum table's entry. */
export function lockMinAgentVersion(): string {
  return COMMAND_MIN_AGENT_VERSION.lock ?? LOCK_MIN_AGENT_VERSION;
}

/** Why `lock` must not be sent to this device, or null when it may be. */
export function lockRefusal(device: { osType: string | null; agentVersion: string | null }): LockRefusal | null {
  const minAgentVersion = lockMinAgentVersion();
  const skipReason = lockSkipReason(device.osType, device.agentVersion, minAgentVersion);
  if (skipReason === null) return null;
  if (skipReason === 'lockAgentUpgrade') {
    return {
      reason: 'agent_upgrade_required',
      skipReason,
      code: 'AGENT_UPGRADE_REQUIRED',
      message: `Lock needs Breeze agent ${minAgentVersion} or later; update this device's agent first.`,
      minAgentVersion,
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

/** The claim-time cancel reason for a queued lock the device can no longer run. */
export const LOCK_NO_LONGER_SUPPORTED_CANCEL_REASON = 'lock_no_longer_supported' as const;

export interface LockDeliveryCancel {
  reason: typeof LOCK_NO_LONGER_SUPPORTED_CANCEL_REASON;
  /** Recorded as the command's `result.error`: what the command history shows. */
  error: string;
  detail: {
    skipReason: LockSkipReason;
    osType: string | null;
    agentVersion: string | null;
    minAgentVersion?: string;
  };
}

/**
 * Delivery time: the same rule as admission (`lockRefusal`), on the device's
 * CURRENT OS and agent version. A lock queued while the device qualified is
 * cancelled, never sent, when the device no longer does: its agent was rolled
 * back below the minimum (an older agent can report a lock it did not make),
 * or it now reports an OS Lock does not support. Null when it may be sent.
 */
export function lockDeliveryCancel(device: { osType: string | null; agentVersion: string | null }): LockDeliveryCancel | null {
  const refusal = lockRefusal(device);
  if (refusal === null) return null;
  const detail: LockDeliveryCancel['detail'] = {
    skipReason: refusal.skipReason,
    osType: device.osType,
    agentVersion: device.agentVersion,
    ...(refusal.minAgentVersion ? { minAgentVersion: refusal.minAgentVersion } : {}),
  };
  let why: string;
  if (refusal.skipReason === 'lockAgentUpgrade') {
    why = `the device's agent no longer supports Lock (agent ${device.agentVersion?.trim() || 'unknown'}; Lock needs ${refusal.minAgentVersion} or later)`;
  } else if (refusal.skipReason === 'lockMacos') {
    why = 'the device now runs macOS, where Lock is not supported';
  } else {
    why = "the device's operating system no longer supports Lock";
  }
  return {
    reason: LOCK_NO_LONGER_SUPPORTED_CANCEL_REASON,
    error: `Lock cancelled: ${why}, so the lock was never sent.`,
    detail,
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
