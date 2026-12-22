/**
 * Delivery records on real Redis (#14621 W5a): which agent session a command
 * was handed to, and when a session's connections opened and ended.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandDeliveryRecord.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type CommandDelivery,
  COMMAND_DELIVERY_RECORD_WAIT_MS,
  commandDeliveryRecordTtlMs,
  markAgentSessionConnection,
  readCommandDeliveries,
  recordCommandDeliveries,
  recordedUnderClaim,
  sessionEndedBefore,
  trackAgentSessionConnection,
} from '../../services/commandDeliveryRecord';
import { getRedis } from '../../services/redis';
import { getTestRedis } from './setup';

const HOUR = 3_600_000;
const CLAIM = new Date('2027-03-01T10:00:00.123Z');
const deliveryKey = (id: string) => `cmd-reconcile:delivery:${id}`;
const newAgent = () => `agent-record-${randomUUID().slice(0, 8)}`;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('delivery records', () => {
  it('a command never handed over has no record', async () => {
    await expect(readCommandDeliveries(randomUUID())).resolves.toBeNull();
  });

  it('every delivery is appended, oldest first, stamped with the Redis clock', async () => {
    const agent = newAgent();
    const id = randomUUID();
    const [first, second] = [randomUUID(), randomUUID()];
    const [before] = await getTestRedis().time();
    await recordCommandDeliveries(agent, [{ id, ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: first, epoch: 41, transport: 'ws' });
    await recordCommandDeliveries(agent, [{ id, ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: second, epoch: null, transport: 'heartbeat' });
    await recordCommandDeliveries(agent, [{ id, ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: null, epoch: 43, transport: 'ws' });

    const deliveries = (await readCommandDeliveries(id))!;
    expect(deliveries.map(({ atMs: _atMs, claimedAtMs: _claim, ...rest }) => rest)).toEqual([
      { sessionId: first, epoch: 41, transport: 'ws' },
      { sessionId: second, epoch: null, transport: 'heartbeat' },
      { sessionId: null, epoch: 43, transport: 'ws' },
    ]);
    expect(deliveries[0]!.atMs).toBeGreaterThanOrEqual(Number(before) * 1000);
    expect(deliveries[2]!.atMs).toBeGreaterThanOrEqual(deliveries[0]!.atMs);
  });

  it('keeps a presence epoch exact', async () => {
    const id = randomUUID();
    const epoch = Date.now() * 1000 + 7;
    await recordCommandDeliveries(newAgent(), [{ id, ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: randomUUID(), epoch, transport: 'ws' });
    expect((await readCommandDeliveries(id))![0]!.epoch).toBe(epoch);
  });

  it('one call records a whole heartbeat batch, each command with its own expiry', async () => {
    const [short, long] = [randomUUID(), randomUUID()];
    await recordCommandDeliveries(newAgent(), [{ id: short, ttlMs: HOUR, claimedAt: CLAIM }, { id: long, ttlMs: 5 * HOUR, claimedAt: CLAIM }], {
      sessionId: randomUUID(), epoch: null, transport: 'heartbeat',
    });
    const [shortTtl, longTtl] = await Promise.all([short, long].map((id) => getTestRedis().pttl(deliveryKey(id))));
    expect(shortTtl).toBeGreaterThan(HOUR - 60_000);
    expect(shortTtl).toBeLessThanOrEqual(HOUR);
    expect(longTtl).toBeGreaterThan(5 * HOUR - 60_000);
    expect(longTtl).toBeLessThanOrEqual(5 * HOUR);
  });

  it('a later delivery extends the expiry and never shortens it', async () => {
    const id = randomUUID();
    const delivery = { sessionId: randomUUID(), epoch: 1, transport: 'ws' } as const;
    await recordCommandDeliveries(newAgent(), [{ id, ttlMs: 5 * HOUR, claimedAt: CLAIM }], delivery);
    await recordCommandDeliveries(newAgent(), [{ id, ttlMs: HOUR, claimedAt: CLAIM }], delivery);
    expect(await getTestRedis().pttl(deliveryKey(id))).toBeGreaterThan(4 * HOUR);
    await recordCommandDeliveries(newAgent(), [{ id, ttlMs: 9 * HOUR, claimedAt: CLAIM }], delivery);
    expect(await getTestRedis().pttl(deliveryKey(id))).toBeGreaterThan(8 * HOUR);
  });

  it('the record expires at the deadline plus one hour, 25 hours at most', () => {
    expect(commandDeliveryRecordTtlMs('time_resync', {})).toBe(60_000 + HOUR);
    expect(commandDeliveryRecordTtlMs('script', { timeoutSeconds: 600 })).toBe(600_000 + 5 * 60_000 + HOUR);
    expect(commandDeliveryRecordTtlMs('script', { timeoutSeconds: 10 * 86_400 })).toBe(25 * HOUR);
  });

  it('a Redis error rejects and leaves no record', async () => {
    const id = randomUUID();
    vi.spyOn(getRedis()!, 'eval').mockRejectedValue(new Error('injected Redis error'));
    await expect(recordCommandDeliveries(newAgent(), [{ id, ttlMs: HOUR, claimedAt: CLAIM }], {
      sessionId: randomUUID(), epoch: 1, transport: 'ws',
    })).rejects.toThrow('injected Redis error');
    await expect(readCommandDeliveries(id)).resolves.toBeNull();
  });

  it('a Redis that does not answer rejects within the bound', async () => {
    vi.spyOn(getRedis()!, 'eval').mockReturnValue(new Promise(() => {}) as never);
    const started = performance.now();
    await expect(recordCommandDeliveries(newAgent(), [{ id: randomUUID(), ttlMs: HOUR, claimedAt: CLAIM }], {
      sessionId: randomUUID(), epoch: 1, transport: 'ws',
    })).rejects.toThrow(/did not answer/);
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(COMMAND_DELIVERY_RECORD_WAIT_MS - 20);
    expect(waited).toBeLessThan(COMMAND_DELIVERY_RECORD_WAIT_MS + 1_000);
  });
});

describe('the claim a delivery was made under', () => {
  /** The first claim's record times out on the caller and is written by Redis afterwards. */
  async function lateRecord(agent: string, id: string, claimedAt: Date) {
    await recordCommandDeliveries(agent, [{ id: randomUUID(), ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: null, epoch: 1, transport: 'ws' });
    await getTestRedis().call('CLIENT', 'PAUSE', String(COMMAND_DELIVERY_RECORD_WAIT_MS + 300), 'ALL');
    await expect(recordCommandDeliveries(agent, [{ id, ttlMs: HOUR, claimedAt }], { sessionId: randomUUID(), epoch: 1, transport: 'ws' }))
      .rejects.toThrow(/did not answer/);
  }

  it('a record that lands after a second claim still names the first one', async () => {
    const [agent, id] = [newAgent(), randomUUID()];
    const firstClaim = new Date();
    await lateRecord(agent, id, firstClaim);
    const secondClaim = new Date();
    await vi.waitFor(async () => expect(await readCommandDeliveries(id)).toHaveLength(1), { timeout: 5_000 });

    const deliveries = (await readCommandDeliveries(id))!;
    expect(deliveries[0]!.atMs).toBeGreaterThan(secondClaim.getTime()); // its time says nothing
    expect(recordedUnderClaim(deliveries, firstClaim)).toBe(true);
    expect(recordedUnderClaim(deliveries, secondClaim)).toBe(false);
  });
});

