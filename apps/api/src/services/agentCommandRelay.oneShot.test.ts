/**
 * `dispatchClaimedCommandOnce` (#12956 W03b, D6, B20): the one-shot producer.
 *
 * "Not sent" only for a refusal before anything leaves this process: a held
 * DB context, the deadline, the bound instance's shard not live (or its
 * liveness unreadable), a seal failure, and every refusal of the guarded local
 * write. From the moment `queue.add` is called, every answer is "could not
 * confirm"; only a `sent` ack marks `relayReportedWrite`. The binding is never
 * replaced: the routing presence read (`readAgentPresence`) is never made.
 * Bound to this instance, the agent's current lease is read only to refuse a
 * binding whose lease has moved (`lease_changed`). Every deadline comparison
 * is database time: one reading of the database clock plus local monotonic
 * time since it was issued; the wall clock never decides it.
 *
 * Drives the real producer, the real socket map and the real envelope; fakes
 * Redis (an in-memory store), the BullMQ queue handle, the role, the
 * held-DB-context probe and the trust mode, as commandDeliveryBaseline.test.ts
 * does. Reads nothing from disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const { store, fakeRedis, redisHooks } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const redisHooks: { existsImpl?: (key: string) => Promise<number>; getImpl?: (key: string) => Promise<string | null> } = {};
  const fakeRedis = {
    get: vi.fn(async (key: string) => (redisHooks.getImpl ? redisHooks.getImpl(key) : store.get(key) ?? null)),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    exists: vi.fn(async (key: string) => {
      if (redisHooks.existsImpl) return redisHooks.existsImpl(key);
      return store.has(key) ? 1 : 0;
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    eval: vi.fn(async () => {
      throw new Error('the producer runs no Redis script');
    }),
  };
  return { store, fakeRedis, redisHooks };
});

vi.mock('./redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./redis')>()),
  getRedis: vi.fn(() => fakeRedis),
  getRedisConnection: vi.fn(() => fakeRedis),
  isRedisAvailable: vi.fn(() => false),
}));

vi.mock('./agentPresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentPresence')>()),
  readAgentPresence: vi.fn(async () => {
    throw new Error('the one-shot producer must never read presence');
  }),
  probeAgentPresence: vi.fn(async () => ({ present: false })),
  setAgentPresence: vi.fn(async () => {}),
  refreshAgentPresence: vi.fn(async () => true),
  clearAgentPresence: vi.fn(async () => true),
  clearAgentPresenceUnfenced: vi.fn(async () => {}),
}));

// The database clock: by default the database agrees with this process's
// wall clock. A test that needs them apart sets the reading itself.
vi.mock('./agentCommandOneShotGuard', async (importOriginal) => {
  const original = await importOriginal<typeof import('./agentCommandOneShotGuard')>();
  return {
    ...original,
    readOneShotDatabaseClock: vi.fn(async () => ({ dbNowMs: Date.now(), readStartedAt: performance.now() })),
    // The real lease read; a test may wrap one call to act the moment it settles.
    verifyOneShotLease: vi.fn(original.verifyOneShotLease),
  };
});

vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  hasDbAccessContext: vi.fn(() => false),
}));

vi.mock('./bullmqQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./bullmqQueue')>()),
  createInstrumentedQueue: vi.fn(),
}));

vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));

vi.mock('../config/partnerTrustMode', () => ({
  partnerTrustMode: vi.fn(() => 'off'),
}));

vi.mock('./partnerTrust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./partnerTrust')>()),
  evaluateCapability: vi.fn(async () => ({ allow: true })),
}));

vi.mock('./instanceIdentity', () => ({ INSTANCE_ID: 'inst-self' }));

vi.mock('./sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sentry')>()),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-only-app-encryption-key-32chars!';
process.env.APP_ENCRYPTION_KEY_ID = 'current';
process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ current: 'current-key-material' });

import {
  dispatchClaimedCommandOnce,
  openRelayCommand,
  RELAY_ONCE_ACK_GRACE_MS,
  RELAY_SEND_ONCE_JOB_NAME,
  sealRelayAck,
  shutdownAgentCommandRelayQueue,
} from './agentCommandRelay';
import type { OneShotBinding, OneShotDeliveryOutcome, RelayOnceJobData } from './agentCommandOneShot';
import { registerConnection, type AgentCommand } from '../routes/agentWs';
import { readAgentPresence } from './agentPresence';
import { createInstrumentedQueue } from './bullmqQueue';
import { hasDbAccessContext } from '../db';
import { breezeRole } from '../config/env';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { getRedis } from './redis';
import { readOneShotDatabaseClock, verifyOneShotLease } from './agentCommandOneShotGuard';

const SELF = 'inst-self';
const OTHER = 'inst-other';
const TOKEN = 'conn-token-bound';

let seq = 0;
function nextAgent(label: string): string {
  seq += 1;
  return `once-producer-${label}-${seq}`;
}
function command(): AgentCommand {
  return { id: `cmd-once-${seq}`, type: 'manage_services', payload: { action: 'restart', name: 'Spooler' } } as AgentCommand;
}
function binding(agentId: string, overrides: Partial<OneShotBinding> = {}): OneShotBinding {
  return { agentId, instanceId: OTHER, connectionToken: TOKEN, deadlineAt: Date.now() + 15_000, ...overrides };
}

type FakeWs = { send: Mock<(data: string) => void>; close: Mock<(code?: number, reason?: string) => void> };
/** The agent's presence lease, as `onOpen` sets it. */
function lease(agentId: string, instanceId = SELF, connectionToken = TOKEN): void {
  store.set(`agent-presence:${agentId}`, JSON.stringify({ instanceId, connectionToken }));
}
function connectLocal(
  agentId: string,
  opts: { parked?: boolean; trustState?: 'trusted' | 'probation' | 'restricted'; connectionToken?: string; leaseToken?: string } = {},
): FakeWs {
  const ws = { send: vi.fn<(data: string) => void>(), close: vi.fn<(code?: number, reason?: string) => void>() };
  registerConnection(agentId, ws, {
    partnerId: 'partner-1',
    trustState: opts.trustState ?? 'trusted',
    parked: opts.parked,
    connectionToken: opts.connectionToken ?? TOKEN,
  });
  lease(agentId, SELF, opts.leaseToken ?? opts.connectionToken ?? TOKEN);
  return ws;
}

