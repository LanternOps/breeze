import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('../db', () => ({
  hasDbAccessContext: vi.fn(() => false),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./bullmqQueue', () => ({
  createInstrumentedQueue: vi.fn(),
}));
vi.mock('../config/env', () => ({
  breezeRole: vi.fn(() => 'all'),
}));

// Key setup so secretCrypto can do real AES roundtrips in unit tests. AAD
// binding requires v3 (AAD-bound) ciphertext, which only happens when a key
// id is configured — encryptSecret otherwise silently drops to the v1 fallback
// and IGNORES aad entirely (see scriptSecretEnvelope.ts's identical guard).
// Mirrors sensitiveCommandPayload.test.ts:4-8.
process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-only-app-encryption-key-32chars!';
process.env.APP_ENCRYPTION_KEY_ID = 'current';
process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ current: 'current-key-material' });

import {
  __resetRelayRedisFailureLogForTests,
  agentCommandRelayQueueName,
  awaitRelayAck,
  claimRelaySend,
  agentReachability,
  dispatchCommandToAgent,
  dispatchDisposition,
  getAgentCommandRelayQueue,
  isAgentConnectedAnywhere,
  isRelayShardLive,
  LEGACY_AGENT_COMMAND_RELAY_QUEUE,
  logRelayRedisFailure,
  markRelaySendComplete,
  openRelayCommand,
  RELAY_DELIVERY_DEADLINE_MS,
  RELAY_QUEUE_EVENTS_MAX_LEN,
  RELAY_TRANSPORT_DEADLINE_MS,
  relayQueueOwner,
  releaseRelaySendClaim,
  relayShardOwnerKey,
  RELAY_WITHDRAW_BUDGET_MS,
  sealRelayAck,
  type DispatchOutcome,
  sealRelayCommand,
  shutdownAgentCommandRelayQueue,
  writeRelayAck,
} from './agentCommandRelay';
import { RELAY_PERMIT_TTL_MS } from './agentCommandRelayPermit';
import { earlierFollowUps, FOLLOW_UP_TURN_MS, followUpAfterCommit, hasExpiredFollowUp } from './commandResultFollowUp';
import { isAgentConnected, writeCommandToLocalSocket } from '../routes/agentWs';
import { probeAgentPresence, readAgentPresence } from './agentPresence';
import { hasDbAccessContext } from '../db';
import { createInstrumentedQueue } from './bullmqQueue';
import { AGENT_RELAY_OUTCOMES_METRIC } from './agentRelayMetrics';
import { metricsRegistry } from './metricsRegistry';
import { breezeRole } from '../config/env';

// A GET answer that a relay consumer would have stored for whichever relay id the key names.
function sealedAckFor(payload: unknown) {
  return async (key: string) => sealRelayAck(key.replace('agent-relay-ack:v1:', ''), payload);
}

const BINDING = {
  agentId: 'agent-1',
  commandId: 'cmd-1',
  targetInstanceId: 'inst-1',
  expiresAt: 1_700_000_000_000,
};

describe('relay shard queue names (#4134)', () => {
  it('names one queue per instance; BullMQ forbids ":" so the separator is "-"', () => {
    expect(agentCommandRelayQueueName('0f8b2c1e-7d4a-4a3b-9c2d-1e2f3a4b5c6d'))
      .toBe('agent-command-relay-0f8b2c1e-7d4a-4a3b-9c2d-1e2f3a4b5c6d');
    expect(LEGACY_AGENT_COMMAND_RELAY_QUEUE).toBe('agent-command-relay');
  });

  it.each(['', 'a:b', 'a b', 'x'.repeat(65), '../x', 'a*'])('rejects an instance id that cannot name a shard: %j', (id) => {
    expect(() => agentCommandRelayQueueName(id)).toThrow(/instance id/);
  });

  it('parses a shard name back to its instance and the legacy queue to legacy; anything else is not a relay queue', () => {
    expect(relayQueueOwner('agent-command-relay-inst-1')).toEqual({ kind: 'shard', instanceId: 'inst-1' });
    expect(relayQueueOwner('agent-command-relay')).toEqual({ kind: 'legacy' });
    expect(relayQueueOwner('agent-command-relay-')).toBeNull();
    expect(relayQueueOwner('agent-command-relay-a:b')).toBeNull();
    expect(relayQueueOwner('agent-command-relayx')).toBeNull();
    expect(relayQueueOwner('event-dispatch')).toBeNull();
  });
});

describe('shard liveness and failure logging (#4134)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetRelayRedisFailureLogForTests();
  });

  it('a shard is live while its owner key exists; a read error counts as live', async () => {
    redisMock.exists.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(isRelayShardLive('inst-1')).resolves.toBe(true);
    await expect(isRelayShardLive('inst-1')).resolves.toBe(false);
    await expect(isRelayShardLive('inst-1')).resolves.toBe(true);

    expect(redisMock.exists).toHaveBeenCalledWith('agent-relay-shard:inst-1');
    expect(relayShardOwnerKey('inst-1')).toBe('agent-relay-shard:inst-1');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('relay shard liveness read failed'), 'down');
    warn.mockRestore();
  });

  it('logs a failing operation at most once a minute, then reports how many were suppressed', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      logRelayRedisFailure('op', new Error('e1'));
      logRelayRedisFailure('op', new Error('e2'));
      logRelayRedisFailure('op', new Error('e3'));
      logRelayRedisFailure('other op', new Error('x'));
      expect(warn).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(60_000);
      logRelayRedisFailure('op', new Error('e4'));
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls[2]?.[0]).toContain('2 more since the last report');
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('relay envelope', () => {
  const command = {
    id: 'cmd-1',
    type: 'snmp_poll',
    payload: { community: 'sup3r-s3cret', oids: ['1.3.6.1'] },
  };

  it('roundtrips a command and produces NO plaintext payload in the sealed string', () => {
    const sealed = sealRelayCommand(command, BINDING);
    expect(sealed).not.toContain('sup3r-s3cret');
    expect(sealed).not.toContain('snmp_poll');
    expect(openRelayCommand(sealed, BINDING)).toEqual(command);
  });

  it('fails closed when any bound field is tampered', () => {
    const sealed = sealRelayCommand(command, BINDING);
    expect(() => openRelayCommand(sealed, { ...BINDING, agentId: 'agent-2' })).toThrow();
    expect(() => openRelayCommand(sealed, { ...BINDING, expiresAt: BINDING.expiresAt + 1 })).toThrow();
    expect(() => openRelayCommand(`${sealed}x`, BINDING)).toThrow();
  });
});

