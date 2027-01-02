import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { remoteSessions, tunnelSessions, devices, users } from '../db/schema';
import { revokeViewerSession } from './viewerTokenRevocation';
import { dispatchCommandToAgent } from './agentCommandRelay';
import { closeLocalTerminalSession, closeLocalTunnelSession } from './remoteSessionSocketLocal';
import { SIGNED_OUT_ERROR_MESSAGE } from './remoteSessionSignIn';
import { captureException } from './sentry';
import type { RemoteSessionEndReason } from '@breeze/shared';
import {
  buildStopDesktopCommand,
  runTerminalWrite,
  terminalIntentSet,
  terminalSessionReturning,
  toTerminalSessionRow,
  type TerminalSessionRow,
} from './remoteDesktopTerminalIntent';

// Live statuses a teardown may disconnect. Terminal rows (`disconnected`,
// `failed`) are intentionally excluded: matching them (e.g. via
// `ne(status,'disconnected')`) would also sweep historical `failed` rows and
// overwrite their `endedAt`, corrupting session history for no benefit.
export const ACTIVE_REMOTE_SESSION_STATUSES = ['pending', 'connecting', 'active'] as const;

/**
 * A session row a teardown has just marked `disconnected`. Desktop rows must
 * carry the terminal generation the contract wrote so the stop
 * can name it; tunnel rows have no generation.
 */
export type DisconnectedSession = {
  id: string;
  type: string;
  deviceId: string;
  terminalGeneration?: bigint | null;
};

// This module reaches no route file (#4142): agent signals go through the
// relay facade (services/agentCommandRelay.ts), and a live terminal/tunnel
// browser socket on THIS process is closed through the role-safe boundary
// services/remoteSessionSocketLocal.ts, which answers false on a worker.

/** Tunnel rows torn down at once; each may wait on a relay ack. */
const TUNNEL_TEARDOWN_CONCURRENCY = 8;

/**
 * Run `fn` over `items`, at most `limit` at a time. Never rejects: `fn` logs
 * its own failures, and anything it lets escape is logged here.
 */
async function forEachBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item).catch((err: unknown) => {
        console.error('[remoteSessionTeardown] teardown step threw unexpectedly:', err);
      });
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/**
 * Given tunnel rows already marked `disconnected`, revoke their viewer tokens
 * and close the tunnel (locally, or with a `tunnel_close` to the owning
 * agent through the relay, so it reaches the agent on any instance). Rows run
 * concurrently, at most {@link TUNNEL_TEARDOWN_CONCURRENCY} at a time, and a
 * failure on one never stops the others. Exported for writers that disconnect
 * tunnels inside their own transaction and tear down after it commits (the
 * install incarnation boundary, services/deviceInstallBoundary).
 */
export async function teardownDisconnectedTunnels(disconnected: DisconnectedSession[]): Promise<void> {
  if (disconnected.length === 0) return;
  const agentByDevice = new Map<string, string | null>();
  try {
    const deviceIds = Array.from(new Set(disconnected.map((row) => row.deviceId)));
    const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .select({ id: devices.id, agentId: devices.agentId })
      .from(devices)
      .where(inArray(devices.id, deviceIds))));
    for (const row of rows) agentByDevice.set(row.id, row.agentId ?? null);
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  await Promise.all(disconnected.map((row) => revokeViewerSession(row.id).catch((err) => {
    console.error(`[remoteSessionTeardown] Failed to revoke tunnel ${row.id}:`, err);
  })));

  await forEachBounded(disconnected, TUNNEL_TEARDOWN_CONCURRENCY, async (row) => {
    let closedLocally = false;
    try {
      closedLocally = await closeLocalTunnelSession(row.id);
    } catch (err) {
      console.error(`[remoteSessionTeardown] Failed to close tunnel socket ${row.id}:`, err);
    }
    const agentId = agentByDevice.get(row.deviceId);
    if (closedLocally || !agentId) return;
    try {
      // Outside any held DB context: the relay refuses to run inside one (#4142).
      await runOutsideDbContext(() => dispatchCommandToAgent(agentId, {
        id: `tun-close-${row.id}`,
        type: 'tunnel_close',
        payload: { tunnelId: row.id },
      }));
    } catch (err) {
      console.error(`[remoteSessionTeardown] Failed to send tunnel_close for tunnel ${row.id}:`, err);
    }
  });
}

