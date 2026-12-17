import { runOutsideDbContext } from '../db';
import { apiSlotsConfigured } from '../services/apiSlots';
import { endDesktopRelaysOnAgentMove } from './desktopWs';
import { endTerminalsOnAgentMove } from './terminalWs';
import { endHttpTunnelsOnAgentMove } from './tunnelHttpSessions';
import { noteTunnelAgentDisconnected } from './tunnelRelayState';
import { endTunnelsOnAgentMove } from './tunnelWs';

/**
 * The agent's socket on this process ended, or stopped being the agent's: end
 * every remote session bound to it (#13656 W3b; the contract is in
 * services/remoteSessionMove.ts). Does nothing with no slots configured.
 *
 * routes/agentWs.ts calls it wherever a socket leaves its map or is known to be
 * dead, in the same tick, so no session of the agent's next socket exists yet.
 * Each session stops forwarding and its viewer is told before this returns;
 * the rows and the stops for the agent follow.
 */
export function endRemoteSessionsOnAgentMove(agentId: string): void {
  if (!apiSlotsConfigured()) return;
  // A failed send can end a socket inside a request's transaction.
  runOutsideDbContext(() => {
    for (const end of [
      endTerminalsOnAgentMove, endDesktopRelaysOnAgentMove, endTunnelsOnAgentMove,
      noteTunnelAgentDisconnected, endHttpTunnelsOnAgentMove,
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
