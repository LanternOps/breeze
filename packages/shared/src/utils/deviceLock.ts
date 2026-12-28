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

/**
 * How long a lock waits for an offline device before it expires and never
 * runs (owner ruling on #14375). A lock is only useful now: one delivered
 * hours later would lock whoever happens to be signed in by then. The API
 * stamps this as the command's delivery deadline; the web console quotes it.
 */
export const LOCK_OFFLINE_WAIT_MINUTES = 15;

/**
 * LOCK_MIN_AGENT_VERSION as numbers, for a rule that must run where
 * semverCompare cannot (the device list's "all matching" preflight compares in
 * SQL). That SQL keeps semverCompare's grammar: MAJOR.MINOR.PATCH of ASCII
 * digits with an optional `-suffix` that is ignored.
 */
export const LOCK_MIN_AGENT_VERSION_PARTS: readonly [number, number, number] = (() => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(LOCK_MIN_AGENT_VERSION);
  if (!m) throw new Error(`LOCK_MIN_AGENT_VERSION is not MAJOR.MINOR.PATCH: ${LOCK_MIN_AGENT_VERSION}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
})();

/** Why a device cannot be locked, or null when it can. */
export type LockUnsupportedReason = 'os_not_supported' | 'agent_upgrade_required';

/**
 * The reason a device is skipped by Lock, in the words a person reads: macOS is
 * named, any other unsupported OS is "this device".
 */
export type LockSkipReason = 'lockMacos' | 'lockOsNotSupported' | 'lockAgentUpgrade';

export function lockSkipReason(
  osType: string | null | undefined,
  agentVersion: string | null | undefined,
  minAgentVersion: string = LOCK_MIN_AGENT_VERSION,
): LockSkipReason | null {
  const reason = lockUnsupportedReason(osType, agentVersion, minAgentVersion);
  if (reason === null) return null;
  if (reason === 'agent_upgrade_required') return 'lockAgentUpgrade';
  return osType === 'macos' ? 'lockMacos' : 'lockOsNotSupported';
}

/** Space and \t..\r: the set the preflight SQL's btrim removes. */
function isAsciiWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

/**
 * Trims ASCII whitespace only, the same set the select-all-matching preflight
 * SQL trims (btrim over space and \t..\r), so both reach the same answer. A
 * loop over character codes, not a regex: a trailing-whitespace regex
 * backtracks quadratically on a long run of inner whitespace.
 */
function trimAsciiWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isAsciiWhitespace(value.charCodeAt(start))) start++;
  while (end > start && isAsciiWhitespace(value.charCodeAt(end - 1))) end--;
  return value.slice(start, end);
}

/**
 * Whether an agent version can run `lock`. Fails CLOSED: an empty, missing,
 * `dev` or otherwise unparseable version is unsupported. A prerelease of the
 * minimum (the lab build) counts as the minimum. `minAgentVersion` defaults to
 * LOCK_MIN_AGENT_VERSION; the API passes its command minimum table's entry
 * (the same value) so admission and delivery read one gate.
 */
export function agentSupportsLock(
  agentVersion: string | null | undefined,
  minAgentVersion: string = LOCK_MIN_AGENT_VERSION,
): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(trimAsciiWhitespace(agentVersion), minAgentVersion);
  return cmp !== null && cmp >= 0;
}

/**
 * Why `lock` cannot work on a device with this OS and agent version, or null
 * when it can. The OS is reported first: upgrading a Mac's agent would not help.
 */
export function lockUnsupportedReason(
  osType: string | null | undefined,
  agentVersion: string | null | undefined,
  minAgentVersion: string = LOCK_MIN_AGENT_VERSION,
): LockUnsupportedReason | null {
  if (typeof osType !== 'string' || !LOCK_SUPPORTED_OS.includes(osType)) return 'os_not_supported';
  if (!agentSupportsLock(agentVersion, minAgentVersion)) return 'agent_upgrade_required';
  return null;
}
