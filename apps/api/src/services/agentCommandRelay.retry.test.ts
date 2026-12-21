/**
 * #13656 W2b: the relay producer's pre-send retry, its split outcomes and the
 * local fast path's superseded skip.
 *
 * Spec §6 W2 "Retry semantics": retry only an answer given before the owner
 * took the send claim (`owner_mismatch`, or `offline` marked `beforeClaim`).
 * Re-read the lease, re-seal for the new owner, keep the commandId and the
 * original delivery deadline, bound the retries with jitter. Never relay again
 * after `send_failed` or `indeterminate`.
 *
 * The consumer side is faked here (one ack per enqueue, chosen by the test);
 * the real consumer and the real claim across two module graphs are in
 * __tests__/integration/agentCommandRelayRetry.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = { set: vi.fn(), get: vi.fn(), eval: vi.fn(), exists: vi.fn() };
vi.mock('./redis', () => ({
  getRedis: vi.fn(() => redisMock),
  getRedisConnection: vi.fn(() => redisMock),
  getBullMQConnection: vi.fn(() => redisMock),
}));
vi.mock('../routes/agentWs', () => ({
  isAgentConnected: vi.fn(),
  writeCommandToLocalSocket: vi.fn(),
}));
vi.mock('./agentPresence', () => ({
  readAgentPresence: vi.fn(),
  probeAgentPresence: vi.fn(),
}));
// Another API process proven, unless a test says otherwise.
const peers = vi.hoisted(() => ({ ids: ['inst-b'] as string[] }));
vi.mock('./instanceRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./instanceRegistry')>()),
  provenPeerInstances: vi.fn(() => peers.ids),
}));
vi.mock('../db', () => ({ hasDbAccessContext: vi.fn(() => false) }));
vi.mock('./bullmqQueue', () => ({ createInstrumentedQueue: vi.fn() }));
vi.mock('../config/env', () => ({ breezeRole: vi.fn(() => 'all') }));

process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-only-app-encryption-key-32chars!';
process.env.APP_ENCRYPTION_KEY_ID = 'current';
process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ current: 'current-key-material' });

import {
  dispatchCommandToAgent,
  openRelayCommand,
  RELAY_DELIVERY_DEADLINE_MS,
  RELAY_PRESEND_RETRY_LIMIT,
  relayRetryDelayMs,
  sealRelayAck,
  shutdownAgentCommandRelayQueue,
  type RelayJobData,
} from './agentCommandRelay';
import { isAgentConnected, writeCommandToLocalSocket } from '../routes/agentWs';
import { readAgentPresence } from './agentPresence';
import { createInstrumentedQueue } from './bullmqQueue';
import { metricsRegistry } from './metricsRegistry';
import { AGENT_RELAY_OUTCOMES_METRIC } from './agentRelayMetrics';

const COMMAND = { id: 'cmd-retry', type: 'snmp_poll', payload: { community: 'sup3r-s3cret' } };
const A = { instanceId: 'inst-a', connectionToken: 'tok-a' };
const B = { instanceId: 'inst-b', connectionToken: 'tok-b' };
const C = { instanceId: 'inst-c', connectionToken: 'tok-c' };
const D = { instanceId: 'inst-d', connectionToken: 'tok-d' };

/** Every job enqueued, by target queue, in order. */
let enqueued: Array<{ queue: string; data: RelayJobData }>;
/** The ack the fake owner writes for each successive enqueue. */
let acks: unknown[];
const ackByRelayId = new Map<string, unknown>();

function leases(...sequence: Array<typeof A | null>) {
  const mock = vi.mocked(readAgentPresence);
  for (const lease of sequence) mock.mockResolvedValueOnce(lease as never);
}

async function relayOutcomes(): Promise<Record<string, number>> {
  const metric = metricsRegistry.getSingleMetric(AGENT_RELAY_OUTCOMES_METRIC);
  const out: Record<string, number> = {};
  if (!metric) return out;
  for (const v of (await metric.get()).values) out[String(v.labels.outcome)] = v.value;
  return out;
}

