/**
 * Agent routing (#13656 W2c): the one module every agent send, online check
 * and disconnect outside the socket owner's own code goes through.
 *
 * The socket map lives in routes/agentWs.ts and holds THIS process's sockets
 * only. With more than one API process (and on the worker role, which holds
 * none) a direct call to it answers "offline" for an agent connected
 * elsewhere, and a direct close reaches one process. This module is built over
 * the relay facade (services/agentCommandRelay.ts) and its evict fan-out
 * (services/agentCommandRelayEvict.ts), which reach the others.
 * services/agentRouting.contract.test.ts keeps every other file off the
 * socket-local functions.
 *
 * With one API process each function behaves as the direct call it replaces:
 *
 *   - `dispatch` and `isOnline` answer from the local socket first, and only
 *     read the presence lease when the agent is not connected here.
 *   - `disconnect` and `disconnectWhere` close this process's sockets at once,
 *     as before, and after the caller's transaction commits publish one
 *     fan-out message, which this process ignores as its own.
 *   - `disconnectGeneration` closes locally and publishes the credential
 *     revocation, exactly as its four callers did by hand.
 *
 * With several processes the fan-out reaches every process that subscribes
 * (every socket owner), not only the one the presence lease names, and a local
 * close does not end it: a superseded socket can outlive its lease on a
 * process the lease no longer names.
 */
import { and, inArray, isNotNull } from 'drizzle-orm';
import { db, hasDbAccessContext, runAfterDbContextCommit, withDbTransaction } from '../db';
import { devices } from '../db/schema';
import { captureException } from './sentry';
import { closeLocalAgentSockets, dispatchCommandToAgent, isAgentConnectedAnywhere } from './agentCommandRelay';
import { broadcastAgentDisconnect, type AgentEvictCloseCode, type EvictRequest } from './agentCommandRelayEvict';
import { recordAgentRoutingFanout } from './agentRoutingMetrics';
import type {
  AgentCommand,
  AgentCredentialRevocationCloseCode,
  AgentWsDisconnectResult,
} from '../routes/agentWs';
import type { DispatchOutcome } from './agentCommandRelay';

export { dispatchDisposition } from './agentCommandRelay';
export type { DispatchDisposition, DispatchOutcome } from './agentCommandRelay';
export type { AgentEvictCloseCode } from './agentCommandRelayEvict';
export type { AgentWsDisconnectResult } from '../routes/agentWs';

/**
 * Send a command to the agent wherever its socket is: a local write when it is
 * connected here, else a relay to the owner. Never rejects. Map the outcome
 * with {@link dispatchDisposition}: `delivered` = written, `uncertain` = may
 * have been written (keep any claim, never retry), `not_delivered` = nothing
 * was sent. The relay refuses inside a held DB context (#1105): call after
 * commit.
 */
export function dispatch(
  agentId: string,
  command: AgentCommand,
  opts?: Parameters<typeof dispatchCommandToAgent>[2],
): Promise<DispatchOutcome> {
  return dispatchCommandToAgent(agentId, command, opts);
}

/**
 * Whether the agent is connected to any API process: a local socket, or a
 * presence lease. A lease read that fails answers false.
 */
export function isOnline(agentId: string): Promise<boolean> {
  return isAgentConnectedAnywhere(agentId);
}

/**
 * Close the agent's socket on every API process. This process's socket closes
 * now and its result is returned (`not-connected` on the worker role); the
 * fan-out to the other processes is published after the caller's transaction
 * commits (at once outside one; never on a rollback), so the reconnect it
 * forces meets the committed change. Never awaited past the local close.
 */
export async function disconnect(
  agentId: string,
  code: AgentEvictCloseCode,
  reason: string,
): Promise<AgentWsDisconnectResult> {
  const request: EvictRequest = { agentId, code, reason };
  // Registered before the first await: a caller that does not await this
  // still defers the fan-out to its own commit.
  runAfterDbContextCommit('agentRouting.disconnect', () => broadcastAgentDisconnect([request]));
  const local = await closeLocalAgentSockets([request]);
  return local?.get(agentId) ?? 'not-connected';
}

