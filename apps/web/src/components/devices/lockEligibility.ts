/**
 * Which devices the Devices list's Lock can act on (#14375).
 *
 * The rule is @breeze/shared's `lockUnsupportedReason`, the same one the API
 * applies at admission, so the list skips the devices the API would skip:
 * macOS (no supported way for the agent to lock a user's screen) and agents
 * older than LOCK_MIN_AGENT_VERSION (they ran lock from the service, which can
 * report success without locking).
 */
import type { useTranslation } from 'react-i18next';
import { LOCK_MIN_AGENT_VERSION, lockUnsupportedReason } from '@breeze/shared';

type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];

/** How many devices Lock skips, by reason. */
export interface LockSkipCounts {
  macos: number;
  agentUpgrade: number;
}

type LockCandidate = { os?: string | null; agentVersion?: string | null };

/**
 * Splits a selection into the devices Lock can act on and counts the rest.
 * A device whose OS the page does not know (an "all matching" target it never
 * loaded) stays in: the API judges it and reports it in `skipped`.
 */
export function partitionLockTargets<T extends LockCandidate>(
  devices: readonly T[],
): { eligible: T[]; skipped: LockSkipCounts } {
  const eligible: T[] = [];
  const skipped: LockSkipCounts = { macos: 0, agentUpgrade: 0 };
  for (const device of devices) {
    if (!device.os) {
      eligible.push(device);
      continue;
    }
    const reason = lockUnsupportedReason(device.os, device.agentVersion);
    if (reason === 'os_not_supported') skipped.macos += 1;
    else if (reason === 'agent_upgrade_required') skipped.agentUpgrade += 1;
    else eligible.push(device);
  }
  return { eligible, skipped };
}

/** Counts the devices the API skipped for Lock, from a bulk command result. */
export function lockSkipCountsFromResult(
  skipped: ReadonlyArray<{ code: string }> | undefined,
): LockSkipCounts {
  const counts: LockSkipCounts = { macos: 0, agentUpgrade: 0 };
  for (const entry of skipped ?? []) {
    if (entry.code === 'LOCK_NOT_SUPPORTED') counts.macos += 1;
    else if (entry.code === 'AGENT_UPGRADE_REQUIRED') counts.agentUpgrade += 1;
  }
  return counts;
}

export function lockSkipTotal(counts: LockSkipCounts): number {
  return counts.macos + counts.agentUpgrade;
}

/** "not supported on macOS (2), needs agent 0.134.0 or later (1)". */
export function lockSkipReasons(counts: LockSkipCounts, t: DeviceTranslation): string {
  const parts: string[] = [];
  if (counts.macos > 0) {
    parts.push(t('devices:devicesPage.toasts.lockReasonMacos', { count: counts.macos }));
  }
  if (counts.agentUpgrade > 0) {
    parts.push(t('devices:devicesPage.toasts.lockReasonAgentUpgrade', {
      count: counts.agentUpgrade,
      version: LOCK_MIN_AGENT_VERSION,
    }));
  }
  return parts.join(', ');
}