describe('send claims (at-most-once)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('maps Lua results: fresh claim → claimed, sent marker → already-sent, live claim → in-flight', async () => {
    redisMock.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    expect(await claimRelaySend('agent-1', 'cmd-1')).toBe('claimed');
    expect(await claimRelaySend('agent-1', 'cmd-1')).toBe('already-sent');
    expect(await claimRelaySend('agent-1', 'cmd-1')).toBe('in-flight');
    expect(redisMock.eval.mock.calls[0]?.[2]).toBe('agent-relay-claim:agent-1:cmd-1');
  });

  it('takes the relay\'s permit in the same script, and says when there is none to take (#15336)', async () => {
    redisMock.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(3);
    const permit = { relayId: 'relay-1', serverRunId: 'run-1' };
    expect(await claimRelaySend('agent-1', 'cmd-1', permit)).toBe('claimed');
    expect(await claimRelaySend('agent-1', 'cmd-1', permit)).toBe('no-permit');
    expect(redisMock.eval.mock.calls[0]!.slice(1)).toEqual([
      2, 'agent-relay-claim:agent-1:cmd-1', 'agent-relay-permit:relay-1', '60000', 'run-1', String(RELAY_PERMIT_TTL_MS),
    ]);
  });

  it('claim helpers throw on Redis failure (the consumer must NOT treat unknown claim state as claimable)', async () => {
    redisMock.eval.mockRejectedValueOnce(new Error('down'));
    await expect(claimRelaySend('agent-1', 'cmd-1')).rejects.toThrow();
  });

  it('markRelaySendComplete promotes the claim to sent with a long TTL', async () => {
    await markRelaySendComplete('agent-1', 'cmd-1');
    expect(redisMock.set).toHaveBeenCalledWith('agent-relay-claim:agent-1:cmd-1', 'sent', 'PX', 600_000);
  });
});

