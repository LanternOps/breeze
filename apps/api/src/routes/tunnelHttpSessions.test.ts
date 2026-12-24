import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ set: vi.fn(), where: vi.fn(async (_condition: unknown) => undefined), cancel: vi.fn(), capture: vi.fn() }));
vi.mock('../db', () => ({
  db: { update: () => ({ set: (values: unknown) => { h.set(values); return { where: h.where }; } }) },
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({ tunnelSessions: { id: 'id', type: 'type', status: 'status' } }));
vi.mock('drizzle-orm', () => ({
  and: (...a: unknown[]) => a, eq: (...a: unknown[]) => ['eq', ...a], inArray: (...a: unknown[]) => ['in', ...a],
}));
vi.mock('../services/agentCommandAwait', () => ({ cancelPendingAgentCommandsByPrefix: h.cancel }));
vi.mock('../services/sentry', () => ({ captureException: h.capture }));

import { __resetAgentReconnectGraceForTest, stopAgentReconnectGrace } from '../services/agentReconnectGrace';
import { __resetHttpTunnelSessionsForTest, END_RETRY_WAITS_MS, endHttpTunnelsOnAgentMove, noteHttpTunnelServed, servesHttpTunnels } from './tunnelHttpSessions';

const ended = () => h.where.mock.calls.map(([condition]) => (condition as unknown[][])[0]![2]);

describe('proxied-page tunnels of an agent that moves (#13656 W3b)', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); __resetHttpTunnelSessionsForTest(); vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2'); });
  afterEach(() => { __resetAgentReconnectGraceForTest(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('end with a typed reason, only while open, and what they wait for is given up', async () => {
    noteHttpTunnelServed('agent-1', 't1');
    noteHttpTunnelServed('agent-1', 't2');
    noteHttpTunnelServed('agent-2', 't3');
    endHttpTunnelsOnAgentMove('agent-1');
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ status: 'disconnected', errorMessage: 'agent_moved', endedAt: expect.any(Date) });
    expect(h.where).toHaveBeenCalledExactlyOnceWith([
      ['in', 'id', ['t1', 't2']], ['eq', 'type', 'proxy'], ['in', 'status', ['pending', 'connecting', 'active']],
    ]);
    expect(h.cancel.mock.calls.map(([, error]) => error)).toEqual(['agent_moved', 'agent_moved']);
    await vi.advanceTimersByTimeAsync(0);
    expect(servesHttpTunnels('agent-1')).toBe(false);
    expect(servesHttpTunnels('agent-2')).toBe(true);
    endHttpTunnelsOnAgentMove('agent-1');
    expect(h.where, 'once').toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a database that fails for a moment leaves no row open: they are kept, and tried again until it answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    noteHttpTunnelServed('agent-1', 't1');
    h.where.mockRejectedValueOnce(new Error('database down')).mockRejectedValueOnce(new Error('database down'));
    endHttpTunnelsOnAgentMove('agent-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(servesHttpTunnels('agent-1')).toBe(true);
    noteHttpTunnelServed('agent-1', 't2');
    await vi.advanceTimersByTimeAsync(1_000 + 2_000);
    expect(ended(), 'the same rows, not one opened since').toEqual([['t1'], ['t1'], ['t1']]);
    endHttpTunnelsOnAgentMove('agent-1');
    expect(ended()[3]).toEqual(['t2']);
  });

  it('a database that stays down is not asked for ever', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    noteHttpTunnelServed('agent-1', 't1');
    h.where.mockRejectedValue(new Error('database down'));
    endHttpTunnelsOnAgentMove('agent-1');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.where).toHaveBeenCalledTimes(END_RETRY_WAITS_MS.length + 1);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.capture, 'giving up is reported once').toHaveBeenCalledTimes(1);
    h.where.mockReset().mockResolvedValue(undefined);
  });

  it('an agent with none costs no statement, and with no slots nothing is remembered', () => {
    endHttpTunnelsOnAgentMove('agent-1');
    vi.stubEnv('BREEZE_API_SLOTS', '');
    noteHttpTunnelServed('agent-1', 't1');
    endHttpTunnelsOnAgentMove('agent-1');
    expect(h.where).not.toHaveBeenCalled();
  });

  it('a tunnel past the session cap is forgotten when another one is served', () => {
    noteHttpTunnelServed('agent-1', 'old');
    vi.advanceTimersByTime(12 * 60 * 60 * 1000 + 1);
    noteHttpTunnelServed('agent-1', 'new');
    endHttpTunnelsOnAgentMove('agent-1');
    expect(ended()).toEqual([['new']]);
  });

  describe('hints that are stale (#14399 item 4)', () => {
    const IDLE_MS = 10 * 60 * 1000;

    it('a page not served for the idle expiry of a proxy tunnel is no session: no lease is read for it, no statement made', () => {
      noteHttpTunnelServed('agent-1', 't1');
      vi.advanceTimersByTime(IDLE_MS + 1);
      expect(servesHttpTunnels('agent-1')).toBe(false);
      endHttpTunnelsOnAgentMove('agent-1');
      expect(h.where).not.toHaveBeenCalled();
    });

    it('a page that is still being served is one, however long it has been open', () => {
      noteHttpTunnelServed('agent-1', 't1');
      noteHttpTunnelServed('agent-1', 'idle');
      for (let i = 0; i < 4; i += 1) {
        vi.advanceTimersByTime(IDLE_MS - 1);
        // Each request counts from itself, not from the first.
        expect(servesHttpTunnels('agent-1'), `request ${i}`).toBe(true);
        noteHttpTunnelServed('agent-1', 't1');
      }
      expect(servesHttpTunnels('agent-1')).toBe(true);
      endHttpTunnelsOnAgentMove('agent-1');
      expect(ended()).toEqual([['t1']]);
    });
  });

  it('nothing is tried again once shutdown has begun, and it says what it leaves (#14399 item 5)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    noteHttpTunnelServed('agent-1', 't1');
    h.where.mockRejectedValue(new Error('database down'));
    endHttpTunnelsOnAgentMove('agent-1');
    await vi.advanceTimersByTimeAsync(0);
    await stopAgentReconnectGrace();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.where).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('tunnels t1 of agent agent-1 are left open for shutdown'));
    h.where.mockReset().mockResolvedValue(undefined);
  });
});
