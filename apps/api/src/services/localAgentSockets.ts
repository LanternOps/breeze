/**
 * This process's agent socket map, as services/agentRouting.ts, the disconnect
 * fan-out and the periodic re-check see it (#13656 W2c).
 *
 * routes/agentWs.ts registers itself here when it loads. Routing reads it
 * synchronously, so a disconnect closes the local socket in the same tick as
 * the direct call it replaced, with no `await import()` in between (a pending
 * command send could otherwise run against the still-open socket).
 *
 * Nothing registered means routes/agentWs.ts is not loaded in this process,
 * so there is no socket map and no socket: the worker role, or a module graph
 * that never mounted the agent routes. Every answer is then "not connected",
 * which is what the socket map itself would say. This module imports no
 * runtime code, so a worker's import closure never reaches the socket map
 * through it (services/workerEntrypointClosure.contract.test.ts).
 */
import type {
  AgentCommand,
  AgentCredentialRevocationCloseCode,
  AgentSocketRevalidation,
  AgentWsDisconnectResult,
  LocalCommandWrite,
  LocalWriteOptions,
} from '../routes/agentWs';

export interface LocalAgentSockets {
  isAgentConnected(agentId: string): boolean;
  /** The agent's socket here is open, not superseded, and carries `connectionToken` when one is given. Asked through routes/liveAgentSocket.ts. */
  hasLiveSocket(agentId: string, connectionToken?: string): boolean;
  /** The connection token of the socket {@link hasLiveSocket} speaks of, or null. Names the socket a command is about to go out on. */
  liveSocketToken(agentId: string): string | null;
  /** Writes a session-bound frame or probe to the agent's socket here, synchronously. False when it was not written (routes/agentWs.ts `sendCommandToAgent`). */
  sendCommandToAgent(agentId: string, command: AgentCommand): boolean;
  /** Writes any command to the agent's socket here: synchronously, or after its delivery record (routes/agentWs.ts `writeCommandToLocalSocket`). */
  writeCommandToLocalSocket(agentId: string, command: AgentCommand, opts?: LocalWriteOptions): LocalCommandWrite | Promise<LocalCommandWrite>;
  /** Unfenced close of the agent's one socket here (routes/agentWs.ts `disconnectAgent`). */
  disconnectAgent(agentId: string, code: number, reason: string): AgentWsDisconnectResult;
  /** Closes the socket only when it was admitted by one of the hashes. */
  disconnectAgentCredentialGeneration(
    agentId: string,
    revokedTokenHashes: string[],
    reason: string,
    closeCode?: AgentCredentialRevocationCloseCode,
  ): AgentWsDisconnectResult;
  /** The presence epoch of the socket held here, or null (none, or not yet fixed). */
  getAgentPresenceEpoch(agentId: string): number | null;
  /** One batched credential, lifecycle and tenant re-check of every socket held here. Bounded; never rejects. `stopped` ends it before its next batch. */
  revalidateLocalAgentSockets(stopped?: () => boolean): Promise<AgentSocketRevalidation>;
}

let registered: LocalAgentSockets | null = null;

/** Called once by routes/agentWs.ts at load. A later graph's registration replaces it (tests). */
export function registerLocalAgentSockets(sockets: LocalAgentSockets): void {
  registered = sockets;
}

/** The socket map of this process, or null when it holds none. Synchronous. */
export function localAgentSockets(): LocalAgentSockets | null {
  return registered;
}
