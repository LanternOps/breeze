import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The presence leases as Redis holds them. The real readers of agentPresence.ts
 * run against it, so a failure to get a client is the real one.
 */
const redis = vi.hoisted(() => ({
  leases: new Map<string, string>(),
  getClient: vi.fn(),
  reads: 0,
  hang: false,
}));
vi.mock('./redis', () => ({ getRedis: () => redis.getClient() }));

import {
  AGENT_LEASE_POLL_MS, AGENT_ONLINE_WRITE_BOUND_MS, AGENT_RECONNECT_GRACE_MS, __resetAgentReconnectGraceForTest, agentMayStillReturnHere,
  agentOnlineWriteSettled, agentReconnectedHere, agentReturnedHere, agentSessionTeardownStopped, awaitAgentReturn, isAwaitingAgentReturn, stopAgentReconnectGrace,
} from './agentReconnectGrace';
import { INSTANCE_ID } from './instanceIdentity';
import { registerLocalAgentSockets, type LocalAgentSockets } from './localAgentSockets';

const gone = vi.fn();
const holds = vi.fn(() => true);
const none = () => false;
const leaseOf = (instanceId: string) => JSON.stringify({ instanceId, connectionToken: 't' });
const moveTo = (agentId: string, instanceId = 'other') => { redis.leases.set(`agent-presence:${agentId}`, leaseOf(instanceId)); };
const client = {
  get: async (key: string) => { redis.reads += 1; return redis.hang ? new Promise(() => {}) : redis.leases.get(key) ?? null; },
  mget: async (...keys: string[]) => { redis.reads += 1; return redis.hang ? new Promise(() => {}) : keys.map((k) => redis.leases.get(k) ?? null); },
};
const hasLiveSocket = vi.fn((_agentId: string) => false);