/**
 * Given session rows already marked `disconnected`, push the per-session
 * teardown that the DB UPDATE alone does NOT achieve: revoke the viewer token,
 * signal the owning agent to stop the OS-level stream, and close any live
 * terminal socket on this instance.
 *
 * Shared by every teardown trigger — user suspension, device
 * quarantine/decommission, and the admin `/stale` sweep — so all of them tear
 * down the peer-to-peer stream identically. Before this existed, callers only
 * marked the row + revoked the viewer token, which blocks reconnect but leaves
 * the live WebRTC desktop (Flow-B) and the live terminal PTY running with the
 * API server out of the loop.
 *
 * Per-session calls are best-effort: a failure on one session is logged and
 * does not prevent the others from being torn down.
 *   - desktop → `stop_desktop` to the agent (handles direct + SYSTEM-helper).
 *   - terminal → `terminal_stop` to the agent (kills the PTY, also across
 *     instances) AND `closeTerminalSession` to drop any live socket held on
 *     this instance.
 *   - file_transfer → viewer-token revoke only (no streaming channel to stop).
 */
export async function teardownDisconnectedSessions(
  disconnected: DisconnectedSession[]
): Promise<void> {
  if (disconnected.length === 0) return;

  // Resolve the owning agent id for each affected device so we can signal the
  // OS-level teardown. One targeted SELECT keyed on the device ids we just
  // disconnected (agentId lives on devices, not remoteSessions). A failure here
  // is non-fatal: the rows are already disconnected and viewer tokens are
  // revoked below regardless — we just can't push stop_desktop/terminal_stop.
  const agentByDevice = new Map<string, string | null>();
  try {
    const deviceIds = Array.from(new Set(disconnected.map((s) => s.deviceId)));
    const deviceRows = await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        return db
          .select({ id: devices.id, agentId: devices.agentId })
          .from(devices)
          .where(inArray(devices.id, deviceIds));
      })
    );
    for (const row of deviceRows) {
      agentByDevice.set(row.id, row.agentId ?? null);
    }
  } catch (err) {
    console.error(
      `[remoteSessionTeardown] Failed to resolve agents (stop signals skipped):`,
      err
    );
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  // Best-effort viewer-token revocation per session. A rejection on one does
  // not block the rest; an unexpected throw is logged, never swallowed bare.
  await Promise.all(
    disconnected.map((row) =>
      revokeViewerSession(row.id).catch((err) =>
        console.error(
          `[remoteSessionTeardown] Failed to revoke viewer session ${row.id}:`,
          err
        )
      )
    )
  );

  // Signal each session's agent to tear down its stream / PTY, and drop any
  // live terminal socket held locally.
  //
  // Rows run CONCURRENTLY. Each `dispatchCommandToAgent` carries a 5 s ack
  // deadline and this function runs inline inside request handlers (role change
  // / membership removal in `routes/users.ts`, partner suspend in
  // `routes/admin/abuse.ts`), so awaiting row by row turned N revoked sessions
  // into N*5 s of request latency. Within a single row the steps stay
  // sequential — the terminal branch must still learn whether
  // `closeTerminalSession` closed a LOCAL socket before deciding on the
  // `terminal_stop` fallback. `allSettled` (not `all`) because the per-row body
  // is already best-effort and must never reject the whole teardown.
  await Promise.allSettled(disconnected.map(async (row) => {
    const agentId = agentByDevice.get(row.deviceId);
    if (row.type === 'desktop' && agentId) {
      try {
        // Durable relay, NOT the socket-local send: the agent's command socket
        // very often lives on a DIFFERENT API instance (or on none at all if
        // this is a worker-role process), and a socket-local send silently
        // returns false there — leaving the live WebRTC stream running with the
        // session already marked disconnected. The relay reaches whichever
        // instance owns the socket, or reports `offline` honestly.
        //
        // The stop names the terminal generation: the agent's
        // fence tombstones against it and the API binds the stop result back
        // to this exact decision. A row with no generation cannot be stopped
        // through the contract, so it is a loud error, not a bare stop.
        if (row.terminalGeneration == null) {
          // Not a delivery failure: a contract violation in the mechanism
          // that guarantees the stop, so it is escalated, not just logged.
          const invariant = new Error(`session ${row.id} was marked terminal without a terminal generation`);
          captureException(invariant);
          throw invariant;
        }
        // Outside any held DB context: the relay refuses to run inside one
        // (#4142), and this teardown runs inline in request handlers. The
        // send itself touches no database. The request transaction still
        // waits on the ack (known limitation; tracked in #4142).
        const generation = row.terminalGeneration;
        await runOutsideDbContext(() => dispatchCommandToAgent(agentId, buildStopDesktopCommand(row.id, generation)));
      } catch (err) {
        console.error(
          `[remoteSessionTeardown] Failed to send stop_desktop for session ${row.id}:`,
          err
        );
      }
    } else if (row.type === 'terminal') {
      // Close the live terminal socket on THIS instance if present;
      // closeTerminalSession also sends `terminal_stop` to the agent and
      // returns true when it closed a local socket. When the socket is NOT
      // local (false — e.g. it lives on another API instance), fall back to
      // signalling the agent directly so the PTY still dies. This dispatches a
      // single `terminal_stop` per case; any redundant one from a racing
      // path (e.g. the ping-loop backstop) reuses the same `term-stop-<id>`
      // command id and is dropped by the agent's command dedup.
      let closedLocally = false;
      try {
        // Async since Wave 4: the close proof is a cross-replica Redis
        // compare, not a local map lookup. Awaiting keeps the
        // `!closedLocally` agent fallback below honest — a non-awaited
        // promise would always be truthy and silently skip the fallback,
        // leaving a PTY alive on another instance. False on a worker.
        closedLocally = await closeLocalTerminalSession(row.id);
      } catch (err) {
        console.error(
          `[remoteSessionTeardown] Failed to close terminal socket for session ${row.id}:`,
          err
        );
      }
      if (!closedLocally && agentId) {
        try {
          // Same durable-relay reasoning as stop_desktop above: this fallback
          // exists precisely for the case where the socket is NOT local.
          // Outside any held DB context, as stop_desktop above (#4142).
          await runOutsideDbContext(() => dispatchCommandToAgent(agentId, {
            id: `term-stop-${row.id}`,
            type: 'terminal_stop',
            payload: { sessionId: row.id },
          }));
        } catch (err) {
          console.error(
            `[remoteSessionTeardown] Failed to send terminal_stop for session ${row.id}:`,
            err
          );
        }
      }
    }
  }));
}

