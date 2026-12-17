import { semverCompare } from './semverCompare';

/**
 * Lock a device's signed-in session (#14375), shared by the API (admission)
 * and the web console (the Devices list's bulk Lock), so the two cannot drift.
 */

/**
 * First agent release whose `lock` locks the signed-in session: it runs in
 * each session's user helper. An older agent runs it from the service, which
 * on Windows can report success without locking anything, so it is never sent.
 */
export const LOCK_MIN_AGENT_VERSION = '0.134.0';

/**
 * Operating systems the agent can lock. macOS has no supported way for the
 * agent to lock a user's screen, and the agent refuses `lock` there.
 */
export const LOCK_SUPPORTED_OS: readonly string[] = ['windows', 'linux'];

/** Why a device cannot be locked, or null when it can. */
export type LockUnsupportedReason = 'os_not_supported' | 'agent_upgrade_required';

/**
 * Whether an agent version can run `lock`. Fails CLOSED: an empty, missing,
 * `dev` or otherwise unparseable version is unsupported. A prerelease of the
 * minimum (the lab build) counts as the minimum.
 */
export function agentSupportsLock(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), LOCK_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

/**
 * Why `lock` cannot work on a device with this OS and agent version, or null
 * when it can. The OS is reported first: upgrading a Mac's agent would not help.
 */
export function lockUnsupportedReason(
  osType: string | null | undefined,
  agentVersion: string | null | undefined,
): LockUnsupportedReason | null {
  if (typeof osType !== 'string' || !LOCK_SUPPORTED_OS.includes(osType)) return 'os_not_supported';
  if (!agentSupportsLock(agentVersion)) return 'agent_upgrade_required';
  return null;
}
