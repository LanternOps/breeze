/**
 * One agent socket's presence lifecycle (#13656 W2a): its Redis lease, the
 * device `online` write that goes with it, and the decision to write `offline`
 * when it closes. routes/agentWs.ts owns the sockets and supplies the effects.
 *
 * Nothing here is shared between sockets and nothing is locked: a socket whose
 * database or Redis call hangs delays only itself.
 *
 * Why a close never leaves a live device offline. X closes while S, accepted
 * later on any process, is live. X reads lastSeenAt, then asks Redis to release
 * its lease, then writes offline by a compare-and-set on the lastSeenAt it read.
 *   - S's lease landed before that release: Redis answers `superseded`, and X
 *     writes nothing.
 *   - It landed after: S owes an online write sent after its lease was
 *     confirmed, so after X's read. That write moves lastSeenAt. If it commits
 *     first, X's compare misses; if it commits second, the device is online.
 *   - S's lease was lost (flush, expiry) when X asked: S's next lease has
 *     another `since`, and the online write is owed again.
 * An older socket that is still alive when a newer one closes is covered by the
 * same rule: the release deleted its lease, so its next pong creates one.
 */
import {
  releaseAgentPresence,
  writeAgentPresenceFenced,
  type AgentPresenceReleaseResult,
  type AgentPresenceWrite,
  type AgentPresenceIdentity,
} from './agentPresence';

export type AgentOnlineWriteKind = 'open' | 'repair';
export type AgentSocketCloseKind = 'close' | 'error';

export interface AgentSocketPresenceEffects {
  /** This socket is open and is the one installed for the agent in this process. */
  isLive(): boolean;
  /** A newer socket holds the lease: close this one (4042). */
  closeSuperseded(): void;
  /**
   * Write the device online and move lastSeenAt strictly forward. `open`: any
   * status becomes online. `repair`: only `offline` does. `beforeSend` runs
   * immediately before the UPDATE is sent; `false` means do not send it.
   * Resolves `true` once committed, `false` on a failure it has counted and
   * logged. Never rejects.
   */
  writeOnline(kind: AgentOnlineWriteKind, beforeSend: () => boolean): Promise<boolean>;
  /** The W08 admission gate: null leaves the offline flip to the offline detector. */
  admitOfflineWrite(kind: AgentSocketCloseKind): (() => void) | null;
  readStatus(kind: AgentSocketCloseKind): Promise<{ status: string; lastSeenAt: Date | null } | undefined>;
  /** Compare-and-set to offline, only while lastSeenAt is still `observed`. */
  transitionOffline(observed: Date | null): Promise<unknown>;
  reportCloseFailure(kind: AgentSocketCloseKind, step: 'read' | 'transition', err: unknown): void;
  /** Redis; replaced only by the interleaving explorer. */
  writeLease?(): Promise<AgentPresenceWrite>;
  releaseLease?(): Promise<AgentPresenceReleaseResult>;
}

export interface AgentSocketPresence {
  readonly identity: AgentPresenceIdentity;
  /**
   * Right after the socket is installed: send the lease write and write the
   * device online. Resolves when the online write ends; the lease write is not
   * waited for. `replaced` is the socket this one replaced in this process.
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
  const releaseLease = effects.releaseLease ?? (() => releaseAgentPresence(agentId, identity));

  // `since` of the lease Redis last confirmed to this socket.
  let leaseSince: number | null = null;
  // `since` of the lease that was confirmed when the last successful online
  // write was sent. While the two differ, an online write is owed. A failed
  // write changes nothing, so it stays owed until one succeeds.
  let onlineSince: number | null = null;
  let onlineWrite: Promise<void> | null = null;
  let replacedSocketWrites: Promise<unknown> | null = null;

  const writeOnline = (kind: AgentOnlineWriteKind): Promise<void> => {
    let sentUnder: number | null = null;
    onlineWrite = effects.writeOnline(kind, () => {
      sentUnder = leaseSince;
      return effects.isLive();
    }).then((committed) => {
      if (committed) onlineSince = sentUnder;
    }).finally(() => {
      onlineWrite = null;
    });
    return onlineWrite;
  };

  const renew = async (): Promise<void> => {
    const answer = await writeLease();
    // `error` changes nothing: `since` in the next answer tells whether the
    // lease survived.
    if (answer.result === 'error' || !effects.isLive()) return;
    if (answer.result === 'superseded') {
      effects.closeSuperseded();
      return;
    }
    leaseSince = answer.since;
    if (onlineSince !== leaseSince && !onlineWrite) await writeOnline('repair');
  };

  // Resolves to nothing, so a long line of reconnects keeps no chain of results.
  const onlineWritesSettled = (): Promise<unknown> => Promise.all([replacedSocketWrites, onlineWrite]).then(() => undefined);

  return {
    identity,
    open(replaced) {
      replacedSocketWrites = replaced?.onlineWritesSettled() ?? null;
      void renew();
      return writeOnline('open');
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
        const owner = await releaseLease();
        if (owner !== 'released') {
          console.log(`[AgentWs] Agent ${agentId}: not writing offline on ${kind} (${owner === 'error' ? 'Redis did not answer; the offline detector decides' : 'another connection holds the agent'})`);
          return;
        }
        step = 'transition';
        await effects.transitionOffline(observed.lastSeenAt);
      } catch (err) {
        effects.reportCloseFailure(kind, step, err);
      } finally {
        done();
      }
    },
    onlineWritesSettled,
  };
}