export type DisconnectWhereResult =
  | { status: 'scheduled'; agentCount: number }
  /** The device read failed (reported); nothing was closed. */
  | { status: 'read_failed' };

/**
 * Close the sockets of every agent enrolled in `orgIds`, on every API process.
 * The agents are read under the caller's DB context (a savepoint when one is
 * held, so a failed read cannot abort the caller's transaction); then as
 * {@link disconnect}: local close now, fan-out after commit.
 */
export async function disconnectWhere(
  orgIds: readonly string[],
  code: AgentEvictCloseCode,
  reason: string,
): Promise<DisconnectWhereResult> {
  if (orgIds.length === 0) return { status: 'scheduled', agentCount: 0 };
  let agentIds: string[];
  try {
    const read = async () => db
      .select({ agentId: devices.agentId })
      .from(devices)
      .where(and(inArray(devices.orgId, [...orgIds]), isNotNull(devices.agentId)));
    const rows = await (hasDbAccessContext() ? withDbTransaction(read) : read());
    agentIds = [...new Set(rows.map((row) => row.agentId).filter((id): id is string => Boolean(id)))];
  } catch (err) {
    console.error('[agentRouting] reading the agents to disconnect failed:', err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return { status: 'read_failed' };
  }
  if (agentIds.length === 0) return { status: 'scheduled', agentCount: 0 };

  const requests: EvictRequest[] = agentIds.map((agentId) => ({ agentId, code, reason }));
  runAfterDbContextCommit('agentRouting.disconnectWhere', () => broadcastAgentDisconnect(requests));
  await closeLocalAgentSockets(requests);
  return { status: 'scheduled', agentCount: agentIds.length };
}

/**
 * Close the agent's sockets admitted by any of `revokedTokenHashes`, on every
 * API process: this process's now, the others through the credential
 * revocation channel (each receiver closes only a socket admitted by one of
 * the hashes). The publish is not awaited, and only happens when there are
 * hashes. With `closeCode` the other processes close with that code and
 * `reason`; without it they use their defaults (4001, "Agent credentials
 * revoked"), as before. Returns the local result.
 */
export async function disconnectGeneration(
  agentId: string,
  revokedTokenHashes: string[],
  reason: string,
  closeCode?: AgentCredentialRevocationCloseCode,
): Promise<AgentWsDisconnectResult> {
  // Loaded lazily, like the relay's socket-local calls (#4141). The credential
  // callers are API routes; on the worker role the map is empty and the local
  // close answers not-connected.
  const ws = await import('../routes/agentWs');
  let local: AgentWsDisconnectResult;
  try {
    // Without a close code the call is the three-argument one the callers made
    // on main, so the receiver's default (4001) applies.
    local = closeCode === undefined
      ? ws.disconnectAgentCredentialGeneration(agentId, revokedTokenHashes, reason)
      : ws.disconnectAgentCredentialGeneration(agentId, revokedTokenHashes, reason, closeCode);
  } catch (err) {
    console.error(`[agentRouting] local credential disconnect for ${agentId.slice(0, 12)} threw:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    local = 'close-failed';
  }
  if (revokedTokenHashes.length > 0) {
    void ws.publishAgentCredentialRevocation({
      agentId,
      revokedTokenHashes,
      ...(closeCode !== undefined ? { closeCode, closeReason: reason } : {}),
    }).then(
      (result) => recordAgentRoutingFanout('credential_revocation', result),
      (err: unknown) => {
        // publishAgentCredentialRevocation answers 'failed' rather than rejecting.
        recordAgentRoutingFanout('credential_revocation', 'failed');
        captureException(err instanceof Error ? err : new Error(String(err)));
      },
    );
  }
  return local;
}
