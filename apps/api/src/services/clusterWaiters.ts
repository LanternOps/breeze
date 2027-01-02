/**
 * Waiters across API processes (#13656 W2d).
 *
 * A waiter set is the old in-memory map of "promise waiting for id X", plus an
 * id-only signal over Redis pub/sub for the case where the event that settles
 * a waiter happens on another API process. Used by the command-result await
 * (cancel by prefix) and the asset probe (resolve); W4d reuses it.
 *
 * Local first. The process where the event happens settles its own waiter
 * synchronously, in the same call, with no Redis command: on one API process
 * this module behaves exactly as the map it replaces, and Redis being down
 * changes nothing for a local waiter. Only when there is no local waiter (a
 * resolve) or always (a cancel by prefix, which may match waiters anywhere)
 * does it publish, and only when the instance registry has proven that another
 * API process is running (`provenPeerInstances`, read from memory, no Redis
 * call). A peer in its first 40 s is not proven yet, and no peer is proven
 * while the registry view is stale or unreadable; waiters that miss a signal
 * that way get the old behaviour (they wait out their own timeout).
 *
 * The wire carries ids and fixed codes, never a result: a result stays where
 * it is sealed today and never goes on Redis (plan invariant A§8.7):
 *   { v: 1, op: 'resolved', origin, ns, id }
 *   { v: 1, op: 'cancel',   origin, ns, prefix, code }
 * A message with any other field is rejected. A `resolved` signal tells the
 * waiter that the owner wrote the result where the waiter's process can read
 * it under its own DB context (the asset probe re-reads the asset row). A
 * namespace whose results exist only in memory (`remoteResolve: false`, the
 * command-result await) rejects `resolved` signals: its result cannot cross.
 * A `cancel` is taken only in the exact shape its namespace declares
 * (`remoteCancel`); a namespace that declares none takes no cancel from another
 * process, and sends none. Anything else is rejected and counted.
 *
 * Publishes run after the surrounding transaction commits
 * (`runAfterDbContextCommit`), are bounded by
 * {@link CLUSTER_WAITER_PUBLISH_TIMEOUT_MS}, never throw and are never awaited
 * by the caller. Pub/sub is at-most-once: a waiter that misses its signal
 * waits out its timeout, as before W2d.
 *
 * The subscriber is the loop of services/agentDisconnectSubscriber.ts: one
 * connection at a time, one SUBSCRIBE per attempt, retried from nothing after
 * a backoff; ioredis neither reconnects nor resubscribes by itself.
 */
import type { Redis } from 'ioredis';
import { breezeRole } from '../config/env';
import { runAfterDbContextCommit } from '../db';
import {
  recordClusterWaiterPublished,
  recordClusterWaiterReceived,
  recordClusterWaiterSubscribeFailure,
  setClusterWaiterSubscriberUp,
  type ClusterWaiterPublishResult,
  type ClusterWaiterSubscribeFailure,
} from './clusterWaitersMetrics';
import { INSTANCE_ID } from './instanceIdentity';
import { provenPeerInstances } from './instanceRegistry';
import { getRedis } from './redis';

export const CLUSTER_WAITER_CHANNEL = 'breeze:cluster-waiters';
/** A publish that has not settled by then is counted `timeout`. No caller waits on it. */
export const CLUSTER_WAITER_PUBLISH_TIMEOUT_MS = 1_000;
/** Connect, authenticate and SUBSCRIBE. An attempt that has not finished by then is dropped. */
export const CLUSTER_WAITER_SUBSCRIBE_TIMEOUT_MS = 5_000;
/** Wait before the next attempt: doubling from the first, capped, back to the first after a success. */
export const CLUSTER_WAITER_SUBSCRIBE_RETRY_MIN_MS = 1_000;
export const CLUSTER_WAITER_SUBSCRIBE_RETRY_MAX_MS = 30_000;

