import { apiSlotsConfigured } from '../services/apiSlots';
import { localAgentSockets } from '../services/localAgentSockets';
import { isAgentConnected } from './agentWs';

/**
 * Whether a remote session may be set up, or go on, on this process: the
 * agent's socket here is open, not superseded by a newer one, and, when the
 * session is bound to a socket, that very one (#13656 W3b).
 *
 * Stricter than `isAgentConnected`, which also says yes to a socket that is
 * closing. With no slots configured it is `isAgentConnected`, as before.
 */
export function holdsLiveAgentSocket(agentId: string, connectionToken?: string): boolean {
  if (!apiSlotsConfigured()) return isAgentConnected(agentId);
  return localAgentSockets()?.hasLiveSocket(agentId, connectionToken) ?? false;
}
