import { semverCompare } from './semverCompare';

/**
 * First agent release that verifies third-party installs (#14129) and understands
 * `outcomeVerification` on `install_patches`, `repair_package` and `verify_packages`.
 * A placeholder that no agent reaches, so the server sends nothing new until the release that
 * ships the agent side sets the real version.
 */
export const PATCH_OUTCOME_MIN_AGENT_VERSION = '999.0.0';

/**
 * Whether an agent version can verify third-party installs. Fails CLOSED, like
 * `agentSupportsOemUpdates`: an empty, missing, `dev` or otherwise unparseable version is
 * unsupported. A prerelease of the minimum counts as the minimum.
 */
export function agentSupportsPatchOutcomes(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), PATCH_OUTCOME_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

/**
 * Whether a released agent can report patch outcomes at all: false while the minimum above is the
 * placeholder. Pages that only list such reports stay out of the navigation until then.
 */
export function patchOutcomesReleased(minAgentVersion: string = PATCH_OUTCOME_MIN_AGENT_VERSION): boolean {
  const cmp = semverCompare(minAgentVersion, '999.0.0');
  return cmp !== null && cmp < 0;
}