describe('acks', () => {
  beforeEach(() => vi.clearAllMocks());

  // The body the honest consumer path stores for `relayId`, whatever form it takes.
  async function storedAck(relayId: string, payload: Parameters<typeof writeRelayAck>[1]): Promise<string> {
    redisMock.set.mockClear();
    await writeRelayAck(relayId, payload);
    const call = redisMock.set.mock.calls.find((c) => c[0] === `agent-relay-ack:v1:${relayId}`);
    expect(call).toBeDefined();
    return call![1] as string;
  }

  it('writeRelayAck stores a sealed body, not the plain outcome, with a TTL', async () => {
    const body = await storedAck('relay-a', { status: 'sent', via: 'relay' });
    expect(body).not.toBe(JSON.stringify({ status: 'sent', via: 'relay' }));
    expect(redisMock.set).toHaveBeenCalledWith('agent-relay-ack:v1:relay-a', body, 'PX', 30_000, 'NX');
  });

  // A producer from the previous release reads a plain JSON ack under the
  // unversioned key. For one release the consumer writes that too, so a
  // relayed send between versions during a rolling deploy still gets its answer.
  it('writeRelayAck also stores the plain outcome under the unversioned key for a previous-release producer', async () => {
    await storedAck('relay-a', { status: 'offline' });
    expect(redisMock.set).toHaveBeenCalledWith(
      'agent-relay-ack:relay-a', JSON.stringify({ status: 'offline' }), 'PX', 30_000, 'NX',
    );
  });

  it('a failed unversioned write does not fail the sealed ack', async () => {
    redisMock.set.mockImplementation(async (key: string) => {
      if (key === 'agent-relay-ack:relay-a') throw new Error('redis down');
      return 'OK';
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(writeRelayAck('relay-a', { status: 'offline' })).resolves.toBeUndefined();
      expect(redisMock.set).toHaveBeenCalledWith('agent-relay-ack:v1:relay-a', expect.any(String), 'PX', 30_000, 'NX');
    } finally {
      redisMock.set.mockReset();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('awaitRelayAck reads only the sealed key, never the plain unversioned one', async () => {
    redisMock.get.mockImplementation(async (key: string) => (
      key === 'agent-relay-ack:relay-a' ? JSON.stringify({ status: 'offline' }) : null
    ));
    await expect(awaitRelayAck('relay-a', 250)).resolves.toEqual({ status: 'indeterminate' });
    const keysRead = new Set(redisMock.get.mock.calls.map((c) => c[0]));
    expect([...keysRead]).toEqual(['agent-relay-ack:v1:relay-a']);
    redisMock.get.mockReset();
  });

  it('awaitRelayAck polls GET until the ack appears', async () => {
    const body = await storedAck('relay-a', { status: 'offline' });
    redisMock.get.mockResolvedValueOnce(null).mockResolvedValueOnce(body);
    await expect(awaitRelayAck('relay-a', 1_000)).resolves.toEqual({ status: 'offline' });
  });

  it('awaitRelayAck reads a sealed sent ack as delivered', async () => {
    const body = await storedAck('relay-a', { status: 'sent', via: 'relay' });
    redisMock.get.mockResolvedValueOnce(body);
    await expect(awaitRelayAck('relay-a', 1_000)).resolves.toEqual({ status: 'sent', via: 'relay' });
  });

  it('awaitRelayAck treats an unsealed ack as unknown (indeterminate)', async () => {
    redisMock.get.mockResolvedValue(JSON.stringify({ status: 'offline' }));
    await expect(awaitRelayAck('relay-a', 250)).resolves.toEqual({ status: 'indeterminate' });
  });

  it('awaitRelayAck treats an ack sealed for another relay id as unknown', async () => {
    const otherRelaysAck = await storedAck('relay-b', { status: 'offline' });
    redisMock.get.mockResolvedValue(otherRelaysAck);
    await expect(awaitRelayAck('relay-a', 250)).resolves.toEqual({ status: 'indeterminate' });
  });

  it('awaitRelayAck treats an altered sealed ack as unknown', async () => {
    const body = await storedAck('relay-a', { status: 'offline' });
    redisMock.get.mockResolvedValue(body.replace('"offline"', '"expired"'));
    await expect(awaitRelayAck('relay-a', 250)).resolves.toEqual({ status: 'indeterminate' });
  });

  // #4142: an ack this build cannot read says nothing it can trust about the
  // send. Callers that branch on `status` directly must see `indeterminate`.
  it('awaitRelayAck maps an unknown ack status to indeterminate', async () => {
    const body = await storedAck('relay-a', { status: 'evicted' } as never);
    redisMock.get.mockResolvedValueOnce(body);
    await expect(awaitRelayAck('relay-a', 1_000)).resolves.toEqual({ status: 'indeterminate' });
  });

  it('awaitRelayAck treats a null ack body as unknown (indeterminate)', async () => {
    const body = await storedAck('relay-a', null as never);
    redisMock.get.mockResolvedValueOnce(body);
    await expect(awaitRelayAck('relay-a', 1_000)).resolves.toEqual({ status: 'indeterminate' });
  });

  it('awaitRelayAck returns indeterminate at the deadline', async () => {
    redisMock.get.mockResolvedValue(null);
    await expect(awaitRelayAck('relay-a', 250)).resolves.toEqual({ status: 'indeterminate' });
  });
});

describe('dispatchCommandToAgent facade', () => {
  const command = { id: 'cmd-9', type: 'snmp_poll', payload: { community: 'sup3r-s3cret' } };
  let fakeQueue: { add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(breezeRole).mockReturnValue('all');
    fakeQueue = { add: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(createInstrumentedQueue).mockReturnValue(fakeQueue as never);
    // Every target shard has a consumer unless a test says otherwise.
    redisMock.exists.mockResolvedValue(1);
    // Handles live at module scope — force fresh ones per test so fakeQueue is
    // actually the one exercised.
    await shutdownAgentCommandRelayQueue();
  });

  it('a lease naming an instance whose shard has no owner key → offline at once: no queue built, no enqueue', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-gone', connectionToken: 'tok-9' });
    redisMock.exists.mockResolvedValue(0);

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'offline' });

    expect(redisMock.exists).toHaveBeenCalledWith('agent-relay-shard:inst-gone');
    expect(createInstrumentedQueue).not.toHaveBeenCalled();
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it('a failed owner-key read does not block the relay: it enqueues as before', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    redisMock.exists.mockRejectedValue(new Error('timeout'));
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(fakeQueue.add).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('keeps at most 32 producer handles, closing the least recently used one', async () => {
    const handles = new Map<string, Array<{ add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>>();
    vi.mocked(createInstrumentedQueue).mockImplementation(((name: string) => {
      const q = { add: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
      handles.set(name, [...(handles.get(name) ?? []), q]);
      return q;
    }) as never);
    const name = (i: number) => `agent-command-relay-inst-${i}`;

    for (let i = 0; i < 32; i += 1) getAgentCommandRelayQueue(`inst-${i}`);
    getAgentCommandRelayQueue('inst-0'); // touched: now the most recently used
    getAgentCommandRelayQueue('inst-32'); // 33rd handle evicts inst-1, not inst-0

    expect(handles.get(name(1))?.[0]?.close).toHaveBeenCalledTimes(1);
    expect(handles.get(name(0))?.[0]?.close).not.toHaveBeenCalled();
    expect(createInstrumentedQueue).toHaveBeenCalledTimes(33);

    getAgentCommandRelayQueue('inst-1'); // rebuilt after eviction
    expect(handles.get(name(1))).toHaveLength(2);

    await shutdownAgentCommandRelayQueue();
    for (const [, built] of handles) expect(built[built.length - 1]?.close).toHaveBeenCalled();
    getAgentCommandRelayQueue('inst-0'); // the map was emptied: a fresh handle
    expect(handles.get(name(0))).toHaveLength(2);
  });

  it('local socket + send ok → sent/local, no presence read, no enqueue', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('written');

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'sent', via: 'local' });
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  // A command the API owes an agent because of its result goes out before any other send to that agent.
  describe('behind an open follow-up turn (#14401)', () => {
    const LATER = { id: 'later', type: 'script', payload: {} };
    const FOLLOW_UP = { id: 'follow-up', type: 'schedule_reboot', payload: {} };
    const written = () => vi.mocked(writeCommandToLocalSocket).mock.calls.map(([agentId, { id }]) => `${agentId} ${id}`);
    const settle = () => vi.advanceTimersByTimeAsync(0);

    /** A delivery under way for agent-1, through the real facade, held back until `release`. */
    function openTurn() {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let answer: DispatchOutcome | undefined;
      const ended = followUpAfterCommit({
        label: 'follow-up', agentId: 'agent-1',
        deliver: async () => {
          await held;
          answer = await dispatchCommandToAgent('agent-1', FOLLOW_UP);
          return { ok: true, ...answer } as never;
        },
      })!.run();
      return { release, ended, answer: () => answer };
    }

    beforeEach(() => {
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(writeCommandToLocalSocket).mockReturnValue('written');
      vi.useFakeTimers();
    });
    afterEach(() => {
      expect(earlierFollowUps('agent-1')).toBeUndefined();
      vi.useRealTimers();
    });

    it.each([
      ['an ordinary send', {}],
      ['a forced relay', { forceRelay: true }],
    ])('%s waits for the turn; the follow-up itself does not', async (_label, opts) => {
      vi.mocked(readAgentPresence).mockResolvedValue(null);
      const turn = openTurn();
      const answered = vi.fn();
      void dispatchCommandToAgent('agent-1', LATER, opts).then(answered);
      await settle();
      expect(written()).toEqual([]);
      expect([answered.mock.calls.length, vi.mocked(readAgentPresence).mock.calls.length]).toEqual([0, 0]);

      turn.release();
      await turn.ended;
      await settle();
      expect(written()[0]).toBe('agent-1 follow-up');
      expect(answered).toHaveBeenCalledWith('forceRelay' in opts ? { status: 'offline' } : { status: 'sent', via: 'local' });
      expect(written()).toHaveLength('forceRelay' in opts ? 1 : 2);
    });

    it('a send to another agent does not wait', async () => {
      const turn = openTurn();
      await expect(dispatchCommandToAgent('agent-2', LATER)).resolves.toEqual({ status: 'sent', via: 'local' });
      expect(written()).toEqual(['agent-2 later']);
      turn.release();
      await turn.ended;
    });

    it('a turn that does not end holds a send for 7 s and no longer', async () => {
      expect(FOLLOW_UP_TURN_MS).toBe(7_000);
      const turn = openTurn();
      const later = dispatchCommandToAgent('agent-1', LATER);
      await vi.advanceTimersByTimeAsync(6_999);
      expect(written()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(later).resolves.toEqual({ status: 'sent', via: 'local' });
      expect(written()).toEqual(['agent-1 later']);
      turn.release();
      await settle();
      expect(written()).toEqual(['agent-1 later']);
    });

    it('a follow-up whose turn ran out is not written: it answers expired, so its claim is released', async () => {
      const turn = openTurn();
      await vi.advanceTimersByTimeAsync(FOLLOW_UP_TURN_MS);
      turn.release();
      await settle();
      expect(turn.answer()).toEqual({ status: 'expired' });
      expect(dispatchDisposition(turn.answer()!)).toBe('not_delivered');
      expect(writeCommandToLocalSocket).not.toHaveBeenCalled();
      expect(hasExpiredFollowUp('agent-1')).toBe(false);
    });

    it('nor is it relayed when its turn ran out on the way to the hand-off', async () => {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      let lease!: () => void;
      vi.mocked(readAgentPresence).mockImplementationOnce(() => new Promise((resolve) => {
        lease = () => resolve({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      }));
      const turn = openTurn();
      await vi.advanceTimersByTimeAsync(1_000);
      turn.release(); // the relay's own 7 s begin here, so the lease may still come at 7.5 s
      await vi.advanceTimersByTimeAsync(FOLLOW_UP_TURN_MS - 500);
      lease();
      await settle();
      expect(turn.answer()).toEqual({ status: 'expired' });
      expect(fakeQueue.add).not.toHaveBeenCalled();
    });

    it('a follow-up relayed late in its turn may not be written by the owner after it', async () => {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      redisMock.get.mockImplementation(sealedAckFor({ status: 'sent', via: 'relay' }));
      const from = Date.now();
      const turn = openTurn();
      await vi.advanceTimersByTimeAsync(4_000);
      turn.release();
      await settle();
      expect(vi.mocked(fakeQueue.add).mock.calls[0]![1]).toMatchObject({ commandId: 'follow-up', expiresAt: from + FOLLOW_UP_TURN_MS });
      await vi.advanceTimersByTimeAsync(200);
      expect(turn.answer()).toEqual({ status: 'sent', via: 'relay' });
      redisMock.get.mockReset();
    });

    it('the wait is not taken from the relay\'s own budget', async () => {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));
      const turn = openTurn();
      const later = dispatchCommandToAgent('agent-1', LATER);
      await vi.advanceTimersByTimeAsync(FOLLOW_UP_TURN_MS);
      await expect(later).resolves.toEqual({ status: 'sent', via: 'relay' });
      turn.release();
      await settle();
      expect(fakeQueue.add).toHaveBeenCalledTimes(1);
    });

    it('a follow-up whose turn runs out during the wait for its delivery record is not written either (#14621)', async () => {
      let recorded!: () => void;
      const wrote: string[] = [];
      vi.mocked(writeCommandToLocalSocket).mockImplementationOnce(async (_agentId, command, opts) => {
        await new Promise<void>((resolve) => { recorded = resolve; });
        if (!opts!.stillWanted!()) return 'withdrawn';
        wrote.push(command.id);
        return 'written';
      });
      const turn = openTurn();
      await vi.advanceTimersByTimeAsync(FOLLOW_UP_TURN_MS - 100);
      turn.release();
      await settle();
      await vi.advanceTimersByTimeAsync(200);
      recorded();
      await settle();
      expect(turn.answer()).toEqual({ status: 'expired' });
      expect(wrote).toEqual([]);
    });

    // With no turn open, a send is these two calls and nothing else.
    it('with no turn open a local send is the same two calls as before: no timer, no Redis, no lease read', async () => {
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const answer = dispatchCommandToAgent('agent-1', LATER);
      // Reached before the first await, so nothing was awaited for the turn.
      expect(breezeRole).toHaveBeenCalledTimes(1);
      await expect(answer).resolves.toEqual({ status: 'sent', via: 'local' });
      expect(vi.mocked(isAgentConnected).mock.calls).toEqual([['agent-1']]);
      expect(vi.mocked(writeCommandToLocalSocket).mock.calls).toEqual([['agent-1', LATER, { recordUnder: undefined, stillWanted: expect.any(Function) }]]);
      expect(timers).not.toHaveBeenCalled();
      expect(readAgentPresence).not.toHaveBeenCalled();
      for (const command of Object.values(redisMock)) expect(command).not.toHaveBeenCalled();
      timers.mockRestore();
    });
  });

  it('local socket + no delivery record → nothing was sent, so the caller releases its claim (#14621)', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockResolvedValue('not_recorded');

    const outcome = await dispatchCommandToAgent('agent-1', command);
    expect(outcome).toMatchObject({ status: 'infrastructure_error' });
    expect(dispatchDisposition(outcome)).toBe('not_delivered');
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  it('local socket + nothing written → offline, no enqueue', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('not_connected');

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'offline' });
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  // #14621 W2: a write that threw may have left part of the frame on the wire.
  it('a local write_failed answers indeterminate: no enqueue, and the caller keeps its claim', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('write_failed');

    const outcome = await dispatchCommandToAgent('agent-1', command);

    expect(outcome).toEqual({ status: 'indeterminate' });
    expect(dispatchDisposition(outcome)).toBe('uncertain');
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  it('the outcome counter records local_write_failed', async () => {
    const count = async () => {
      const metric = metricsRegistry.getSingleMetric(AGENT_RELAY_OUTCOMES_METRIC);
      const values = (await metric!.get()).values;
      return values.find((v) => v.labels.outcome === 'local_write_failed')?.value ?? 0;
    };
    const before = await count();
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('write_failed');

    await dispatchCommandToAgent('agent-1', command);

    expect(await count()).toBe(before + 1);
  });

  it('a local refused still answers offline', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(writeCommandToLocalSocket).mockReturnValue('refused');

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'offline' });
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  it('no local socket + no presence → offline, no enqueue', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue(null);

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'offline' });
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  it('no local socket + presence exists → enqueues a sealed relay job and resolves via the ack', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));

    const before = Date.now();
    const result = await dispatchCommandToAgent('agent-1', command, { priority: 'probe' });
    expect(result).toEqual({ status: 'sent', via: 'relay' });

    expect(fakeQueue.add).toHaveBeenCalledTimes(1);
    const [jobName, data, jobOpts] = fakeQueue.add.mock.calls[0]!;
    expect(jobName).toBe('relay-send');
    expect(jobOpts.jobId).toMatch(/^relay-[0-9a-f-]{36}$/);
    expect(jobOpts.attempts).toBe(1);
    expect(jobOpts.priority).toBe(1);
    expect(data.agentId).toBe('agent-1');
    expect(data.commandId).toBe('cmd-9');
    expect(data.targetInstanceId).toBe('inst-9');
    expect(data.connectionToken).toBe('tok-9');
    expect(data.sealedCommand).not.toContain('sup3r-s3cret');
    expect(data.expiresAt).toBeGreaterThanOrEqual(before + RELAY_DELIVERY_DEADLINE_MS);
    expect(data.expiresAt).toBeLessThanOrEqual(Date.now() + RELAY_DELIVERY_DEADLINE_MS);
  });

  it('names the claim the delivery is recorded under, and only when it has one (#14621)', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));
    await dispatchCommandToAgent('agent-1', command, { recordUnder: new Date(1_800_000_000_123) });
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));
    await dispatchCommandToAgent('agent-1', command);

    const [recorded, unrecorded] = fakeQueue.add.mock.calls.map(([, data]) => data);
    expect(recorded.recordUnderMs).toBe(1_800_000_000_123);
    expect(unrecorded).not.toHaveProperty('recordUnderMs');
  });

  it('default priority (no opts) enqueues at priority 10', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));

    await dispatchCommandToAgent('agent-1', command);
    expect(fakeQueue.add.mock.calls[0]?.[2].priority).toBe(10);
  });

  it('queue.add throws synchronously (never issued) → infrastructure_error, no ack wait', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    fakeQueue.add.mockImplementationOnce(() => { throw new Error('redis down'); });

    const result = await dispatchCommandToAgent('agent-1', command);
    expect(result.status).toBe('infrastructure_error');
    expect((result as { message: string }).message).toContain('redis down');
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  // #4142 W1.T2: Redis may have stored the job before the reply was lost, so a
  // consumer can still send it. Releasing the caller's claim then could deliver
  // the command twice.
  it('an enqueue that rejects after being issued is indeterminate, not infrastructure_error', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    fakeQueue.add.mockRejectedValueOnce(new Error('connection reset'));

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'indeterminate' });
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it('an enqueue that never settles returns indeterminate within RELAY_TRANSPORT_DEADLINE_MS', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      fakeQueue.add.mockReturnValueOnce(new Promise(() => {}));
      let settled: unknown;
      const pending = dispatchCommandToAgent('agent-1', command).then((r) => { settled = r; });

      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toEqual({ status: 'indeterminate' });
      expect(redisMock.get).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an ack wait that outruns the budget answers indeterminate at the absolute deadline, not later', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      // Every ack read hangs: only the absolute budget can end the wait.
      redisMock.get.mockReturnValue(new Promise(() => {}));
      let settled: unknown;
      const pending = dispatchCommandToAgent('agent-1', command).then((r) => { settled = r; });

      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await pending;
      expect(settled).toEqual({ status: 'indeterminate' });
    } finally {
      redisMock.get.mockReset();
      vi.useRealTimers();
    }
  });

  it('presence reads that hang past the budget answer infrastructure_error: nothing was enqueued', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockReturnValueOnce(new Promise(() => {}));
      let settled: { status: string } | undefined;
      const pending = dispatchCommandToAgent('agent-1', command).then((r) => { settled = r; });

      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await pending;
      expect(settled?.status).toBe('infrastructure_error');
      expect(fakeQueue.add).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a shard check that hangs past the budget answers infrastructure_error: nothing was enqueued', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      redisMock.exists.mockReturnValueOnce(new Promise(() => {}));
      let settled: { status: string; message?: string } | undefined;
      const pending = dispatchCommandToAgent('agent-1', command).then((r) => { settled = r as typeof settled; });

      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await pending;
      expect(settled?.status).toBe('infrastructure_error');
      expect(settled?.message).toMatch(/shard check/);
      expect(fakeQueue.add).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The scripts themselves run on a real Redis in agentCommandRelayPermit.integration.test.ts.
  describe('an owner that takes a permit before it writes (#15336)', () => {
    const PERMIT_KEY = /^agent-relay-permit:/;
    let open: () => unknown;
    let withdraw: () => unknown;
    const withdrawals = () => redisMock.eval.mock.calls.filter(([, , , second]) => String(second).startsWith('agent-relay-claim:'));

    beforeEach(() => {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
      open = () => Promise.resolve('run-1');
      withdraw = () => Promise.resolve(1);
      redisMock.get.mockResolvedValue(null);
      redisMock.eval.mockImplementation((_script: string, keys: number, permitKey: string, second: string) => {
        expect(keys).toBe(2);
        expect(permitKey).toMatch(PERMIT_KEY);
        return second === 'agent-relay-shard:inst-9' ? open() : withdraw();
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      redisMock.get.mockReset();
      redisMock.eval.mockReset();
    });

    /** Dispatches, and says when it was answered. */
    function dispatched() {
      const startedAt = Date.now();
      const run: { outcome?: DispatchOutcome; after?: number } = {};
      const done = dispatchCommandToAgent('agent-1', command).then((outcome) => { run.outcome = outcome; run.after = Date.now() - startedAt; });
      return { run, done };
    }
    const outcomes = async (outcome: string) => (await metricsRegistry.getSingleMetric(AGENT_RELAY_OUTCOMES_METRIC)!.get())
      .values.find((v) => v.labels.outcome === outcome)?.value ?? 0;

    it('the job names the Redis run that holds the permit, which was opened before the enqueue', async () => {
      redisMock.get.mockImplementation(sealedAckFor({ status: 'sent', via: 'relay' }));
      const { run, done } = dispatched();
      await done;

      expect(run.outcome).toEqual({ status: 'sent', via: 'relay' });
      const { permitRunId, relayId } = fakeQueue.add.mock.calls[0]![1];
      expect(permitRunId).toBe('run-1');
      expect(redisMock.eval).toHaveBeenCalledTimes(1);
      expect(redisMock.eval.mock.calls[0]!.slice(1)).toEqual([2, `agent-relay-permit:${relayId}`, 'agent-relay-shard:inst-9', String(RELAY_PERMIT_TTL_MS)]);
      expect(redisMock.eval.mock.invocationCallOrder[0]!).toBeLessThan(fakeQueue.add.mock.invocationCallOrder[0]!);
    });

    it('no answer and the permit withdrawn: expired, so the caller releases its claim', async () => {
      const before = await outcomes('withdrawn');
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await done;

      expect(run.outcome).toEqual({ status: 'expired' });
      expect(dispatchDisposition(run.outcome!)).toBe('not_delivered');
      const { relayId } = fakeQueue.add.mock.calls[0]![1];
      expect(withdrawals()).toHaveLength(1);
      expect(withdrawals()[0]!.slice(1)).toEqual([2, `agent-relay-permit:${relayId}`, 'agent-relay-claim:agent-1:cmd-9', 'run-1', String(RELAY_PERMIT_TTL_MS)]);
      expect(fakeQueue.add).toHaveBeenCalledTimes(1);
      expect(await outcomes('withdrawn')).toBe(before + 1);
    });

    it('it is not withdrawn while the owner may still write', async () => {
      const { done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_DELIVERY_DEADLINE_MS);
      expect(withdrawals()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await done;
      // The caller can take its whole budget, and the permit is still there then.
      expect(RELAY_TRANSPORT_DEADLINE_MS - RELAY_WITHDRAW_BUDGET_MS).toBeGreaterThan(RELAY_DELIVERY_DEADLINE_MS);
      expect(RELAY_PERMIT_TTL_MS).toBeGreaterThan(RELAY_TRANSPORT_DEADLINE_MS);
    });

    it.each([
      ['the owner has taken it', () => Promise.resolve(0)],
      ['Redis fails', () => Promise.reject(new Error('connection reset'))],
      ['Redis does not answer', () => new Promise(() => {})],
    ])('the permit cannot be withdrawn (%s): indeterminate at the absolute deadline', async (_why, answer) => {
      withdraw = answer;
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS - 1);
      expect(run.outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      await done;
      expect(run.outcome).toEqual({ status: 'indeterminate' });
      expect(run.after).toBeLessThanOrEqual(RELAY_TRANSPORT_DEADLINE_MS + 100);
    });

    it('an answer that arrives while the permit could not be withdrawn still counts', async () => {
      withdraw = () => {
        redisMock.get.mockImplementation(sealedAckFor({ status: 'sent', via: 'relay' }));
        return Promise.resolve(0);
      };
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await done;
      expect(run.outcome).toEqual({ status: 'sent', via: 'relay' });
    });

    it.each(['indeterminate', 'send_failed', 'a status of a newer build'])('an owner that answered "%s" is believed: nothing is withdrawn', async (status) => {
      redisMock.get.mockImplementation(sealedAckFor({ status }));
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await done;
      expect(run.outcome).toEqual({ status: 'indeterminate' });
      expect(withdrawals()).toHaveLength(0);
    });

    it('an enqueue that never settles is withdrawn too: a job stored later finds no permit', async () => {
      fakeQueue.add.mockReturnValueOnce(new Promise(() => {}));
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await done;
      expect(run.outcome).toEqual({ status: 'expired' });
      expect(withdrawals()).toHaveLength(1);
    });

    it('an enqueue that is rejected after it was issued is withdrawn at once: the job may have been stored', async () => {
      fakeQueue.add.mockRejectedValueOnce(new Error('connection reset'));
      const { run, done } = dispatched();
      await done;
      expect(run.outcome).toEqual({ status: 'expired' });
      expect(withdrawals()).toHaveLength(1);
      expect(redisMock.get).not.toHaveBeenCalled();
    });

    it('nor is one that was rejected and can not be withdrawn anything but indeterminate', async () => {
      fakeQueue.add.mockRejectedValueOnce(new Error('connection reset'));
      withdraw = () => Promise.resolve(0);
      const { run, done } = dispatched();
      await done;
      expect(run.outcome).toEqual({ status: 'indeterminate' });
    });

    it('a permit that cannot be opened does not block the relay: the job has none, and no answer is indeterminate', async () => {
      open = () => Promise.reject(new Error('a script may not call INFO'));
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS + 200);
      await done;
      expect(run.outcome).toEqual({ status: 'indeterminate' });
      expect(fakeQueue.add.mock.calls[0]![1]).not.toHaveProperty('permitRunId');
      expect(withdrawals()).toHaveLength(0);
    });

    it('a permit that hangs past the budget answers infrastructure_error: nothing was enqueued', async () => {
      open = () => new Promise(() => {});
      const { run, done } = dispatched();
      await vi.advanceTimersByTimeAsync(RELAY_TRANSPORT_DEADLINE_MS);
      await done;
      expect(run.outcome).toMatchObject({ status: 'infrastructure_error', message: expect.stringMatching(/before enqueue \(permit\)/) });
      expect(fakeQueue.add).not.toHaveBeenCalled();
    });
  });

  it('a held-DB-context refusal is logged (rate-limited), so a silent heartbeat fallback is visible', async () => {
    __resetRelayRedisFailureLogForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    try {
      await dispatchCommandToAgent('agent-1', command);
      await dispatchCommandToAgent('agent-1', command);
      const refusals = warn.mock.calls.filter((c) => String(c[0]).includes('held DB context'));
      expect(refusals).toHaveLength(1);
    } finally {
      vi.mocked(hasDbAccessContext).mockReturnValue(false);
      warn.mockRestore();
    }
  });

  it('refuses to relay inside a held DB context: infrastructure_error, no presence read, no enqueue, no ack wait', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(hasDbAccessContext).mockReturnValueOnce(true);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });

    const result = await dispatchCommandToAgent('agent-1', command);

    expect(result.status).toBe('infrastructure_error');
    expect((result as { message: string }).message).toMatch(/held DB context/);
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(fakeQueue.add).not.toHaveBeenCalled();
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it('a held DB context does not block the local-first send (no Redis, no wait)', async () => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    try {
      vi.mocked(isAgentConnected).mockReturnValue(true);
      vi.mocked(writeCommandToLocalSocket).mockReturnValue('written');
      await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'sent', via: 'local' });
    } finally {
      vi.mocked(hasDbAccessContext).mockReturnValue(false);
    }
  });

  it('never rejects: an unexpected throw before enqueue is infrastructure_error', async () => {
    vi.mocked(isAgentConnected).mockImplementationOnce(() => { throw new Error('socket map exploded'); });

    const result = await dispatchCommandToAgent('agent-1', command);
    expect(result.status).toBe('infrastructure_error');
    expect((result as { message: string }).message).toContain('socket map exploded');
  });

  it('never rejects: an unexpected throw after the enqueue was issued is indeterminate', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    // The ack poll cannot even get a client: a throw its own catch cannot absorb.
    const realGetRedis = (await import('./redis')).getRedis;
    vi.mocked(realGetRedis).mockImplementationOnce(() => redisMock as never) // isRelayShardLive
      .mockImplementationOnce(() => redisMock as never) // openRelayPermit
      .mockImplementationOnce(() => { throw new Error('redis client gone'); }); // awaitRelayAck

    await expect(dispatchCommandToAgent('agent-1', command)).resolves.toEqual({ status: 'indeterminate' });
    expect(fakeQueue.add).toHaveBeenCalledTimes(1);
  });

  it('sealRelayCommand throws (no APP_ENCRYPTION_KEY_ID) → infrastructure_error, not offline, no enqueue', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    const priorKeyId = process.env.APP_ENCRYPTION_KEY_ID;
    delete process.env.APP_ENCRYPTION_KEY_ID;
    try {
      const result = await dispatchCommandToAgent('agent-1', command);
      expect(result.status).toBe('infrastructure_error');
      expect((result as { message: string }).message).toMatch(/seal/i);
    } finally {
      process.env.APP_ENCRYPTION_KEY_ID = priorKeyId;
    }
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  // #4134: one queue per boot instance. A shared queue let any api consumer
  // take a job for a socket it does not own (acked owner_mismatch/offline).
  it('routes the relay job to the lease owner instance\'s own shard queue, with a capped event stream', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));

    await dispatchCommandToAgent('agent-1', command);

    expect(createInstrumentedQueue).toHaveBeenCalledTimes(1);
    expect(createInstrumentedQueue).toHaveBeenCalledWith('agent-command-relay-inst-9', {
      streams: { events: { maxLen: RELAY_QUEUE_EVENTS_MAX_LEN } },
    });
    expect(fakeQueue.add).toHaveBeenCalledTimes(1);
  });

  it('two agents owned by two instances → each job lands on its owner\'s shard; a repeat target reuses its queue', async () => {
    const queues = new Map<string, { add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>();
    vi.mocked(createInstrumentedQueue).mockImplementation(((name: string) => {
      const q = { add: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
      queues.set(name, q);
      return q;
    }) as never);
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockImplementation(async (id: string) => (
      id === 'agent-a'
        ? { instanceId: 'inst-a', connectionToken: 'tok-a' }
        : { instanceId: 'inst-b', connectionToken: 'tok-b' }
    ));
    const sentAck = sealedAckFor({ status: 'sent', via: 'relay' });
    redisMock.get.mockImplementationOnce(sentAck).mockImplementationOnce(sentAck).mockImplementationOnce(sentAck);

    await dispatchCommandToAgent('agent-a', command);
    await dispatchCommandToAgent('agent-b', command);
    await dispatchCommandToAgent('agent-a', command);

    expect([...queues.keys()].sort()).toEqual(['agent-command-relay-inst-a', 'agent-command-relay-inst-b']);
    const a = queues.get('agent-command-relay-inst-a')!;
    const b = queues.get('agent-command-relay-inst-b')!;
    expect(a.add).toHaveBeenCalledTimes(2);
    expect(b.add).toHaveBeenCalledTimes(1);
    expect(a.add.mock.calls.map((c) => c[1].targetInstanceId)).toEqual(['inst-a', 'inst-a']);
    expect(b.add.mock.calls[0]?.[1].targetInstanceId).toBe('inst-b');
  });

  it('a lease instance id that cannot name a queue → infrastructure_error, no queue built, no enqueue', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'bad:id', connectionToken: 'tok-9' });

    const result = await dispatchCommandToAgent('agent-1', command);

    expect(result.status).toBe('infrastructure_error');
    expect((result as { message: string }).message).toMatch(/enqueue/);
    expect(createInstrumentedQueue).not.toHaveBeenCalled();
    expect(fakeQueue.add).not.toHaveBeenCalled();
  });

  it('forceRelay:true skips the local-first branch even when a local socket exists', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'inst-9', connectionToken: 'tok-9' });
    redisMock.get.mockImplementationOnce(sealedAckFor({ status: 'sent', via: 'relay' }));

    await dispatchCommandToAgent('agent-1', command, { forceRelay: true });
    expect(writeCommandToLocalSocket).not.toHaveBeenCalled();
    expect(fakeQueue.add).toHaveBeenCalledTimes(1);
  });

  describe('isAgentConnectedAnywhere', () => {
    it('local hit → true, no presence read', async () => {
      vi.mocked(isAgentConnected).mockReturnValue(true);
      await expect(isAgentConnectedAnywhere('agent-1')).resolves.toBe(true);
      expect(readAgentPresence).not.toHaveBeenCalled();
    });

    it('local miss + presence → true', async () => {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'i', connectionToken: 't' });
      await expect(isAgentConnectedAnywhere('agent-1')).resolves.toBe(true);
    });

    it('both miss → false', async () => {
      vi.mocked(isAgentConnected).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue(null);
      await expect(isAgentConnectedAnywhere('agent-1')).resolves.toBe(false);
    });

    it('under BREEZE_ROLE=worker skips the socket-local check entirely', async () => {
      vi.mocked(breezeRole).mockReturnValue('worker');
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'i', connectionToken: 't' });
      await expect(isAgentConnectedAnywhere('agent-1')).resolves.toBe(true);
      expect(isAgentConnected).not.toHaveBeenCalled();
    });
  });
});

