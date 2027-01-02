/**
 * BASELINE: how ordinary device commands are delivered today (#12956 W03b, B21).
 *
 * W03b adds a one-shot delivery path for unattended Wisp actions
 * (`relay-send-once`, `dispatchClaimedCommandOnce`, `sendCommandToAgentOnce`,
 * `cancelUnwrittenCommand`). Every OTHER command must keep today's behaviour.
 * This file records today's outcome for every branch of the three shared
 * delivery functions, written and green on main BEFORE that change:
 *
 *   1. `dispatchCommandToAgent` (services/agentCommandRelay.ts)
 *   2. the relay consumer `processAgentCommandRelayJob`
 *      (jobs/agentCommandRelayWorker.ts), `relay-send` and `relay-evict`
 *   3. `sendCommandToAgent` (routes/agentWs.ts)
 *
 * Each is one table, one row per branch. The rows drive the REAL functions
 * together: the real socket map (`registerConnection`), the real relay
 * envelope (AES with AAD), the real send-claim Lua semantics (on an in-memory
 * Redis that implements the two claim scripts), the real ack channel. Only the
 * edges are faked: Redis, the BullMQ queue handle, the presence lease, the
 * held-DB-context probe, the process role and the partner-trust mode.
 *
 * If a row here goes red, a shared delivery function changed behaviour for
 * every command, not only Wisp's. Change the row only with a stated reason in
 * the PR that changes the behaviour.
 *
 * Reads nothing from disk.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const { store, fakeRedis, redisHooks } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const redisHooks: { afterClaim?: () => void; claimThrows?: Error } = {};
  const fakeRedis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    exists: vi.fn(async (key: string) => (store.has(key) ? 1 : 0)),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    // The two relay claim scripts (agentCommandRelay.ts CLAIM_LUA and
    // RELEASE_CLAIM_LUA), implemented with their Redis semantics.
    eval: vi.fn(async (script: string, _numKeys: number, key: string, second?: string) => {
      if (script.includes("existing == 'sent'")) {
        if (redisHooks.claimThrows) throw redisHooks.claimThrows;
        const existing = store.get(key);
        let res: number;
        if (existing === 'sent') res = 2;
        else if (existing !== undefined) res = 0;
        else {
          store.set(key, 'claimed');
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
      // The relay permit (#15336, agentCommandRelayPermit.ts): opened only for
      // an owner whose record has it, withdrawn only while nobody took it.
      if (script.includes('owner.relayPermit')) {
        if (!store.get(second!)?.includes('"relayPermit":true')) return null;
        store.set(key, 'open');
        return 'run-1';
      }
      if (script.includes("'withdrawn'")) {
        if (store.get(key) !== 'open' || store.has(second!)) return 0;
        store.set(key, 'withdrawn');
        return 1;
      }
      throw new Error(`commandDeliveryBaseline: unexpected Redis script: ${script.slice(0, 60)}`);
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
  readAgentPresence: vi.fn(async () => null),
  probeAgentPresence: vi.fn(async () => ({ present: false })),
  setAgentPresence: vi.fn(async () => {}),
  releaseAgentPresence: vi.fn(async () => 'released' as const),
}));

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

// AAD-bound (v3) sealing needs a key id and keyring (agentCommandRelay.test.ts:33-35).
process.env.APP_ENCRYPTION_KEY = process.env.APP_ENCRYPTION_KEY || 'test-only-app-encryption-key-32chars!';
process.env.APP_ENCRYPTION_KEY_ID = 'current';
process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ current: 'current-key-material' });

import {
  dispatchCommandToAgent,
  HELD_DB_CONTEXT_REFUSAL,
  RELAY_SEND_JOB_NAME,
  RELAY_TRANSPORT_DEADLINE_MS,
  openRelayAck,
  sealRelayAck,
  sealRelayCommand,
  shutdownAgentCommandRelayQueue,
  type DispatchOutcome,
  type RelayJobData,
} from './agentCommandRelay';
import { processAgentCommandRelayJob } from '../jobs/agentCommandRelayWorker';
import {
  isAgentConnected,
  registerConnection,
  sendCommandToAgent,
  type AgentCommand,
} from '../routes/agentWs';
import { RELAY_EVICT_JOB_NAME } from './agentCommandRelayEvict';
import { readAgentPresence, releaseAgentPresence } from './agentPresence';
import { createInstrumentedQueue } from './bullmqQueue';
import { hasDbAccessContext } from '../db';
import { breezeRole } from '../config/env';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { evaluateCapability } from './partnerTrust';
import { getRedis } from './redis';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const SELF = 'inst-self';
const OTHER = 'inst-other';
const TOKEN = 'conn-token-1';

let seq = 0;
/** A fresh agent id per row: the socket map is module state. */
function nextAgent(label: string): string {
  seq += 1;
  return `baseline-${label}-${seq}`;
}

