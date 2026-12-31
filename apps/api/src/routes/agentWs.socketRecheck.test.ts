/**
 * #13656 W2c: the batched socket re-check on the real socket map
 * (`registerConnection`), with the DB edge faked so a batch can stall, fail or
 * answer on demand. The real query against Postgres, and a batch held up by a
 * real lock, are in __tests__/integration/agentRoutingFanout.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PartnerTrustState } from '../db/schema/orgs';

interface Batch {
  lane: string | undefined;
  options: { statementTimeoutMs?: number } | undefined;
  scope: string | undefined;
}
const dbSeam = vi.hoisted(() => ({
  /** One answer per batch, in order; the last one repeats. */
  answers: [] as Array<() => Promise<unknown[]>>,
  batches: [] as Batch[],
  /** Holds the connection back (a full pool) before the batch's own work runs. */
  acquire: null as null | (() => Promise<void>),
  context: undefined as undefined | { scope: string; options?: { statementTimeoutMs?: number } },
  /** The answer to the read of the partners' trust. */
  trust: (async () => []) as () => Promise<unknown[]>,
  trustReads: 0,
}));
vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  const { effectivePoolLane, getPoolLaneStore } = await import('../db/poolLane');
  const { partners } = await import('../db/schema/orgs');
  const open = async (scope: string, fn: () => Promise<unknown>, options?: { statementTimeoutMs?: number }) => {
    if (dbSeam.acquire) await dbSeam.acquire();
    dbSeam.context = { scope, options };
    return fn();
  };
  return {
    ...actual,
    withDbAccessContext: vi.fn((context: { scope: string }, fn: () => Promise<unknown>, options?: { statementTimeoutMs?: number }) =>
      open(context.scope, fn, options)),
    withSystemDbAccessContext: vi.fn((fn: () => Promise<unknown>) => open('system', fn)),
    db: {
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === partners) {
              dbSeam.trustReads += 1;
              return dbSeam.trust();
            }
            const index = dbSeam.batches.length;
            dbSeam.batches.push({
              lane: effectivePoolLane(getPoolLaneStore()),
              options: dbSeam.context?.options,
              scope: dbSeam.context?.scope,
            });
            return (dbSeam.answers[index] ?? dbSeam.answers.at(-1) ?? (async () => []))();
          },
        }),
      })),
    },
  };
});
vi.mock('../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/redis')>()),
  getRedis: vi.fn(() => null),
  isRedisAvailable: vi.fn(() => false),
}));

import {
  AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS,
  AGENT_SOCKET_REVALIDATE_BATCH,
  AGENT_SOCKET_REVALIDATE_CONCURRENCY,
  createAgentWsHandlers,
  handleTrustChanged,
  isAgentConnected,
  registerConnection,
  revalidateLocalAgentSockets,
  sendCommandToAgent,
} from './agentWs';
import { getRedis } from '../services/redis';

const HASH = 'a'.repeat(64);
type FakeWs = { readyState: number; send: Mock; close: Mock<(code?: number, reason?: string) => void> };
const opened: FakeWs[] = [];
let seq = 0;

