import type { RemoteTicketOwner } from '../services/remoteTicketOwner';
import { findAgentSocketByToken } from './agentWs';

/**
 * Why this process cannot say that it holds exactly the agent socket a V3
 * ticket names, or `null` when it does (#13656 W3a1). `owner_unavailable`: the
 * socket is here, but its epoch is not known until a lease write is answered.
 */
export function ticketSocketRefusal(
  owner: RemoteTicketOwner,
  agentId?: string,
): 'generation_mismatch' | 'owner_unavailable' | null {
  const socket = findAgentSocketByToken(owner.connectionToken);
  if (socket === null || (agentId !== undefined && socket.agentId !== agentId)) return 'generation_mismatch';
  if (socket.epoch === null) return 'owner_unavailable';
  return socket.epoch === owner.epoch ? null : 'generation_mismatch';
}

/**
 * Redemption asks before the shared lease is taken. The session routes ask
 * again, with the session's own agent, just before their local socket check:
 * the agent may have reconnected while the session was loaded.
 */
export function holdsTicketSocket(owner: RemoteTicketOwner, agentId?: string): boolean {
  return ticketSocketRefusal(owner, agentId) === null;
}
