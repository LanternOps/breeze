/**
 * One agent socket's presence lifecycle (#13656 W2a): its Redis lease, the
 * device `online` write that goes with it, and the decision to write `offline`
 * when it closes. routes/agentWs.ts owns the sockets and supplies the effects.
 *
 * Nothing here is shared between sockets and nothing is locked: a socket whose
 * database or Redis call hangs delays only itself.
 *
 * Why a close never writes a live device offline. X closes while S, the newest
 * socket accepted for the agent on any process, is live. (An agent dials one
 * socket at a time, so an older one is a leftover.) X reads the device row with its version, then
 * asks Redis to release its lease, then writes offline only if the row still
 * has that version.
 *   - S's lease landed before that release: Redis answers `superseded`, and X
 *     writes nothing.
 *   - It landed after: S sends its online write only once its lease is
 *     confirmed, so after X's read, and the write changes the row's version. If
 *     it commits first, X's write misses; if it commits second, the device is
 *     online.
 * Only a Redis fault breaks the order (no answer to S's lease write in time, or
 * S's lease lost when X asks). Then the device can go offline, and S's next
 * confirmed renewal repairs it: the lease has another `since` than the one the
 * last online write was sent under.
 * No answer to X's own release in time is the third fault. X then writes offline as
 * closes did before presence leases (with one process nothing newer can be
 * live). With more than one process, S's lease is unchanged, so no repair is
 * owed: the device stays offline until S's agent sends its next heartbeat.
 * When the newest socket itself closes, the device goes offline at once. Should
 * an older socket be alive after all, the same rule covers it: the release
 * deleted its lease, so its next pong creates one and repairs the status.
 */
import {
  releaseAgentPresence,
  writeAgentPresenceFenced,
  type AgentPresenceReleaseResult,
  type AgentPresenceWrite,
  type AgentPresenceIdentity,
} from './agentPresence';

/**
 * How long a connect's online write waits for the answer to its lease write.
 * One Redis round trip when Redis is healthy; the wait holds no database
 * connection, and the socket is installed and routable before it starts.
 */
export const AGENT_PRESENCE_LEASE_WAIT_MS = 250;

/**
 * How long a close waits for the answer to its confirming release. An agent
 * redials after 0.7 s at the earliest, and its online write changes the row's
 * version: a close that waits for the Redis command timeout (seconds) misses
 * its write, and the disconnect is recorded nowhere (#14284).
 */
export const AGENT_PRESENCE_RELEASE_WAIT_MS = 500;

export type AgentOnlineWriteKind = 'open' | 'repair';
export type AgentSocketCloseKind = 'close' | 'error';

export interface AgentSocketPresenceEffects {
  /** This socket is open and is the one installed for the agent in this process. */
  isLive(): boolean;
  /** A newer socket holds the lease: close this one (4042). It is not live from here on. */
  closeSuperseded(): void;
  /**
   * Write the device online. `open`: any status becomes online, except an
   * `updating` that was announced lately. `repair`: only `offline` does. `beforeSend` runs immediately before the UPDATE is
   * sent.
   * Resolves `true` once committed, `false` on a failure it has counted and
   * logged. Never rejects.
   */
  writeOnline(kind: AgentOnlineWriteKind, beforeSend: () => void): Promise<boolean>;
  /** The W08 admission gate: null leaves the offline flip to the offline detector. */
  admitOfflineWrite(kind: AgentSocketCloseKind): (() => void) | null;
  /** The device's status and row version. */
  readStatus(kind: AgentSocketCloseKind): Promise<{ status: string; version: string } | undefined>;
  /** Write offline only while the row still has this version: any write since the read wins. */
  transitionOffline(version: string): Promise<unknown>;
  reportCloseFailure(kind: AgentSocketCloseKind, step: 'read' | 'transition', err: unknown): void;
  /** Redis; replaced only by the interleaving explorer. */
  writeLease?(): Promise<AgentPresenceWrite>;
  releaseLease?(): Promise<AgentPresenceReleaseResult>;
  leaseWait?(): Promise<void>;
  releaseWait?(): Promise<void>;
}

export interface AgentSocketPresence {
  readonly identity: AgentPresenceIdentity;
  /**
   * Right after the socket is installed: send the lease write, wait for its
   * answer (bounded), write the device online. `replaced` is the socket this one replaced in this process.
   */
  open(replaced?: AgentSocketPresence): Promise<void>;
  /** Pong or heartbeat: refresh the lease, and repair `online` when it is owed. */
  renew(): Promise<void>;
  /** The socket left the process's map without a close: give the lease up. */
  release(): void;
  /** The socket closed and left the map: give the lease up and decide about offline. Never rejects. */
  close(kind: AgentSocketCloseKind): Promise<void>;
  /** Settles when no online write sent by this socket, or by one it replaced, is still running. */
  onlineWritesSettled(): Promise<unknown>;
}