/**
 * `local`: settled in this process, with the value. `remote`: another process
 * reported the result written where this process can read it. `cancelled`:
 * cancelled by prefix here or on another process, with the caller's code.
 */
export type ClusterWaitOutcome<T> =
  | { kind: 'local'; value: T }
  | { kind: 'remote' }
  | { kind: 'cancelled'; code: string }
  | { kind: 'timeout' };

export type ClusterWaiterSignal =
  | { v: 1; op: 'resolved'; origin: string; ns: string; id: string }
  | { v: 1; op: 'cancel'; origin: string; ns: string; prefix: string; code: string };

export interface ClusterWaiters<T> {
  /**
   * Wait for `id` in this process. `settle` is called exactly once: by
   * {@link resolveLocal} in the same call stack, by a signal from another
   * process, by a cancel, or at `timeoutMs`. Registering an id again replaces
   * the earlier waiter, which then settles `timeout` at its own timeout. A
   * `settle` that throws is logged and never stops another waiter's.
   */
  register(id: string, timeoutMs: number, settle: (outcome: ClusterWaitOutcome<T>) => void): void;
  /** Settle this process's waiter for `id`, synchronously. No Redis. False when there is none. */
  resolveLocal(id: string, value: T): boolean;
  /**
   * The result for `id` is written where any process can read it, and no
   * waiter here wanted it: tell the other processes, after commit. Nothing is
   * sent unless another API process is proven to run.
   */
  announceResolved(id: string): void;
  /**
   * Cancel every waiter whose id starts with `prefix`: here now, synchronously,
   * and on the other processes after commit (best effort, and only with a
   * proven peer). Answers how many were cancelled here. Other processes are
   * told only when `prefix` is 1-256 printable ASCII characters without spaces,
   * `code` is a fixed identifier (a lower-case letter, then up to 63 lower-
   * case letters, digits or `_`), and the namespace's `remoteCancel` accepts
   * both; otherwise only this process cancels and the publish is counted
   * `invalid`.
   */
  cancelByPrefix(prefix: string, code: string): number;
  /** Waiters registered in this process. */
  size(): number;
}