function command(id = `cmd-${seq}`, type = 'script'): AgentCommand {
  return { id, type, payload: { scriptId: 's-1' } } as AgentCommand;
}

type FakeWs = { readyState: number; send: Mock<(data: string) => void>; close: Mock<(code?: number, reason?: string) => void> };
function fakeWs(): FakeWs {
  return { readyState: 1, send: vi.fn<(data: string) => void>(), close: vi.fn<(code?: number, reason?: string) => void>() };
}

type ConnOpts = { parked?: boolean; trustState?: 'trusted' | 'probation' | 'restricted'; connectionToken?: string };
function connect(agentId: string, ws: FakeWs, opts: ConnOpts = {}): void {
  registerConnection(agentId, ws, {
    partnerId: 'partner-1',
    trustState: opts.trustState ?? 'trusted',
    parked: opts.parked,
    connectionToken: opts.connectionToken ?? TOKEN,
  });
}

function ackFor(relayId: string): unknown {
  const raw = store.get(`agent-relay-ack:v1:${relayId}`);
  return raw === undefined ? undefined : openRelayAck(relayId, raw);
}

function claimFor(agentId: string, commandId: string): string | undefined {
  return store.get(`agent-relay-claim:${agentId}:${commandId}`);
}

type FakeQueue = { add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let queue: FakeQueue;
let warnSpy: ReturnType<typeof vi.spyOn>;
let dateNowSpy: ReturnType<typeof vi.spyOn> | undefined;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.clearAllMocks();
  store.clear();
  delete redisHooks.afterClaim;
  delete redisHooks.claimThrows;
  vi.mocked(getRedis).mockImplementation(() => fakeRedis as never);
  vi.mocked(breezeRole).mockReturnValue('all');
  vi.mocked(hasDbAccessContext).mockReturnValue(false);
  vi.mocked(partnerTrustMode).mockReturnValue('off');
  vi.mocked(readAgentPresence).mockResolvedValue(null);
  queue = { add: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
  vi.mocked(createInstrumentedQueue).mockReturnValue(queue as never);
  await shutdownAgentCommandRelayQueue();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// 1. dispatchCommandToAgent
// ---------------------------------------------------------------------------

interface DispatchRow {
  row: string;
  /** Arrange the world; returns the agent id and command to dispatch. */
  arrange: () => { agentId: string; cmd: AgentCommand; ws?: FakeWs; opts?: { priority?: 'probe' | 'normal'; forceRelay?: boolean } };
  /** Run under fake timers, advancing by this much (a branch that waits out the transport deadline). */
  advanceMs?: number;
  outcome: DispatchOutcome | { status: 'infrastructure_error'; message: RegExp };
  /** Did the local `ws.send` run? */
  localWrite: boolean;
  /** Was the presence lease read? */
  presenceRead: boolean;
  /** Was a `relay-send` job added to a shard queue? */
  enqueued: boolean;
}

/** A remote agent: no local socket, a lease naming a live shard on another instance. */
function remoteAgent(label: string): { agentId: string; cmd: AgentCommand } {
  const agentId = nextAgent(label);
  vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: OTHER, connectionToken: TOKEN });
  store.set(`agent-relay-shard:${OTHER}`, 'owner');
  return { agentId, cmd: command() };
}

/** The consumer's ack, written the moment the job is added. */
function ackOnAdd(ack: unknown): void {
  queue.add.mockImplementation(async (_name: string, data: RelayJobData) => {
    store.set(`agent-relay-ack:v1:${data.relayId}`, sealRelayAck(data.relayId, ack));
  });
}

