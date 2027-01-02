/**
 * Agent routing (#13656 W2c): the one module an agent disconnect outside the
 * socket owner's own code goes through, and the one sends and online checks
 * move to. The monitor test, dev push and Wake-on-LAN sends moved here with
 * the relay work (W2b, #14249).
 *
 * The socket map lives in routes/agentWs.ts and holds THIS process's sockets
 * only. With more than one API process (and on the worker role, which holds
 * none) a direct call to it answers "offline" for an agent connected
 * elsewhere, and a direct close reaches one process. This module is built over
 * the relay facade (services/agentCommandRelay.ts) and its evict fan-out
 * (services/agentCommandRelayEvict.ts), which reach the others.
 * services/agentRouting.contract.test.ts keeps every other file off the
 * socket-local functions, except the ones it lists by name and wave.
 *
 *   - `dispatch` and `isOnline` answer from the local socket first. Only for
 *     an agent not connected here, and only outside a held DB context, do
 *     they read the presence lease; inside one they answer as the local map
 *     did (no Redis wait inside a transaction, #1105).
 *   - The lease matters only when this process holds no socket map (the worker
 *     role) or knows of another API process ({@link otherSocketOwnersKnown}).
 *     With one API process its own map is the whole answer, as on main:
 *     `isOnline` makes no Redis call, and `dispatch` and `sendIfConnected` are
 *     the direct call itself: checked and written in the caller's tick, with
 *     no relay and no retry ({@link onlySocketOwner}). The one wait it can
 *     have is for the command's delivery record (#14621), written first and
 *     bounded, while COMMAND_RECONCILE is on for the device's organization.
 *   - `disconnect`, `disconnectGeneration` and (after its read)
 *     `disconnectWhere` are synchronous: this process's socket is closed
 *     inside the call, in the caller's tick, exactly as the direct call did.
 *     Only the fan-out to the other processes is deferred: published after the
 *     caller's transaction commits (at once outside one), and ignored by this
 *     process as its own.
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
import { dispatchCommandToAgent, dispatchDisposition, isAgentConnectedAnywhere, type DispatchDisposition, type DispatchOptions } from './agentCommandRelay';
import { NOT_RECORDED } from './commandDeliveryOrder';
import { broadcastAgentDisconnect, type AgentEvictCloseCode, type EvictRequest } from './agentCommandRelayEvict';
import { recordAgentRoutingFanout } from './agentRoutingMetrics';
import { localAgentSockets, type LocalAgentSockets } from './localAgentSockets';
import { provenPeerInstances } from './instanceRegistry';
import { publishAgentCredentialRevocation } from './agentCredentialRevocation';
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
 * This process's socket map when it is the only one known, else null: it holds
 * no map (the worker role), or another API process is proven. The map then
 * decides a send alone, and synchronously. An old lease in Redis, this
 * process's own included, must not turn a local miss into a relay.
 */
function onlySocketOwner(): LocalAgentSockets | null {
  return otherSocketOwnersKnown() ? null : localAgentSockets();
}

/**
 * Send a command to the agent wherever its socket is: a local write when it is
 * connected here, else a relay to the owner. With one API process, the local
 * write only, made before this returns. Never rejects. Map the outcome
 * with {@link dispatchDisposition}: `delivered` = written, `uncertain` = may
 * have been written (keep any claim, never retry), `not_delivered` = nothing
 * was sent. The relay refuses inside a held DB context (#1105): call after
 * commit.
 */
