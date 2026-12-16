import type { RemoteTicketOwner } from '../services/remoteTicketOwner';
import { findAgentSocketByToken } from './agentWs';

/**
 * Whether this process holds exactly the agent socket a V3 ticket names
 * (#13656 W3a1). Redemption asks before the shared lease is taken. The session
 * routes ask again, with the session's own agent, just before their local
 * socket check: the agent may have reconnected while the session was loaded. A
 * socket whose epoch is not known yet proves nothing and answers false.
 */
export function holdsTicketSocket(owner: RemoteTicketOwner, agentId?: string): boolean {
  const socket = findAgentSocketByToken(owner.connectionToken);
  return socket !== null && socket.epoch === owner.epoch && (agentId === undefined || socket.agentId === agentId);
}