interface Entry<T> {
  settle: (outcome: ClusterWaitOutcome<T>) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ClusterWaiterOptions {
  /** Whether a `resolved` signal from another process may settle a waiter (the result is readable there). */
  remoteResolve: boolean;
  /**
   * The cancels another process may send this set: true only for the exact
   * prefix and code its own cancels use. The receiver checks it before any
   * waiter is touched, and the sender before publishing. Omitted: no cancel
   * crosses processes for this set (cancels stay local). Must not throw; one
   * that does rejects.
   */
  remoteCancel?: (prefix: string, code: string) => boolean;
}

interface Namespace {
  remoteResolve: boolean;
  acceptsRemoteCancel(prefix: string, code: string): boolean;
  settleRemote(id: string): boolean;
  cancelLocal(prefix: string, code: string): number;
}

/** Waiter sets by namespace. Built from code at import; bounded. */
const namespaces = new Map<string, Namespace>();

const NAMESPACE = /^[a-z][a-z0-9-]{0,63}$/;
const ORIGIN = /^[A-Za-z0-9._:-]{1,128}$/;
/** Printable ASCII, no space: command ids are `<kind>-<uuid>…`. */
const ID = /^[\x21-\x7e]{1,256}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

const RESOLVED_KEYS = ['id', 'ns', 'op', 'origin', 'v'].join();
const CANCEL_KEYS = ['code', 'ns', 'op', 'origin', 'prefix', 'v'].join();

export function createClusterWaiters<T>(ns: string, options: ClusterWaiterOptions): ClusterWaiters<T> {
  if (!NAMESPACE.test(ns)) throw new Error(`[clusterWaiters] invalid namespace "${ns}"`);
  if (namespaces.has(ns)) throw new Error(`[clusterWaiters] namespace "${ns}" is already registered`);
  const waiters = new Map<string, Entry<T>>();

  const take = (id: string): Entry<T> | undefined => {
    const entry = waiters.get(id);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    waiters.delete(id);
    return entry;
  };
  const cancelLocal = (prefix: string, code: string): number => {
    const matched = [...waiters.keys()].filter((id) => id.startsWith(prefix)).map(take);
    for (const entry of matched) safeSettle(ns, entry!.settle, { kind: 'cancelled', code });
    return matched.length;
  };

  const { remoteCancel } = options;
  const acceptsRemoteCancel = (prefix: string, code: string): boolean => {
    if (!remoteCancel || !ID.test(prefix) || !CODE.test(code)) return false;
    try {
      return remoteCancel(prefix, code) === true;
    } catch (err) {
      logFailure(`remote cancel check of ${ns}`, err);
      return false;
    }
  };

  namespaces.set(ns, {
    remoteResolve: options.remoteResolve,
    acceptsRemoteCancel,
    settleRemote: (id) => {
      const entry = take(id);
      if (entry) safeSettle(ns, entry.settle, { kind: 'remote' });
      return entry !== undefined;
    },
    cancelLocal,
  });

  return {
    register(id, timeoutMs, settle) {
      const entry: Entry<T> = {
        settle,
        timer: setTimeout(() => {
          // Only our own entry: a later registration of the same id is not ours to remove.
          if (waiters.get(id) === entry) waiters.delete(id);
          safeSettle(ns, settle, { kind: 'timeout' });
        }, timeoutMs),
      };
      waiters.set(id, entry);
    },
    resolveLocal(id, value) {
      const entry = take(id);
      if (entry) safeSettle(ns, entry.settle, { kind: 'local', value });
      return entry !== undefined;
    },
    announceResolved(id) {
      if (!ID.test(id)) return recordClusterWaiterPublished(ns, 'resolved', 'invalid');
      publishAfterCommit({ v: 1, op: 'resolved', origin: INSTANCE_ID, ns, id });
    },
    cancelByPrefix(prefix, code) {
      const cancelled = cancelLocal(prefix, code);
      if (!acceptsRemoteCancel(prefix, code)) {
        recordClusterWaiterPublished(ns, 'cancel', 'invalid');
      } else {
        publishAfterCommit({ v: 1, op: 'cancel', origin: INSTANCE_ID, ns, prefix, code });
      }
      return cancelled;
    },
    size: () => waiters.size,
  };
}

/** A waiter's `settle` is its caller's code: a throw there is logged, never propagated into ours. */
function safeSettle<T>(ns: string, settle: (outcome: ClusterWaitOutcome<T>) => void, outcome: ClusterWaitOutcome<T>): void {
  try {
    settle(outcome);
  } catch (err) {
    logFailure(`settle of a ${ns} waiter (${outcome.kind}) threw`, err);
  }
}

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

/** The signal, or null for anything that is not exactly one of the two shapes. */
export function parseClusterWaiterSignal(raw: string): ClusterWaiterSignal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const m = parsed as Record<string, unknown>;
  const keys = Object.keys(m).sort().join();
  if (m.v !== 1) return null;
  if (typeof m.origin !== 'string' || !ORIGIN.test(m.origin)) return null;
  if (typeof m.ns !== 'string' || !NAMESPACE.test(m.ns)) return null;
  if (m.op === 'resolved') {
    if (keys !== RESOLVED_KEYS || typeof m.id !== 'string' || !ID.test(m.id)) return null;
    return { v: 1, op: 'resolved', origin: m.origin, ns: m.ns, id: m.id };
  }
  if (m.op === 'cancel') {
    if (keys !== CANCEL_KEYS) return null;
    if (typeof m.prefix !== 'string' || !ID.test(m.prefix)) return null;
    if (typeof m.code !== 'string' || !CODE.test(m.code)) return null;
    return { v: 1, op: 'cancel', origin: m.origin, ns: m.ns, prefix: m.prefix, code: m.code };
  }
  return null;
}

