/**
 * The receiving end of the agent disconnect fan-out (#13656 W2c): one Redis
 * subscription per process that serves agent sockets, applied with
 * services/agentCommandRelayEvict.ts handleAgentDisconnectBroadcast.
 *
 * One loop, one connection at a time. Each attempt makes a connection and
 * issues one SUBSCRIBE on it. When the attempt fails for any reason (no Redis
 * client yet, refused, unanswered) or a confirmed subscription loses its
 * connection, that connection is dropped for good and the next attempt, after a
 * backoff, makes a new one. ioredis is told neither to reconnect nor to
 * resubscribe, so a SUBSCRIBE is never left pending beside another and nothing
 * subscribes twice.
 *
 * While there is no confirmed subscription
 * `breeze_agent_routing_disconnect_subscriber_up` is 0 and disconnects from
 * other processes are missed (pub/sub is at-most-once); the periodic re-check
 * (services/agentSocketRecheck.ts), which needs no Redis, closes those sockets.
 */
import type { Redis } from 'ioredis';
import { breezeRole } from '../config/env';
import { logRelayRedisFailure } from './agentCommandRelay';
import { AGENT_DISCONNECT_CHANNEL, handleAgentDisconnectBroadcast } from './agentCommandRelayEvict';
import {
  recordAgentRoutingSubscribeFailure,
  setAgentRoutingSubscriberUp,
  type AgentRoutingSubscribeFailure,
} from './agentRoutingMetrics';
import { localAgentSockets } from './localAgentSockets';
import { getRedis } from './redis';

/** Connect, authenticate and SUBSCRIBE. An attempt that has not finished by then is dropped. */
export const AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS = 5_000;
/** Wait before the next attempt: doubling from the first, capped, back to the first after a success. */
export const AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS = 1_000;
export const AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS = 30_000;

interface Loop {
  connection: Redis | null;
  up: boolean;
  /** The current attempt's deadline, or the wait before the next attempt. */
  timer: ReturnType<typeof setTimeout> | null;
  retryDelayMs: number;
}

/** Null while stopped. An attempt of a loop that is no longer this one does nothing. */
let loop: Loop | null = null;

/** Starts the loop and returns at once. Idempotent; does nothing on the worker role, which holds no sockets. */
export function startAgentDisconnectSubscriber(): void {
  if (loop || breezeRole() === 'worker') return;
  loop = { connection: null, up: false, timer: null, retryDelayMs: AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS };
  setAgentRoutingSubscriberUp(false);
  attempt(loop);
}

/** Drops the connection: a subscriber has nothing to flush. */
export function stopAgentDisconnectSubscriber(): void {
  const stopped = loop;
  loop = null;
  if (!stopped) return;
  setAgentRoutingSubscriberUp(false);
  setTimer(stopped, null);
  stopped.connection?.disconnect();
}

/** Whether a subscription is confirmed on the current connection. Tests and diagnostics. */
export function isAgentDisconnectSubscriberUp(): boolean {
  return loop?.up ?? false;
}

function attempt(self: Loop): void {
  let connection: Redis | null = null;
  try {
    const shared = getRedis();
    if (!shared) return retry(self, 'unavailable', 'no Redis client');
    connection = shared.duplicate({
      connectionName: 'breeze:agent-routing:disconnect',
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
  const drop = (reason: AgentRoutingSubscribeFailure, detail: unknown) => {
    if (isCurrent()) retry(self, reason, detail);
  };

  mine.on('message', (channel: string, message: string) => {
    if (channel !== AGENT_DISCONNECT_CHANNEL || !isCurrent()) return;
    try {
      handleAgentDisconnectBroadcast(message, localAgentSockets());
    } catch (err) {
      logRelayRedisFailure('applying an agent disconnect message', err);
    }
  });
  // Kept for the connection's lifetime: an 'error' without a listener is logged by ioredis per event.
  mine.on('error', (err: Error) => logRelayRedisFailure('agent disconnect subscriber connection', err));
  mine.on('end', () => drop(self.up ? 'lost' : 'failed', 'connection ended'));

  setTimer(self, setTimeout(() => drop('timeout', 'no answer'), AGENT_DISCONNECT_SUBSCRIBE_TIMEOUT_MS));
  // Inside a then: a client that throws here is a failed attempt, not a failed boot.
  Promise.resolve().then(() => mine.subscribe(AGENT_DISCONNECT_CHANNEL)).then(
    () => {
      if (!isCurrent()) return;
      setTimer(self, null);
      self.up = true;
      self.retryDelayMs = AGENT_DISCONNECT_SUBSCRIBE_RETRY_MIN_MS;
      setAgentRoutingSubscriberUp(true);
    },
    (err: unknown) => drop('failed', err),
  );
}

/** Give up the current connection, if any, and try again after the backoff. */
function retry(self: Loop, reason: AgentRoutingSubscribeFailure, detail: unknown): void {
  const dropped = self.connection;
  // Cleared first: disconnect() can emit 'end' synchronously.
  self.connection = null;
  self.up = false;
  setAgentRoutingSubscriberUp(false);
  recordAgentRoutingSubscribeFailure(reason);
  logRelayRedisFailure(`agent disconnect subscription (${reason}; retrying)`, detail);
  dropped?.disconnect();
  const delay = self.retryDelayMs;
  self.retryDelayMs = Math.min(delay * 2, AGENT_DISCONNECT_SUBSCRIBE_RETRY_MAX_MS);
  setTimer(self, setTimeout(() => attempt(self), delay));
}

function setTimer(self: Loop, timer: Loop['timer']): void {
  if (self.timer) clearTimeout(self.timer);
  self.timer = timer;
  timer?.unref?.();
}
