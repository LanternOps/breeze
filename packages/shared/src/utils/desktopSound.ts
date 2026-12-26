import { semverCompare } from './semverCompare';

/**
 * First agent release with the policy for the device's sound (#12354). A placeholder that no agent reaches, so no device sends sound
 * until the release that ships the agent side sets the real version.
 */
export const DESKTOP_SOUND_MIN_AGENT_VERSION = '999.0.0';

/** Fails CLOSED: an empty, missing, `dev` or otherwise unparseable version does not support it. */
export function agentSupportsSoundPolicy(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), DESKTOP_SOUND_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}