describe('the wait for an agent whose socket here ended (#13656 W3b)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    holds.mockReturnValue(true);
    redis.leases.clear();
    redis.reads = 0;
    redis.hang = false;
    redis.getClient.mockReturnValue(client);
    hasLiveSocket.mockReturnValue(false);
    registerLocalAgentSockets({ hasLiveSocket } as unknown as LocalAgentSockets);
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    __resetAgentReconnectGraceForTest();
  });
  afterEach(() => { __resetAgentReconnectGraceForTest(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('is over at once when the lease already names another process', async () => {
    moveTo('agent-1');
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(0);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(isAwaitingAgentReturn('agent-1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is over within one poll of the lease naming another process', async () => {
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(gone).not.toHaveBeenCalled();
    moveTo('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_LEASE_POLL_MS);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no lease', () => {}],
    ['a lease that still names this process', () => moveTo('agent-1', INSTANCE_ID)],
    ['a read that never answers', () => { redis.hang = true; }],
    ['no Redis client', () => { redis.getClient.mockReturnValue(null); }],
  ])('with %s it ends after the grace, not before, and once', async (_name, arrange) => {
    arrange();
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS - 1);
    expect(gone).not.toHaveBeenCalled();
    expect(isAwaitingAgentReturn('agent-1')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(gone).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a read that hangs is not joined by more reads', async () => {
    redis.hang = true;
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(redis.reads).toBe(1);
  });

  it('a client that cannot be had does not stop the reads: the move is still noticed (#14399 item 5)', async () => {
    redis.getClient.mockImplementationOnce(() => { throw new Error('Redis is not configured yet'); });
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(0);
    moveTo('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_LEASE_POLL_MS);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('ends without a word when the agent is back here, also when a read answers late', async () => {
    redis.hang = true;
    awaitAgentReturn('agent-1', holds, gone);
    agentReturnedHere('agent-1');
    moveTo('agent-1');
    redis.hang = false;
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS * 2);
    expect(gone).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a late answer to an earlier wait does not end the next one', async () => {
    let answer!: (raw: Array<string | null>) => void;
    redis.getClient.mockReturnValueOnce({ mget: () => new Promise((resolve) => { answer = resolve; }) });
    awaitAgentReturn('agent-1', holds, gone);
    agentReturnedHere('agent-1');
    awaitAgentReturn('agent-1', holds, gone);
    answer([leaseOf('other')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(gone).not.toHaveBeenCalled();
    expect(isAwaitingAgentReturn('agent-1')).toBe(true);
  });

  it('one deadline per agent: a second end of the same agent counts from the first', async () => {
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(6_000);
    awaitAgentReturn('agent-1', holds, gone);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('an agent without sessions costs no read', async () => {
    awaitAgentReturn('agent-1', none, gone);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    expect(redis.reads).toBe(0);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  describe('bookkeeping (#14399 item 4)', () => {
    it('reads stop once the agent\'s last session here has ended; the deadline stays', async () => {
      awaitAgentReturn('agent-1', holds, gone);
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_POLL_MS * 2);
      const before = redis.reads;
      holds.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS - AGENT_LEASE_POLL_MS * 2 - 1);
      expect(redis.reads).toBe(before);
      expect(gone).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(gone).toHaveBeenCalledTimes(1);
    });

    it('the agents waited for share one read per poll, however many they are', async () => {
      const agents = Array.from({ length: 1_200 }, (_, i) => `agent-${i}`);
      for (const agentId of agents) awaitAgentReturn(agentId, holds, gone);
      await vi.advanceTimersByTimeAsync(0);
      redis.reads = 0;
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_POLL_MS * 4);
      // Four polls, each one MGET per 500 agents.
      expect(redis.reads).toBe(4 * 3);
      for (const agentId of agents.slice(0, 600)) moveTo(agentId);
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_POLL_MS);
      expect(gone).toHaveBeenCalledTimes(600);
      expect(isAwaitingAgentReturn('agent-0')).toBe(false);
      expect(isAwaitingAgentReturn('agent-600')).toBe(true);
    });
  });

  describe('shutdown (#14399 item 5)', () => {
    it('clears every wait', async () => {
      awaitAgentReturn('agent-1', holds, gone);
      awaitAgentReturn('agent-2', none, gone);
      await stopAgentReconnectGrace();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
      expect(gone).not.toHaveBeenCalled();
    });

    it('refuses new ones, and says so to the session teardown that retries on its own', async () => {
      expect(agentSessionTeardownStopped()).toBe(false);
      await stopAgentReconnectGrace();
      awaitAgentReturn('agent-1', holds, gone);
      expect(isAwaitingAgentReturn('agent-1')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(agentSessionTeardownStopped()).toBe(true);
    });
  });

  describe('agentMayStillReturnHere (#14399 item 1)', () => {
    it('while the agent is waited for', () => {
      awaitAgentReturn('agent-1', holds, gone);
      expect(agentMayStillReturnHere('agent-1')).toBe(true);
      expect(agentMayStillReturnHere('agent-2')).toBe(false);
    });

    it('and once it is back on a live socket here after a wait, before its device is written online', () => {
      hasLiveSocket.mockReturnValue(true);
      awaitAgentReturn('agent-1', holds, gone);
      agentReconnectedHere('agent-1');
      expect(isAwaitingAgentReturn('agent-1')).toBe(false);
      expect(agentMayStillReturnHere('agent-1')).toBe(true);
      expect(agentMayStillReturnHere('agent-2')).toBe(false);
    });

    it('never for a live socket here alone, with no wait before it: the device row decides, as on main', () => {
      hasLiveSocket.mockReturnValue(true);
      expect(agentMayStillReturnHere('agent-1')).toBe(false);
      agentReconnectedHere('agent-1');
      expect(agentMayStillReturnHere('agent-1'), 'a connect with no wait running is no return').toBe(false);
    });

    it('a wait counts until its own deadline only', async () => {
      hasLiveSocket.mockReturnValue(true);
      awaitAgentReturn('agent-1', holds, gone);
      await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS - 1);
      expect(agentMayStillReturnHere('agent-1')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(agentMayStillReturnHere('agent-1')).toBe(false);
    });

    it('after a return, until the online write settles', () => {
      hasLiveSocket.mockReturnValue(true);
      awaitAgentReturn('agent-1', holds, gone);
      const token = agentReconnectedHere('agent-1');
      agentOnlineWriteSettled('agent-1', token);
      expect(agentMayStillReturnHere('agent-1')).toBe(false);
    });

    it('after a return whose device is never written online, for the fixed bound only', async () => {
      hasLiveSocket.mockReturnValue(true);
      awaitAgentReturn('agent-1', holds, gone);
      agentReconnectedHere('agent-1');
      await vi.advanceTimersByTimeAsync(AGENT_ONLINE_WRITE_BOUND_MS - 1);
      expect(agentMayStillReturnHere('agent-1')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(agentMayStillReturnHere('agent-1')).toBe(false);
      expect(AGENT_ONLINE_WRITE_BOUND_MS).toBe(10_000);
    });

    it('after a return, not once the socket is gone again', () => {
      hasLiveSocket.mockReturnValue(true);
      awaitAgentReturn('agent-1', holds, gone);
      agentReconnectedHere('agent-1');
      hasLiveSocket.mockReturnValue(false);
      expect(agentMayStillReturnHere('agent-1')).toBe(false);
    });

    it('the online write of an earlier return does not end the bound of a later one', () => {
      hasLiveSocket.mockReturnValue(true);
      awaitAgentReturn('agent-1', holds, gone);
      const first = agentReconnectedHere('agent-1');
      awaitAgentReturn('agent-1', holds, gone);
      agentReconnectedHere('agent-1');
      agentOnlineWriteSettled('agent-1', first);
      expect(agentMayStillReturnHere('agent-1')).toBe(true);
    });

    it('never with no slots configured: the wait does not exist there, and a live socket is not asked', () => {
      vi.stubEnv('BREEZE_API_SLOTS', '');
      hasLiveSocket.mockReturnValue(true);
      expect(agentMayStillReturnHere('agent-1')).toBe(false);
      expect(hasLiveSocket).not.toHaveBeenCalled();
    });
  });
});
