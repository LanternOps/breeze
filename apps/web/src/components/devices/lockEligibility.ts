/**
 * Which devices the Devices list's Lock can act on (#14375).
 *
 * The rule is @breeze/shared's `lockSkipReason`, the same one the API applies
 * at admission and in the "all matching" preflight, so the list skips the
 * devices the API would skip: macOS (no supported way for the agent to lock a
 * user's screen), any other unsupported OS, and agents older than
 * LOCK_MIN_AGENT_VERSION (they ran lock from the service, which can report
 * success without locking).
 */
import type { useTranslation } from 'react-i18next';
import { LOCK_MIN_AGENT_VERSION, LOCK_OFFLINE_WAIT_MINUTES, lockSkipReason } from '@breeze/shared';

/** How long a lock waits for an offline device before it expires (the API's deadline). */
export { LOCK_OFFLINE_WAIT_MINUTES };

type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];

/** How many devices Lock skips, by reason. */
export interface LockSkipCounts {
  macos: number;
  /** Any other OS the agent cannot lock: worded "this device", never macOS. */
  otherOs: number;
  agentUpgrade: number;
}

const noSkips = (): LockSkipCounts => ({ macos: 0, otherOs: 0, agentUpgrade: 0 });

function count(counts: LockSkipCounts, reason: ReturnType<typeof lockSkipReason>): void {
  if (reason === 'lockMacos') counts.macos += 1;
  else if (reason === 'lockOsNotSupported') counts.otherOs += 1;
  else if (reason === 'lockAgentUpgrade') counts.agentUpgrade += 1;
}

export type LockCandidate = { os?: string | null; agentVersion?: string | null };

/**
 * Splits a selection into the devices Lock can act on and counts the rest.
 * A device whose OS the page does not know (an "all matching" target it never
 * loaded) stays in: the API judges it and reports it in `skipped`.
 */
export function partitionLockTargets<T extends LockCandidate>(
  devices: readonly T[],
): { eligible: T[]; skipped: LockSkipCounts } {
  const eligible: T[] = [];
  const skipped = noSkips();
  for (const device of devices) {
    if (!device.os) {
      eligible.push(device);
      continue;
    }
    const reason = lockSkipReason(device.os, device.agentVersion);
    if (reason === null) eligible.push(device);
    else count(skipped, reason);
  }
  return { eligible, skipped };
}

/** Why the agent cannot lock this device, by the rule the API applies (#14375); undefined when it can. */
export function lockRefusal(device: LockCandidate, t: DeviceTranslation): string | undefined {
  const { eligible, skipped } = partitionLockTargets([device]);
  return eligible.length > 0 ? undefined : t('devices:deviceActions.lockUnavailable', { reasons: lockSkipReasons(skipped, t) });
}

/** Counts the devices the API skipped for Lock, from a bulk command result. */
export function lockSkipCountsFromResult(
  skipped: ReadonlyArray<{ code: string; reason?: string }> | undefined,
): LockSkipCounts {
  const counts = noSkips();
  for (const entry of skipped ?? []) {
    if (entry.code === 'LOCK_NOT_SUPPORTED') {
      // The API names macOS in `reason`; without it the OS is unknown here.
      if (entry.reason === 'lockMacos') counts.macos += 1;
      else counts.otherOs += 1;
    } else if (entry.code === 'AGENT_UPGRADE_REQUIRED') counts.agentUpgrade += 1;
  }
  return counts;
}

export function lockSkipTotal(counts: LockSkipCounts): number {
  return counts.macos + counts.otherOs + counts.agentUpgrade;
}

/**
 * "not supported on macOS (2), needs agent 0.134.0 or later (1)". One skipped
 * device has one reason, so its text carries no count.
 */
export function lockSkipReasons(counts: LockSkipCounts, t: DeviceTranslation): string {
  const version = LOCK_MIN_AGENT_VERSION;
  if (lockSkipTotal(counts) === 1) {
    if (counts.macos) return t('devices:devicesPage.toasts.lockReasonMacosSingle');
    if (counts.otherOs) return t('devices:devicesPage.toasts.lockReasonOsNotSupportedSingle');
    return t('devices:devicesPage.toasts.lockReasonAgentUpgradeSingle', { version });
  }
  const parts: string[] = [];
  if (counts.macos > 0) {
    parts.push(t('devices:devicesPage.toasts.lockReasonMacos', { count: counts.macos }));
  }
  if (counts.otherOs > 0) {
    parts.push(t('devices:devicesPage.toasts.lockReasonOsNotSupported', { count: counts.otherOs }));
  }
  if (counts.agentUpgrade > 0) {
    parts.push(t('devices:devicesPage.toasts.lockReasonAgentUpgrade', { count: counts.agentUpgrade, version }));
  }
  return parts.join(', ');
}
