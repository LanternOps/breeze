import type { WSContext } from 'hono/ws';
import type { RemoteWsSharedLeaseClaim } from './remoteWsSharedLease';

export type RemoteWsKind = 'terminal' | 'desktop' | 'tunnel';
export type RemoteWsLeaseState = 'opening' | 'active' | 'closing';

export interface RemoteConnectionLease {
  connectionId: string;
  generation: number;
  instanceId: string;
  leaseToken: string;
  state: RemoteWsLeaseState;
  userWs: WSContext | null;
  safeForwardingUntilMonotonicMs: number;
  /** Regular checks in a row that found no forwarding deadline in force. See remoteCheckTick. */
  ticksWithoutDeadline?: number;
  cleanupPromise?: Promise<void>;
}

export interface RemoteConnectionIdentity {
  connectionId: string;
  generation: number;
  instanceId: string;
  leaseToken: string;
}

export type InstallLocalConnectionResult =
  | { ok: true }
  | { ok: false; reason: 'already_owned' };

function hasExactIdentity(
  value: RemoteConnectionIdentity,
  expected: RemoteConnectionIdentity,
): boolean {
  return (
    value.connectionId === expected.connectionId
    && value.generation === expected.generation
    && value.instanceId === expected.instanceId
    && value.leaseToken === expected.leaseToken
  );
}

export function installLocalRemoteConnection<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  shared: RemoteWsSharedLeaseClaim,
  build: (shared: RemoteWsSharedLeaseClaim) => T,
): InstallLocalConnectionResult {
  if (shared.sessionId !== sessionId || sessions.has(sessionId)) {
    return { ok: false, reason: 'already_owned' };
  }
  sessions.set(sessionId, build(shared));
  return { ok: true };
}

export function bindRemoteConnection<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  ws: WSContext,
): boolean {
  const current = sessions.get(sessionId);
  if (
    !current
    || !hasExactIdentity(current, identity)
    || current.state !== 'opening'
    || current.userWs !== null
  ) {
    return false;
  }
  current.userWs = ws;
  current.state = 'active';
  return true;
}

export function ownsSafeRemoteConnection<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  ws: WSContext,
  monotonicNowMs = performance.now(),
): boolean {
  const current = sessions.get(sessionId);
  return Boolean(
    current
    && current.state === 'active'
    && current.userWs === ws
    && hasExactIdentity(current, identity)
    && monotonicNowMs < current.safeForwardingUntilMonotonicMs,
  );
}

/**
 * Whether this socket still holds exactly this entry. Says nothing about the
 * right to forward: that also needs a deadline in force
 * (ownsSafeRemoteConnection). For bookkeeping and for ending the session, which
 * must not wait for a renewal.
 */
export function holdsRemoteConnection<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  ws: WSContext,
): boolean {
  const current = sessions.get(sessionId);
  return Boolean(
    current
    && current.state === 'active'
    && current.userWs === ws
    && hasExactIdentity(current, identity),
  );
}

export type RemoteCheckTick =
  /** Check the session now. */
  | 'run'
  /** No deadline in force at this moment, a renewal is on its way: come back at the next tick. */
  | 'skip'
  /** Nobody could prove the ownership for a whole interval: end the session. */
  | 'lost'
  /** The socket is gone, replaced or already closing: the loop is over. */
  | 'gone';

/**
 * What a tick of a session's regular check does. The loop lives as long as its
 * socket. Renewals run every five seconds and close the session when they fail,
 * so a tick without a deadline means that one is late, not that the check is no
 * longer needed; a second one in a row means that none ever answered.
 */
export function remoteCheckTick<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  ws: WSContext,
  monotonicNowMs = performance.now(),
): RemoteCheckTick {
  const current = sessions.get(sessionId);
  if (!current || !holdsRemoteConnection(sessions, sessionId, identity, ws)) return 'gone';
  if (monotonicNowMs < current.safeForwardingUntilMonotonicMs) {
    current.ticksWithoutDeadline = 0;
    return 'run';
  }
  current.ticksWithoutDeadline = (current.ticksWithoutDeadline ?? 0) + 1;
  return current.ticksWithoutDeadline < 2 ? 'skip' : 'lost';
}