type FakeQueue = { add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let queue: FakeQueue;
let warnSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

function shardLive(instanceId: string): void {
  store.set(`agent-relay-shard:${instanceId}`, 'owner');
}
function ackOnAdd(ack: unknown): void {
  queue.add.mockImplementation(async (_name: string, data: RelayOnceJobData) => {
    store.set(`agent-relay-ack:v1:${data.relayId}`, sealRelayAck(data.relayId, ack));
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  store.clear();
  delete redisHooks.existsImpl;
  delete redisHooks.getImpl;
  vi.mocked(getRedis).mockImplementation(() => fakeRedis as never);
  vi.mocked(breezeRole).mockReturnValue('all');
  vi.mocked(hasDbAccessContext).mockReturnValue(false);
  vi.mocked(partnerTrustMode).mockReturnValue('off');
  queue = { add: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
  vi.mocked(createInstrumentedQueue).mockReturnValue(queue as never);
  await shutdownAgentCommandRelayQueue();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  expect(readAgentPresence).not.toHaveBeenCalled();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
  process.env.APP_ENCRYPTION_KEY_ID = 'current';
});

const notSent = (reason: string): OneShotDeliveryOutcome => ({ kind: 'not_sent', reason });
const unconfirmed = (reason: string, relayReportedWrite = false): OneShotDeliveryOutcome =>
  ({ kind: 'could_not_confirm', reason, relayReportedWrite });

describe('dispatchClaimedCommandOnce: bound to this instance (local write)', () => {
  it('writes to the bound socket → written/local; nothing enqueued', async () => {
    const agentId = nextAgent('local-ok');
    const ws = connectLocal(agentId);
    const cmd = command();
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF }), cmd))
      .resolves.toEqual({ kind: 'written', via: 'local' });
    expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify(cmd));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['no connection (the lease still names it)', 'no_connection', (a: string): FakeWs | null => { lease(a); return null; }],
    ['token changed after the claim (the lease not yet)', 'token_mismatch', (a: string): FakeWs | null => connectLocal(a, { connectionToken: 'newer', leaseToken: TOKEN })],
    ['parked', 'parked', (a: string): FakeWs | null => connectLocal(a, { parked: true })],
    ['untrusted (enforce)', 'untrusted', (a: string): FakeWs | null => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      return connectLocal(a, { trustState: 'probation' });
    }],
    ['probation under shadow', 'untrusted', (a: string): FakeWs | null => {
      vi.mocked(partnerTrustMode).mockReturnValue('shadow');
      return connectLocal(a, { trustState: 'probation' });
    }],
    ['restricted with trust mode off', 'untrusted', (a: string): FakeWs | null => connectLocal(a, { trustState: 'restricted' })],
    ['the lease moved to another instance (the old socket still open)', 'lease_changed', (a: string): FakeWs | null => {
      const ws = connectLocal(a);
      lease(a, OTHER, 'tok-elsewhere');
      return ws;
    }],
    ['the lease names this instance with a newer token', 'lease_changed', (a: string): FakeWs | null => connectLocal(a, { leaseToken: 'tok-newer' })],
    ['no lease', 'lease_changed', (a: string): FakeWs | null => {
      const ws = connectLocal(a);
      store.delete(`agent-presence:${a}`);
      return ws;
    }],
    ['the lease cannot be read', 'lease_unavailable', (a: string): FakeWs | null => {
      const ws = connectLocal(a);
      redisHooks.getImpl = async () => { throw new Error('ECONNRESET'); };
      return ws;
    }],
    ['the database clock cannot be read', 'clock_unavailable', (a: string): FakeWs | null => {
      vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce(null);
      return connectLocal(a);
    }],
  ] as const)('%s → not_sent %s, no write, never relayed', async (_label, reason, arrange) => {
    const agentId = nextAgent(`local-${reason}`);
    const ws = arrange(agentId);
    shardLive(SELF);
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF }), command()))
      .resolves.toEqual(notSent(reason));
    if (ws) expect(ws.send).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('nothing yields between the lease check and the write: a change landing right after the check cannot slip in first', async () => {
    const agentId = nextAgent('local-no-yield');
    const ws = connectLocal(agentId);
    const real = vi.mocked(verifyOneShotLease).getMockImplementation()!;
    vi.mocked(verifyOneShotLease).mockImplementationOnce((b) => {
      const checked = real(b);
      // Runs as soon as the check settles, ahead of anything the caller awaits
      // after it: a reconnect replaces the socket with a newer token.
      void checked.then(() => queueMicrotask(() => {
        connectLocal(agentId, { connectionToken: 'tok-reconnected', leaseToken: TOKEN });
      }));
      return checked;
    });
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF }), command()))
      .resolves.toEqual({ kind: 'written', via: 'local' });
    expect(ws.send).toHaveBeenCalledOnce();
  });

  it('deadline passed → not_sent, no write', async () => {
    const agentId = nextAgent('local-late');
    const ws = connectLocal(agentId);
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF, deadlineAt: Date.now() - 1 }), command()))
      .resolves.toEqual(notSent('deadline_passed'));
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('wall clock behind the database, deadline passed by database time → not_sent deadline_passed, no write', async () => {
    const agentId = nextAgent('local-slow-wall');
    const ws = connectLocal(agentId);
    const dbNow = Date.now() + 60_000; // this process's wall clock runs 60 s behind
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce({ dbNowMs: dbNow, readStartedAt: performance.now() });
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF, deadlineAt: dbNow - 1_000 }), command()))
      .resolves.toEqual(notSent('deadline_passed'));
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('wall clock ahead of the database, deadline still ahead by database time → written/local', async () => {
    const agentId = nextAgent('local-fast-wall');
    const ws = connectLocal(agentId);
    const dbNow = Date.now() - 60_000; // this process's wall clock runs 60 s ahead
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce({ dbNowMs: dbNow, readStartedAt: performance.now() });
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF, deadlineAt: dbNow + 10_000 }), command()))
      .resolves.toEqual({ kind: 'written', via: 'local' });
    expect(ws.send).toHaveBeenCalledTimes(1);
  });

  it('ws.send throws → could_not_confirm write_threw (never not_sent)', async () => {
    const agentId = nextAgent('local-throw');
    const ws = connectLocal(agentId);
    ws.send.mockImplementation(() => { throw new Error('socket closed mid-frame'); });
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF }), command()))
      .resolves.toEqual(unconfirmed('write_threw'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('inside a held DB context → not_sent, no write (the claim must commit before anything leaves)', async () => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    const agentId = nextAgent('local-held');
    const ws = connectLocal(agentId);
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF }), command()))
      .resolves.toEqual(notSent('held_db_context'));
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('worker role: no local socket map, so a binding naming this instance goes to the relay', async () => {
    vi.mocked(breezeRole).mockReturnValue('worker');
    const agentId = nextAgent('worker-role');
    shardLive(SELF);
    ackOnAdd({ status: 'sent', via: 'relay' });
    await expect(dispatchClaimedCommandOnce(binding(agentId, { instanceId: SELF }), command()))
      .resolves.toEqual(unconfirmed('relay_reported_write', true));
    expect(createInstrumentedQueue).toHaveBeenCalledWith(`agent-command-relay-${SELF}`, expect.anything());
  });
});

