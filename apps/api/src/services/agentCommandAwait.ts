/**
 * Promise-correlated agent command await helper.
 *
 * Sends a command to a connected agent and awaits its result over the
 * WebSocket command-result channel, correlating by command id. The caller
 * gets back a typed Promise instead of having to wire up a callback manually.
 *
 * Usage:
 *   const result = await sendCommandToAgentAwaitResult(agentId, command, 30_000);
 *
 * The companion `resolvePendingAgentCommand` is called from the agentWs
 * processCommandResult dispatcher whenever a command_result message arrives,
 * so any in-flight awaited command resolves automatically.
 *
 * This module is API-ROLE-AFFINE BY DESIGN (wave 3.5b, #4084): a waiter is
 * resolved only by a command_result arriving on THIS process's WebSocket, and
 * the command goes out only on a socket this process holds. A command result
 * never crosses processes (#13656 W2d: results stay where they are today;
 * agent stdout such as a proxied page or a session list is not put on Redis).
 * When the agent's socket is on another API process, the await answers
 * "agent offline" at once, as it does for an agent with no socket. With slots
 * configured the request reaches the socket owner first (services/apiSlots.ts).
 *
 * What does cross is a cancel by id prefix (tunnel Close): it settles the
 * matching waiters here at once and, after commit, on every other API process
 * (services/clusterWaiters.ts; ids and a fixed code only). With one API
 * process no Redis command is issued on any path of this module.
 */

import { sendCommandToAgent } from '../routes/agentWs';
import { breezeRole } from '../config/env';
import { createClusterWaiters, type ClusterWaitOutcome } from './clusterWaiters';
import { TUNNEL_HTTP_COMMAND_ID_PREFIX } from './tunnelHttpCommandId';

export type AgentCommandAwaitResult = {
  status: string;
  result?: unknown;
  // Agents put structured command output as a JSON string in `stdout`
  // (Go CommandResult.Stdout via NewSuccessResult) — e.g. http_request returns
  // {status,headers,bodyB64,truncated}. Forwarded so awaited callers can read it.
  stdout?: string;
  error?: string;
};

/**
 * The only cancel another API process may send this set: tunnel Close, as
 * routes/tunnels.ts sends it, `tunnelHttpCommandPrefix(<tunnel uuid>)` with
 * TUNNEL_CLOSED_ERROR (routes/tunnelHttpCore.ts, not imported: it imports this
 * module; the integration suite sends the real constant). One tunnel's
 * requests, never a wider prefix.
 */
const REMOTE_CANCEL_PREFIX = new RegExp(
  `^${TUNNEL_HTTP_COMMAND_ID_PREFIX}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-$`,
);
const REMOTE_CANCEL_CODE = 'tunnel_closed';

/** Results stay in memory on the socket owner: no remote resolve. */
const pending = createClusterWaiters<AgentCommandAwaitResult>('agent-command', {
  remoteResolve: false,
  remoteCancel: (prefix, code) => code === REMOTE_CANCEL_CODE && REMOTE_CANCEL_PREFIX.test(prefix),
});

function toResult(outcome: ClusterWaitOutcome<AgentCommandAwaitResult>): AgentCommandAwaitResult {
  switch (outcome.kind) {
    case 'local': return outcome.value;
    case 'cancelled': return { status: 'failed', error: outcome.code };
    case 'timeout': return { status: 'failed', error: 'timeout waiting for agent command result' };
    // Unreachable: this waiter set rejects remote resolves (a result cannot cross).
    case 'remote':
      console.error('[agentCommandAwait] a command waiter was settled from another process; command results never cross');
      return { status: 'failed', error: 'agent command result unavailable' };
  }
}

/**
 * Send a command to an agent and await its result.
 *
 * Resolves with the result payload when `resolvePendingAgentCommand` is called
 * for the same command id. Resolves with `{status:'failed'}` if the agent is
 * offline (sendCommandToAgent returns false) or if timeoutMs elapses.
 */
export function sendCommandToAgentAwaitResult(
  agentId: string,
  command: { id: string; type: string; payload: Record<string, unknown> },
  timeoutMs: number,
): Promise<AgentCommandAwaitResult> {
  // Wave 3.5b (#4084): fail LOUDLY in the worker role rather than resolving
  // {status:'failed', error:'agent offline'} for every call — that would be
  // indistinguishable from a real offline agent and would hide the actual
  // bug (this helper called from a process with no sockets and no way to
  // ever see the result).
  if (breezeRole() === 'worker') {
    throw new Error(
      '[BREEZE_ROLE] sendCommandToAgentAwaitResult is socket-local and api-role-affine '
      + '(its correlation map cannot resolve cross-process) — it cannot run in the worker role',
    );
  }
  const sent = sendCommandToAgent(agentId, command);
  if (!sent) {
    return Promise.resolve({ status: 'failed', error: 'agent offline' });
  }

  return new Promise<AgentCommandAwaitResult>((resolve) => {
    pending.register(command.id, timeoutMs, (outcome) => resolve(toResult(outcome)));
  });
}

/**
 * Resolve a pending awaited command by id.
 *
 * Called from agentWs.processCommandResult for every incoming command_result
 * message. Is a no-op when nobody is awaiting that id (the common case for
 * non-awaited fire-and-forget commands).
 *
 * Returns true if a pending entry was found and resolved, false otherwise.
 * Callers use this to short-circuit further dispatch when the result has been
 * fully consumed by an awaiting promise (e.g. http_request proxy commands that
 * have no device_commands row and would otherwise trigger needless DB lookups
 * plus a console.warn per result).
 */
export function resolvePendingAgentCommand(
  commandId: string,
  result: AgentCommandAwaitResult,
): boolean {
  // Local only, synchronous, no Redis: an unmatched id is the common case
  // (every fire-and-forget command) and is never announced.
  return pending.resolveLocal(commandId, result);
}

/**
 * Resolve every in-flight awaited command whose id starts with `prefix` as
 * `{status:'failed', error}`. Used by tunnel Close (spec 2026-10-06 §4) to
 * cancel that tunnel's proxied requests. Settles this process's waiters at once
 * and answers how many; the waiters of other API processes are settled after
 * the surrounding transaction commits (#13656 W2d), best-effort: a process that
 * misses it waits out its timeout. Other processes are told only for one
 * tunnel's prefix (`http-req-<tunnel uuid>-`) with `tunnel_closed`; any other
 * prefix or error cancels here only. Requests that have passed their
 * gates but not yet been sent are refused by the status re-read in
 * `dispatchTunnelHttpRequest` (routes/tunnelHttpCore.ts), which holds across
 * replicas.
 */
export function cancelPendingAgentCommandsByPrefix(prefix: string, error: string): number {
  return pending.cancelByPrefix(prefix, error);
}