/**
 * Sentinel returned by {@link terminateUserRemoteSessions} when teardown
 * FAILED (enumeration / bulk-disconnect threw). Distinct from `0`, which
 * means "nothing to do". Callers MUST surface this — a silent `0` on failure
 * would let a suspended operator keep live remote control with no alert.
 */
export const TEARDOWN_FAILED = -1;

/**
 * Force-terminate every live remote or tunnel session owned by a user. Called from
 * account-suspension / deactivation and partner-abuse-suspend paths so a
 * disabled or rogue operator cannot keep live remote-desktop control after
 * being cut off. Finding #3.
 *
 * Revoking the user's JWT / OAuth artifacts does NOT touch remote sessions:
 * the viewer token is an independent JWT and the WebRTC media/input/clipboard
 * flow peer-to-peer to the agent with the API server out of the loop. So for
 * each active session this:
 *   1. marks the row `disconnected` (session list reflects reality),
 *   2. revokes the viewer token — blocks reconnect, and the WS ping loop
 *      closes any live legacy (Flow-A) socket within one interval (#4),
 *   3. signals the owning agent to tear down the live stream immediately via
 *      {@link teardownDisconnectedSessions}: `stop_desktop` for desktop
 *      (peer-to-peer Flow-B WebRTC) and `terminal_stop` + local-socket close
 *      for terminal (the live PTY). Without this a suspended operator keeps
 *      screen/input or a live shell after being cut off.
 *
 * Runs in a fresh system DB scope so it is safe to call from a request handler
 * (PATCH /users/:id) or a background/admin context: `runOutsideDbContext`
 * first breaks out of any caller transaction/RLS context, then
 * `withSystemDbAccessContext` establishes system scope on a separate
 * connection (same pattern as `logSessionAudit`).
 *
 * Tunnel rows follow the same DB-first rule, then revoke their viewer token,
 * close an exact local socket through the normal lifecycle when present, or
 * send a targeted agent close as a fallback. Per-row signaling is best-effort:
 * a failure on one session does not prevent the others from being torn down,
 * and an unexpected throw is logged rather than swallowed bare.
 *
 * @returns the number of sessions marked disconnected (`0` = nothing to do),
 *   or {@link TEARDOWN_FAILED} (`-1`) when the bulk disconnect itself failed.
 *   A `-1` is reported to Sentry here and MUST be surfaced by callers.
 */
export async function terminateUserRemoteSessions(userId: string): Promise<number> {
  const remoteCount = await disconnectAndTeardown(
    eq(remoteSessions.userId, userId),
    `user ${userId}`,
    // Every caller is an access change on the technician's account
    // (password/MFA reset, deactivation, role or membership change).
    'access_revoked',
  );
  const tunnelCount = await disconnectTunnelsAndTeardown(
    eq(tunnelSessions.userId, userId),
    `user ${userId}`,
    'access_revoked',
  );
  return remoteCount === TEARDOWN_FAILED || tunnelCount === TEARDOWN_FAILED
    ? TEARDOWN_FAILED
    : remoteCount + tunnelCount;
}