export function createAgentSocketPresence(
  agentId: string,
  instanceId: string,
  identity: AgentPresenceIdentity,
  effects: AgentSocketPresenceEffects,
): AgentSocketPresence {
  const writeLease = effects.writeLease ?? (() => writeAgentPresenceFenced(agentId, instanceId, identity));
  const leaseWait = effects.leaseWait ?? (() => new Promise<void>((resolve) => {
    setTimeout(resolve, AGENT_PRESENCE_LEASE_WAIT_MS).unref();
  }));
  const releaseWait = effects.releaseWait ?? (() => new Promise<void>((resolve) => {
    setTimeout(resolve, AGENT_PRESENCE_RELEASE_WAIT_MS).unref();
  }));
  const releaseLease = effects.releaseLease ?? (() => releaseAgentPresence(agentId, identity));

  // `since` of the lease Redis last confirmed to this socket.
  let leaseSince: number | null = null;
  // `since` of the lease that was confirmed when the last successful online
  // write was sent. While the two differ, an online write is owed, and each
  // renewal tries one. A failed write changes nothing, so it stays owed until
  // one succeeds.
  let onlineSince: number | null = null;
  let onlineWrite: Promise<void> | null = null;
  let replacedSocketWrites: Promise<unknown> | null = null;

  const writeOnline = (kind: AgentOnlineWriteKind): Promise<void> => {
    let sentUnder: number | null = null;
    onlineWrite = effects.writeOnline(kind, () => {
      sentUnder = leaseSince;
    }).then((committed) => {
      onlineWrite = null;
      if (committed) onlineSince = sentUnder;
    });
    return onlineWrite;
  };

  /** Send the lease write and act on its answer. `true`: the lease is this live socket's. */
  const confirmLease = async (): Promise<boolean> => {
    const answer = await writeLease();
    // `error` changes nothing: `since` in the next answer tells whether the
    // lease survived.
    if (answer.result === 'error' || !effects.isLive()) return false;
    if (answer.result === 'superseded') {
      effects.closeSuperseded();
      return false;
    }
    leaseSince = answer.since;
    return true;
  };

  const renew = async (): Promise<void> => {
    if (await confirmLease() && onlineSince !== leaseSince && !onlineWrite) await writeOnline('repair');
  };

  // Resolves to nothing, so a long line of reconnects keeps no chain of results.
  const onlineWritesSettled = (): Promise<unknown> => Promise.all([replacedSocketWrites, onlineWrite]).then(() => undefined);

  return {
    identity,
    async open(replaced) {
      replacedSocketWrites = replaced?.onlineWritesSettled() ?? null;
      await Promise.race([confirmLease(), leaseWait()]);
      if (effects.isLive()) await writeOnline('open');
    },
    renew,
    release() {
      void releaseLease();
    },
    async close(kind) {
      // At once: the agent stops being routable here whatever happens below.
      void releaseLease();
      // An online write still running could commit after the offline one.
      await onlineWritesSettled();
      const done = effects.admitOfflineWrite(kind);
      if (!done) return;
      let step: 'read' | 'transition' = 'read';
      try {
        const observed = await effects.readStatus(kind);
        if (!observed) {
          console.warn(`[AgentWs] Device not found for agent ${agentId} on ${kind}, skipping status update`);
          return;
        }
        if (observed.status !== 'online') {
          // 'updating' is kept: the offline detector times a stale one out.
          if (observed.status === 'updating') console.log(`[AgentWs] Preserving 'updating' status for agent ${agentId} on ${kind}`);
          return;
        }
        // Asked again, because only an answer that comes after the read
        // proves that a newer socket's online write is not in what was read.
        // Only that definite answer skips the write. Without an answer (Redis
        // failed, or did not answer in time) the close writes offline as it did before
        // presence leases: with one process nothing newer can exist then.
        // With more than one, a newer socket elsewhere can be live; the CAS
        // below still loses to any online write since the read, and otherwise
        // the device is offline until that agent's next heartbeat.
        const owner = await Promise.race([releaseLease(), releaseWait()]);
        if (owner === 'superseded') {
          console.log(`[AgentWs] Agent ${agentId}: not writing offline on ${kind} (another connection holds the agent)`);
          return;
        }
        step = 'transition';
        await effects.transitionOffline(observed.version);
      } catch (err) {
        effects.reportCloseFailure(kind, step, err);
      } finally {
        done();
      }
    },
    onlineWritesSettled,
  };
}