const DISPATCH_ROWS: DispatchRow[] = [
  {
    row: 'local socket, send writes → sent/local',
    arrange: () => {
      const agentId = nextAgent('local-ok');
      const ws = fakeWs();
      connect(agentId, ws);
      return { agentId, cmd: command(), ws };
    },
    outcome: { status: 'sent', via: 'local' },
    localWrite: true, presenceRead: false, enqueued: false,
  },
  {
    row: 'local socket, send refuses (parked) → offline, no relay fallback',
    arrange: () => {
      const agentId = nextAgent('local-parked');
      const ws = fakeWs();
      connect(agentId, ws, { parked: true });
      return { agentId, cmd: command(), ws };
    },
    outcome: { status: 'offline' },
    localWrite: false, presenceRead: false, enqueued: false,
  },
  {
    row: 'local socket, send refuses (untrusted, enforce) → offline, no relay fallback',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      const agentId = nextAgent('local-untrusted');
      const ws = fakeWs();
      connect(agentId, ws, { trustState: 'probation' });
      return { agentId, cmd: command(), ws };
    },
    outcome: { status: 'offline' },
    localWrite: false, presenceRead: false, enqueued: false,
  },
  {
    // #14621 W2: was `offline`, which released the claim and wrote the frame again.
    row: 'local socket, ws.send throws → indeterminate (attempted write), no relay fallback',
    arrange: () => {
      const agentId = nextAgent('local-throw');
      const ws = fakeWs();
      ws.send.mockImplementation(() => { throw new Error('socket closed'); });
      connect(agentId, ws);
      return { agentId, cmd: command(), ws };
    },
    outcome: { status: 'indeterminate' },
    localWrite: true, presenceRead: false, enqueued: false,
  },
  {
    row: 'local socket inside a held DB context → still sent/local (the refusal is relay-only)',
    arrange: () => {
      vi.mocked(hasDbAccessContext).mockReturnValue(true);
      const agentId = nextAgent('local-held');
      const ws = fakeWs();
      connect(agentId, ws);
      return { agentId, cmd: command(), ws };
    },
    outcome: { status: 'sent', via: 'local' },
    localWrite: true, presenceRead: false, enqueued: false,
  },
  {
    row: 'no local socket inside a held DB context → infrastructure_error (refused), nothing read or enqueued',
    arrange: () => {
      vi.mocked(hasDbAccessContext).mockReturnValue(true);
      return remoteAgent('held');
    },
    outcome: { status: 'infrastructure_error', message: HELD_DB_CONTEXT_REFUSAL },
    localWrite: false, presenceRead: false, enqueued: false,
  },
  {
    row: 'no local socket, no presence lease → offline',
    arrange: () => ({ agentId: nextAgent('absent'), cmd: command() }),
    outcome: { status: 'offline' },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'presence read rejects → infrastructure_error (dispatch failed before enqueue)',
    arrange: () => {
      vi.mocked(readAgentPresence).mockRejectedValue(new Error('presence down'));
      return { agentId: nextAgent('presence-throw'), cmd: command() };
    },
    outcome: { status: 'infrastructure_error', message: 'dispatch failed before enqueue: presence down' },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'presence read hangs past the transport deadline → infrastructure_error (presence read)',
    arrange: () => {
      vi.mocked(readAgentPresence).mockReturnValue(new Promise(() => {}));
      return { agentId: nextAgent('presence-hang'), cmd: command() };
    },
    advanceMs: RELAY_TRANSPORT_DEADLINE_MS,
    outcome: { status: 'infrastructure_error', message: 'relay transport deadline passed before enqueue (presence read)' },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'lease names an instance id that cannot name a shard → infrastructure_error (relay enqueue failed)',
    arrange: () => {
      vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'bad:id', connectionToken: TOKEN });
      return { agentId: nextAgent('bad-instance'), cmd: command() };
    },
    outcome: { status: 'infrastructure_error', message: /^relay enqueue failed: .*cannot name a relay shard queue/ },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'lease on another instance whose shard is not live → offline',
    arrange: () => {
      const r = remoteAgent('shard-dead');
      store.delete(`agent-relay-shard:${OTHER}`);
      return r;
    },
    outcome: { status: 'offline' },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'shard liveness read fails → counts as live, enqueues (ack sent → sent/relay)',
    arrange: () => {
      const r = remoteAgent('shard-read-fail');
      fakeRedis.exists.mockRejectedValueOnce(new Error('exists timeout'));
      ackOnAdd({ status: 'sent', via: 'relay' });
      return r;
    },
    outcome: { status: 'sent', via: 'relay' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'shard check hangs past the transport deadline → infrastructure_error (shard check)',
    arrange: () => {
      const r = remoteAgent('shard-hang');
      fakeRedis.exists.mockReturnValueOnce(new Promise<0 | 1>(() => {}));
      return r;
    },
    advanceMs: RELAY_TRANSPORT_DEADLINE_MS,
    outcome: { status: 'infrastructure_error', message: 'relay transport deadline passed before enqueue (shard check)' },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'envelope seal fails (no APP_ENCRYPTION_KEY_ID) → infrastructure_error (seal failed)',
    arrange: () => {
      delete process.env.APP_ENCRYPTION_KEY_ID;
      return remoteAgent('seal-fail');
    },
    outcome: { status: 'infrastructure_error', message: /^relay envelope seal failed: .*APP_ENCRYPTION_KEY_ID/ },
    localWrite: false, presenceRead: true, enqueued: false,
  },
  {
    row: 'queue.add throws synchronously (never issued) → infrastructure_error (relay enqueue failed)',
    arrange: () => {
      const r = remoteAgent('add-sync-throw');
      queue.add.mockImplementation(() => { throw new Error('redis down'); });
      return r;
    },
    outcome: { status: 'infrastructure_error', message: 'relay enqueue failed: redis down' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'queue.add rejects after it was issued → indeterminate',
    arrange: () => {
      const r = remoteAgent('add-reject');
      queue.add.mockRejectedValue(new Error('connection reset'));
      return r;
    },
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'queue.add never settles → indeterminate at the transport deadline',
    arrange: () => {
      const r = remoteAgent('add-hang');
      queue.add.mockReturnValue(new Promise(() => {}));
      return r;
    },
    advanceMs: RELAY_TRANSPORT_DEADLINE_MS,
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack sent → sent/relay',
    arrange: () => { const r = remoteAgent('ack-sent'); ackOnAdd({ status: 'sent', via: 'relay' }); return r; },
    outcome: { status: 'sent', via: 'relay' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack offline → offline (passed through)',
    arrange: () => { const r = remoteAgent('ack-offline'); ackOnAdd({ status: 'offline' }); return r; },
    outcome: { status: 'offline' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    // #13656 W2b: the owner's write threw; the frame may have gone out.
    row: 'enqueued, ack send_failed → indeterminate, never relayed again',
    arrange: () => { const r = remoteAgent('ack-send-failed'); ackOnAdd({ status: 'send_failed' }); return r; },
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack expired → expired (passed through)',
    arrange: () => { const r = remoteAgent('ack-expired'); ackOnAdd({ status: 'expired' }); return r; },
    outcome: { status: 'expired' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack owner_mismatch → owner_mismatch (passed through)',
    arrange: () => { const r = remoteAgent('ack-owner'); ackOnAdd({ status: 'owner_mismatch' }); return r; },
    outcome: { status: 'owner_mismatch' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack infrastructure_error → infrastructure_error (passed through, message kept)',
    arrange: () => {
      const r = remoteAgent('ack-infra');
      ackOnAdd({ status: 'infrastructure_error', message: 'send claim failed: x' });
      return r;
    },
    outcome: { status: 'infrastructure_error', message: 'send claim failed: x' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack indeterminate → indeterminate',
    arrange: () => { const r = remoteAgent('ack-indet'); ackOnAdd({ status: 'indeterminate' }); return r; },
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, ack with a status this build does not know → indeterminate',
    arrange: () => { const r = remoteAgent('ack-unknown'); ackOnAdd({ status: 'evicted' }); return r; },
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued to an owner of a build without permits, no ack before the transport deadline → indeterminate',
    arrange: () => remoteAgent('ack-none'),
    advanceMs: RELAY_TRANSPORT_DEADLINE_MS,
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    // #15336: such an owner writes nothing without the permit the caller took back.
    row: 'enqueued to an owner that takes permits, no ack, permit still open → expired, before the transport deadline',
    arrange: () => {
      const r = remoteAgent('ack-none-permit');
      store.set(`agent-relay-shard:${OTHER}`, JSON.stringify({ v: 1, relayPermit: true }));
      return r;
    },
    advanceMs: RELAY_TRANSPORT_DEADLINE_MS,
    outcome: { status: 'expired' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'enqueued, then an unexpected throw (no Redis client for the ack) → indeterminate',
    arrange: () => {
      const r = remoteAgent('post-enqueue-throw');
      vi.mocked(getRedis)
        .mockImplementationOnce(() => fakeRedis as never) // isRelayShardLive
        .mockImplementationOnce(() => fakeRedis as never) // openRelayPermit
        .mockImplementationOnce(() => { throw new Error('redis client gone'); }); // awaitRelayAck
      return r;
    },
    outcome: { status: 'indeterminate' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'forceRelay with a local socket → skips the local write, relays (ack sent → sent/relay)',
    arrange: () => {
      const r = remoteAgent('force-relay');
      const ws = fakeWs();
      connect(r.agentId, ws);
      ackOnAdd({ status: 'sent', via: 'relay' });
      return { ...r, ws, opts: { forceRelay: true } };
    },
    outcome: { status: 'sent', via: 'relay' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
  {
    row: 'worker role with a local socket → never touches the socket map, relays (ack sent → sent/relay)',
    arrange: () => {
      const r = remoteAgent('worker-role');
      const ws = fakeWs();
      connect(r.agentId, ws);
      vi.mocked(breezeRole).mockReturnValue('worker');
      ackOnAdd({ status: 'sent', via: 'relay' });
      return { ...r, ws };
    },
    outcome: { status: 'sent', via: 'relay' },
    localWrite: false, presenceRead: true, enqueued: true,
  },
];

describe('baseline 1: dispatchCommandToAgent, one row per branch', () => {
  const savedKeyId = process.env.APP_ENCRYPTION_KEY_ID;
  afterEach(() => {
    process.env.APP_ENCRYPTION_KEY_ID = savedKeyId;
  });

  it.each(DISPATCH_ROWS.map((r) => [r.row, r] as const))('%s', async (_name, r) => {
    if (r.advanceMs !== undefined) vi.useFakeTimers();
    const { agentId, cmd, ws, opts } = r.arrange();

    let result: DispatchOutcome;
    if (r.advanceMs !== undefined) {
      let settled: DispatchOutcome | undefined;
      const pending = dispatchCommandToAgent(agentId, cmd, opts).then((o) => { settled = o; });
      await vi.advanceTimersByTimeAsync(r.advanceMs);
      await pending;
      result = settled!;
    } else {
      result = await dispatchCommandToAgent(agentId, cmd, opts);
    }

    if (r.outcome.status === 'infrastructure_error' && r.outcome.message instanceof RegExp) {
      expect(Object.keys(result).sort()).toEqual(['message', 'status']);
      expect(result.status).toBe('infrastructure_error');
      expect((result as { message: string }).message).toMatch(r.outcome.message);
    } else {
      expect(result).toStrictEqual(r.outcome);
    }
    if (ws) expect(ws.send).toHaveBeenCalledTimes(r.localWrite ? 1 : 0);
    expect(vi.mocked(readAgentPresence).mock.calls.length > 0).toBe(r.presenceRead);
    expect(queue.add.mock.calls.length > 0).toBe(r.enqueued);
  });

  it('the relay-send job: name, data keys, lease token carried, options (default priority)', async () => {
    const { agentId, cmd } = remoteAgent('job-shape');
    ackOnAdd({ status: 'sent', via: 'relay' });
    const before = Date.now();

    await dispatchCommandToAgent(agentId, cmd);

    expect(createInstrumentedQueue).toHaveBeenCalledWith(`agent-command-relay-${OTHER}`, expect.anything());
    expect(queue.add).toHaveBeenCalledTimes(1);
    const [name, data, jobOpts] = queue.add.mock.calls[0]! as [string, RelayJobData, Record<string, unknown>];
    expect(name).toBe(RELAY_SEND_JOB_NAME);
    expect(name).toBe('relay-send');
    expect(Object.keys(data).sort()).toEqual([
      'agentId', 'commandId', 'connectionToken', 'expiresAt', 'relayId', 'sealedCommand', 'targetInstanceId',
    ]);
    expect(data.agentId).toBe(agentId);
    expect(data.commandId).toBe(cmd.id);
    expect(data.targetInstanceId).toBe(OTHER);
    expect(data.connectionToken).toBe(TOKEN);
    expect(data.sealedCommand.startsWith('enc:v3:')).toBe(true);
    expect(data.expiresAt).toBeGreaterThanOrEqual(before + 5_000);
    expect(jobOpts).toStrictEqual({
      jobId: `relay-${data.relayId}`,
      attempts: 1,
      priority: 10,
      removeOnComplete: true,
      removeOnFail: 100,
    });
  });

  it('the relay-send job: probe priority is 1', async () => {
    const { agentId, cmd } = remoteAgent('job-probe');
    ackOnAdd({ status: 'sent', via: 'relay' });

    await dispatchCommandToAgent(agentId, cmd, { priority: 'probe' });

    expect((queue.add.mock.calls[0]![2] as { priority: number }).priority).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. The relay consumer: processAgentCommandRelayJob
// ---------------------------------------------------------------------------

interface ConsumerRow {
  row: string;
  /** Arrange the world; returns the job to process and what to inspect. */
  arrange: () => { job: { name: string; data: unknown }; agentId: string; commandId: string; ws: FakeWs; relayId?: string };
  /** The ack written under the job's relayId (undefined: none written). */
  ack: unknown;
  /** Did the consumer write to the socket? */
  write: boolean;
  /** The send-claim key afterwards: 'sent', 'claimed', or undefined (no claim / released). */
  claimAfter: 'sent' | 'claimed' | undefined;
  /** Was the claim script run at all? */
  claimTaken: boolean;
}

/** A live local connection named by a matching lease, and a sealed relay-send job for it. */
function relaySendJob(
  label: string,
  opts: { conn?: ConnOpts | null; lease?: { instanceId: string; connectionToken: string } | null; data?: Partial<RelayJobData> } = {},
) {
  const agentId = nextAgent(label);
  const cmd = command(`cmd-${label}-${seq}`);
  const ws = fakeWs();
  if (opts.conn !== null) connect(agentId, ws, opts.conn ?? {});
  vi.mocked(readAgentPresence).mockResolvedValue(
    opts.lease === undefined ? { instanceId: SELF, connectionToken: TOKEN } : opts.lease,
  );
  const relayId = `relay-${label}-${seq}`;
  const expiresAt = Date.now() + 5_000;
  const sealedCommand = sealRelayCommand(cmd, { agentId, commandId: cmd.id, targetInstanceId: SELF, expiresAt });
  const data: RelayJobData = {
    relayId, agentId, commandId: cmd.id, targetInstanceId: SELF, connectionToken: TOKEN, expiresAt, sealedCommand,
    ...opts.data,
  };
  return { job: { name: RELAY_SEND_JOB_NAME, data }, agentId, commandId: cmd.id, ws, relayId };
}

const CONSUMER_ROWS: ConsumerRow[] = [
  {
    // Recorded on main (bc7781021a) with the name `relay-send-once`: a consumer
    // older than W03b refuses W03b's one-shot job without sending. This build
    // knows that name, so the row now pins the same refusal for a name no
    // build knows.
    row: 'unknown job name (a newer producer\'s) → infrastructure_error ack, nothing sent',
    arrange: () => {
      const r = relaySendJob('unknown-name');
      return { ...r, job: { ...r.job, name: 'relay-send-future' } };
    },
    ack: { status: 'infrastructure_error', message: 'unknown relay job name relay-send-future: nothing was sent' },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'unknown job name without a relayId → no ack, nothing sent',
    arrange: () => {
      const r = relaySendJob('unknown-norelay');
      const { relayId: _drop, ...rest } = r.job.data as RelayJobData;
      return { ...r, job: { name: 'relay-teleport', data: rest } };
    },
    ack: undefined,
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'relay-send expired on arrival → expired, no claim, nothing sent',
    arrange: () => relaySendJob('expired', { data: { expiresAt: Date.now() - 1_000 } }),
    ack: { status: 'expired' },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    // #13656 W2b: marked as answered before the claim, so the producer may
    // relay the command to the agent's new owner.
    row: 'relay-send, no local connection → offline before the claim, no claim',
    arrange: () => relaySendJob('no-conn', { conn: null }),
    ack: { status: 'offline', beforeClaim: true },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'relay-send, no presence lease → owner_mismatch, no claim',
    arrange: () => relaySendJob('no-lease', { lease: null }),
    ack: { status: 'owner_mismatch' },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'relay-send, lease names another instance → owner_mismatch, no claim',
    arrange: () => relaySendJob('lease-instance', { lease: { instanceId: OTHER, connectionToken: TOKEN } }),
    ack: { status: 'owner_mismatch' },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'relay-send, lease token differs from the job\'s → owner_mismatch, no claim',
    arrange: () => relaySendJob('lease-token', { lease: { instanceId: SELF, connectionToken: 'conn-token-2' } }),
    ack: { status: 'owner_mismatch' },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'relay-send addressed to another instance (lease agrees) → owner_mismatch, no claim',
    arrange: () => relaySendJob('target-other', {
      lease: { instanceId: OTHER, connectionToken: TOKEN }, data: { targetInstanceId: OTHER },
    }),
    ack: { status: 'owner_mismatch' },
    write: false, claimAfter: undefined, claimTaken: false,
  },
  {
    row: 'relay-send, send claim already held (in flight) → indeterminate, not re-sent, claim untouched',
    arrange: () => {
      const r = relaySendJob('claim-held');
      store.set(`agent-relay-claim:${r.agentId}:${r.commandId}`, 'claimed');
      return r;
    },
    ack: { status: 'indeterminate' },
    write: false, claimAfter: 'claimed', claimTaken: true,
  },
  {
    row: 'relay-send, already sent (sent marker) → sent/relay, not re-sent',
    arrange: () => {
      const r = relaySendJob('claim-sent');
      store.set(`agent-relay-claim:${r.agentId}:${r.commandId}`, 'sent');
      return r;
    },
    ack: { status: 'sent', via: 'relay' },
    write: false, claimAfter: 'sent', claimTaken: true,
  },
  {
    row: 'relay-send, the claim script fails → infrastructure_error, nothing sent',
    arrange: () => {
      redisHooks.claimThrows = new Error('eval down');
      return relaySendJob('claim-throws');
    },
    ack: { status: 'infrastructure_error', message: 'send claim failed: eval down' },
    write: false, claimAfter: undefined, claimTaken: true,
  },
  {
    row: 'relay-send, envelope fails to open (tampered) → infrastructure_error, claim RELEASED',
    arrange: () => {
      const r = relaySendJob('tamper');
      const d = r.job.data as RelayJobData;
      return { ...r, job: { ...r.job, data: { ...d, sealedCommand: `${d.sealedCommand}x` } } };
    },
    ack: { status: 'infrastructure_error', message: 'relay envelope failed to open (tamper or key mismatch)' },
    write: false, claimAfter: undefined, claimTaken: true,
  },
  {
    row: 'relay-send, expires between the claim and the send → expired, claim RELEASED, nothing sent',
    arrange: () => {
      const r = relaySendJob('expire-mid');
      const expiresAt = (r.job.data as RelayJobData).expiresAt;
      const realNow = Date.now.bind(Date);
      let claimed = false;
      dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => (claimed ? expiresAt + 1 : realNow()));
      redisHooks.afterClaim = () => { claimed = true; };
      return r;
    },
    ack: { status: 'expired' },
    write: false, claimAfter: undefined, claimTaken: true,
  },
  {
    row: 'relay-send, sendCommandToAgent writes (true) → sent/relay, claim KEPT as the sent marker',
    arrange: () => relaySendJob('send-ok'),
    ack: { status: 'sent', via: 'relay' },
    write: true, claimAfter: 'sent', claimTaken: true,
  },
  {
    row: 'relay-send, sendCommandToAgent false (parked) → offline, claim RELEASED',
    arrange: () => relaySendJob('send-parked', { conn: { parked: true } }),
    ack: { status: 'offline' },
    write: false, claimAfter: undefined, claimTaken: true,
  },
  {
    row: 'relay-send, sendCommandToAgent false (untrusted, enforce) → offline, claim RELEASED',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      return relaySendJob('send-untrusted', { conn: { trustState: 'probation' } });
    },
    ack: { status: 'offline' },
    write: false, claimAfter: undefined, claimTaken: true,
  },
  {
    // #13656 W2b changed this row: a throwing write may have put part of the
    // frame on the wire, so it is no longer answered `offline` with the claim
    // released (which let the heartbeat send the command again).
    row: 'relay-send, ws.send threw → send_failed, claim KEPT (the frame may be partly written)',
    arrange: () => {
      const r = relaySendJob('send-throws');
      r.ws.send.mockImplementation(() => { throw new Error('socket closed'); });
      return r;
    },
    ack: { status: 'send_failed' },
    write: true, claimAfter: 'claimed', claimTaken: true,
  },
];

describe('baseline 2: the relay consumer, one row per branch', () => {
  afterEach(() => {
    dateNowSpy?.mockRestore();
    dateNowSpy = undefined;
  });

  it.each(CONSUMER_ROWS.map((r) => [r.row, r] as const))('%s', async (_name, r) => {
    const { job, agentId, commandId, ws, relayId } = r.arrange();

    await processAgentCommandRelayJob(job as never);

    expect(relayId === undefined ? undefined : ackFor(relayId)).toStrictEqual(r.ack);
    expect(ws.send).toHaveBeenCalledTimes(r.write ? 1 : 0);
    expect(claimFor(agentId, commandId)).toBe(r.claimAfter);
    const claimRuns = fakeRedis.eval.mock.calls.filter(([script]) => String(script).includes("existing == 'sent'"));
    expect(claimRuns.length > 0).toBe(r.claimTaken);
    // Nothing on the send path writes anything but its own ack and claim.
    const otherKeys = [...store.keys()].filter((k) => !k.startsWith('agent-relay-ack:') && !k.startsWith('agent-relay-claim:'));
    expect(otherKeys).toEqual([]);
  });

  it('a write carries the opened command verbatim to the socket', async () => {
    const r = relaySendJob('frame');
    await processAgentCommandRelayJob(r.job as never);
    const sent = JSON.parse(String(r.ws.send.mock.calls[0]![0]));
    expect(sent).toStrictEqual({ id: r.commandId, type: 'script', payload: { scriptId: 's-1' } });
  });

  // The released claim is what lets the heartbeat's later delivery of the
  // same command through the relay be sent instead of answered `indeterminate`.
  it('after a refused send (claim released), the same command relayed again is sent', async () => {
    const r = relaySendJob('retry-after-release', { conn: { parked: true } });
    await processAgentCommandRelayJob(r.job as never);
    expect(ackFor(r.relayId)).toStrictEqual({ status: 'offline' });

    // The device is assigned: a fresh connection, same command, new relay.
    const ws2 = fakeWs();
    connect(r.agentId, ws2);
    const d = r.job.data as RelayJobData;
    const expiresAt = Date.now() + 5_000;
    const again: RelayJobData = {
      ...d,
      relayId: `${d.relayId}-again`,
      expiresAt,
      sealedCommand: sealRelayCommand(command(d.commandId), {
        agentId: d.agentId, commandId: d.commandId, targetInstanceId: SELF, expiresAt,
      }),
    };
    await processAgentCommandRelayJob({ name: RELAY_SEND_JOB_NAME, data: again } as never);

    expect(ackFor(again.relayId)).toStrictEqual({ status: 'sent', via: 'relay' });
    expect(ws2.send).toHaveBeenCalledTimes(1);
    expect(claimFor(r.agentId, r.commandId)).toBe('sent');
  });

  it('relay-evict is unchanged: closes the exact connection, acks per entry, never sends', async () => {
    const closing = nextAgent('evict-ok');
    const wrongToken = nextAgent('evict-token');
    const absent = nextAgent('evict-absent');
    const wsA = fakeWs();
    const wsB = fakeWs();
    connect(closing, wsA);
    connect(wrongToken, wsB, { connectionToken: 'conn-token-live' });

    await processAgentCommandRelayJob({
      name: RELAY_EVICT_JOB_NAME,
      data: {
        relayId: 'relay-evict-1',
        targetInstanceId: SELF,
        expiresAt: Date.now() + 5_000,
        awaitAck: true,
        entries: [
          { agentId: closing, connectionToken: TOKEN, code: 4001, reason: 'Tenant suspended' },
          { agentId: wrongToken, connectionToken: TOKEN, code: 4001, reason: 'Tenant suspended' },
          { agentId: absent, connectionToken: TOKEN, code: 4001, reason: 'Tenant suspended' },
        ],
      },
    } as never);

    expect(ackFor('relay-evict-1')).toStrictEqual({
      kind: 'evict',
      outcomes: {
        [closing]: { status: 'closed', via: 'relay' },
        [wrongToken]: { status: 'owner_mismatch' },
        [absent]: { status: 'not_connected' },
      },
    });
    expect(wsA.close).toHaveBeenCalledWith(4001, 'Tenant suspended');
    expect(wsB.close).not.toHaveBeenCalled();
    expect(wsA.send).not.toHaveBeenCalled();
    expect(fakeRedis.eval).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 3. sendCommandToAgent
// ---------------------------------------------------------------------------

interface SendRow {
  row: string;
  arrange: () => { agentId: string; ws: FakeWs | null };
  type?: string;
  /** Return value; 'throws' for the worker-role refusal. */
  returns: boolean | 'throws';
  write: boolean;
  /** Is the agent still in the socket map afterwards? */
  connectedAfter: boolean;
  /** Was a shadow-mode capability evaluation fired? */
  shadowEvaluated?: boolean;
}

function localAgent(label: string, opts: ConnOpts = {}): { agentId: string; ws: FakeWs } {
  const agentId = nextAgent(label);
  const ws = fakeWs();
  connect(agentId, ws, opts);
  return { agentId, ws };
}

const SEND_ROWS: SendRow[] = [
  {
    row: 'no connection → false',
    arrange: () => ({ agentId: nextAgent('s-none'), ws: null }),
    returns: false, write: false, connectedAfter: false,
  },
  {
    row: 'parked connection, ordinary command → false, no write',
    arrange: () => localAgent('s-parked', { parked: true }),
    returns: false, write: false, connectedAfter: true,
  },
  {
    row: 'parked connection, lifecycle removal (self_uninstall) → true, written',
    arrange: () => localAgent('s-parked-life', { parked: true }),
    type: 'self_uninstall',
    returns: true, write: true, connectedAfter: true,
  },
  {
    row: 'untrusted connection, trust mode enforce → false, no write',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      return localAgent('s-untrusted', { trustState: 'probation' });
    },
    returns: false, write: false, connectedAfter: true,
  },
  {
    row: 'restricted connection, trust mode enforce → false, no write',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      return localAgent('s-restricted', { trustState: 'restricted' });
    },
    returns: false, write: false, connectedAfter: true,
  },
  {
    row: 'untrusted connection, enforce, lifecycle command → true, written',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('enforce');
      return localAgent('s-untrusted-life', { trustState: 'probation' });
    },
    type: 'self_uninstall',
    returns: true, write: true, connectedAfter: true,
  },
  {
    row: 'untrusted connection, trust mode shadow → true, written, capability evaluated',
    arrange: () => {
      vi.mocked(partnerTrustMode).mockReturnValue('shadow');
      return localAgent('s-untrusted-shadow', { trustState: 'probation' });
    },
    returns: true, write: true, connectedAfter: true, shadowEvaluated: true,
  },
  {
    row: 'untrusted connection, trust mode off → true, written',
    arrange: () => localAgent('s-untrusted-off', { trustState: 'probation' }),
    returns: true, write: true, connectedAfter: true,
  },
  {
    row: 'trusted connection, write OK → true',
    arrange: () => localAgent('s-ok'),
    returns: true, write: true, connectedAfter: true,
  },
  {
    row: 'ws.send throws → false, connection evicted',
    arrange: () => {
      const r = localAgent('s-throw');
      r.ws.send.mockImplementation(() => { throw new Error('socket closed'); });
      return r;
    },
    returns: false, write: true, connectedAfter: false,
  },
  {
    row: 'worker role → throws (socket-local), no write',
    arrange: () => {
      const r = localAgent('s-worker');
      vi.mocked(breezeRole).mockReturnValue('worker');
      return r;
    },
    returns: 'throws', write: false, connectedAfter: true,
  },
];

describe('baseline 3: sendCommandToAgent, one row per branch', () => {
  it.each(SEND_ROWS.map((r) => [r.row, r] as const))('%s', (_name, r) => {
    const { agentId, ws } = r.arrange();
    const cmd = command(`cmd-${agentId}`, r.type ?? 'script');

    if (r.returns === 'throws') {
      expect(() => sendCommandToAgent(agentId, cmd)).toThrow(/socket-local and cannot run in the worker role/);
      vi.mocked(breezeRole).mockReturnValue('all');
    } else {
      expect(sendCommandToAgent(agentId, cmd)).toBe(r.returns);
    }

    if (ws) {
      expect(ws.send).toHaveBeenCalledTimes(r.write ? 1 : 0);
      if (r.write && r.returns === true) {
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify(cmd));
      }
    }
    expect(isAgentConnected(agentId)).toBe(r.connectedAfter);
    expect(vi.mocked(evaluateCapability).mock.calls.length > 0).toBe(r.shadowEvaluated === true);
    if (ws && !r.connectedAfter) {
      // Fenced by the evicted connection's own identity (#13656 W2a).
      expect(releaseAgentPresence).toHaveBeenCalledWith(agentId, expect.objectContaining({ connectionToken: expect.any(String) }));
    }
  });
});