const identityOf = (agentId: string) => ({ deviceId: `dev-${agentId}`, orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1' });

function connect(agentId = `recheck-${seq += 1}`): { agentId: string; ws: FakeWs } {
  const ws: FakeWs = { readyState: 1, send: vi.fn(), close: vi.fn<(code?: number, reason?: string) => void>() };
  opened.push(ws);
  registerConnection(agentId, ws, {
    partnerId: 'partner-1', trustState: 'trusted', credentialTokenHash: HASH, identity: identityOf(agentId),
  });
  return { agentId, ws };
}

/** One full batch, then one more socket: two batches, in that order. */
function twoBatches(): { first: Array<{ agentId: string; ws: FakeWs }>; second: { agentId: string; ws: FakeWs } } {
  const first = Array.from({ length: AGENT_SOCKET_REVALIDATE_BATCH }, () => connect());
  return { first, second: connect() };
}

/** The device row of a healthy socket. */
const row = (agentId: string, over: Record<string, unknown> = {}) => ({
  id: `dev-${agentId}`, agentId, orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1',
  status: 'online', agentTokenSuspendedAt: null, agentTokenHash: HASH,
  previousTokenHash: null, previousTokenExpiresAt: null,
  watchdogTokenHash: null, previousWatchdogTokenHash: null, previousWatchdogTokenExpiresAt: null,
  pendingTokenHash: null, pendingWatchdogTokenHash: null, pendingTokenExpiresAt: null,
  orgType: 'customer', orgStatus: 'active', orgDeletedAt: null, partnerStatus: 'active', partnerDeletedAt: null,
  ...over,
});
const never = () => new Promise<unknown[]>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
  dbSeam.answers = [];
  dbSeam.batches = [];
  dbSeam.acquire = null;
  dbSeam.context = undefined;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  // A closed socket is skipped by every later pass.
  for (const ws of opened.splice(0)) ws.readyState = 3;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the batched socket re-check: one batch cannot hold up another', () => {
  it('a first batch that never answers: the second still closes its revoked socket, and the next pass runs', async () => {
    const { first, second } = twoBatches();
    dbSeam.answers = [never, async () => [row(second.agentId, { status: 'decommissioned' })]];

    const pass = revalidateLocalAgentSockets();
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
    expect(second.ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(first.filter(({ ws }) => ws.close.mock.calls.length > 0)).toEqual([]);
    expect(await pass).toEqual({ closed: 1, batches: { checked: 1, timeout: 1, failed: 0 } });

    // The next pass asks again, and now the first batch answers.
    dbSeam.batches = [];
    dbSeam.answers = [async () => first.map(({ agentId }, i) => row(agentId, i === 0 ? { status: 'decommissioned' } : {}))];
    second.ws.readyState = 3;
    expect(await revalidateLocalAgentSockets()).toEqual({ closed: 1, batches: { checked: 1, timeout: 0, failed: 0 } });
    expect(first[0]!.ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(first[1]!.ws.close).not.toHaveBeenCalled();
  });

  it('an answer that arrives after the deadline closes nothing', async () => {
    const { agentId, ws } = connect();
    let answer!: (rows: unknown[]) => void;
    dbSeam.answers = [() => new Promise((resolve) => { answer = resolve; })];

    const pass = revalidateLocalAgentSockets();
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
    expect(await pass).toEqual({ closed: 0, batches: { checked: 0, timeout: 1, failed: 0 } });
    answer([row(agentId, { status: 'decommissioned' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('a connection handed over after the deadline is given back without a query', async () => {
    connect();
    let handOver!: () => void;
    dbSeam.acquire = () => new Promise((resolve) => { handOver = resolve; });

    const pass = revalidateLocalAgentSockets();
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
    expect((await pass).batches.timeout).toBe(1);
    handOver();
    await vi.advanceTimersByTimeAsync(0);
    expect(dbSeam.batches).toEqual([]);
  });

  it.each([
    ['a DB error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }), { timeout: 0, failed: 1 }],
    ['a statement the server cancelled at its time limit', new Error('Failed query', { cause: Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }) }), { timeout: 1, failed: 0 }],
  ])('%s closes nothing, is counted, and the later batch still runs', async (_label, error, counted) => {
    const { first, second } = twoBatches();
    dbSeam.answers = [async () => { throw error; }, async () => [row(second.agentId, { status: 'decommissioned' })]];

    expect(await revalidateLocalAgentSockets()).toEqual({ closed: 1, batches: { checked: 1, ...counted } });
    expect(first.filter(({ ws }) => ws.close.mock.calls.length > 0)).toEqual([]);
    expect(second.ws.close).toHaveBeenCalledTimes(1);
  });
});

describe('the batched socket re-check: how each batch runs', () => {
  it('in a system context on the background lane, with a 2 s server-side statement limit that gives the connection back', async () => {
    const { agentId } = connect();
    dbSeam.answers = [async () => [row(agentId)]];
    await revalidateLocalAgentSockets();
    expect(dbSeam.batches).toEqual([
      { lane: 'background', scope: 'system', options: { statementTimeoutMs: AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS } },
    ]);
    expect(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS).toBe(2_000);
  });

  it('2,000 sockets are four queries; no sockets, none', async () => {
    expect(await revalidateLocalAgentSockets()).toEqual({ closed: 0, batches: { checked: 0, timeout: 0, failed: 0 } });
    expect(dbSeam.batches).toHaveLength(0);

    for (let i = 0; i < 2_000; i += 1) connect();
    dbSeam.answers = [async () => { throw new Error('not read here'); }];
    expect((await revalidateLocalAgentSockets()).batches.failed).toBe(4);
    expect(dbSeam.batches).toHaveLength(4);
  });
});

describe('the batched socket re-check: what it closes', () => {
  it('a healthy socket stays; a missing row closes 4001; a moved device closes 4040', async () => {
    const healthy = connect();
    const missing = connect();
    const moved = connect();
    dbSeam.answers = [async () => [row(healthy.agentId), row(moved.agentId, { orgId: 'org-2' })]];

    expect((await revalidateLocalAgentSockets()).closed).toBe(2);
    expect(healthy.ws.close).not.toHaveBeenCalled();
    expect(missing.ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(moved.ws.close).toHaveBeenCalledWith(4040, 'Device identity changed, reconnect required');
  });

  it('a socket that replaced the checked one while the query ran is left alone', async () => {
    const old = connect();
    let replacement!: FakeWs;
    dbSeam.answers = [async () => {
      replacement = connect(old.agentId).ws;
      return [row(old.agentId, { status: 'decommissioned' })];
    }];
    expect((await revalidateLocalAgentSockets()).closed).toBe(0);
    expect(replacement.close).not.toHaveBeenCalled();
    expect(old.ws.close).not.toHaveBeenCalled();
  });
});

describe('the socket re-check: the trust of the partner', () => {
  const PARTNER = 'partner-1';
  beforeEach(() => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('PARTNER_TRUST_MODE', 'enforce');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    dbSeam.trustReads = 0;
    dbSeam.trust = async () => [{ id: PARTNER, trustState: 'trusted' }];
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  /** `knownPartner` null: the partner was not read at the handshake; the identity still names it. */
  function device(trustState: PartnerTrustState, partnerId = PARTNER, knownPartner: string | null = partnerId) {
    const agentId = `trust-${seq += 1}`;
    const ws: FakeWs = { readyState: 1, send: vi.fn(), close: vi.fn<(code?: number, reason?: string) => void>() };
    opened.push(ws);
    registerConnection(agentId, ws, { partnerId: knownPartner, trustState, credentialTokenHash: HASH, identity: { ...identityOf(agentId), partnerId } });
    return { agentId, takesCommands: () => sendCommandToAgent(agentId, { id: 'c', type: 'script', payload: {} }) };
  }
  /** The device rows answer that every socket is still authorized. */
  const check = (devices: Array<{ agentId: string }>, partnerId = PARTNER) => {
    dbSeam.answers = [async () => devices.map(({ agentId }) => row(agentId, { partnerId }))];
    return revalidateLocalAgentSockets();
  };

  it('finds a restriction whose message was lost, with one read for all sockets', async () => {
    const devices = [device('trusted'), device('trusted'), device('trusted')];
    expect(devices[0]!.takesCommands()).toBe(true);
    dbSeam.trust = async () => [{ id: PARTNER, trustState: 'restricted' }];
    expect(await check(devices)).toEqual({ closed: 0, batches: { checked: 1, timeout: 0, failed: 0 } });
    expect(devices.map((entry) => entry.takesCommands())).toEqual([false, false, false]);
    expect(dbSeam.trustReads).toBe(1);
  });

  it('trusts a device again when the database says so', async () => {
    const entry = device('restricted');
    await check([entry]);
    expect(entry.takesCommands()).toBe(true);
  });

  it.each([
    ['fails', async () => { throw new Error('connection refused'); }],
    ['does not answer', never],
  ] as const)('a read that %s changes no socket, and the check of the credentials still runs', async (_name, answer) => {
    const [trusted, restricted] = [device('trusted'), device('restricted')];
    dbSeam.trust = answer;
    const pass = check([trusted, restricted]);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
    expect((await pass).batches.checked).toBe(1);
    expect([trusted.takesCommands(), restricted.takesCommands()]).toEqual([true, false]);
  });

  it('a partner that the database does not know is restricted', async () => {
    const entry = device('trusted');
    dbSeam.trust = async () => [];
    await check([entry]);
    expect(entry.takesCommands()).toBe(false);
  });

  it('keeps a change that arrived while the read ran', async () => {
    const entry = device('trusted');
    dbSeam.trust = async () => {
      await handleTrustChanged({ partnerId: PARTNER, trustState: 'restricted' });
      return [{ id: PARTNER, trustState: 'trusted' }];
    };
    await check([entry]);
    expect(entry.takesCommands()).toBe(false);
  });

  it('keeps a change that arrived while the read ran and names the state the socket already had', async () => {
    const entry = device('restricted');
    dbSeam.trust = async () => {
      await handleTrustChanged({ partnerId: PARTNER, trustState: 'restricted' });
      return [{ id: PARTNER, trustState: 'trusted' }];
    };
    await check([entry]);
    expect(entry.takesCommands()).toBe(false);
  });

  it('keeps a change that arrived while the read ran, for a socket whose partner was not read at the handshake', async () => {
    const entry = device('restricted', PARTNER, null);
    dbSeam.trust = async () => {
      await handleTrustChanged({ partnerId: PARTNER, trustState: 'restricted' });
      return [{ id: PARTNER, trustState: 'trusted' }];
    };
    await check([entry]);
    expect(entry.takesCommands()).toBe(false);
  });

  it('a change reaches a socket whose partner was not read at the handshake, and no other partner', async () => {
    const [own, other] = [device('restricted', PARTNER, null), device('restricted', 'partner-2', null)];
    await handleTrustChanged({ partnerId: PARTNER, trustState: 'trusted' });
    expect([own.takesCommands(), other.takesCommands()]).toEqual([true, false]);
  });

  it('reads nothing with the trust mode off', async () => {
    vi.stubEnv('PARTNER_TRUST_MODE', 'off');
    await check([device('trusted')]);
    expect(dbSeam.trustReads).toBe(0);
  });
});

describe('the batched socket re-check: how long a pass takes (#14299)', () => {
  it('two batches run side by side, never more, and a pass where every batch times out ends in half the time', async () => {
    for (let i = 0; i < 3 * AGENT_SOCKET_REVALIDATE_BATCH + 1; i += 1) connect();
    dbSeam.answers = [never];
    let ended = false;
    const pass = revalidateLocalAgentSockets().finally(() => { ended = true; });

    await vi.advanceTimersByTimeAsync(0);
    expect(AGENT_SOCKET_REVALIDATE_CONCURRENCY).toBe(2);
    expect(dbSeam.batches).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS - 1);
    expect(dbSeam.batches).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(dbSeam.batches).toHaveLength(4);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
    expect((await pass).batches).toEqual({ checked: 0, timeout: 4, failed: 0 });
  });

  it('a pass that is told to stop starts no further batch', async () => {
    for (let i = 0; i < 3 * AGENT_SOCKET_REVALIDATE_BATCH; i += 1) connect();
    dbSeam.answers = [never];
    let stopped = false;
    const pass = revalidateLocalAgentSockets(() => stopped);
    await vi.advanceTimersByTimeAsync(0);
    stopped = true;
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
    expect((await pass).batches.timeout).toBe(2);
    expect(dbSeam.batches).toHaveLength(2);
  });
});

describe('the batched socket re-check: a socket it could not close, or that is not installed yet (#14299)', () => {
  it('a denied socket whose close throws stays open, so the next pass closes it', async () => {
    const { agentId, ws } = connect();
    dbSeam.answers = [async () => [row(agentId, { status: 'decommissioned' })]];
    ws.close.mockImplementationOnce(() => { throw new Error('socket fault'); });

    expect((await revalidateLocalAgentSockets()).closed).toBe(0);
    ws.close.mockImplementationOnce(() => { ws.readyState = 2; });
    expect((await revalidateLocalAgentSockets()).closed).toBe(1);
    expect(ws.close).toHaveBeenCalledTimes(2);
    expect(ws.close).toHaveBeenLastCalledWith(4001, 'Device no longer authorized');
    // Closing: no third close.
    expect((await revalidateLocalAgentSockets()).closed).toBe(0);
    expect(ws.close).toHaveBeenCalledTimes(2);
  });

  it('a socket that still waits for a subscription is re-checked, and is not installed after its close', async () => {
    let subscribed!: () => void;
    const waiting = new Promise<void>((resolve) => { subscribed = resolve; });
    vi.mocked(getRedis).mockReturnValue({
      duplicate: () => ({ on: vi.fn(), subscribe: () => waiting, disconnect: vi.fn() }),
    } as unknown as ReturnType<typeof getRedis>);
    const agentId = 'recheck-opening';
    const ws: FakeWs = { readyState: 1, send: vi.fn(), close: vi.fn<(code?: number, reason?: string) => void>() };
    const handlers = createAgentWsHandlers(agentId, { ...identityOf(agentId), credentialTokenHash: HASH } as Parameters<typeof createAgentWsHandlers>[1]);
    const open = handlers.onOpen({}, ws as never);
    await vi.advanceTimersByTimeAsync(0);

    dbSeam.answers = [async () => [row(agentId)]];
    expect(await revalidateLocalAgentSockets()).toEqual({ closed: 0, batches: { checked: 1, timeout: 0, failed: 0 } });
    dbSeam.answers = [async () => [row(agentId, { status: 'decommissioned' })]];
    dbSeam.batches = [];
    ws.close.mockImplementation(() => { ws.readyState = 3; });
    expect((await revalidateLocalAgentSockets()).closed).toBe(1);
    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');

    subscribed();
    await open;
    expect(isAgentConnected(agentId)).toBe(false);
    dbSeam.batches = [];
    await revalidateLocalAgentSockets();
    expect(dbSeam.batches).toEqual([]);
  });
});