/**
 * Whether a client that is pinged once per interval counts as gone: silent for
 * longer than an interval plus the timeout, and with a ping it did not answer.
 * Without the second half a tick that sent no ping would be held against it.
 */
export function pongOverdue(
  session: { lastPongAt: number; lastPingAt?: number },
  now: number,
  intervalMs: number,
  timeoutMs: number,
): boolean {
  return now - session.lastPongAt > intervalMs + timeoutMs
    && session.lastPingAt !== undefined
    && session.lastPongAt < session.lastPingAt
    && now - session.lastPingAt > timeoutMs;
}

export function updateExactRemoteConnectionDeadline<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  safeForwardingUntilMonotonicMs: number,
): boolean {
  const current = sessions.get(sessionId);
  if (!current || !hasExactIdentity(current, identity) || current.state === 'closing') {
    return false;
  }
  current.safeForwardingUntilMonotonicMs = safeForwardingUntilMonotonicMs;
  return true;
}

export function expireExactRemoteConnectionForwarding<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
): boolean {
  const current = sessions.get(sessionId);
  if (!current || !hasExactIdentity(current, identity)) {
    return false;
  }
  current.safeForwardingUntilMonotonicMs = 0;
  return true;
}

export async function renewExactRemoteConnectionLease<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  expectedWs: WSContext | null,
  renewShared: () => Promise<RemoteWsSharedLeaseClaim>,
): Promise<boolean> {
  const current = sessions.get(sessionId);
  if (
    !current
    || !hasExactIdentity(current, identity)
    || current.state === 'closing'
    || current.userWs !== expectedWs
  ) {
    return false;
  }

  // The deadline stays in force while the renewal runs: it belongs to the lease
  // already held and ends before that lease does, so the session goes on, and a
  // renewal that never answers still stops it in time.
  const expectedState = current.state;

  let renewed: RemoteWsSharedLeaseClaim;
  try {
    renewed = await renewShared();
  } catch {
    current.safeForwardingUntilMonotonicMs = 0;
    return false;
  }

  const afterRenewal = sessions.get(sessionId);
  if (
    afterRenewal !== current
    || !hasExactIdentity(afterRenewal, identity)
    || afterRenewal.state !== expectedState
    || afterRenewal.userWs !== expectedWs
    || renewed.sessionId !== sessionId
    || !hasExactIdentity(renewed, identity)
    || !Number.isFinite(renewed.safeForwardingUntilMonotonicMs)
  ) {
    current.safeForwardingUntilMonotonicMs = 0;
    return false;
  }
  afterRenewal.safeForwardingUntilMonotonicMs = renewed.safeForwardingUntilMonotonicMs;
  return true;
}

export function removeExactLocalRemoteConnection<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
): boolean {
  const current = sessions.get(sessionId);
  if (!current || !hasExactIdentity(current, identity)) {
    return false;
  }
  return sessions.delete(sessionId);
}

export async function expireOpeningRemoteConnection<T extends RemoteConnectionLease>(
  sessions: Map<string, T>,
  sessionId: string,
  identity: RemoteConnectionIdentity,
  releaseShared: () => Promise<boolean>,
): Promise<boolean> {
  const current = sessions.get(sessionId);
  if (
    !current
    || !hasExactIdentity(current, identity)
    || current.state !== 'opening'
    || current.userWs !== null
  ) {
    return false;
  }
  current.state = 'closing';
  current.safeForwardingUntilMonotonicMs = 0;
  const released = await releaseShared();
  if (!released) return false;

  const afterRelease = sessions.get(sessionId);
  if (
    afterRelease !== current
    || !hasExactIdentity(afterRelease, identity)
    || afterRelease.state !== 'closing'
    || afterRelease.userWs !== null
  ) {
    return false;
  }
  return sessions.delete(sessionId);
}