describe('dispatchClaimedCommandOnce: bound to another instance, refused before the enqueue → not_sent', () => {
  it('inside a held DB context: nothing read, nothing enqueued', async () => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    shardLive(OTHER);
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('held')), command())).resolves.toEqual(notSent('held_db_context'));
    expect(fakeRedis.exists).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('deadline passed', async () => {
    shardLive(OTHER);
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('late'), { deadlineAt: Date.now() - 1 }), command()))
      .resolves.toEqual(notSent('deadline_passed'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('the database clock cannot be read: nothing enqueued', async () => {
    shardLive(OTHER);
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce(null);
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('no-clock')), command()))
      .resolves.toEqual(notSent('clock_unavailable'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('wall clock behind the database, deadline passed by database time: nothing enqueued', async () => {
    shardLive(OTHER);
    const dbNow = Date.now() + 60_000;
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce({ dbNowMs: dbNow, readStartedAt: performance.now() });
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('slow-wall'), { deadlineAt: dbNow - 1_000 }), command()))
      .resolves.toEqual(notSent('deadline_passed'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('the bound instance\'s shard has no consumer', async () => {
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('dead-shard')), command()))
      .resolves.toEqual(notSent('shard_not_live'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('the shard liveness read throws (unlike dispatchCommandToAgent, a failed read is not "live")', async () => {
    redisHooks.existsImpl = async () => { throw new Error('ECONNRESET'); };
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('liveness-throws')), command()))
      .resolves.toEqual(notSent('shard_liveness_unavailable'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('the shard liveness read hangs past the deadline', async () => {
    redisHooks.existsImpl = () => new Promise<number>(() => {});
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('liveness-hangs'), { deadlineAt: Date.now() + 150 }), command()))
      .resolves.toEqual(notSent('shard_liveness_timeout'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('no Redis', async () => {
    vi.mocked(getRedis).mockReturnValue(null as never);
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('no-redis')), command()))
      .resolves.toEqual(notSent('shard_liveness_unavailable'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('the envelope cannot be sealed', async () => {
    shardLive(OTHER);
    delete process.env.APP_ENCRYPTION_KEY_ID;
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('seal')), command()))
      .resolves.toEqual(notSent('seal_failed'));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('an instance id that cannot name a shard queue', async () => {
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('bad-id'), { instanceId: 'inst:bad' }), command()))
      .resolves.toEqual(notSent('invalid_instance'));
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('dispatchClaimedCommandOnce: once queue.add is called, every answer is could_not_confirm', () => {
  it.each([
    ['sent', { status: 'sent', via: 'relay' }, unconfirmed('relay_reported_write', true)],
    ['offline', { status: 'offline' }, unconfirmed('relay_ack_offline')],
    ['expired', { status: 'expired' }, unconfirmed('relay_ack_expired')],
    ['not_sent', { status: 'not_sent', reason: 'token_mismatch' }, unconfirmed('relay_ack_not_sent')],
    ['indeterminate', { status: 'indeterminate', reason: 'claim_held' }, unconfirmed('relay_ack_indeterminate')],
    ['infrastructure_error (an older consumer refusing the job name)', { status: 'infrastructure_error', message: 'unknown relay job name relay-send-once: nothing was sent' }, unconfirmed('relay_ack_infrastructure_error')],
    ['owner_mismatch (a drained shard)', { status: 'owner_mismatch' }, unconfirmed('relay_ack_owner_mismatch')],
    ['an ack this build does not know', { status: 'teleported' }, unconfirmed('relay_ack_unknown')],
    ['an ack that is not an object', 'sent', unconfirmed('relay_ack_unknown')],
  ] as const)('ack %s → %j', async (_label, ack, expected) => {
    shardLive(OTHER);
    ackOnAdd(ack);
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('ack')), command())).resolves.toEqual(expected);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('no ack before the deadline (plus grace) → could_not_confirm', async () => {
    shardLive(OTHER);
    const started = Date.now();
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('no-ack'), { deadlineAt: Date.now() + 100 }), command()))
      .resolves.toEqual(unconfirmed('relay_no_ack'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(100 + RELAY_ONCE_ACK_GRACE_MS - 50);
  });

  it('add rejects → could_not_confirm (the job may be stored even though the reply was lost)', async () => {
    shardLive(OTHER);
    queue.add.mockRejectedValue(new Error('Connection is closed'));
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('add-rejects')), command()))
      .resolves.toEqual(unconfirmed('relay_enqueue_rejected'));
  });

  it('add throws synchronously → could_not_confirm (from the moment add is called)', async () => {
    shardLive(OTHER);
    queue.add.mockImplementation(() => { throw new Error('sync throw'); });
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('add-throws')), command()))
      .resolves.toEqual(unconfirmed('relay_enqueue_rejected'));
  });

  it('add never settles → could_not_confirm', async () => {
    shardLive(OTHER);
    queue.add.mockReturnValue(new Promise(() => {}));
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('add-hangs'), { deadlineAt: Date.now() + 100 }), command()))
      .resolves.toEqual(unconfirmed('relay_enqueue_unsettled'));
  });

  it('a late ack (after the wait) is never read; the answer stays could_not_confirm', async () => {
    shardLive(OTHER);
    queue.add.mockImplementation(async (_name: string, data: RelayOnceJobData) => {
      setTimeout(() => store.set(`agent-relay-ack:v1:${data.relayId}`, sealRelayAck(data.relayId, { status: 'sent', via: 'relay' })),
        100 + RELAY_ONCE_ACK_GRACE_MS + 400);
    });
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('late-ack'), { deadlineAt: Date.now() + 100 }), command()))
      .resolves.toEqual(unconfirmed('relay_no_ack'));
  });
});