function publishAfterCommit(signal: ClusterWaiterSignal): void {
  // From memory: one API process sends nothing and issues no Redis command.
  if (provenPeerInstances().length === 0) {
    recordClusterWaiterPublished(signal.ns, signal.op, 'no_peer');
    return;
  }
  // A rolled-back change announces nothing.
  runAfterDbContextCommit(`clusterWaiters.${signal.op}`, () => publishNow(signal));
}

const PUBLISH_DEADLINE = Symbol('cluster waiter publish deadline');

async function publishNow(signal: ClusterWaiterSignal): Promise<void> {
  const finish = (result: ClusterWaiterPublishResult, detail?: unknown) => {
    recordClusterWaiterPublished(signal.ns, signal.op, result);
    if (result === 'failed' || result === 'timeout') logFailure(`signal publish ${result}`, detail);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const redis = getRedis();
    if (!redis || typeof redis.publish !== 'function') return finish('unavailable');
    const deadline = new Promise<typeof PUBLISH_DEADLINE>((resolve) => {
      timer = setTimeout(() => resolve(PUBLISH_DEADLINE), CLUSTER_WAITER_PUBLISH_TIMEOUT_MS);
      timer.unref?.();
    });
    const sent = await Promise.race([redis.publish(CLUSTER_WAITER_CHANNEL, JSON.stringify(signal)), deadline]);
    finish(sent === PUBLISH_DEADLINE ? 'timeout' : 'published');
  } catch (err) {
    finish('failed', err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Apply one message from the channel in this process. Never throws. */
export function applyClusterWaiterMessage(raw: string): void {
  const signal = parseClusterWaiterSignal(raw);
  if (!signal) return recordClusterWaiterReceived('unknown', 'unknown', 'rejected');
  const namespace = namespaces.get(signal.ns);
  if (!namespace) return recordClusterWaiterReceived('unknown', signal.op, 'unknown_namespace');
  if (signal.origin === INSTANCE_ID) return recordClusterWaiterReceived(signal.ns, signal.op, 'self');
  if (signal.op === 'resolved') {
    if (!namespace.remoteResolve) return recordClusterWaiterReceived(signal.ns, signal.op, 'rejected');
    const settled = namespace.settleRemote(signal.id);
    return recordClusterWaiterReceived(signal.ns, signal.op, settled ? 'resolved' : 'no_waiter');
  }
  // Default deny: only the shape this namespace declared, before any waiter is touched.
  if (!namespace.acceptsRemoteCancel(signal.prefix, signal.code)) {
    return recordClusterWaiterReceived(signal.ns, signal.op, 'rejected');
  }
  const cancelled = namespace.cancelLocal(signal.prefix, signal.code);
  recordClusterWaiterReceived(signal.ns, signal.op, cancelled > 0 ? 'cancelled' : 'no_waiter');
}

// ---------------------------------------------------------------------------
// The subscription
// ---------------------------------------------------------------------------

interface Loop {
  connection: Redis | null;
  up: boolean;
  /** The current attempt's deadline, or the wait before the next attempt. */
  timer: ReturnType<typeof setTimeout> | null;
  retryDelayMs: number;
}

/** Null while stopped. An attempt of a loop that is no longer this one does nothing. */
let loop: Loop | null = null;

/** Starts the loop and returns at once. Idempotent; does nothing on the worker role. */
export function startClusterWaiterSubscriber(): void {
  if (loop || breezeRole() === 'worker') return;
  loop = { connection: null, up: false, timer: null, retryDelayMs: CLUSTER_WAITER_SUBSCRIBE_RETRY_MIN_MS };
  setClusterWaiterSubscriberUp(false);
  attempt(loop);
}

/** Drops the connection: a subscriber has nothing to flush. */
export function stopClusterWaiterSubscriber(): void {
  const stopped = loop;
  loop = null;
  if (!stopped) return;
  setClusterWaiterSubscriberUp(false);
  setTimer(stopped, null);
  stopped.connection?.disconnect();
}

/** Whether a subscription is confirmed on the current connection. Tests and diagnostics. */
export function isClusterWaiterSubscriberUp(): boolean {
  return loop?.up ?? false;
}

function attempt(self: Loop): void {
  let connection: Redis | null = null;
  try {
    const shared = getRedis();
    if (!shared) return retry(self, 'unavailable', 'no Redis client');
    connection = shared.duplicate({
      connectionName: 'breeze:cluster-waiters',
      // A subscriber waits on Redis indefinitely by design.
      commandTimeout: undefined,
      // This loop owns both: see the module header.
      retryStrategy: () => null,
      autoResubscribe: false,
    });
  } catch (err) {
    return retry(self, 'failed', err);
  }
  const mine = connection;
  self.connection = mine;
  const isCurrent = () => loop === self && self.connection === mine;
  const drop = (reason: ClusterWaiterSubscribeFailure, detail: unknown) => {
    if (isCurrent()) retry(self, reason, detail);
  };

  mine.on('message', (channel: string, message: string) => {
    if (channel !== CLUSTER_WAITER_CHANNEL || !isCurrent()) return;
    try {
      applyClusterWaiterMessage(message);
    } catch (err) {
      // A waiter's settle threw: that is the waiter's fault, not the loop's.
      logFailure('applying a signal', err);
    }
  });
  // Kept for the connection's lifetime: an 'error' without a listener is logged by ioredis per event.
  mine.on('error', (err: Error) => logFailure('subscriber connection', err));
  mine.on('end', () => drop(self.up ? 'lost' : 'failed', 'connection ended'));

  setTimer(self, setTimeout(() => drop('timeout', 'no answer'), CLUSTER_WAITER_SUBSCRIBE_TIMEOUT_MS));
  // Inside a then: a client that throws here is a failed attempt, not a failed boot.
  Promise.resolve().then(() => mine.subscribe(CLUSTER_WAITER_CHANNEL)).then(
    () => {
      if (!isCurrent()) return;
      setTimer(self, null);
      self.up = true;
      self.retryDelayMs = CLUSTER_WAITER_SUBSCRIBE_RETRY_MIN_MS;
      setClusterWaiterSubscriberUp(true);
    },
    (err: unknown) => drop('failed', err),
  );
}

/** Give up the current connection, if any, and try again after the backoff. */
function retry(self: Loop, reason: ClusterWaiterSubscribeFailure, detail: unknown): void {
  const dropped = self.connection;
  // Cleared first: disconnect() can emit 'end' synchronously.
  self.connection = null;
  self.up = false;
  setClusterWaiterSubscriberUp(false);
  recordClusterWaiterSubscribeFailure(reason);
  logFailure(`subscription (${reason}; retrying)`, detail);
  dropped?.disconnect();
  const delay = self.retryDelayMs;
  self.retryDelayMs = Math.min(delay * 2, CLUSTER_WAITER_SUBSCRIBE_RETRY_MAX_MS);
  setTimer(self, setTimeout(() => attempt(self), delay));
}

function setTimer(self: Loop, timer: Loop['timer']): void {
  if (self.timer) clearTimeout(self.timer);
  self.timer = timer;
  timer?.unref?.();
}

/** At most one line per minute per operation: a Redis outage must not flood the log, nor hide another failure. */
const LOG_INTERVAL_MS = 60_000;
/** Keyed by a fixed operation string from this file; bounded. */
const lastLoggedAt = new Map<string, number>();
function logFailure(operation: string, detail: unknown): void {
  const now = Date.now();
  if (now - (lastLoggedAt.get(operation) ?? 0) < LOG_INTERVAL_MS) return;
  lastLoggedAt.set(operation, now);
  const message = detail instanceof Error ? detail.message : String(detail);
  console.warn(`[clusterWaiters] ${operation}: ${message}`);
}