async function outcomeDelta(run: () => Promise<unknown>): Promise<Record<string, number>> {
  const before = await relayOutcomes();
  await run();
  const after = await relayOutcomes();
  const delta: Record<string, number> = {};
  for (const [k, v] of Object.entries(after)) if (v - (before[k] ?? 0) > 0) delta[k] = v - (before[k] ?? 0);
  return delta;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(readAgentPresence).mockReset();
  peers.ids = ['inst-b'];
  enqueued = [];
  acks = [];
  ackByRelayId.clear();
  vi.mocked(isAgentConnected).mockReturnValue(false);
  redisMock.exists.mockReset();
  redisMock.exists.mockResolvedValue(1); // every shard has a consumer
  vi.mocked(createInstrumentedQueue).mockImplementation(((name: string) => ({
    add: vi.fn(async (_job: string, data: RelayJobData) => {
      enqueued.push({ queue: name, data });
      ackByRelayId.set(data.relayId, acks.shift());
    }),
    close: vi.fn(async () => {}),
  })) as never);
  redisMock.get.mockImplementation(async (key: string) => {
    const relayId = key.replace('agent-relay-ack:v1:', '');
    const ack = ackByRelayId.get(relayId);
    return ack === undefined ? null : sealRelayAck(relayId, ack);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await shutdownAgentCommandRelayQueue();
});

describe('pre-send retry (#13656 W2b Task 1)', () => {
  it('a pre-send owner_mismatch re-reads the lease, re-seals for the new owner and keeps the commandId and the original deadline', async () => {
    leases(A, B);
    acks = [{ status: 'owner_mismatch' }, { status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'sent', via: 'relay' });

    expect(enqueued.map((e) => e.queue)).toEqual(['agent-command-relay-inst-a', 'agent-command-relay-inst-b']);
    const [first, second] = enqueued.map((e) => e.data);
    expect(second!.commandId).toBe(first!.commandId);
    expect(second!.expiresAt).toBe(first!.expiresAt);
    expect(second!.relayId).not.toBe(first!.relayId);
    expect(second!.targetInstanceId).toBe('inst-b');
    expect(second!.connectionToken).toBe('tok-b');
    // Sealed for B: the AAD binds the target, so A's envelope does not open as B's.
    expect(openRelayCommand(second!.sealedCommand, {
      agentId: 'agent-1', commandId: COMMAND.id, targetInstanceId: 'inst-b', expiresAt: first!.expiresAt,
    })).toEqual(COMMAND);
    expect(() => openRelayCommand(first!.sealedCommand, {
      agentId: 'agent-1', commandId: COMMAND.id, targetInstanceId: 'inst-b', expiresAt: first!.expiresAt,
    })).toThrow();
  });

  it('an offline answered before the claim is retried on the new owner', async () => {
    leases(A, B);
    acks = [{ status: 'offline', beforeClaim: true }, { status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(enqueued).toHaveLength(2);
  });

  it('an offline without the before-claim mark (after the claim, or an earlier build) is final', async () => {
    leases(A, B);
    acks = [{ status: 'offline' }, { status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'offline' });
    expect(enqueued).toHaveLength(1);
    expect(readAgentPresence).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['send_failed', { status: 'send_failed' }, { status: 'indeterminate' }],
    ['indeterminate', { status: 'indeterminate' }, { status: 'indeterminate' }],
    ['expired', { status: 'expired' }, { status: 'expired' }],
    ['infrastructure_error', { status: 'infrastructure_error', message: 'x' }, { status: 'infrastructure_error', message: 'x' }],
  ])('%s is never relayed again', async (_label, ack, outcome) => {
    leases(A, B);
    acks = [ack, { status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual(outcome);
    expect(enqueued).toHaveLength(1);
    expect(readAgentPresence).toHaveBeenCalledTimes(1);
  });

  it('no answer at all (the consumer never ran) is indeterminate and never relayed again', async () => {
    vi.useFakeTimers();
    try {
      leases(A, B);
      acks = [undefined];
      const pending = dispatchCommandToAgent('agent-1', COMMAND);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toEqual({ status: 'indeterminate' });
      expect(enqueued).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pre-claim offline with no lease on the re-read answers offline, and the caller releases its claim for the heartbeat as today', async () => {
    leases(A, null);
    acks = [{ status: 'offline', beforeClaim: true }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'offline' });
    expect(enqueued).toHaveLength(1);
    expect(readAgentPresence).toHaveBeenCalledTimes(2);
  });

  it('a re-read naming the same owner and connection answers as the first relay did, without a second', async () => {
    leases(A, A);
    acks = [{ status: 'owner_mismatch' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'owner_mismatch' });
    expect(enqueued).toHaveLength(1);
  });

  it(`retries are bounded: at most ${RELAY_PRESEND_RETRY_LIMIT} after the first relay`, async () => {
    leases(A, B, C, D);
    acks = [{ status: 'owner_mismatch' }, { status: 'owner_mismatch' }, { status: 'owner_mismatch' }, { status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'owner_mismatch' });
    expect(enqueued.map((e) => e.data.targetInstanceId)).toEqual(['inst-a', 'inst-b', 'inst-c']);
    expect(new Set(enqueued.map((e) => e.data.expiresAt)).size).toBe(1);
  });

  it('no retry starts once its wait would reach the original deadline', async () => {
    const realNow = Date.now.bind(Date);
    const start = realNow();
    let shifted = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => (shifted ? start + RELAY_DELIVERY_DEADLINE_MS - 1 : realNow()));
    try {
      leases(A, B);
      acks = [{ status: 'owner_mismatch' }, { status: 'sent', via: 'relay' }];
      redisMock.get.mockImplementation(async (key: string) => {
        const relayId = key.replace('agent-relay-ack:v1:', '');
        const ack = ackByRelayId.get(relayId);
        shifted = true; // the first ack lands just before the delivery deadline
        return ack === undefined ? null : sealRelayAck(relayId, ack);
      });
      await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'owner_mismatch' });
      expect(enqueued).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // With no proven peer the relay is main's: one lease read, one relay.
  it.each([
    ['owner_mismatch', { status: 'owner_mismatch' }, { status: 'owner_mismatch' }],
    ['a before-claim offline', { status: 'offline', beforeClaim: true }, { status: 'offline' }],
  ])('no other API process proven: %s is final, with no retry and no lease re-read', async (_label, ack, outcome) => {
    peers.ids = [];
    leases(A, B);
    acks = [ack, { status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual(outcome);
    expect(enqueued).toHaveLength(1);
    expect(readAgentPresence).toHaveBeenCalledTimes(1);
  });

  // The re-reads are Redis round trips: the deadline can pass inside them.
  it.each([
    ['the lease re-read', 'lease', { status: 'owner_mismatch' }, 1],
    ['the shard re-read', 'shard', { status: 'expired' }, 2],
  ] as const)('a deadline reached during %s enqueues no retry', async (_label, during, outcome, shardReads) => {
    const realNow = Date.now.bind(Date);
    let now: number | null = null;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now ?? realNow());
    const toDeadline = () => { now = enqueued[0]!.data.expiresAt; }; // exactly at it: `>=`
    try {
      vi.mocked(readAgentPresence)
        .mockResolvedValueOnce(A as never)
        .mockImplementationOnce(async () => {
          if (during === 'lease') toDeadline();
          return B as never;
        });
      redisMock.exists.mockResolvedValueOnce(1).mockImplementationOnce(async () => {
        if (during === 'shard') toDeadline();
        return 1;
      });
      acks = [{ status: 'owner_mismatch' }, { status: 'sent', via: 'relay' }];

      await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual(outcome);
      expect(enqueued).toHaveLength(1);
      expect(redisMock.exists).toHaveBeenCalledTimes(shardReads);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // #14332 item 3: the first relay too. Its delivery deadline is set before
  // the shard read, so a slow read can use it up; the consumer would only
  // refuse the job.
  it('a delivery deadline reached during the first shard read enqueues nothing and answers expired', async () => {
    const realNow = Date.now.bind(Date);
    let now: number | null = null;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now ?? realNow());
    try {
      leases(A);
      const start = realNow();
      redisMock.exists.mockImplementationOnce(async () => {
        // Past the delivery deadline (5 s) and short of the transport one (7 s).
        now = start + RELAY_DELIVERY_DEADLINE_MS + 100;
        return 1;
      });
      acks = [{ status: 'sent', via: 'relay' }];

      await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'expired' });
      expect(enqueued).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('the wait before a retry is jittered and grows with each retry, within bounds', () => {
    expect(relayRetryDelayMs(0, () => 0)).toBe(20);
    expect(relayRetryDelayMs(0, () => 0.999)).toBe(49);
    expect(relayRetryDelayMs(1, () => 0)).toBe(40);
    expect(relayRetryDelayMs(1, () => 0.999)).toBe(69);
    const draws = new Set(Array.from({ length: 50 }, () => relayRetryDelayMs(0)));
    expect(draws.size).toBeGreaterThan(1);
    for (const d of draws) expect(d).toBeGreaterThanOrEqual(20);
    // Worst case for every allowed retry stays far inside the 5 s deadline.
    const worst = Array.from({ length: RELAY_PRESEND_RETRY_LIMIT }, (_, i) => relayRetryDelayMs(i, () => 0.999))
      .reduce((a, b) => a + b, 0);
    expect(worst).toBeLessThan(200);
  });

  it('the retry waits its jittered delay before the second relay', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5); // 20 + floor(0.5 * 30) = 35 ms
    try {
      leases(A, B);
      acks = [{ status: 'owner_mismatch' }, { status: 'sent', via: 'relay' }];
      const pending = dispatchCommandToAgent('agent-1', COMMAND);
      await vi.waitFor(() => expect(enqueued).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(110); // the ack poll answers on its first read; the wait starts after it
      const firstAt = Date.now();
      while (enqueued.length < 2 && Date.now() - firstAt < 100) await vi.advanceTimersByTimeAsync(1);
      expect(enqueued).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(200);
      await expect(pending).resolves.toEqual({ status: 'sent', via: 'relay' });
      expect(random).toHaveBeenCalled();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('every relay attempt is counted under its own outcome, send_failed included', async () => {
    leases(A, B);
    acks = [{ status: 'owner_mismatch' }, { status: 'send_failed' }];

    const delta = await outcomeDelta(() => dispatchCommandToAgent('agent-1', COMMAND));
    expect(delta).toEqual({ owner_mismatch: 1, send_failed: 1 });
  });
});

describe('local fast path (#13656 W2b Task 0)', () => {
  it('skips a local socket already marked superseded and relays to the owner the lease names', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('superseded');
    leases(B);
    acks = [{ status: 'sent', via: 'relay' }];

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(enqueued.map((e) => e.data.targetInstanceId)).toEqual(['inst-b']);
  });

  it('with no other API process proven, a superseded socket is offline, as on main: no lease read, no relay', async () => {
    peers.ids = [];
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('superseded');

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'offline' });
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(enqueued).toHaveLength(0);
  });

  it.each(['not_connected', 'refused'] as const)('a local write that answers %s is offline, as the direct send was, with no relay', async (written) => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue(written);

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'offline' });
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(enqueued).toHaveLength(0);
  });

  it('a local write that answers write_failed is indeterminate, with no relay (#14621 W2)', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('write_failed');

    await expect(dispatchCommandToAgent('agent-1', COMMAND)).resolves.toEqual({ status: 'indeterminate' });
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(enqueued).toHaveLength(0);
  });
});