describe('session markers', () => {
  /** The epoch of a connection accepted now, as agentPresence.ts gives it. */
  const epochNow = async () => { const [s, us] = await getTestRedis().time(); return Number(s) * 1_000_000 + Number(us); };
  /** Whether the session had ended when a connection was accepted: just now, unless `epoch` says otherwise. */
  const ended = async (agent: string, session: string, epoch?: number | null, lastDeliveryAtMs = 0) => {
    await new Promise((resolve) => setTimeout(resolve, 2)); // the clock of a close has whole milliseconds
    return sessionEndedBefore(await getTestRedis().hgetall(sessionKey(agent, session)), epoch === undefined ? await epochNow() : epoch, lastDeliveryAtMs);
  };
  const sessionKey = (agent: string, session: string) => `cmd-reconcile:session:${agent}:${session}`;

  it('a session with no markers is not known to have ended', async () => {
    await expect(ended(newAgent(), randomUUID())).resolves.toBe(false);
  });

  it('ended only when every connection had closed by the time the given one was accepted', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await expect(ended(agent, session)).resolves.toBe(false);
    const beforeTheClose = await epochNow();
    await markAgentSessionConnection(agent, session, 10, 'closed');
    await expect(ended(agent, session)).resolves.toBe(true);
    // Accepted first, and the other connection was closed to make room for it: its agent may live on.
    await expect(ended(agent, session, beforeTheClose)).resolves.toBe(false);
    await expect(ended(agent, session, null)).resolves.toBe(false);
  });

  it('two overlapping connections of one session: the newer keeps it open, whatever the order of the older one\'s close', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await markAgentSessionConnection(agent, session, 20, 'open');
    await markAgentSessionConnection(agent, session, 10, 'closed'); // after the newer open
    await expect(ended(agent, session)).resolves.toBe(false);
    await markAgentSessionConnection(agent, session, 20, 'closed');
    await expect(ended(agent, session)).resolves.toBe(true);
  });

  it('a session whose live connection is no longer on record has not ended because another connection of it closed', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await getTestRedis().del(sessionKey(agent, session)); // expired: 26 h without a delivery over the socket
    await markAgentSessionConnection(agent, session, 9, 'closed'); // an older socket, slow to close
    await expect(ended(agent, session)).resolves.toBe(false);
  });

  it('a session that was handed a command after its last connection closed has not ended: its heartbeats go on', async () => {
    const [agent, session, id] = [newAgent(), randomUUID(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await markAgentSessionConnection(agent, session, 10, 'closed');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await recordCommandDeliveries(agent, [{ id, ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: session, epoch: null, transport: 'heartbeat' });
    const [{ atMs }] = (await readCommandDeliveries(id)) as [CommandDelivery];
    await expect(ended(agent, session, undefined, atMs)).resolves.toBe(false);
    await expect(ended(agent, session, undefined, atMs - 1_000)).resolves.toBe(true);
  });

  it('a heartbeat delivery keeps what is known about its session for as long as the record', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await getTestRedis().pexpire(sessionKey(agent, session), 60_000);
    await recordCommandDeliveries(agent, [{ id: randomUUID(), ttlMs: 25 * HOUR, claimedAt: CLAIM }], { sessionId: session, epoch: null, transport: 'heartbeat' });
    expect(await getTestRedis().pttl(sessionKey(agent, session))).toBeGreaterThan(25 * HOUR);
  });

  it('a live socket renews its open marker well before it expires, and stops when it closes', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 30, 'open');
    const lifetime = await getTestRedis().pttl(sessionKey(agent, session));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const marks = vi.spyOn(getRedis()!, 'eval').mockResolvedValue(1);
    const tracked = trackAgentSessionConnection(agent, session, { epoch: 30 });
    tracked.opened();
    await vi.advanceTimersByTimeAsync(lifetime);
    expect(marks.mock.calls.filter((call) => call.includes('open:30')).length).toBeGreaterThanOrEqual(3); // one missed renewal is not enough to lose it
    tracked.closed();
    const atClose = marks.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2 * lifetime);
    expect(marks.mock.calls.length).toBe(atClose);
  });

  it('a socket that was never installed says nothing about its session', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    const evalSpy = vi.spyOn(getRedis()!, 'eval');
    trackAgentSessionConnection(agent, session, { epoch: 9 }).closed();
    expect(evalSpy).not.toHaveBeenCalled();
  });

  it('an open marker that lands after its own close does not reopen the session', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'closed');
    await markAgentSessionConnection(agent, session, 10, 'open');
    await expect(ended(agent, session)).resolves.toBe(true);
  });

  it('a delivery marks its connection open, so a lost open marker cannot hide it', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await markAgentSessionConnection(agent, session, 10, 'closed');
    // Connection 20's open marker was lost; the command it carried says it exists.
    await recordCommandDeliveries(agent, [{ id: randomUUID(), ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: session, epoch: 20, transport: 'ws' });
    await expect(ended(agent, session)).resolves.toBe(false);
  });

  it('a heartbeat delivery marks no connection', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await recordCommandDeliveries(agent, [{ id: randomUUID(), ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: session, epoch: null, transport: 'heartbeat' });
    expect(await getTestRedis().hkeys(`cmd-reconcile:session:${agent}:${session}`)).toEqual([]);
  });

  it('another agent or session does not count', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await markAgentSessionConnection(agent, session, 10, 'closed');
    await expect(ended(newAgent(), session)).resolves.toBe(false);
    await expect(ended(agent, randomUUID())).resolves.toBe(false);
  });

  it('outlives every delivery record', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    expect(await getTestRedis().pttl(`cmd-reconcile:session:${agent}:${session}`)).toBeGreaterThan(25 * HOUR);
  });

  it('a connection without an epoch keeps its session from ever ending', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    await markAgentSessionConnection(agent, session, 10, 'open');
    await markAgentSessionConnection(agent, session, 10, 'closed');
    await expect(ended(agent, session)).resolves.toBe(true);
    await recordCommandDeliveries(agent, [{ id: randomUUID(), ttlMs: HOUR, claimedAt: CLAIM }], { sessionId: session, epoch: null, transport: 'ws' });
    await expect(ended(agent, session)).resolves.toBe(false);
  });

  it('a socket marks open, retries a failed mark while it lives, and marks closed once', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    const key = `cmd-reconcile:session:${agent}:${session}`;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evalSpy = vi.spyOn(getRedis()!, 'eval').mockRejectedValueOnce(new Error('injected Redis error'));
    const tracked = trackAgentSessionConnection(agent, session, { epoch: 30 });
    tracked.opened();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(evalSpy).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    await vi.waitFor(async () => expect(await getTestRedis().hkeys(key)).toEqual(['open:30']));

    tracked.closed();
    tracked.closed();
    expect(evalSpy).toHaveBeenCalledTimes(3);
    await vi.waitFor(async () => expect((await getTestRedis().hkeys(key)).sort()).toEqual(['closed:30', 'open:30']));
  });

  it('a closed socket stops retrying its open mark', async () => {
    const [agent, session] = [newAgent(), randomUUID()];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evalSpy = vi.spyOn(getRedis()!, 'eval').mockRejectedValue(new Error('injected Redis error'));
    const tracked = trackAgentSessionConnection(agent, session, { epoch: 30 });
    tracked.opened();
    await vi.advanceTimersByTimeAsync(0);
    tracked.closed();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(evalSpy).toHaveBeenCalledTimes(2);
  });
});
