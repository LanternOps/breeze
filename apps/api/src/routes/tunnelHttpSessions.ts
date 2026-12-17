/**
 * The proxied-page tunnels (tunnel HTTP, both modes) this process is serving,
 * by agent, so that they end when the agent's socket here does (#13656 W3b).
 * Such a tunnel has no socket of its own and opens nothing on the agent, so
 * nothing else here knows of it. Filled only with BREEZE_API_SLOTS set.
 *
 * An entry is only a hint: the rows are ended only while they are still open,
 * so one left behind by a closed tunnel does nothing. Entries past the session
 * cap are dropped when another one is added for the agent.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { tunnelSessions } from '../db/schema';
import { apiSlotsConfigured } from '../services/apiSlots';
import { cancelPendingAgentCommandsByPrefix } from '../services/agentCommandAwait';
import { AGENT_MOVED_REASON } from '../services/remoteSessionMove';
import { tunnelHttpCommandPrefix } from '../services/tunnelHttpCommandId';

const OPEN = ['pending', 'connecting', 'active'] as const;
/** Same as the absolute cap of a session (HTTP_TUNNEL_MAX_SESSION_HOURS, tunnelHttpCore.ts). */
const FORGET_AFTER_MS = 12 * 60 * 60 * 1000;

/** agent id -> tunnel id -> when it was first served here. */
const served = new Map<string, Map<string, number>>();

/** A request of this tunnel passed every gate and is served by this process. */
export function noteHttpTunnelServed(agentId: string, tunnelId: string): void {
  if (!apiSlotsConfigured()) return;
  const now = Date.now();
  const tunnels = served.get(agentId) ?? new Map<string, number>();
  if (tunnels.has(tunnelId)) return;
  for (const [id, since] of tunnels) if (now - since > FORGET_AFTER_MS) tunnels.delete(id);
  tunnels.set(tunnelId, now);
  served.set(agentId, tunnels);
}

/** End rows that are still open. The page around the tunnel reads the reason and opens a new one. */
export async function endMovedHttpTunnels(tunnelIds: string[]): Promise<void> {
  await withSystemDbAccessContext(async () => {
    await db.update(tunnelSessions)
      .set({ status: 'disconnected', errorMessage: AGENT_MOVED_REASON, endedAt: new Date() })
      .where(and(inArray(tunnelSessions.id, tunnelIds), eq(tunnelSessions.type, 'proxy'), inArray(tunnelSessions.status, [...OPEN])));
  });
}

/** The agent's socket here ended: so do its tunnels, and what they are waiting for. */
export function endHttpTunnelsOnAgentMove(agentId: string): void {
  const tunnels = served.get(agentId);
  if (!tunnels) return;
  served.delete(agentId);
  const ids = [...tunnels.keys()];
  endMovedHttpTunnels(ids).catch((err: unknown) => {
    // The next request of such a page ends its row (tunnelHttpCore.ts).
    console.error(`[tunnelHttpSessions] ending tunnels ${ids.join(', ')} of agent ${agentId.slice(0, 12)} failed:`, err);
  });
  for (const id of ids) cancelPendingAgentCommandsByPrefix(tunnelHttpCommandPrefix(id), AGENT_MOVED_REASON);
}

export function __resetHttpTunnelSessionsForTest(): void {
  served.clear();
}
