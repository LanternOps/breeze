import { runOutsideDbContext } from '../db';
import { agentReturnedHere, awaitAgentReturn } from '../services/agentReconnectGrace';
import { apiSlotsConfigured } from '../services/apiSlots';
import { endDesktopRelaysOnAgentMove, holdsDesktopRelays } from './desktopWs';
import { endTerminalsOnAgentMove, holdsTerminals } from './terminalWs';
import { endHttpTunnelsOnAgentMove, servesHttpTunnels } from './tunnelHttpSessions';
import { endUnattachedTunnelsOnAgentMove, holdsTunnelRelays } from './tunnelRelayState';
import { endTunnelsOnAgentMove, holdsTunnels } from './tunnelWs';

/**
 * The agent's socket on this process ended (#13656 W3b): closed, failed, dropped
 * by a failed write, or silent past the pong timeout. Its remote sessions end
 * when the agent turns up on another process, or does not come back here within
 * the grace (services/agentReconnectGrace.ts). One that comes back to this
 * process finds them as they were, as on main. Does nothing with no slots
 * configured.
 */
export function agentSocketEnded(agentId: string): void {
  if (!apiSlotsConfigured()) return;
  // A failed send can end a socket inside a request's transaction.
  runOutsideDbContext(() => {
    // Asked again at each poll: once the last session here has ended, the lease is no longer read.
    awaitAgentReturn(agentId, () => holdsRemoteSessions(agentId), () => endRemoteSessionsOnAgentMove(agentId));
  });
}

/**
 * The agent has a remote session bound to it on this process: a terminal, a
 * desktop relay, a tunnel or an HTTP tunnel. An operator drain closes these
 * agents last (#14262).
 */
export function holdsRemoteSessions(agentId: string): boolean {
  return [holdsTerminals, holdsDesktopRelays, holdsTunnels, holdsTunnelRelays, servesHttpTunnels]
    .some((holds) => holds(agentId));
}

/**
 * The agent is on another process, or gone: end every remote session bound to it
 * here (the contract is in services/remoteSessionMove.ts). routes/agentWs.ts
 * calls it directly when its socket was superseded. Does nothing with no slots
 * configured.
 *
 * Each session stops forwarding and its viewer is told before this returns;
 * the rows and the stops for the agent follow.
 */
export function endRemoteSessionsOnAgentMove(agentId: string): void {
  if (!apiSlotsConfigured()) return;
  agentReturnedHere(agentId);
  runOutsideDbContext(() => {
    for (const end of [
      endTerminalsOnAgentMove, endDesktopRelaysOnAgentMove, endTunnelsOnAgentMove,
      endUnattachedTunnelsOnAgentMove, endHttpTunnelsOnAgentMove,
    ]) {
      try {
        end(agentId);
      } catch (err) {
        // One kind must not keep the others, or the agent socket's own close, from ending.
        console.error(`[agentMoveTeardown] ${end.name} failed for agent ${agentId.slice(0, 12)}:`, err);
      }
    }
  });
}
