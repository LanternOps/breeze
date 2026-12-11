/**
 * The `relay-send-once` branch of the relay consumer (#12956 W03b, D6, B20).
 *
 * Order: one reading of the database clock and the deadline by database
 * time, then the send claim (taken FIRST and never released on any path, so a
 * stalled job processed again can never write again), then the target
 * instance and the envelope, then the agent's current presence lease (it must
 * still name this instance and the carried token: read to refuse, never to
 * re-bind), then the guarded write `sendCommandToAgentOnce`, which compares
 * the LIVE connection with the CARRIED token, and database time with the
 * deadline, at the write. It may refuse the binding; it never replaces it: no
 * routing presence read, no fallback to `sendCommandToAgent`.
 *
 * Drives the real consumer, the real socket map, the real envelope and the
 * real claim script semantics (an in-memory Redis implementing CLAIM_LUA),
 * like commandDeliveryBaseline.test.ts. Reads nothing from disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const { store, fakeRedis, redisHooks } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const ttls = new Map<string, string>();
  const redisHooks: { afterClaim?: () => void; claimThrows?: Error; getThrows?: Error } = {};
  const fakeRedis = {
    ttls,
    get: vi.fn(async (key: string) => {
      if (redisHooks.getThrows) throw redisHooks.getThrows;
      return store.get(key) ?? null;
    }),
    set: vi.fn(async (key: string, value: string, _px?: string, ttl?: number) => {
      store.set(key, value);
      if (ttl !== undefined) ttls.set(key, String(ttl));
      return 'OK';
    }),
    exists: vi.fn(async (key: string) => (store.has(key) ? 1 : 0)),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    eval: vi.fn(async (script: string, _numKeys: number, key: string, ttl?: string) => {
      if (script.includes("existing == 'sent'")) {
        if (redisHooks.claimThrows) throw redisHooks.claimThrows;
        const existing = store.get(key);
        let res: number;
        if (existing === 'sent') res = 2;
        else if (existing !== undefined) res = 0;
        else {
          store.set(key, 'claimed');
          if (ttl !== undefined) ttls.set(key, ttl);
          res = 1;
        }
        redisHooks.afterClaim?.();
        return res;
      }
      if (script.includes("== 'claimed'")) {
        if (store.get(key) === 'claimed') {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      throw new Error(`unexpected Redis script: ${script.slice(0, 60)}`);
    }),
  };
  return { store, fakeRedis, redisHooks };
});

vi.mock('../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/redis')>()),
  getRedis: vi.fn(() => fakeRedis),
  getRedisConnection: vi.fn(() => fakeRedis),
  isRedisAvailable: vi.fn(() => false),
}));

vi.mock('../services/agentPresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/agentPresence')>()),
  readAgentPresence: vi.fn(async () => {
    throw new Error('the one-shot consumer must never read presence');
  }),
  probeAgentPresence: vi.fn(async () => ({ present: false })),
  setAgentPresence: vi.fn(async () => {}),
  refreshAgentPresence: vi.fn(async () => true),
  clearAgentPresence: vi.fn(async () => true),
  clearAgentPresenceUnfenced: vi.fn(async () => {}),
}));

// The database clock: by default the database agrees with this process's
// wall clock. A test that needs them apart sets the reading itself.
vi.mock('../services/agentCommandOneShotGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/agentCommandOneShotGuard')>()),
  readOneShotDatabaseClock: vi.fn(async () => ({ dbNowMs: Date.now(), readStartedAt: performance.now() })),
}));

vi.mock('../services/partnerTrust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/partnerTrust')>()),
  evaluateCapability: vi.fn(async () => ({ allow: true })),
}));

vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));

vi.mock('../config/partnerTrustMode', () => ({
  partnerTrustMode: vi.fn(() => 'off'),
}));

vi.mock('../services/instanceIdentity', () => ({ INSTANCE_ID: 'inst-self' }));

vi.mock('../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/sentry')>()),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

// The real socket functions, wrapped so the consumer's calls can be counted.
vi.mock('../routes/agentWs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routes/agentWs')>();
  return {
    ...actual,
    sendCommandToAgent: vi.fn(actual.sendCommandToAgent),
    sendCommandToAgentOnce: vi.fn(actual.sendCommandToAgentOnce),
  };
});

process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-only-app-encryption-key-32chars!';
process.env.APP_ENCRYPTION_KEY_ID = 'current';
process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ current: 'current-key-material' });

import { processAgentCommandRelayJob } from './agentCommandRelayWorker';
import { openRelayAck, sealRelayCommand } from '../services/agentCommandRelay';
import { RELAY_SEND_ONCE_JOB_NAME, type RelayOnceJobData } from '../services/agentCommandOneShot';
import {
  registerConnection,
  sendCommandToAgent,
  sendCommandToAgentOnce,
  type AgentCommand,
} from '../routes/agentWs';
import { readAgentPresence } from '../services/agentPresence';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { readOneShotDatabaseClock } from '../services/agentCommandOneShotGuard';

const SELF = 'inst-self';
const TOKEN = 'conn-token-bound';

let seq = 0;
function nextAgent(label: string): string {
  seq += 1;
  return `once-consumer-${label}-${seq}`;
}

type FakeWs = { send: Mock<(data: string) => void>; close: Mock<(code?: number, reason?: string) => void> };
/** The agent's presence lease, as `onOpen` sets it. */
function lease(agentId: string, instanceId = SELF, connectionToken = TOKEN): void {
  store.set(`agent-presence:${agentId}`, JSON.stringify({ instanceId, connectionToken }));
}
function connect(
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

function onceJob(agentId: string, overrides: Partial<RelayOnceJobData> = {}, cmd?: AgentCommand) {
  const command = cmd ?? ({ id: `cmd-${agentId}`, type: 'manage_services', payload: { action: 'restart', name: 'Spooler' } } as AgentCommand);
  const deadlineAt = overrides.deadlineAt ?? Date.now() + 15_000;
  const targetInstanceId = overrides.targetInstanceId ?? SELF;
  const data: RelayOnceJobData = {
    relayId: `relay-${agentId}`,
    agentId,
    commandId: command.id,
    targetInstanceId,
    connectionToken: TOKEN,
    deadlineAt,
    sealedCommand: sealRelayCommand(command, { agentId, commandId: command.id, targetInstanceId, expiresAt: deadlineAt }),
    ...overrides,
  };
  return { job: { name: RELAY_SEND_ONCE_JOB_NAME, data } as never, command, data };
}

function ackOf(relayId: string): unknown {
  const raw = store.get(`agent-relay-ack:v1:${relayId}`);
  return raw === undefined ? undefined : openRelayAck(relayId, raw);
}
function claimOf(agentId: string, commandId: string): string | undefined {
  return store.get(`agent-relay-claim:${agentId}:${commandId}`);
}

let warnSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let monotonicSpy: { mockRestore(): void } | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  fakeRedis.ttls.clear();
  delete redisHooks.afterClaim;
  delete redisHooks.claimThrows;
  delete redisHooks.getThrows;
  vi.mocked(partnerTrustMode).mockReturnValue('off');
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  monotonicSpy?.mockRestore();
  monotonicSpy = undefined;
  // The binding is never replaced: no routing presence read, no ordinary send.
  expect(readAgentPresence).not.toHaveBeenCalled();
  expect(sendCommandToAgent).not.toHaveBeenCalled();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

describe('relay-send-once consumer', () => {
  it('bound connection, in time → one write of the opened command, claim marked sent, ack sent', async () => {
    const agentId = nextAgent('ok');
    const ws = connect(agentId);
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify(command));
    expect(sendCommandToAgentOnce).toHaveBeenCalledExactlyOnceWith(
      { agentId, instanceId: SELF, connectionToken: TOKEN, deadlineAt: data.deadlineAt }, command,
      expect.objectContaining({ dbNowMs: expect.any(Number), readStartedAt: expect.any(Number) }),
    );
    expect(claimOf(agentId, command.id)).toBe('sent');
    expect(ackOf(data.relayId)).toEqual({ status: 'sent', via: 'relay' });
  });

  it('deadline passed on arrival → ack expired; no claim taken, nothing sent', async () => {
    const agentId = nextAgent('expired');
    const ws = connect(agentId);
    const { job, command, data } = onceJob(agentId, { deadlineAt: Date.now() - 1 });
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'expired' });
    expect(claimOf(agentId, command.id)).toBeUndefined();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it.each([
    ['claimed', 'claim_held'],
    ['sent', 'already_sent'],
  ] as const)('a claim already present (%s) → ack indeterminate %s, nothing sent', async (existing, reason) => {
    const agentId = nextAgent(`claim-${existing}`);
    const ws = connect(agentId);
    const { job, command, data } = onceJob(agentId);
    store.set(`agent-relay-claim:${agentId}:${command.id}`, existing);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'indeterminate', reason });
    expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, command.id)).toBe(existing);
  });

  it('the claim is taken with a TTL that outlives any redelivery window (not the 60 s relay-send claim)', async () => {
    const agentId = nextAgent('ttl');
    const { job, command } = onceJob(agentId); // no connection: not sent, claim kept
    await processAgentCommandRelayJob(job);
    expect(claimOf(agentId, command.id)).toBe('claimed');
    expect(Number(fakeRedis.ttls.get(`agent-relay-claim:${agentId}:${command.id}`))).toBeGreaterThanOrEqual(600_000);
  });

  it('the connection was replaced after the claim (token changed) → refuses, never re-binds, claim still held', async () => {
    const agentId = nextAgent('token');
    // The local socket is newer; its lease has not been written yet.
    const ws = connect(agentId, { connectionToken: 'a-newer-connection', leaseToken: TOKEN });
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason: 'token_mismatch' });
    expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, command.id)).toBe('claimed');
  });

  it.each([
    ['no connection (the lease still names it)', 'no_connection', (a: string): FakeWs | null => { lease(a); return null; }],
    ['parked', 'parked', (a: string): FakeWs | null => connect(a, { parked: true })],
    ['untrusted (enforce)', 'untrusted', (a: string): FakeWs | null => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      return connect(a, { trustState: 'probation' });
    }],
    ['probation under shadow', 'untrusted', (a: string): FakeWs | null => {
      vi.mocked(partnerTrustMode).mockReturnValue('shadow');
      return connect(a, { trustState: 'probation' });
    }],
    ['the agent reconnected on another instance (the old socket still open here)', 'lease_changed', (a: string): FakeWs | null => {
      const ws = connect(a);
      lease(a, 'inst-other', 'tok-elsewhere');
      return ws;
    }],
    ['the lease names this instance with a newer token', 'lease_changed', (a: string): FakeWs | null => connect(a, { leaseToken: 'tok-newer' })],
    ['no lease', 'lease_changed', (a: string): FakeWs | null => {
      const ws = connect(a);
      store.delete(`agent-presence:${a}`);
      return ws;
    }],
    ['the lease cannot be read', 'lease_unavailable', (a: string): FakeWs | null => {
      const ws = connect(a);
      redisHooks.getThrows = new Error('ECONNRESET');
      return ws;
    }],
  ] as const)('%s → ack not_sent %s; the claim is STILL held', async (_label, reason, arrange) => {
    const agentId = nextAgent(`refused-${reason}`);
    const ws = arrange(agentId);
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason });
    if (ws) expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, command.id)).toBe('claimed');
  });

  it('the deadline passes (by database time) between the claim and the write → not_sent deadline_passed at the write; claim held', async () => {
    const agentId = nextAgent('deadline-at-write');
    const ws = connect(agentId);
    const { job, command, data } = onceJob(agentId);
    // 16 s of local monotonic time pass after the claim; the wall clock is untouched.
    redisHooks.afterClaim = () => {
      const after = performance.now() + 16_000;
      monotonicSpy = vi.spyOn(performance, 'now').mockReturnValue(after);
    };
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason: 'deadline_passed' });
    expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, command.id)).toBe('claimed');
  });

  it('the database clock cannot be read → ack not_sent clock_unavailable; no claim taken, nothing sent', async () => {
    const agentId = nextAgent('no-clock');
    const ws = connect(agentId);
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce(null);
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason: 'clock_unavailable' });
    expect(claimOf(agentId, command.id)).toBeUndefined();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('wall clock behind the database, deadline passed by database time → ack expired; no claim, nothing sent', async () => {
    const agentId = nextAgent('slow-wall');
    const ws = connect(agentId);
    const dbNow = Date.now() + 60_000; // this process's wall clock runs 60 s behind
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce({ dbNowMs: dbNow, readStartedAt: performance.now() });
    const { job, command, data } = onceJob(agentId, { deadlineAt: dbNow - 1_000 });
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'expired' });
    expect(claimOf(agentId, command.id)).toBeUndefined();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('wall clock ahead of the database, deadline still ahead by database time → one write, ack sent', async () => {
    const agentId = nextAgent('fast-wall');
    const ws = connect(agentId);
    const dbNow = Date.now() - 60_000; // this process's wall clock runs 60 s ahead
    vi.mocked(readOneShotDatabaseClock).mockResolvedValueOnce({ dbNowMs: dbNow, readStartedAt: performance.now() });
    const { job, command, data } = onceJob(agentId, { deadlineAt: dbNow + 10_000 });
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'sent', via: 'relay' });
    expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify(command));
  });

  it('ws.send throws → ack could_not_confirm write_threw; claim held', async () => {
    const agentId = nextAgent('throws');
    const ws = connect(agentId);
    ws.send.mockImplementation(() => { throw new Error('socket closed mid-frame'); });
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'could_not_confirm', reason: 'write_threw' });
    expect(claimOf(agentId, command.id)).toBe('claimed');
  });

  it('a job processed twice after a write (stalled redelivery) → exactly one ws.send', async () => {
    const agentId = nextAgent('twice-written');
    const ws = connect(agentId);
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    await processAgentCommandRelayJob(job);
    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(claimOf(agentId, command.id)).toBe('sent');
    expect(ackOf(data.relayId)).toEqual({ status: 'indeterminate', reason: 'already_sent' });
  });

  it('a job processed twice after a refusal, the bound connection arriving in between → still no write', async () => {
    const agentId = nextAgent('twice-refused');
    lease(agentId);
    const { job, command, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason: 'no_connection' });
    const ws = connect(agentId); // the bound token: a write would now succeed
    await processAgentCommandRelayJob(job);
    expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, command.id)).toBe('claimed');
    expect(ackOf(data.relayId)).toEqual({ status: 'indeterminate', reason: 'claim_held' });
  });

  it('a job processed twice after a thrown write → still exactly one ws.send', async () => {
    const agentId = nextAgent('twice-threw');
    const ws = connect(agentId);
    ws.send.mockImplementationOnce(() => { throw new Error('socket closed mid-frame'); });
    const { job } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    const again = connect(agentId); // reconnected with the same token: the second processing must still not write
    await processAgentCommandRelayJob(job);
    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(again.send).not.toHaveBeenCalled();
  });

  it('a job for another instance → ack not_sent wrong_instance after the claim; nothing sent', async () => {
    const agentId = nextAgent('elsewhere');
    const ws = connect(agentId);
    const { job, command, data } = onceJob(agentId, { targetInstanceId: 'inst-other' });
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason: 'wrong_instance' });
    expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, command.id)).toBe('claimed');
  });

  it('a tampered binding (the envelope does not open) → ack infrastructure_error; claim kept; nothing sent', async () => {
    const agentId = nextAgent('tamper');
    const ws = connect(agentId);
    const { data } = onceJob(agentId);
    const tampered = { ...data, deadlineAt: data.deadlineAt + 60_000 };
    await processAgentCommandRelayJob({ name: RELAY_SEND_ONCE_JOB_NAME, data: tampered } as never);
    expect(ackOf(data.relayId)).toEqual({ status: 'infrastructure_error', message: 'relay envelope failed to open (tamper or key mismatch)' });
    expect(ws.send).not.toHaveBeenCalled();
    expect(claimOf(agentId, data.commandId)).toBe('claimed');
  });

  it('a sealed command whose id differs from the job\'s → ack not_sent command_mismatch; nothing sent', async () => {
    const agentId = nextAgent('mismatch');
    const ws = connect(agentId);
    const other = { id: 'some-other-command', type: 'manage_services', payload: {} } as AgentCommand;
    const { data } = onceJob(agentId);
    const sealed = sealRelayCommand(other, { agentId, commandId: data.commandId, targetInstanceId: SELF, expiresAt: data.deadlineAt });
    await processAgentCommandRelayJob({ name: RELAY_SEND_ONCE_JOB_NAME, data: { ...data, sealedCommand: sealed } } as never);
    expect(ackOf(data.relayId)).toEqual({ status: 'not_sent', reason: 'command_mismatch' });
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('the claim cannot be taken (Redis fails) → ack infrastructure_error, nothing sent', async () => {
    const agentId = nextAgent('claim-fails');
    const ws = connect(agentId);
    redisHooks.claimThrows = new Error('ECONNRESET');
    const { job, data } = onceJob(agentId);
    await processAgentCommandRelayJob(job);
    expect(ackOf(data.relayId)).toEqual({ status: 'infrastructure_error', message: 'send claim failed: ECONNRESET' });
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('malformed job data → ack infrastructure_error, no claim, nothing sent', async () => {
    const agentId = nextAgent('malformed');
    const ws = connect(agentId);
    await processAgentCommandRelayJob({
      name: RELAY_SEND_ONCE_JOB_NAME,
      data: { relayId: 'relay-malformed', agentId, commandId: 'c-1', targetInstanceId: SELF, connectionToken: TOKEN, deadlineAt: 'soon', sealedCommand: 'x' },
    } as never);
    expect(ackOf('relay-malformed')).toEqual({ status: 'infrastructure_error', message: 'relay-send-once job rejected: invalid job data' });
    expect(claimOf(agentId, 'c-1')).toBeUndefined();
    expect(ws.send).not.toHaveBeenCalled();
  });
});