/**
 * End the desktops of a user that were opened from a sign-in the person has
 * ended themselves (users.signed_out_auth_epoch, see deliberateSignOut.ts). The
 * same rule as the lease renewal, for sessions that recorded their sign-in. A
 * session opened after signing in again goes on.
 *
 * @returns as {@link terminateUserRemoteSessions}.
 */
export async function terminateSignedOutDesktops(userId: string): Promise<number> {
  return disconnectAndTeardown(
    and(
      eq(remoteSessions.userId, userId),
      eq(remoteSessions.type, 'desktop'),
      sql`${remoteSessions.authEpochSnapshot} <= (
        SELECT ${users.signedOutAuthEpoch} FROM ${users} WHERE ${users.id} = ${userId}
      )`,
    )!,
    `user ${userId} after a sign-out`,
    'access_revoked',
    SIGNED_OUT_ERROR_MESSAGE,
  );
}

/**
 * Force-terminate every live remote session targeting a device. Called when a
 * device is quarantined (mTLS cert expiry / compromise) or decommissioned so an
 * isolated/offboarded device cannot keep a live remote-control session open.
 * Device-keyed analog of {@link terminateUserRemoteSessions}: same
 * disconnect → viewer-revoke → agent-stop teardown, scoped by `deviceId`
 * instead of `userId`.
 *
 * @returns the number of sessions marked disconnected (`0` = nothing to do),
 *   or {@link TEARDOWN_FAILED} (`-1`) when the bulk disconnect itself failed.
 */
export async function terminateDeviceRemoteSessions(deviceId: string): Promise<number> {
  const remoteCount = await disconnectAndTeardown(
    eq(remoteSessions.deviceId, deviceId),
    `device ${deviceId}`,
    'device_removed',
  );
  const tunnelCount = await disconnectTunnelsAndTeardown(
    eq(tunnelSessions.deviceId, deviceId),
    `device ${deviceId}`,
    'device_removed',
  );
  return remoteCount === TEARDOWN_FAILED || tunnelCount === TEARDOWN_FAILED
    ? TEARDOWN_FAILED
    : remoteCount + tunnelCount;
}

async function disconnectTunnelsAndTeardown(scopePredicate: SQL, label: string, endReason: RemoteSessionEndReason): Promise<number> {
  let disconnected: DisconnectedSession[];
  try {
    disconnected = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .update(tunnelSessions)
      .set({ status: 'disconnected', endedAt: new Date(), endReason })
      .where(and(scopePredicate, inArray(tunnelSessions.status, [...ACTIVE_REMOTE_SESSION_STATUSES])))
      .returning({ id: tunnelSessions.id, type: tunnelSessions.type, deviceId: tunnelSessions.deviceId })));
  } catch (err) {
    console.error(`[remoteSessionTeardown] Failed to disconnect tunnels for ${label}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return TEARDOWN_FAILED;
  }
  await teardownDisconnectedTunnels(disconnected);
  return disconnected.length;
}

/**
 * Mark every active remote and tunnel session matching `scopePredicate` as
 * `disconnected` (returning the touched rows), then run their respective
 * teardown paths. Shared core of the user- and device-keyed terminate
 * functions.
 *
 * Runs in a fresh system DB scope so it is safe to call from a request handler
 * or a background/admin context: `runOutsideDbContext` first breaks out of any
 * caller transaction/RLS context, then `withSystemDbAccessContext` establishes
 * system scope on a separate connection.
 */
async function disconnectAndTeardown(
  scopePredicate: SQL,
  label: string,
  endReason: RemoteSessionEndReason,
  errorMessage?: string,
): Promise<number> {
  let disconnected: TerminalSessionRow[];

  try {
    disconnected = await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const rows = await runTerminalWrite(() => db
          .update(remoteSessions)
          .set(terminalIntentSet({
            status: 'disconnected',
            endedAt: new Date(),
            endReason,
            ...(errorMessage === undefined ? {} : { errorMessage }),
          }, 'pending'))
          .where(
            and(
              scopePredicate,
              inArray(remoteSessions.status, [...ACTIVE_REMOTE_SESSION_STATUSES])
            )
          )
          .returning(terminalSessionReturning()));
        return rows.map(toTerminalSessionRow);
      })
    );
  } catch (err) {
    // Hard failure: the teardown did not run. Alert via Sentry so it is not
    // silently swallowed, and signal the caller (sentinel) so it can surface a
    // degraded/partial result instead of reporting a clean success while an
    // operator may retain live screen/input/clipboard control.
    console.error(
      `[remoteSessionTeardown] Failed to disconnect sessions for ${label}:`,
      err
    );
    captureException(err instanceof Error ? err : new Error(String(err)));
    return TEARDOWN_FAILED;
  }

  if (disconnected.length === 0) {
    return 0;
  }

  await teardownDisconnectedSessions(disconnected);
  return disconnected.length;
}