describe('dispatchDisposition (#4142 W1.T2)', () => {
  it.each([
    [{ status: 'sent', via: 'local' } as const, 'delivered'],
    [{ status: 'sent', via: 'relay' } as const, 'delivered'],
    [{ status: 'indeterminate' } as const, 'uncertain'],
    [{ status: 'offline' } as const, 'not_delivered'],
    [{ status: 'expired' } as const, 'not_delivered'],
    [{ status: 'owner_mismatch' } as const, 'not_delivered'],
    [{ status: 'infrastructure_error', message: 'x' } as const, 'not_delivered'],
  ])('%j → %s', (outcome, expected) => {
    expect(dispatchDisposition(outcome)).toBe(expected);
  });

  it('a status this build does not know is uncertain: the frame may have gone out', () => {
    expect(dispatchDisposition({ status: 'evicted' } as never)).toBe('uncertain');
  });
});

describe('agentReachability (#4142 W1.T2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(breezeRole).mockReturnValue('all');
  });

  it('local socket → connected, no presence read', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(true);
    await expect(agentReachability('agent-1')).resolves.toBe('connected');
    expect(probeAgentPresence).not.toHaveBeenCalled();
  });

  it('no local socket + a live lease (another instance) → connected', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(probeAgentPresence).mockResolvedValue({ present: true });
    await expect(agentReachability('agent-1')).resolves.toBe('connected');
  });

  it('no local socket + lease read OK and absent → absent', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(probeAgentPresence).mockResolvedValue({ present: false });
    await expect(agentReachability('agent-1')).resolves.toBe('absent');
  });

  it('no local socket + Redis could not answer → unknown (never collapsed into absent)', async () => {
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(probeAgentPresence).mockResolvedValue({ unavailable: true });
    await expect(agentReachability('agent-1')).resolves.toBe('unknown');
  });

  it('worker role never touches the socket map', async () => {
    vi.mocked(breezeRole).mockReturnValue('worker');
    vi.mocked(probeAgentPresence).mockResolvedValue({ present: true });
    await expect(agentReachability('agent-1')).resolves.toBe('connected');
    expect(isAgentConnected).not.toHaveBeenCalled();
  });
});

describe('releaseRelaySendClaim (#4142 W1.T2)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('deletes only a held claim, never a sent marker (compare-and-delete in Lua)', async () => {
    redisMock.eval.mockResolvedValueOnce(1);
    await releaseRelaySendClaim('agent-1', 'cmd-1');
    const [script, numKeys, key] = redisMock.eval.mock.calls[0]!;
    expect(numKeys).toBe(1);
    expect(key).toBe('agent-relay-claim:agent-1:cmd-1');
    expect(script).toContain("== 'claimed'");
    expect(script).toContain('DEL');
  });

  it('a Redis failure is swallowed: the claim expires on its own TTL', async () => {
    redisMock.eval.mockRejectedValueOnce(new Error('down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(releaseRelaySendClaim('agent-1', 'cmd-1')).resolves.toBeUndefined();
    warn.mockRestore();
  });
});