describe('dispatchClaimedCommandOnce: the waits follow database time', () => {
  it('wall clock ahead of the database, deadline still ahead by database time → enqueued and the ack is read', async () => {
    shardLive(OTHER);
    ackOnAdd({ status: 'sent', via: 'relay' });
    const dbNow = Date.now() - 60_000;
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce({ dbNowMs: dbNow, readStartedAt: performance.now() });
    await expect(dispatchClaimedCommandOnce(binding(nextAgent('fast-wall'), { deadlineAt: dbNow + 10_000 }), command()))
      .resolves.toEqual(unconfirmed('relay_reported_write', true));
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});

describe('the relay-send-once job', () => {
  it('carries the binding unchanged, on the bound instance\'s shard, once, with a deterministic id', async () => {
    shardLive(OTHER);
    ackOnAdd({ status: 'sent', via: 'relay' });
    const agentId = nextAgent('shape');
    const cmd = command();
    const bound = binding(agentId);
    await dispatchClaimedCommandOnce(bound, cmd);

    expect(RELAY_SEND_ONCE_JOB_NAME).toBe('relay-send-once');
    expect(createInstrumentedQueue).toHaveBeenCalledWith(`agent-command-relay-${OTHER}`, expect.anything());
    const [name, data, opts] = queue.add.mock.calls[0]! as [string, RelayOnceJobData, Record<string, unknown>];
    expect(name).toBe('relay-send-once');
    expect(Object.keys(data).sort()).toEqual(
      ['agentId', 'commandId', 'connectionToken', 'deadlineAt', 'relayId', 'sealedCommand', 'targetInstanceId'],
    );
    expect(data).toMatchObject({
      agentId, commandId: cmd.id, targetInstanceId: OTHER, connectionToken: TOKEN, deadlineAt: bound.deadlineAt,
    });
    expect(data.sealedCommand).not.toContain('Spooler');
    expect(openRelayCommand(data.sealedCommand, {
      agentId, commandId: cmd.id, targetInstanceId: OTHER, expiresAt: bound.deadlineAt,
    })).toEqual(cmd);
    expect(opts).toMatchObject({ jobId: `relay-once-${cmd.id}`, attempts: 1 });
  });
});