export async function dispatch(
  agentId: string,
  command: AgentCommand,
  opts?: DispatchOptions,
): Promise<DispatchOutcome> {
  const only = opts?.forceRelay ? null : onlySocketOwner();
  if (!only) return dispatchCommandToAgent(agentId, command, opts);
  try {
    const written = await only.writeCommandToLocalSocket(agentId, command, { recordUnder: opts?.recordUnder });
    if (written === 'written') return { status: 'sent', via: 'local' };
    if (written === 'not_recorded') return NOT_RECORDED;
    return { status: 'offline' };
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    return { status: 'infrastructure_error', message: `local send threw: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Whether the agent is connected to any API process: a local socket, or a
 * presence lease. A lease read that fails answers false. Inside a held DB
 * context the lease is not read and only the local socket answers, as the
 * direct isAgentConnected call did: a Redis wait there would pin the caller's
 * pooled connection idle-in-transaction (#1105), and with one API process the
 * local map is the whole answer.
 */
export async function isOnline(agentId: string): Promise<boolean> {
  if (localAgentSockets()?.isAgentConnected(agentId)) return true;
  if (hasDbAccessContext()) return false;
  // One socket-owning process: its own map holds every socket (#13656 W2b).
  if (onlySocketOwner()) return false;
  return isAgentConnectedAnywhere(agentId);
}

/**
 * Whether the agent's socket is connected to THIS process, answered in the
 * caller's tick: no `await`, no Redis, whatever the registry says. What
 * `isOnline` answers inside a held DB context, for a caller that must not
 * yield between checks (Wake-on-LAN relay selection scans its candidates in
 * one tick, as it did on main, #14332). False on a process without a socket
 * map (the worker role).
 */
export function isConnectedHere(agentId: string): boolean {
  return localAgentSockets()?.isAgentConnected(agentId) ?? false;
}

/**
 * Send a command to an agent that is connected (#13656 W2b). With one API
 * process this is the check and the write its callers made on main, with
 * nothing between them but the command's delivery record when it needs one
 * (#14621): no other `await` or Redis. A write that throws there is
 * `uncertain` too: the frame may have left (#14831).
 * Otherwise {@link isOnline}, then {@link dispatch}. `not_connected`: no API process holds the agent, so
 * nothing was sent, which is how a caller that checked `isAgentConnected`
 * before its send answered. Otherwise the send's disposition: `uncertain`
 * means that the write could not be confirmed, and must never be reported as
 * sent. Inside a held DB context only this process's sockets are considered
 * and nothing is relayed (#1105).
 */
export async function sendIfConnected(
  agentId: string,
  command: AgentCommand,
  opts?: Pick<DispatchOptions, 'recordUnder'>,
): Promise<'not_connected' | DispatchDisposition> {
  const only = onlySocketOwner();
  if (only) {
    if (!only.isAgentConnected(agentId)) return 'not_connected';
    const written = await only.writeCommandToLocalSocket(agentId, command, opts);
    if (written === 'write_failed') return 'uncertain';
    return written === 'written' ? 'delivered' : 'not_delivered';
  }
  if (!(await isOnline(agentId))) return 'not_connected';
  return dispatchDisposition(await dispatch(agentId, command, opts));
}

/**
 * Whether another API process is known to be running, from this process's
 * instance-registry checks alone: no Redis call, so it may be asked inside a
 * held DB context. False with one API process, and also for the first
 * grace (`UNSUPPORTED_TOPOLOGY_GRACE_MS`, 40 s) after another one starts, or while the
 * registry cannot be read: doubt is never evidence of a peer
 * (`provenPeerInstances`, services/instanceRegistry.ts).
 */
export function otherSocketOwnersKnown(): boolean {
  return provenPeerInstances().length > 0;
}

/**
 * Close the agent's socket on every API process. This process's socket is
 * closed inside this call, before it returns, and its result is returned
 * (`not-connected` on a process without a socket map). The fan-out to the
 * other processes is published after the caller's transaction commits (at
 * once outside one; never on a rollback), so the reconnect it forces meets the
 * committed change.
 */
export function disconnect(
  agentId: string,
  code: AgentEvictCloseCode,
  reason: string,
): AgentWsDisconnectResult {
  const local = localAgentSockets()?.disconnectAgent(agentId, code, reason) ?? 'not-connected';
  const request: EvictRequest = { agentId, code, reason };
  runAfterDbContextCommit('agentRouting.disconnect', () => broadcastAgentDisconnect([request]));
  return local;
}

export type DisconnectWhereResult =
  | { status: 'scheduled'; agentCount: number }
  /** The device read failed (reported); nothing was closed. */
  | { status: 'read_failed' };

/**
 * Close the sockets of every agent enrolled in `orgIds`, on every API process.
 * The agents are read under the caller's DB context (a savepoint when one is
 * held, so a failed read cannot abort the caller's transaction); then as
 * {@link disconnect}: local close at once, fan-out after commit.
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

  const local = localAgentSockets();
  if (local) for (const agentId of agentIds) local.disconnectAgent(agentId, code, reason);
  const requests: EvictRequest[] = agentIds.map((agentId) => ({ agentId, code, reason }));
  runAfterDbContextCommit('agentRouting.disconnectWhere', () => broadcastAgentDisconnect(requests));
  return { status: 'scheduled', agentCount: agentIds.length };
}

/**
 * Close the agent's sockets admitted by any of `revokedTokenHashes`, on every
 * API process: this process's inside this call (synchronously, as the direct
 * call did), the others through the credential revocation channel (each
 * receiver closes only a socket admitted by one of the hashes). The publish
 * is never awaited, happens only when there are hashes, and runs after the
 * caller's transaction commits (at once outside one; never on a rollback).
 * With `closeCode` the other processes close with that code and `reason`;
 * without it they use their defaults (4001, "Agent credentials revoked"), as
 * before. Returns the local result.
 */
export function disconnectGeneration(
  agentId: string,
  revokedTokenHashes: string[],
  reason: string,
  closeCode?: AgentCredentialRevocationCloseCode,
): AgentWsDisconnectResult {
  try {
    const local = localAgentSockets();
    if (!local) return 'not-connected';
    // Without a close code the call is the three-argument one the callers made
    // on main, so the receiver's default (4001) applies.
    return closeCode === undefined
      ? local.disconnectAgentCredentialGeneration(agentId, revokedTokenHashes, reason)
      : local.disconnectAgentCredentialGeneration(agentId, revokedTokenHashes, reason, closeCode);
  } finally {
    // Published even when the local close threw: the revocation is committed.
    if (revokedTokenHashes.length > 0) {
      runAfterDbContextCommit('agentRouting.disconnectGeneration', () =>
        publishAgentCredentialRevocation({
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
        ));
    }
  }
}
